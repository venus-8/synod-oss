// HTTP-21, HTTP-22, HTTP-26: the built gate names its release. --version needs no nats-server, and
// the start line is written before anything can fail on NATS.
import { expect, test } from "bun:test";
import { GATE, port, World } from "./world.ts";
import { bare, parseLog } from "./gate-log.ts";

// The release the gate under test was built with; unset for a build that is not a release.
const version = process.env.SYNOD_GATE_VERSION || "dev";

// A stand-in for NATS that only counts the connections made to it.
function natsStandIn() {
  const seen = { connections: 0 };
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open(s) { seen.connections++; s.end(); }, data() {} } });
  return { seen, port: server.port, stop: () => server.stop(true) };
}

async function run(args: string[], env: Record<string, string>) {
  const p = Bun.spawn([GATE, ...args], { env, stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

test("SC-74 --version prints the version and exits with no setting, no NATS and no port", async () => {
  const printed = { code: 0, out: `synod-gate ${version}\n`, err: "" };
  expect(await run(["--version"], {})).toEqual(printed);

  const nats = natsStandIn();
  const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    const env = { HUB_TOKEN: "t", HUB_NATS_URL: `127.0.0.1:${nats.port}`, HUB_NATS_PASS: "p", HUB_PORT: String(taken.port) };
    expect(await run(["--version"], env)).toEqual(printed);
    expect(nats.seen.connections).toBe(0);
  } finally {
    taken.stop(true);
    nats.stop();
  }
});

test("SC-75 a start with accepted settings logs one version line before NATS", async () => {
  const line = `synod-gate ${version} starting`;
  const settings = { HUB_TOKEN: "t", HUB_NATS_PASS: "p" };

  // Nobody listens on the NATS port: the gate runs on and has logged the line once.
  const p = Bun.spawn([GATE], { env: { ...settings, HUB_NATS_URL: `127.0.0.1:${port()}`, HUB_PORT: String(port()) }, stdout: "ignore", stderr: "pipe", timeout: 30_000, killSignal: "SIGKILL" });
  const reader = p.stderr.getReader();
  const decoder = new TextDecoder();
  let log = "";
  const more = async () => {
    const { done, value } = await reader.read();
    if (value) log += decoder.decode(value, { stream: true });
    return !done;
  };
  try {
    const deadline = setTimeout(() => p.kill("SIGKILL"), 3_000);
    while (!log.includes("\n") && await more());
    clearTimeout(deadline);
    expect(parseLog(log).map(bare)[0]).toEqual({ level: "info", message: line });
    await Bun.sleep(500);
    expect(p.exitCode).toBe(null);
  } finally {
    p.kill("SIGTERM");
  }
  while (await more());
  expect(await p.exited).toBe(0);
  expect(parseLog(log).filter(l => l.message === line)).toHaveLength(1);

  // HTTP-1 stays one line: a gate that refuses its settings has not started.
  const missing = await run([], { HUB_NATS_URL: "127.0.0.1:1", HUB_NATS_PASS: "p" });
  expect(missing.code).toBe(2);
  expect(parseLog(missing.err).map(bare)).toEqual([{ level: "error", message: "set HUB_TOKEN" }]);
});

test("SC-93 /healthz names the release in its 200 and its 503 reply, without a token", async () => {
  const world = await World.up();
  try {
    const health = async () => {
      const reply = await fetch(`${world.url}/healthz`);
      return { status: reply.status, body: await reply.json() as Record<string, unknown> };
    };
    expect(await health()).toEqual({ status: 200, body: { ok: true, version } });
    await world.kill9(world.nats);
    // world.healthy refuses a world whose nats-server is gone, so this polls by itself.
    let down = await health();
    for (let i = 0; i < 100 && down.status !== 503; i++) { await Bun.sleep(100); down = await health(); }
    expect(down).toEqual({ status: 503, body: { error: "unavailable", message: expect.any(String), version } });
  } finally {
    await world.down();
  }
}, 40_000);
