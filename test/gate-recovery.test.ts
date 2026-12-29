// Each test runs against a real nats-server (NATS_SERVER_BIN, else from PATH) on its own ports and data.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "@nats-io/transport-node";
import { World, runHub } from "./world.ts";

setDefaultTimeout(40_000);
let world: World;
afterEach(() => world?.down());

test("SC-1 round trip with a reply: accepted, delivered, read, answered", async () => {
  world = await World.up("ann", "bob");
  await world.call("bob", "POST", "/v1/register", { session: "b1", harness: "curl" });
  const sent = await world.send("ann", "bob", "ping");
  expect(sent.body).toMatchObject({ state: "accepted", recipient: "online" });
  const id = sent.body.id;
  expect(await world.state("ann", id)).toBe("accepted");

  const [message] = await world.poll("bob");
  expect(message).toMatchObject({ id, from: "ann", to: "bob", text: "ping", reply_to: null, depth: 0, deliveries: 1 });
  expect(await world.state("ann", id)).toBe("delivered");
  expect((await world.read("bob", id)).body).toEqual({ id, state: "read" });
  expect(await world.state("ann", id)).toBe("read");

  const reply = await world.send("bob", "ann", "pong", { reply_to: id });
  const [answer] = await world.poll("ann");
  expect(answer).toMatchObject({ id: reply.body.id, from: "bob", text: "pong", reply_to: id, depth: 1 });
  const final = (await world.call("ann", "GET", `/v1/messages/${id}`)).body;
  expect(final.state).toBe("answered");
  expect(Object.keys(final.times).sort()).toEqual(["accepted", "answered", "delivered", "read"]);
  const times = Object.fromEntries(Object.entries(final.times).map(([stage, value]) => [stage, Date.parse(String(value))])) as Record<"accepted" | "delivered" | "read" | "answered", number>;
  expect(Object.values(times).every(value => Number.isFinite(value))).toBe(true);
  expect(Object.values(final.times).every(value => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(String(value)))).toBe(true);
  expect(times.accepted).toBe(Date.parse(message.sent_at));
  expect(times.delivered).toBeGreaterThanOrEqual(times.accepted);
  expect(times.read).toBeGreaterThanOrEqual(times.delivered);
  expect(times.answered).toBeGreaterThanOrEqual(times.read);
});

test("SC-2 a long poll already waiting returns within 1 s of a send", async () => {
  world = await World.up("ann", "bob");
  const proxy = world.recordingProxy();
  const latencies: number[] = [];
  for (let i = 0; i < 20; i++) {
    let finished = false;
    const requestCount = proxy.requests.length;
    const waiting = fetch(`${proxy.url}/v1/messages?wait=20`, { headers: { authorization: `Bearer ${world.token}`, "x-synod-name": "bob" } })
      .then(async (r) => { finished = true; return { status: r.status, body: await r.json(), at: performance.now() }; });
    await world.waitForRequest(proxy, "GET /v1/messages?wait=20", () => finished, 2_000, requestCount);
    const sentAt = performance.now();
    await world.send("ann", "bob", `n${i}`);
    const { status, body, at } = await waiting;
    expect(status).toBe(200);
    expect(body.messages.map((m: any) => m.text)).toEqual([`n${i}`]);
    latencies.push(at - sentAt);
    await world.read("bob", body.messages[0].id);
  }
  latencies.sort((a, b) => a - b);
  expect(latencies.every(ms => ms >= 0 && ms <= 1_000)).toBe(true);
  console.log(`latency send->waiting poll, ms, n=20: median ${latencies[10]!.toFixed(1)}, max ${latencies[19]!.toFixed(1)}`);
  expect(latencies[19]!).toBeLessThan(1000);
});

test("SC-3 unread mail comes again after the client that took it dies; after read it does not", async () => {
  world = await World.up("ann", "bob");
  const { id } = (await world.send("ann", "bob", "keep me")).body;
  const client = world.spawn(
    ["bun", "-e", `const r = await fetch(process.env.URL, { headers: { authorization: "Bearer " + process.env.T, "x-synod-name": "bob" } });
      console.log(await r.text()); await Bun.sleep(60000);`],
    { env: { ...process.env, URL: `${world.url}/v1/messages?wait=5`, T: world.token }, stdout: "pipe" },
  );
  try {
    const { value } = await (client.stdout as ReadableStream<Uint8Array>).getReader().read();
    expect(new TextDecoder().decode(value)).toContain(id);
  } finally { await world.kill9(client); }

  const again = await world.poll("bob");
  expect(again.map((m) => [m.id, m.deliveries])).toEqual([[id, 2]]);
  await world.read("bob", id);
  expect(await world.poll("bob", 7)).toEqual([]); // past the 5 s after which JetStream redelivers
});

