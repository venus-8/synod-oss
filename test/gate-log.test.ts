// HTTP-23 to HTTP-25: what the built gate writes to its log.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { World } from "./world.ts";
import { bare, parseLog } from "./gate-log.ts";

setDefaultTimeout(110_000);
let world: World;
afterEach(() => world?.down());

const version = process.env.SYNOD_GATE_VERSION || "dev";
const lines = () => parseLog(readFileSync(world.gateLog!, "utf8"));
const up = async (...names: string[]) =>
  world = await World.upPrepared(async w => { w.gateLog = `${w.dir}/gate.log`; }, ...names);
async function until(message: string, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const found = lines().find(line => line.message === message);
    if (found) return found;
    await Bun.sleep(50);
  }
  throw new Error(`the log never said ${message}`);
}

test("SC-90 every log line is JSON and names joins, mail and refusals without any secret", async () => {
  await up("ann", "bob");
  expect(lines()[0]!.message).toBe(`synod-gate ${version} starting`);
  await until("NATS connected", 5_000);
  const before = lines().length;
  const register = (session: string) => world.call("bob", "POST", "/v1/register", { session, harness: "curl" });
  await register("holder-one");
  await register("holder-one");
  await register("holder-two");
  const text = "text-that-must-stay-private";
  const id = (await world.send("ann", "bob", text)).body.id as string;
  await world.poll("bob");
  await world.poll("bob");
  await world.read("bob", id);
  await world.read("bob", id);
  const wrong = await fetch(`${world.url}/v1/roles`, { headers: { authorization: "Bearer wrong-token-value" } });
  expect(wrong.status).toBe(401);
  expect((await world.send("ann", "nobody-here", "body-that-must-stay-private")).status).toBe(404);
  await world.call("bob", "DELETE", "/v1/register", { session: "holder-two" });
  await world.call("bob", "DELETE", "/v1/register", { session: "holder-two" });

  expect(lines().slice(before).map(bare)).toEqual([
    { level: "info", message: "join", name: "bob" },
    { level: "info", message: "replaced", name: "bob" },
    { level: "info", message: "message accepted", id, from: "ann", to: "bob" },
    { level: "info", message: "message delivered", id, from: "ann", to: "bob" },
    { level: "info", message: "message read", id, from: "ann", to: "bob" },
    { level: "warn", message: "refused", status: 401, error: "unauthorized", call: "GET /v1/roles" },
    { level: "warn", message: "refused", status: 404, error: "unknown_role", call: "POST /v1/messages", name: "ann" },
    { level: "info", message: "leave", name: "bob" },
  ]);
  const whole = readFileSync(world.gateLog!, "utf8");
  for (const secret of [world.token, world.pass, text, "body-that-must-stay-private", "wrong-token-value", "holder-one"]) {
    expect(whole).not.toContain(secret);
  }
});

test("SC-91 an idle long poll writes nothing and the alive line comes once a minute", async () => {
  await up("bob");
  const started = Date.parse(lines()[0]!.time);
  await world.call("bob", "POST", "/v1/register", { session: "s1", harness: "curl" });
  await until("NATS connected", 5_000);
  const before = lines().length;
  await world.poll("bob", 3);
  for (let i = 0; i < 5; i++) await world.poll("bob", 0.1);
  expect(lines().length).toBe(before);
  const alive = await until("alive", 70_000);
  expect(bare(alive)).toEqual({ level: "info", message: "alive" });
  expect(Date.parse(alive.time) - started).toBeGreaterThanOrEqual(59_000);
  expect(lines().filter(line => line.message === "alive")).toHaveLength(1);
});

test("SC-92 the log says when NATS is lost and when it is back", async () => {
  await up("ann");
  await until("NATS connected", 5_000);
  await world.kill9(world.nats);
  expect((await until("NATS connection lost", 10_000)).level).toBe("warn");
  world.startNats();
  await world.natsReady();
  expect((await until("NATS connection back", 20_000)).level).toBe("info");
  expect(lines().filter(line => line.message.startsWith("NATS connection"))).toHaveLength(2);
});

test("SC-98 a refusal names its call, the caller and the message, and nothing the caller sent amiss", async () => {
  await up("ann", "bob");
  await until("NATS connected", 5_000);
  for (const session of ["holder-one", "holder-two"]) await world.call("bob", "POST", "/v1/register", { session, harness: "curl" });
  await world.send("ann", "bob", "hello", { id: "taken-1" });
  const before = lines().length;
  const as = (token: string, name: string, path: string) =>
    fetch(`${world.url}${path}`, { headers: { authorization: `Bearer ${token}`, "x-synod-name": name } }).then(r => r.status);
  await world.call("bob", "GET", "/v1/messages?session=holder-one&wait=0");
  await world.call("bob", "POST", "/v1/messages/taken-1/read?session=holder-one");
  await world.call("bob", "GET", "/v1/messages/missing-id");
  await world.send("bob", "ann", "text-of-bob", { id: "taken-1" });
  await world.call("ann", "POST", "/v1/messages", { reply_to: "taken-1", text: "text-of-ann" });
  await world.call("bob", "GET", "/v1/path-marker?q=query-marker");
  await world.call("bob", "GET", "/v1/messages/bad!id");
  expect(await as("wrong-token-value", "Bad header-marker", "/v1/messages")).toBe(401);
  expect(await as(world.token, "Bad header-marker", "/v1/messages")).toBe(400);
  expect(await as("wrong-token-value", "bob", "/v1/messages/taken-1")).toBe(401);

  const refused = (status: number, error: string, call: string, more: object = {}) =>
    ({ level: "warn", message: "refused", status, error, call, ...more });
  expect(lines().slice(before).map(bare)).toEqual([
    refused(409, "replaced", "GET /v1/messages", { name: "bob" }),
    refused(409, "replaced", "POST /v1/messages/{id}/read", { name: "bob", id: "taken-1" }),
    refused(404, "not_found", "GET /v1/messages/{id}", { name: "bob", id: "missing-id" }),
    refused(409, "id_taken", "POST /v1/messages", { name: "bob", id: "taken-1" }),
    refused(403, "forbidden", "POST /v1/messages", { name: "ann", id: "taken-1" }),
    refused(404, "not_found", "GET unknown", { name: "bob" }),
    refused(404, "not_found", "GET /v1/messages/{id}", { name: "bob" }),
    refused(401, "unauthorized", "GET /v1/messages"),
    refused(400, "bad_request", "GET /v1/messages"),
    refused(401, "unauthorized", "GET /v1/messages/{id}", { name: "bob", id: "taken-1" }),
  ]);
  const whole = readFileSync(world.gateLog!, "utf8");
  for (const secret of [world.token, "wrong-token-value", "header-marker", "path-marker", "query-marker", "holder-one", "text-of-bob", "text-of-ann"]) {
    expect(whole).not.toContain(secret);
  }
});
