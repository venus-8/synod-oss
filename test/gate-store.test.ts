// Each test runs against a real nats-server (NATS_SERVER_BIN, else from PATH) on its own ports and data.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect, nanos } from "@nats-io/transport-node";
import { World } from "./world.ts";

setDefaultTimeout(40_000);
let world: World;
afterEach(() => world?.down());

test("SC-21 names expire after seven days and joins never expire", async () => {
  world = await World.up("ann");
  await world.call("ann", "POST", "/v1/register", { session: "s", harness: "curl" });
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const manager = await jetstreamManager(nc);
  expect((await manager.streams.info("KV_names")).config.max_age).toBe(nanos(7 * 86_400_000));
  expect((await manager.streams.info("KV_joins")).config.max_age).toBe(0);
  await nc.close();
});

const journal = async (): Promise<any[]> =>
  (await (await fetch(`${world.url}/v1/joins`, { headers: { authorization: `Bearer ${world.token}` } })).json() as any).joins;

test("SC-22 join journal: one entry per session and name; a register without metadata is stored; restart keeps it", async () => {
  world = await World.up();
  const register = (role: string, body: object) => world.call(role, "POST", "/v1/register", { harness: "codex", ...body });
  const session = "0199a1b2-c3d4-7e5f-8a9b-00000000beef";
  const before = Date.now();

  expect((await register("ann", { session: `${session}.0a1b2c3d`, host: "box", folder: "repo" })).status).toBe(200);
  const firstSeen = (await journal())[0].first_seen;
  expect((await register("ann", { session: `${session}.0a1b2c3d`, host: "box", folder: "repo" })).status).toBe(200); // renewal
  expect((await register("ann", { session: `${session}.99999999`, host: "elsewhere", folder: "x" })).status).toBe(200); // re-join
  const [first, ...rest] = await journal();
  expect(rest).toHaveLength(0);
  expect(first).toEqual({ name: "ann", session, harness: "codex", host: "box", folder: "repo", first_seen: firstSeen });
  expect(Date.parse(first.first_seen)).toBeGreaterThanOrEqual(before);

  // Missing or wrongly typed optional metadata does not refuse a registration.
  expect((await register("bob", { session: "b1" })).status).toBe(200);
  expect((await register("ann", { session: "another", host: 7, folder: {} })).status).toBe(200);
  // A replaced holder has never been journaled under its own session key.
  expect((await register("carol", { session: "old-holder" })).status).toBe(200);
  const cleanupNc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const joinBucket = await new Kvm(jetstream(cleanupNc)).open("joins");
  const oldJoinKey = `carol.${Buffer.from("old-holder").toString("base64url")}`;
  expect((await joinBucket.get(oldJoinKey))!.string()).toBeTruthy();
  await joinBucket.delete(oldJoinKey);
  expect((await register("carol", { session: "new-holder" })).status).toBe(200);
  expect((await register("carol", { session: "old-holder" })).status).toBe(409);
  const all = await journal();
  expect(all.map((j) => [j.name, j.session, j.host, j.folder])).toEqual([
    ["ann", session, "box", "repo"], ["bob", "b1", null, null], ["ann", "another", null, null],
    ["carol", "new-holder", null, null],
  ]);
  await cleanupNc.close();

  await world.kill9(world.gate);
  world.startGate();
  await world.healthy(200);
  expect(await journal()).toEqual(all);
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const bucket = await (await jetstreamManager(nc)).streams.info("KV_joins");
  expect(bucket.config.max_age).toBe(0); // no expiry
  await nc.close();
  expect((await fetch(`${world.url}/v1/joins`)).status).toBe(401);
});