test("SC-4 kill -9 of nats-server and gate with 3 unread: each arrives once, states survive", async () => {
  world = await World.up("ann", "bob");
  const done = (await world.send("ann", "bob", "already read")).body.id;
  await world.poll("bob");
  await world.read("bob", done);
  const first = (await world.send("ann", "bob", "one")).body.id;
  await world.poll("bob"); // "one" is delivered, the next two only accepted
  const ids = [first, (await world.send("ann", "bob", "two")).body.id, (await world.send("ann", "bob", "three")).body.id];

  await world.kill9(world.gate, world.nats);
  world.startNats();
  await world.natsReady();
  world.startGate();
  const firstHealthDeadline = Date.now() + 2_000;
  let firstHealth = 0;
  while (Date.now() < firstHealthDeadline && firstHealth !== 503) {
    firstHealth = await fetch(`${world.url}/healthz`).then(r => r.status, () => 0);
    if (firstHealth !== 503) await Bun.sleep(25);
  }
  expect(firstHealth).toBe(503);
  const holdUntil = Date.now() + 2_000;
  while (Date.now() < holdUntil) {
    expect(await fetch(`${world.url}/healthz`).then(r => r.status, () => 0)).toBe(503);
    await Bun.sleep(50);
  }
  await world.healthy(200);
  // The new send is deliberately the first authenticated call after ready.
  const afterReady = (await world.send("ann", "bob", "after-ready")).body.id;
  const states = await Promise.all([done, ...ids].map((id) => world.state("ann", id)));
  expect(states).toEqual(["read", "delivered", "accepted", "accepted"]);
  const seen = await world.drain("bob", 12_000);
  expect(seen.map((m) => m.id)).toEqual([...ids, afterReady]);
});

test("SC-5 nats-server alone killed: 503, then recovery without a restart of the gate", async () => {
  world = await World.up("ann", "bob");
  const before = (await world.send("ann", "bob", "before")).body.id;
  await world.read("bob", (await world.poll("bob"))[0].id);
  const unread = (await world.send("ann", "bob", "unread")).body.id;
  const proxy = world.recordingProxy();
  let finished = false;
  const carol = fetch(`${proxy.url}/v1/messages?wait=30`, { headers: { authorization: `Bearer ${world.token}`, "x-synod-name": "ann" } })
    .then(async r => { finished = true; return { status: r.status, body: await r.json() }; });
  await world.waitForRequest(proxy, "GET /v1/messages?wait=30", () => finished);
  const gatePid = world.gate.pid;

  await world.kill9(world.nats);
  expect((await carol).status).toBe(503);
  await world.healthy(503);
  const refused = await world.send("ann", "bob", "lost");
  expect([refused.status, refused.body.error]).toEqual([503, "unavailable"]);
  expect((await world.call("bob", "GET", "/v1/messages")).status).toBe(503);

  world.startNats();
  await world.healthy(200);
  expect(world.gate.pid).toBe(gatePid);
  expect(world.gate.exitCode).toBeNull();
  expect(await world.state("ann", before)).toBe("read");
  expect(await world.state("ann", unread)).toBe("accepted");
  const after = (await world.send("ann", "bob", "after")).body.id;
  const seen = await world.drain("bob", 12_000);
  expect(seen.map((m) => m.id)).toEqual([unread, after]);
});

test("SC-6 NATS restarted with another password for a while: the gate keeps trying and mail works again", async () => {
  world = await World.up("ann", "bob");
  const unread = (await world.send("ann", "bob", "unread")).body.id;
  const gatePid = world.gate.pid;
  await world.kill9(world.nats);
  world.startNats("p_another");
  await world.natsReady("p_another");
  const wrongAuth = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: "p_another" });
  await wrongAuth.close();
  await expect(connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass })).rejects.toThrow();
  await world.healthy(503);
  await world.kill9(world.nats);
  world.startNats();
  await world.healthy(200);
  expect([world.gate.pid, world.gate.exitCode]).toEqual([gatePid, null]);
  const after = (await world.send("ann", "bob", "after")).body.id;
  expect((await world.drain("bob", 8_000)).map((m) => m.id)).toEqual([unread, after]);
});

