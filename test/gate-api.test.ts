// Each test runs against a real nats-server (NATS_SERVER_BIN, else from PATH) on its own ports and data.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect, nanos } from "@nats-io/transport-node";
import { World } from "./world.ts";
import { bare, parseLog } from "./gate-log.ts";

setDefaultTimeout(40_000);
let world: World;
afterEach(() => world?.down());

test("SC-9 mail to an absent role says absent and reaches the session that takes the role later", async () => {
  world = await World.up("ann", "late");
  const sent = (await world.send("ann", "late", "see you")).body;
  expect(sent.recipient).toBe("absent");
  await world.call("late", "POST", "/v1/register", { session: "s1", harness: "curl" });
  expect((await world.poll("late")).map((m) => m.id)).toEqual([sent.id]);
});

test("SC-10 a message to a name nobody registered is 404 unknown_role and lists the names held now", async () => {
  world = await World.up("ann", "gone");
  await world.call("bob", "POST", "/v1/register", { session: "b", harness: "curl" });
  await world.call("ann", "POST", "/v1/register", { session: "a", harness: "curl" });
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const manager = await jetstreamManager(nc);
  const before = (await manager.streams.info("INBOX")).state.messages;
  const lost = await world.send("ann", "bbo", "hello", { id: "typo-1" });
  expect([lost.status, lost.body.error]).toEqual([404, "unknown_role"]);
  expect(lost.body.message.endsWith("Names held now: ann, bob.")).toBe(true);
  expect((await world.call("ann", "GET", "/v1/messages/typo-1")).status).toBe(404); // nothing was stored
  expect((await manager.streams.info("INBOX")).state.messages).toBe(before);
  await nc.close();
});

test("SC-11 a reply goes to the original's sender: to is optional, another to is wrong_recipient", async () => {
  world = await World.up("ann", "bob", "eve");
  const { id } = (await world.send("ann", "bob", "question")).body;
  const astray = await world.call("bob", "POST", "/v1/messages", { id: "wrong-recipient-reply", to: "eve", text: "answer", reply_to: id });
  expect([astray.status, astray.body.error]).toEqual([400, "wrong_recipient"]);
  expect((await world.call("bob", "GET", "/v1/messages/wrong-recipient-reply")).status).toBe(404);
  expect((await world.poll("eve")).map((m: any) => m.id)).not.toContain("wrong-recipient-reply");
  expect(await world.state("ann", id)).toBe("accepted");

  const reply = await world.call("bob", "POST", "/v1/messages", { text: "answer", reply_to: id });
  expect(reply.status).toBe(200);
  expect((await world.poll("ann")).map((m) => [m.id, m.to, m.reply_to])).toEqual([[reply.body.id, "ann", id]]);
  expect(await world.state("ann", id)).toBe("answered");
  expect(await world.poll("bob")).toEqual([]); // the reply marked the original read
  expect((await world.call("ann", "POST", "/v1/messages", { text: "no to, no reply_to" })).status).toBe(400);
});

test("SC-12 a session that lost the role gets 409 on poll and read, a waiting poll included", async () => {
  world = await World.up("ann", "bob");
  const register = (session: string) => world.call("bob", "POST", "/v1/register", { session, harness: "curl" });
  const pollAs = (session: string, wait: number) => world.call("bob", "GET", `/v1/messages?wait=${wait}&session=${session}`);
  const readAs = (session: string, id: string) => world.call("bob", "POST", `/v1/messages/${id}/read?session=${session}`);

  await register("old");
  const proxy = world.recordingProxy();
  let finished = false;
  const waiting = fetch(`${proxy.url}/v1/messages?wait=20&session=old`, { headers: { authorization: `Bearer ${world.token}`, "x-synod-name": "bob" } })
    .then(async r => { finished = true; return { reply: { status: r.status, body: await r.json() }, at: performance.now() }; });
  await world.waitForRequest(proxy, "GET /v1/messages?wait=20&session=old", () => finished);
  const replacedAt = performance.now();
  await register("new");
  const { reply, at } = await waiting;
  expect([reply.status, reply.body.error]).toEqual([409, "replaced"]);
  expect(at - replacedAt).toBeGreaterThanOrEqual(0);
  expect(at - replacedAt).toBeLessThanOrEqual(1000);

  const { id } = (await world.send("ann", "bob", "for the holder")).body;
  expect((await pollAs("old", 0)).status).toBe(409);
  expect((await readAs("old", id)).status).toBe(409);
  expect(await world.state("ann", id)).toBe("accepted"); // the old session took nothing
  expect((await pollAs("new", 0)).body.messages.map((m: any) => m.id)).toEqual([id]);
  expect((await readAs("new", id)).status).toBe(200);
  expect((await world.call("bob", "GET", "/v1/messages")).status).toBe(200); // no session, no check
});

