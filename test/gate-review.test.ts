// Gate rules that the conformance scenarios do not reach.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect } from "@nats-io/transport-node";
import { World } from "./world.ts";

setDefaultTimeout(60_000);
let world: World;
afterEach(() => world?.down());

const headers = (w: World, name: string) => ({ authorization: `Bearer ${w.token}`, "x-synod-name": name });
const ids = (messages: any[]) => messages.map((m) => m.id);
const store = () => connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
const register = (name: string, session: string, more: object = {}) =>
  world.call(name, "POST", "/v1/register", { session, harness: "curl", ...more });

/** A request with exactly these bytes, so that nothing is added or normalized on the way. */
async function raw(head: string, body = ""): Promise<{ status: number; type: string; body: string }> {
  let text = "";
  const done = Promise.withResolvers<void>();
  const socket = await Bun.connect({
    hostname: "127.0.0.1", port: world.gatePort,
    socket: {
      data(_s, chunk) { text += chunk.toString(); }, close() { done.resolve(); }, error() { done.resolve(); },
    },
  });
  socket.write(`${head}\r\nHost: x\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  await Promise.race([done.promise, Bun.sleep(5_000)]);
  socket.end();
  const [top = "", ...rest] = text.split("\r\n\r\n");
  return {
    status: Number(top.split(" ")[1]),
    type: /content-type:\s*([^\r\n;]+)/i.exec(top)?.[1] ?? "",
    body: rest.join("\r\n\r\n"),
  };
}

test("MAIL-19, MAIL-20: every poll returns at once every unread message, oldest first", async () => {
  world = await World.up("ann", "bob");
  const sent: string[] = [];
  for (const text of ["one", "two", "three"]) sent.push((await world.send("ann", "bob", text)).body.id);
  for (const deliveries of [1, 2, 3]) {
    const got = await world.poll("bob");
    expect(got.map((m: any) => [m.id, m.deliveries])).toEqual(sent.map((id) => [id, deliveries]));
  }
  const waiting = await world.poll("bob", 20); // does not wait while mail is unread
  expect(ids(waiting)).toEqual(sent);
});

test("MAIL-25: reading one message leaves the others in the box", async () => {
  world = await World.up("ann", "bob");
  const sent: string[] = [];
  for (const text of ["one", "two", "three"]) sent.push((await world.send("ann", "bob", text)).body.id);
  expect((await world.read("bob", sent[2]!)).status).toBe(200); // never polled
  const at = performance.now();
  expect(ids(await world.poll("bob"))).toEqual([sent[0]!, sent[1]!]);
  expect(performance.now() - at).toBeLessThan(900);
});

test("MAIL-16, MAIL-33: a message whose notice was sent stays in the box until it is read", async () => {
  world = await World.up("ann", "bob");
  const { id } = (await world.send("ann", "bob", "urgent", { answer_within_s: 1 })).body;
  const notices = await world.drain("ann", 4_000);
  expect(ids(notices)).toEqual([`notice-${id}`]);
  expect(await world.state("ann", id)).toBe("unanswered");
  expect(ids(await world.poll("bob"))).toEqual([id]);
  expect((await world.read("bob", id)).body).toEqual({ id, state: "unanswered" });
  await Bun.sleep(300);
  expect(await world.poll("bob")).toEqual([]);
});

test("MAIL-21: an empty box answers wait=0 at once and wait=1 after one second", async () => {
  world = await World.up("ann", "bob");
  await world.poll("bob");
  let at = performance.now();
  expect(await world.poll("bob")).toEqual([]);
  expect(performance.now() - at).toBeLessThan(500);
  at = performance.now();
  expect(await world.poll("bob", 1)).toEqual([]);
  expect(performance.now() - at).toBeGreaterThanOrEqual(950);
  expect(performance.now() - at).toBeLessThan(2_000);
});

test("MAIL-23: a waiting poll whose client left marks nothing delivered", async () => {
  world = await World.up("ann", "bob");
  await register("bob", "b1");
  const leaving = new AbortController();
  const waiting = fetch(`${world.url}/v1/messages?wait=20&session=b1`, { headers: headers(world, "bob"), signal: leaving.signal })
    .catch(() => null);
  await Bun.sleep(400);
  leaving.abort();
  await waiting;
  await Bun.sleep(300);
  const { id } = (await world.send("ann", "bob", "nobody took me")).body;
  await Bun.sleep(500);
  expect((await world.call("ann", "GET", `/v1/messages/${id}`)).body).toMatchObject({ state: "accepted", deliveries: 0 });
  expect((await world.poll("bob")).map((m: any) => [m.id, m.deliveries])).toEqual([[id, 1]]);
});

test("MAIL-4: a session that has been replaced never takes mail from a waiting poll", async () => {
  world = await World.up("ann", "bob");
  for (let i = 0; i < 15; i++) {
    await register("bob", `old${i}`);
    const waiting = fetch(`${world.url}/v1/messages?wait=10&session=old${i}`, { headers: headers(world, "bob") })
      .then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    await Bun.sleep(30);
    const [, sent] = await Promise.all([register("bob", `new${i}`), Bun.sleep(i % 5).then(() => world.send("ann", "bob", `n${i}`))]);
    const old = await waiting;
    const taken = (await world.call("ann", "GET", `/v1/messages/${sent.body.id}`)).body.deliveries;
    if (old.status === 409) expect(taken).toBe(0);
    else expect(taken).toBeGreaterThan(0); // the old session held the name when it took the message
    await world.read("bob", sent.body.id);
  }
});

test("MAIL-35, MAIL-24: a second box is usable after an unregistered one was removed by NATS", async () => {
  world = await World.up("ann", "bob");
  expect(await world.poll("ghost")).toEqual([]);
  const nc = await store();
  const manager = await jetstreamManager(nc);
  await manager.consumers.delete("INBOX", "ghost");
  expect(await world.poll("ghost")).toEqual([]);
  const info = await manager.consumers.info("INBOX", "ghost");
  expect(info.config.ack_wait).toBe(5_000_000_000);
  expect(info.config.filter_subject).toBe("inbox.ghost");
  await nc.close();
});

test("HTTP-10: a bad session in the query is refused on every messages call, after the name", async () => {
  world = await World.up("ann", "bob");
  const { id } = (await world.send("ann", "bob", "x")).body;
  for (const query of ["session=", `session=${"s".repeat(201)}`]) {
    for (const [method, path] of [["GET", "/v1/messages"], ["POST", "/v1/messages"], ["GET", `/v1/messages/${id}`], ["POST", `/v1/messages/${id}/read`]] as const) {
      const got = await world.call("bob", method, `${path}?${query}`, method === "POST" && path === "/v1/messages" ? { to: "ann", text: "x" } : undefined);
      expect([method, path, got.status, got.body?.error]).toEqual([method, path, 400, "bad_request"]);
    }
  }
  const encoded = "%C3%A9".repeat(200); // 200 characters after URL decoding
  expect((await world.call("bob", "GET", `/v1/messages/${id}?session=${encoded}`)).status).toBe(200);
});

test("HTTP-12, HTTP-15, HTTP-16: numbers may be fractions, long notes are cut, long sessions are journaled", async () => {
  world = await World.up("ann", "bob");
  const session = "é".repeat(200);
  const done = await register("bob", session, { ttl_s: 1.5, host: "h".repeat(300), folder: 7 });
  expect([done.status, done.body.ttl_s]).toEqual([200, 1.5]);
  const join = (await world.call("ann", "GET", "/v1/joins")).body.joins.find((j: any) => j.name === "bob" && j.session === session);
  expect(join).toMatchObject({ host: "h".repeat(200), folder: null });
  expect((await register("bob", "s2", { ttl_s: 0.5 })).status).toBe(200);
  expect((await register("bob", "s3", { ttl_s: null })).body.ttl_s).toBe(90);
  for (const ttl_s of [0, -1, 3600.5, "5"]) expect((await register("bob", "s3", { ttl_s })).status).toBe(400);
  for (const answer_within_s of [0.5, 2.25, 604800, null]) {
    expect([answer_within_s, (await world.send("ann", "bob", "x", { answer_within_s })).status]).toEqual([answer_within_s, 200]);
  }
  for (const answer_within_s of [0, -3, 604801, "5"]) {
    expect([answer_within_s, (await world.send("ann", "bob", "x", { answer_within_s })).status]).toEqual([answer_within_s, 400]);
  }
});

test("HTTP-17, HTTP-18: an unknown name is answered before answer_within_s is looked at", async () => {
  world = await World.up("ann", "bob");
  const got = await world.send("ann", "nobody-here", "x", { answer_within_s: -1 });
  expect([got.status, got.body.error]).toEqual([404, "unknown_role"]);
});

test("HTTP-3, HTTP-6, HTTP-8, HTTP-9, HTTP-13: odd requests get the listed answers and the gate lives", async () => {
  world = await World.up("ann", "bob");
  const auth = `Authorization: Bearer ${world.token}\r\nX-Synod-Name: ann`;
  const plain = await raw(`POST /v1/messages HTTP/1.1\r\n${auth}`, `{"to":"bob","text":"no content type","more":{"a":1}}`);
  expect([plain.status, plain.type]).toEqual([200, "application/json"]);
  for (const body of ["", "[1]", "3", "\"x\"", "{", "null"]) {
    for (const head of ["POST /v1/messages", "POST /v1/register", "DELETE /v1/register"]) {
      const got = await raw(`${head} HTTP/1.1\r\n${auth}`, body);
      expect([head, body, got.status, got.type, JSON.parse(got.body).error]).toEqual([head, body, 400, "application/json", "bad_request"]);
    }
  }
  for (const head of ["GET /v1/roles/", "GET /v1/message", "GET /v1/%72oles", "PUT /v1/register", "POST /v1/roles", "GET /", "PUT /v1/messages", "DELETE /v1/messages", "GET /v1/messages/a.b", "GET /v1/messages/a%62", `GET /v1/messages/${"a".repeat(72)}`, "GET /v1/messages/x/y"]) {
    const got = await raw(`${head} HTTP/1.1\r\n${auth}`);
    expect([head, got.status, got.type]).toEqual([head, 404, "application/json"]);
    expect([head, JSON.parse(got.body).error]).toEqual([head, "not_found"]);
  }
  const big = await raw(`POST /v1/messages HTTP/1.1\r\n${auth}`, `{"to":"bob","text":"${"x".repeat(140_000)}"}`);
  expect(big.status).toBe(413);
  const bytes = await raw(`GET /v1/messages?session=%ff%fe HTTP/1.1\r\n${auth}`);
  expect(bytes.status).toBe(400);
  expect((await fetch(`${world.url}/healthz`)).status).toBe(200);
});

test("HTTP-10: while the store is unusable a token holder gets 503 whatever else is wrong", async () => {
  world = await World.up("ann", "bob");
  await world.kill9(world.nats);
  await world.healthy(503);
  for (const path of ["/v1/messages", "/v1/messages?wait=abc", "/v1/roles", "/nothing"]) {
    const got = await fetch(`${world.url}${path}`, { headers: { authorization: `Bearer ${world.token}` } });
    expect([path, got.status]).toEqual([path, 503]);
  }
  expect((await fetch(`${world.url}/v1/messages`)).status).toBe(401);
  world.startNats();
  await world.healthy(200);
});

test("MAIL-40: a fresh store lists no names and no joins", async () => {
  world = await World.up();
  expect(await world.call("ann", "GET", "/v1/roles")).toEqual({ status: 200, body: { roles: [] } });
  expect(await world.call("ann", "GET", "/v1/joins")).toEqual({ status: 200, body: { joins: [] } });
});

test("MAIL-8, MAIL-9, MAIL-17: a repeat answers from the record, whatever the request says", async () => {
  world = await World.up("ann", "bob", "eve");
  const parent = (await world.send("ann", "bob", "question")).body.id;
  const first = await world.send("bob", "ann", "answer", { id: "answer-1", reply_to: parent });
  expect(first.status).toBe(200);
  for (const more of [{ reply_to: parent }, {}, { reply_to: "no-such" }]) {
    const again = await world.call("bob", "POST", "/v1/messages", { id: "answer-1", to: "eve", text: "other", ...more });
    expect([again.status, again.body]).toEqual([200, first.body]);
  }
  expect(await world.poll("eve")).toEqual([]);
  expect(ids(await world.poll("ann"))).toEqual(["answer-1"]);
});

test("MAIL-12, MAIL-29: a record the stream never confirmed earns no notice", async () => {
  world = await World.up("ann", "bob");
  const nc = await store();
  const state = await new Kvm(nc).open("state");
  const at = new Date().toISOString();
  await state.put("never-stored", JSON.stringify({ id: "never-stored", from: "ann", to: "bob", reply_to: null, depth: 0, state: "accepted", times: { accepted: at }, deliveries: 0, stored: false, due: Date.now() - 1_000, first: { state: "accepted", recipient: "absent" } }));
  await world.kill9(world.gate);
  world.startGate();
  await world.healthy(200);
  await Bun.sleep(1_500);
  expect(await world.poll("ann")).toEqual([]);
  await nc.close();
});

test("MAIL-44: broken records are skipped by listings, register and send", async () => {
  world = await World.up("ann", "bob");
  const nc = await store();
  const kvm = new Kvm(nc);
  await (await kvm.open("names")).put("broken", "not json");
  await (await kvm.open("state")).put("broken", "{\"id\":");
  const joins = await kvm.create("joins");
  await joins.put("broken.eA", "[]");
  expect((await world.call("ann", "GET", "/v1/roles")).body.roles.map((r: any) => r.role)).toEqual(["ann", "bob"]);
  expect((await world.call("ann", "GET", "/v1/joins")).status).toBe(200);
  expect((await world.call("ann", "GET", "/v1/messages/broken")).status).toBe(404);
  expect((await world.read("bob", "broken")).status).toBe(404);
  expect((await world.send("ann", "broken", "x")).status).toBe(404);
  expect((await register("broken", "b1")).status).toBe(200);
  expect((await world.send("ann", "broken", "x", { id: "broken" })).status).toBe(200);
  expect(ids(await world.poll("broken"))).toEqual(["broken"]);
  await nc.close();
});

test("large listings and many records: joins, roles and notices still work", async () => {
  world = await World.up("ann", "bob");
  const nc = await store();
  const state = await new Kvm(nc).open("state");
  const at = new Date().toISOString();
  const settled = (id: string) => JSON.stringify({ id, from: "ann", to: "bob", reply_to: null, depth: 0, state: "read", times: { accepted: at, read: at }, deliveries: 1, stored: true, due: null, first: { state: "accepted", recipient: "absent" } });
  for (let i = 0; i < 2_500; i += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, j) => state.put(`bulk-${crypto.randomUUID()}-${i + j}`.slice(0, 64), settled("x"))));
  }
  for (let i = 0; i < 1_200; i += 100) {
    await Promise.all(Array.from({ length: 100 }, (_, j) => register("many", `session-${i + j}-${"p".repeat(30)}`)));
  }
  const joins = await world.call("ann", "GET", "/v1/joins");
  expect(joins.status).toBe(200);
  expect(joins.body.joins.length).toBeGreaterThanOrEqual(1_200);
  const before = performance.now();
  const { id } = (await world.send("ann", "bob", "due", { answer_within_s: 1 })).body;
  expect(ids(await world.drain("ann", 4_000))).toContain(`notice-${id}`);
  expect(performance.now() - before).toBeLessThan(6_000);
  await nc.close();
});

test("MAIL-19: a box of large messages comes whole in one poll", async () => {
  world = await World.up("ann", "bob");
  const text = "\u0001".repeat(8_192); // six bytes each in JSON
  const sent: string[] = [];
  for (let i = 0; i < 40; i++) sent.push((await world.send("ann", "bob", text)).body.id);
  const got = await world.poll("bob");
  expect(ids(got)).toEqual(sent);
  expect(got.every((m: any) => m.text === text)).toBe(true);
});

test("MAIL-45: the gate stops within 5 s while NATS does not answer", async () => {
  world = await World.up("ann", "bob");
  await register("bob", "b1");
  await world.send("ann", "bob", "due soon", { answer_within_s: 1 });
  const waiting = fetch(`${world.url}/v1/messages?wait=30&session=b1`, { headers: headers(world, "carl") }).catch(() => null);
  world.nats.kill("SIGSTOP");
  const calls = [world.call("ann", "GET", "/v1/roles"), world.send("ann", "bob", "stuck"), register("ann", "a1")]
    .map((c) => c.catch(() => null));
  await Bun.sleep(1_500);
  const at = performance.now();
  world.gate.kill("SIGTERM");
  const code = await Promise.race([world.gate.exited, Bun.sleep(8_000).then(() => "still running")]);
  const took = performance.now() - at;
  world.nats.kill("SIGCONT");
  await Promise.all([...calls, waiting]);
  expect(code).toBe(0);
  expect(took).toBeLessThan(5_000);
});

/** User and system CPU seconds the gate has used. */
const cpu = () => {
  const line = readFileSync(`/proc/${world.gate.pid}/stat`, "utf8");
  const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
  return (Number(fields[11]) + Number(fields[12])) / 100;
};

test("HTTP-4: idle waiting polls leave the gate nearly idle", async () => {
  world = await World.up("ann", "bob");
  const stop = new AbortController();
  const waiting = Array.from({ length: 4 }, (_, i) =>
    fetch(`${world.url}/v1/messages?wait=50`, { headers: headers(world, `idle${i}`), signal: stop.signal }).catch(() => null));
  await Bun.sleep(1_000);
  const before = cpu();
  await Bun.sleep(3_000);
  const used = cpu() - before;
  stop.abort();
  await Promise.all(waiting);
  console.log(`gate CPU seconds in 3 s with 4 idle polls: ${used.toFixed(2)}`);
  expect(used).toBeLessThan(0.6);
});

test("HTTP-4, MAIL-22: with 256 polls of sessions waiting, mail and a replacement are seen within 1 s", async () => {
  world = await World.up("ann");
  const names = Array.from({ length: 256 }, (_, i) => `w${i}`);
  for (let i = 0; i < names.length; i += 32)
    await Promise.all(names.slice(i, i + 32).map((name) => register(name, "s1")));
  const stop = new AbortController();
  const waiting = names.map((name) =>
    fetch(`${world.url}/v1/messages?wait=55&session=s1`, { headers: headers(world, name), signal: stop.signal })
      .then(async (r) => ({ status: r.status, body: (await r.json()) as any, at: performance.now() }))
      .catch(() => null));
  await Bun.sleep(2_000);
  let at = performance.now();
  // Bun's fetch runs at most 256 requests of a process at once, so these two go over sockets of their own.
  const call = (name: string, path: string, body: object) =>
    raw(`POST ${path} HTTP/1.1\r\nAuthorization: Bearer ${world.token}\r\nX-Synod-Name: ${name}`, JSON.stringify(body));
  const { id } = JSON.parse((await call("ann", "/v1/messages", { to: "w200", text: "hello" })).body);
  const sendTook = performance.now() - at;
  const got = await waiting[200]!;
  const mail = got!.at - at;
  at = performance.now();
  await call("w100", "/v1/register", { session: "s2", harness: "curl" });
  const registerTook = performance.now() - at;
  const replaced = await waiting[100]!;
  const gone = replaced!.at - at;
  console.log(`latency with 256 polls, ms: send ${sendTook.toFixed(0)}, waiting poll ${mail.toFixed(0)}, register ${registerTook.toFixed(0)}, replaced ${gone.toFixed(0)}`);
  stop.abort();
  await Promise.all(waiting);
  expect(ids(got!.body.messages)).toEqual([id]);
  expect(replaced!.status).toBe(409);
  expect(mail).toBeLessThan(1_000);
  expect(gone).toBeLessThan(1_000);
});

test("HTTP-10: HEAD is not one of the calls and takes no mail", async () => {
  world = await World.up("ann", "bob");
  const { id } = (await world.send("ann", "bob", "x")).body;
  for (const path of ["/v1/messages", "/v1/roles", `/v1/messages/${id}`]) {
    const got = await fetch(`${world.url}${path}`, { method: "HEAD", headers: headers(world, "bob") });
    expect([path, got.status]).toEqual([path, 404]);
  }
  expect((await world.call("ann", "GET", `/v1/messages/${id}`)).body).toMatchObject({ state: "accepted", deliveries: 0 });
});

test("STO-4, STO-6: the stream, the buckets and a box have the listed settings", async () => {
  world = await World.up("ann", "bob");
  await register("bob", "b1");
  const nc = await store();
  const manager = await jetstreamManager(nc);
  const day = 86_400e9;
  const want: Record<string, [string, number, string, number]> = {
    INBOX: ["inbox.*", 7 * day, "old", -1],
    KV_state: ["$KV.state.>", 8 * day, "new", 1],
    KV_names: ["$KV.names.>", 7 * day, "new", 1],
    KV_joins: ["$KV.joins.>", 0, "new", 1],
  };
  for (const [name, [subject, age, discard, perSubject]] of Object.entries(want)) {
    const { config } = await manager.streams.info(name);
    expect([name, config.subjects, config.max_age, config.discard, config.max_msgs_per_subject, config.storage, config.num_replicas])
      .toEqual([name, [subject], age, discard, perSubject, "file", 1]);
    expect([config.max_msgs, config.max_bytes]).toEqual([-1, -1]);
  }
  expect((await manager.streams.info("INBOX")).config.duplicate_window).toBe(3_600e9);
  const box = (await manager.consumers.info("INBOX", "bob")).config;
  expect([box.filter_subject, box.deliver_policy, box.ack_policy, box.ack_wait, box.max_ack_pending, box.max_deliver])
    .toEqual(["inbox.bob", "all", "explicit", 5e9, 10_000, -1]);
  await nc.close();
});

test("MAIL-41, MAIL-43: logins refused for several seconds do not end the gate's attempts", async () => {
  world = await World.up("ann", "bob");
  const unread = (await world.send("ann", "bob", "unread")).body.id;
  await world.kill9(world.nats);
  world.startNats("p_another");
  await world.natsReady("p_another");
  await Bun.sleep(3_000);
  await world.kill9(world.nats);
  world.startNats();
  await world.healthy(200);
  expect(ids(await world.poll("bob"))).toEqual([unread]);

  // The same from the start of the gate.
  await world.kill9(world.gate, world.nats);
  world.startNats("p_another");
  await world.natsReady("p_another");
  world.startGate();
  await world.healthy(503);
  await Bun.sleep(3_000);
  await world.kill9(world.nats);
  world.startNats();
  await world.healthy(200);
  expect(ids(await world.poll("bob"))).toEqual([unread]);
});

test("MAIL-42, MAIL-46: after a restart of the gate taken mail comes back before newer mail", async () => {
  world = await World.up("ann", "bob");
  const first = (await world.send("ann", "bob", "one")).body.id;
  await world.poll("bob");
  const second = (await world.send("ann", "bob", "two", { answer_within_s: 30 })).body.id;
  await world.kill9(world.gate);
  world.startGate();
  const started = performance.now();
  await world.healthy(503);
  await world.healthy(200);
  expect(performance.now() - started).toBeLessThan(11_000);
  const third = (await world.send("ann", "bob", "three")).body.id;
  expect(ids(await world.poll("bob"))).toEqual([first, second, third]);
});

test("MAIL-45: SIGINT and SIGHUP end the gate with 0", async () => {
  world = await World.up("ann", "bob");
  for (const signal of ["SIGINT", "SIGHUP"] as const) {
    const at = performance.now();
    world.gate.kill(signal);
    expect(await world.gate.exited).toBe(0);
    expect(performance.now() - at).toBeLessThan(5_000);
    world.startGate();
    await world.healthy(200);
  }
});

test("MAIL-25: NATS has the acknowledgement by the time a read is answered", async () => {
  world = await World.up("ann", "bob");
  const nc = await store();
  const manager = await jetstreamManager(nc);
  let late = 0;
  for (let i = 0; i < 300; i++) {
    const { id } = (await world.send("ann", "bob", `n${i}`)).body;
    await world.poll("bob");
    expect((await world.read("bob", id)).status).toBe(200);
    if ((await manager.consumers.info("INBOX", "bob")).num_ack_pending !== 0) late++;
  }
  expect(late).toBe(0);
  await nc.close();
});