test("SC-7 NATS back with an emptied store: the gate makes its streams again, no restart", async () => {
  world = await World.up("ann", "bob");
  await world.send("ann", "bob", "gone with the store");
  await world.poll("bob");
  mkdirSync(`${world.dir}/fakes`);
  writeFileSync(`${world.dir}/fakes/live7.auto`, "");
  const joined = await runHub(world, "live7", ["join", "listener"]);
  expect(joined.code).toBe(0);
  const role = joined.out.match(/^joined as ([^:]+)/)?.[1];
  expect(role).toBeTruthy();
  const gatePid = world.gate.pid;
  const listenerState = readdirSync(`${world.dir}/sessions`).filter(x => x.endsWith(".json")).map(x => JSON.parse(readFileSync(`${world.dir}/sessions/${x}`, "utf8"))).find(x => x.session === "live7");
  expect(listenerState).toMatchObject({ harness: "fake", session: "live7", pid: expect.any(Number), holder: expect.any(String) });
  const listenerCommand = readFileSync(`/proc/${listenerState.pid}/cmdline`, "utf8").replaceAll("\0", " ");
  expect(listenerCommand).toContain(listenerState.holder);
  await world.kill9(world.nats);
  await world.healthy(503);
  rmSync(`${world.dir}/jetstream`, { recursive: true, force: true });
  world.startNats();
  await world.healthy(200);
  // bob has no listener, so his name stays lost; the live listener takes its own back by itself.
  expect((await world.send("ann", "bob", "too early")).status).toBe(404);
  const end = Date.now() + 30_000;
  while (Date.now() < end) {
    const row = (await world.call("ann", "GET", "/v1/roles")).body.roles.find((x: any) => x.role === role);
    if (row?.held) break;
    await Bun.sleep(100);
  }
  const returnedState = readdirSync(`${world.dir}/sessions`).filter(x => x.endsWith(".json")).map(x => JSON.parse(readFileSync(`${world.dir}/sessions/${x}`, "utf8"))).find(x => x.session === "live7");
  expect(returnedState).toMatchObject({ pid: listenerState.pid, holder: listenerState.holder });
  const { id } = (await world.send("ann", role!, "after")).body;
  const delivery = `${world.dir}/fakes/live7.delivered`;
  const deliveredByListener = Date.now() + 10_000;
  while (!existsSync(delivery) && Date.now() < deliveredByListener) await Bun.sleep(50);
  expect(readFileSync(delivery, "utf8")).toContain(id);
  const readByListener = Date.now() + 10_000;
  while (await world.state("ann", id) !== "read" && Date.now() < readByListener) await Bun.sleep(50);
  expect(await world.state("ann", id)).toBe("read");
  expect([world.gate.pid, world.gate.exitCode]).toEqual([gatePid, null]);
});

test("SC-8 SIGTERM stops the gate cleanly, with a waiting poll and also without NATS", async () => {
  world = await World.up("ann", "bob");
  const stop = async () => {
    const at = performance.now();
    world.gate.kill("SIGTERM");
    expect(await world.gate.exited).toBe(0);
    expect(world.gate.signalCode).toBeNull(); // it left by itself
    expect(performance.now() - at).toBeLessThan(5_000);
  };
  const proxy = world.recordingProxy();
  let finished = false;
  const waiting = fetch(`${proxy.url}/v1/messages?wait=30`, { headers: { authorization: `Bearer ${world.token}`, "x-synod-name": "bob" } })
    .then(async r => { finished = true; return r.status; }).catch(() => { finished = true; return 0; });
  await world.waitForRequest(proxy, "GET /v1/messages?wait=30", () => finished);
  await stop();
  expect([0, 502, 503]).toContain(await waiting);

  await world.kill9(world.nats);
  world.startGate();
  await world.healthy(503);
  await stop();
  world.startNats(); // for down()
});