test("SC-13 one token, any name: anyone sees a message, only its recipient reads and replies", async () => {
  world = await World.up("ann", "bob", "eve");
  const { id } = (await world.send("ann", "bob", "private", { from: "eve" })).body;
  expect(await world.poll("eve")).toEqual([]);
  const seen = await world.call("eve", "GET", `/v1/messages/${id}`);
  expect([seen.status, seen.body.from, seen.body.to]).toEqual([200, "ann", "bob"]);
  expect((await world.call("eve", "GET", "/v1/messages/no-such-id")).status).toBe(404);
  expect((await world.read("eve", id)).status).toBe(404);
  expect((await world.send("eve", "ann", "me too", { reply_to: id })).status).toBe(404);
  expect((await world.send("eve", "bob", "mine now", { id })).status).toBe(409);
  expect((await world.read("ann", id)).status).toBe(403);
  expect((await world.send("ann", "bob", "self reply", { reply_to: id })).status).toBe(403);
  expect((await world.poll("bob")).map((m) => m.from)).toEqual(["ann"]);

  for (const [method, path] of [["GET", "/v1/messages"], ["POST", "/v1/messages"], ["GET", `/v1/messages/${id}`],
    ["POST", `/v1/messages/${id}/read`], ["POST", "/v1/register"], ["DELETE", "/v1/register"], ["GET", "/v1/roles"], ["GET", "/v1/joins"]] as const) {
    for (const token of [null, "wrong-token"]) {
      const headers: Record<string, string> = token === null ? {} : { authorization: `Bearer ${token}` };
      const response = await fetch(`${world.url}${path}`, { method, headers: { ...headers, "x-synod-name": "bob" }, body: method === "POST" && path === "/v1/messages" ? JSON.stringify({ to: "bob", text: "x" }) : undefined });
      expect(response.status).toBe(401);
    }
  }
});

test("SC-14 the name comes in X-Synod-Name; the list of names and /healthz need none", async () => {
  world = await World.up("ann", "bob");
  const as = (path: string, name?: string) =>
    fetch(`${world.url}${path}`, { headers: { authorization: `Bearer ${world.token}`, ...(name === undefined ? {} : { "x-synod-name": name }) } });
  expect((await as("/v1/roles")).status).toBe(200);
  expect((await fetch(`${world.url}/healthz`)).status).toBe(200);
  for (const name of [undefined, "hub", "Bad Name", "x".repeat(41)]) {
    const reply = await as("/v1/messages", name);
    const answer = (await reply.json()) as { error: string; message: string };
    expect([reply.status, answer.error]).toEqual([400, "bad_request"]);
    expect(answer.message).toContain("X-Synod-Name");
  }
});