test("SC-23 a join journal that cannot be written does not fail the register", async () => {
  world = await World.upPrepared(async (w) => {
    const nc = await connect({ servers: `127.0.0.1:${w.natsPort}`, user: "hub", pass: w.pass });
    await new Kvm(jetstream(nc)).create("joins", { maxValueSize: 1 });
    await nc.close();
  });
  const reply = await world.call("ann", "POST", "/v1/register", { session: "a", harness: "curl" });
  expect(reply.status).toBe(200);
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const joins = await new Kvm(jetstream(nc)).open("joins");
  await expect(joins.put("must-fail", "a journal value larger than one byte")).rejects.toThrow();
  await nc.close();
  expect(await journal()).toEqual([]);
  expect((await world.send("bob", "ann", "still carried")).status).toBe(200);
});

test("SC-25 broken stored state record does not stop gate startup", async () => {
  world = await World.up("ann");
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  await new Kvm(jetstream(nc)).open("state").then(bucket => bucket.put("broken-record", "{"));
  await new Kvm(jetstream(nc)).open("names").then(bucket => bucket.put("broken-name", "{"));
  await nc.publish("inbox.ann", new TextEncoder().encode("{")); await nc.flush();
  await world.kill9(world.gate); world.startGate(); await world.healthy(200);
  expect((await world.call("ann", "GET", "/v1/roles")).status).toBe(200);
  expect((await world.call("ann", "GET", "/v1/roles")).body.roles.map((r: any) => r.role)).not.toContain("broken-name");
  const sent = await world.send("ann", "ann", "still live");
  expect(sent.status).toBe(200);
  const received = await world.poll("ann");
  expect(received.map((m: any) => m.id)).toEqual([sent.body.id]);
  await world.read("ann", sent.body.id);
  const manager = await jetstreamManager(nc);
  expect((await manager.consumers.info("INBOX", "ann")).num_ack_pending).toBe(0);
  await nc.close();
});

test("SC-26 256 waiting polls do not block another mailbox send and poll", async () => {
  world = await World.up("ann", "bob");
  const pollNames = Array.from({ length: 256 }, (_, i) => `poll-${i}`);
  await world.know(...pollNames);
  const finished = Array.from({ length: 256 }, () => ({ status: null as number | null, started: performance.now() }));
  const waiting = finished.map((poll, i) => fetch(`${world.url}/v1/messages?wait=15`, {
    headers: { authorization: `Bearer ${world.token}`, "x-synod-name": pollNames[i]!, connection: "close" },
  }).then(async r => { poll.status = r.status; return { status: r.status, body: await r.json(), elapsed: performance.now() - poll.started }; })
    .catch(error => { poll.status = 0; return { status: 0, body: { error: String(error) }, elapsed: performance.now() - poll.started }; }));
  const pendingEnd = Date.now() + 10_000;
  while (world.tcpConnections(world.gatePort) < 256 && Date.now() < pendingEnd) await Bun.sleep(10);
  expect(world.tcpConnections(world.gatePort)).toBeGreaterThanOrEqual(256);
  // Bun's fetch runs at most 256 requests per process: the measured calls need a process of their own.
  const probe = Bun.spawn([process.execPath, "-e", `
    const headers = { authorization: "Bearer " + process.env.T, "x-synod-name": "ann" };
    const sent = await (await fetch(process.env.URL + "/v1/messages", { method: "POST", headers, body: JSON.stringify({ to: "ann", text: "while 256 polls wait" }) })).json();
    const got = await (await fetch(process.env.URL + "/v1/messages", { headers })).json();
    console.log(JSON.stringify({ sent: sent.id, got: got.messages.map((m) => m.id) }));`],
    { env: { PATH: process.env.PATH!, URL: world.url, T: world.token }, stdout: "pipe", stderr: "inherit" });
  const seen = JSON.parse(await new Response(probe.stdout as ReadableStream).text());
  expect(seen.sent).toBeString();
  expect(seen.got).toEqual([seen.sent]);
  expect(finished.every(x => x.status === null)).toBe(true);
  const replies = await Promise.all(waiting);
  expect(replies).toHaveLength(256);
  expect(replies.every(r => r.status === 200 && r.body.messages.length === 0 && r.elapsed >= 14_000)).toBe(true);
}, 55_000);
