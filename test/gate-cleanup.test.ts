import { afterEach, expect, test } from "bun:test";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect } from "@nats-io/transport-node";
import { World } from "./world.ts";

let world: World;
afterEach(() => world?.down());

test("SC-24 startup removes empty unknown consumers, keeps unread consumers, and races safely with reuse", async () => {
  const racers = Array.from({ length: 5 }, (_, i) => `race-${i}`);
  world = await World.up("dust", "stay", ...racers);
  const completed = (await world.send("ann", "dust", "read me")).body.id;
  await world.poll("dust"); await world.read("dust", completed);
  const unread = (await world.send("ann", "stay", "keep me")).body.id;
  for (const role of racers) {
    const id = (await world.send("ann", role, "seed")).body.id;
    await world.poll(role); await world.read(role, id);
  }
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  const names = await new Kvm(jetstream(nc)).open("names");
  await names.delete("dust"); await names.delete("stay");
  for (const role of racers) await names.delete(role);
  await nc.close();
  await world.kill9(world.gate); world.startGate(); await world.healthy(200);
  const cleanupDeadline = Date.now() + 60_000;
  await Promise.all(racers.map(async (role, i) => {
    const id = `race-mail-${i}`;
    const [registered, first] = await Promise.all([
      world.call(role, "POST", "/v1/register", { session: `race-live-${i}`, harness: "curl" }),
      world.send("ann", role, `race-mail-${i}`, { id }),
    ]);
    expect(registered.status).toBe(200);
    const sent = first.status === 200 ? first : await world.send("ann", role, `race-mail-${i}`, { id });
    expect(sent.status).toBe(200);
    expect(sent.body.id).toBe(id);
    const messages = await world.poll(role);
    expect(messages.filter((m: any) => m.id === id)).toHaveLength(1);
    expect((await world.read(role, id)).status).toBe(200);
    expect((await world.send("ann", role, `race-mail-${i}`, { id })).body).toEqual(sent.body);
  }));
  const consumers = await waitForConsumers(world, ["stay"], ["dust"], cleanupDeadline);
  expect(consumers).toContain("stay"); expect(consumers).not.toContain("dust");
  expect((await world.poll("stay")).map((m: any) => m.id)).toEqual([unread]);
  expect((await world.send("ann", "dust", "unknown after expiry")).status).toBe(404);
  for (let i = 0; i < 5; i++) {
    const registered = await world.call("dust", "POST", "/v1/register", { session: `race-${i}`, harness: "curl" });
    expect(registered.status).toBe(200);
    const id = `dust-race-${i}`;
    const sent = await world.send("ann", "dust", `race-${i}`, { id });
    expect([sent.status, sent.body.id]).toEqual([200, id]);
    const got = await world.poll("dust");
    expect(got.filter((m: any) => m.id === id)).toHaveLength(1);
    expect((await world.read("dust", id)).status).toBe(200);
  }
}, 80_000);

async function waitForConsumers(world: World, want: string[], absent: string[], deadline: number) {
  const nc = await connect({ servers: `127.0.0.1:${world.natsPort}`, user: "hub", pass: world.pass });
  try {
    const manager = await jetstreamManager(nc);
    while (Date.now() < deadline) {
      const names: string[] = [];
      for await (const info of manager.consumers.list("INBOX")) names.push(info.name);
      if (want.every(n => names.includes(n)) && absent.every(n => !names.includes(n))) return names;
      await Bun.sleep(200);
    }
    throw new Error("consumer cleanup did not converge within 60 s of gate readiness");
  } finally { await nc.close(); }
}