test("SC-15 each required setting missing exits 2 with one line naming the setting", async () => {
  world = await World.up();
  for (const missing of ["HUB_TOKEN", "HUB_NATS_URL", "HUB_NATS_PASS"]) {
    const env: Record<string, string> = { PATH: process.env.PATH!, HUB_NATS_URL: `127.0.0.1:${world.natsPort}`, HUB_NATS_PASS: world.pass, HUB_TOKEN: world.token, HUB_PORT: "0" };
    delete env[missing];
    const p = world.spawn([process.env.SYNOD_GATE_BIN!], {
      env,
      stdout: "pipe", stderr: "pipe",
    });
    const [err, out, code] = await Promise.all([new Response(p.stderr as ReadableStream<Uint8Array>).text(), new Response(p.stdout as ReadableStream<Uint8Array>).text(), p.exited]);
    expect(code).toBe(2);
    expect(out).toBe("");
    expect(parseLog(err).map(bare)).toEqual([{ level: "error", message: `set ${missing}` }]);
  }
});

test("SC-16 a newer session replaces the holder, and registration expires after its TTL", async () => {
  world = await World.up("ann", "bob");
  const register = (session: string, ttl_s?: number) =>
    world.call("bob", "POST", "/v1/register", { session, harness: "curl", ttl_s });
  const bob = async () => (await world.call("ann", "GET", "/v1/roles")).body.roles.find((r: any) => r.role === "bob");

  expect((await register("old")).status).toBe(200);
  expect((await register("new")).status).toBe(200);
  const stale = await register("old");
  expect([stale.status, stale.body.error]).toEqual([409, "replaced"]);
  expect((await world.call("bob", "DELETE", "/v1/register", { session: "old" })).status).toBe(409);
  expect((await register("new", 1)).status).toBe(200);
  expect(await bob()).toMatchObject({ held: true, harness: "curl" });
  await Bun.sleep(1_200);
  expect(await bob()).toMatchObject({ held: false });
  expect((await world.send("ann", "bob", "anyone?")).body.recipient).toBe("absent");
});

test("SC-17 notices have exact id, text, stage and online or absent status; answered messages stay silent", async () => {
  world = await World.up("ann", "bob", "gone");
  await world.call("bob", "POST", "/v1/register", { session: "b1", harness: "curl" });
  const answered = (await world.send("ann", "bob", "fast", { answer_within_s: 1 })).body.id;
  const answeredDeadline = Date.now() + 1_100;
  const answer = await world.send("bob", "ann", "reply", { reply_to: answered });
  expect(answer.status).toBe(200);
  const answerMail = (await world.poll("ann")).find((m: any) => m.id === answer.body.id);
  expect(answerMail).toBeTruthy(); await world.read("ann", answer.body.id);
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const manager = await jetstreamManager(nc);
  const acceptedOnline = (await world.send("ann", "bob", "a", { answer_within_s: 5 })).body.id;
  const deliveredAbsent = (await world.send("ann", "gone", "b", { answer_within_s: 5 })).body.id;
  await world.poll("gone");
  const readOnline = (await world.send("ann", "bob", "c", { answer_within_s: 5 })).body.id;
  await world.read("bob", readOnline);
  while (Date.now() < answeredDeadline) await Bun.sleep(Math.min(100, answeredDeadline - Date.now()));
  const baseline = (await manager.streams.info("INBOX")).state.messages;
  await world.kill9(world.gate);
  const deadlineAt = Date.now() + 5_200;
  while (Date.now() < deadlineAt) await Bun.sleep(Math.min(100, deadlineAt - Date.now()));
  world.startGate(); await world.healthy(200);
  const notices = await world.drain("ann", 5_000);
  const expected = new Map([
    [acceptedOnline, `No answer in time to your message ${acceptedOnline} to bob. Last stage reached: accepted. bob is online now. Do not reply to this notice.`],
    [deliveredAbsent, `No answer in time to your message ${deliveredAbsent} to gone. Last stage reached: delivered. gone is absent now. Do not reply to this notice.`],
    [readOnline, `No answer in time to your message ${readOnline} to bob. Last stage reached: read. bob is online now. Do not reply to this notice.`],
  ]);
  expect(notices.map((m: any) => m.id).sort()).toEqual([`notice-${acceptedOnline}`, `notice-${deliveredAbsent}`, `notice-${readOnline}`].sort());
  expect(notices.map((m: any) => [m.from, m.to, m.reply_to, m.depth, m.text]).sort((a: any[], b: any[]) => a[2].localeCompare(b[2]))).toEqual([...expected].sort(([a], [b]) => a.localeCompare(b)).map(([id, text]) => ["hub", "ann", id, 0, text]));
  for (const id of [acceptedOnline, deliveredAbsent, readOnline]) expect(await world.state("ann", id)).toBe("unanswered");
  const published = (await manager.streams.info("INBOX")).state.messages;
  expect(published - baseline).toBe(3);
  await world.kill9(world.gate); world.startGate(); await world.healthy(200);
  expect((await manager.streams.info("INBOX")).state.messages).toBe(published);
  expect(await world.state("ann", answered)).toBe("answered");
  const late = await world.send("bob", "ann", "late answer", { reply_to: readOnline });
  expect(await world.state("ann", readOnline)).toBe("answered");
  expect((await world.poll("ann")).map((m: any) => m.id)).toContain(late.body.id);
  await world.read("ann", late.body.id);
  const end = Date.now() + 1_100;
  while (Date.now() < end) await Bun.sleep(Math.min(100, end - Date.now()));
  expect((await manager.streams.info("INBOX")).state.messages).toBe(published + 1);
  expect((await world.poll("ann")).map((m: any) => m.id)).toEqual([]);
  await nc.close();
});

test("SC-18 the reply that would have depth 21 is refused", async () => {
  world = await World.up("ann", "bob");
  let parent = (await world.send("ann", "bob", "0")).body.id;
  for (let depth = 1; depth <= 20; depth++) {
    const [from, to] = depth % 2 ? ["bob", "ann"] : ["ann", "bob"];
    const reply = await world.send(from!, to!, String(depth), { reply_to: parent });
    expect(reply.status).toBe(200);
    parent = reply.body.id;
  }
  const refused = await world.send("bob", "ann", "21", { reply_to: parent });
  expect([refused.status, refused.body.error]).toEqual([400, "too_deep"]);
});

test("SC-19 text encoding and 8 KB limits", async () => {
  world = await World.up("ann", "bob");
  const nul = await world.send("ann", "bob", "bad\0text");
  expect([nul.status, nul.body.error]).toEqual([400, "bad_request"]);
  expect((await world.send("ann", "bob", "x".repeat(8192))).status).toBe(200);
  const big = await world.send("ann", "bob", "x".repeat(8193));
  expect([big.status, big.body.error]).toEqual([413, "too_large"]);
  const multibyte = await world.send("ann", "bob", "é".repeat(4097));
  expect([multibyte.status, multibyte.body.error]).toEqual([413, "too_large"]); // 4097 characters, 8194 bytes
});

test("SC-20 a repeated id returns the first result and delivers once", async () => {
  world = await World.up("ann", "bob");
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const manager = await jetstreamManager(nc);
  const before = (await manager.streams.info("INBOX")).state.messages;
  const [left, right] = await Promise.all([
    world.send("ann", "bob", "once", { id: "job-1" }),
    world.send("ann", "bob", "once", { id: "job-1" }),
  ]);
  expect([left.status, right.status]).toEqual([200, 200]);
  expect(left.body).toEqual(right.body);
  const first = left.body;
  expect([first.state, first.recipient]).toEqual(["accepted", "absent"]);
  expect((await manager.streams.info("INBOX")).state.messages - before).toBe(1);
  await world.call("bob", "POST", "/v1/register", { session: "s", harness: "curl" });
  const repeated = await world.send("ann", "bob", "once", { id: "job-1" });
  expect([repeated.status, repeated.body]).toEqual([200, first]);
  expect((await world.drain("bob", 1_000)).map((m) => m.id)).toEqual(["job-1"]);
  expect((await manager.streams.info("INBOX")).state.messages - before).toBe(1);
  await nc.close();
});

