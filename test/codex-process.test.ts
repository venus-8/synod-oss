import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { World, runHub, until } from "./client-world.ts";

const THREAD = "019b8700-0000-7000-8000-000000000001";
const running = (pid: number) => {
  const info = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="], { stdout: "pipe" }).stdout.toString().trim();
  return !!info && !info.startsWith("Z");
};
setDefaultTimeout(40_000);
let active: World | undefined;
afterEach(async () => {
  if (active) await active.down();
  active = undefined;
});

test("SC-67 Codex listener leaves after its terminal UI exits while app-server retains the lock", async () => {
  const world = await World.up();
  active = world;
  const codexHome = join(world.dir, "codex-home");
  const sessionDir = join(codexHome, "sessions", "2026", "12", "27");
  const locks = join(codexHome, "thread-writer-locks");
  const cwd = join(world.dir, "fixture-cwd");
  const stateDir = join(world.dir, "sessions");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(locks, { recursive: true });
  mkdirSync(cwd);

  const codex = join(world.dir, "codex");
  const serverScript = join(world.dir, "app-server.ts");
  const idleScript = join(world.dir, "idle-ui.ts");
  const lock = join(locks, `${THREAD}.lock`);
  const rollout = join(sessionDir, `rollout-2026-12-27T13-00-00-${THREAD}.jsonl`);
  symlinkSync(process.execPath, codex);
  writeFileSync(lock, "");
  writeFileSync(serverScript, `import { openSync } from "node:fs"; const fd = openSync(process.argv.at(-1), "r"); process.stdout.write("READY\\n"); setInterval(() => {}, 1000); void fd;`);
  writeFileSync(idleScript, `setInterval(() => {}, 1000);`);
  writeFileSync(rollout, `${JSON.stringify({ type: "session_meta", payload: { cwd, originator: "codex-tui" } })}\n`);

  const server = world.spawn([codex, serverScript, "app-server", lock], {
    cwd,
    env: { PATH: process.env.PATH!, HOME: world.dir },
    stdout: "pipe",
    stderr: "ignore",
  });
  const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
  const serverReady = Promise.race([
    (async () => {
      const decoder = new TextDecoder();
      let output = "";
      while (!output.includes("READY")) {
        const { value, done } = await reader.read();
        if (done) return false;
        output += decoder.decode(value, { stream: true });
      }
      return true;
    })(),
    Bun.sleep(10_000).then(() => false),
  ]);
  expect(await serverReady).toBe(true);

  const ui = world.spawn([codex, idleScript, "resume", THREAD], {
    cwd,
    env: { PATH: process.env.PATH!, HOME: world.dir },
    terminal: { cols: 80, rows: 24, data() {} },
  } as any);
  const proxy = world.recordingProxy();
  try {
    const joinResult = await runHub(world, null, ["join"], undefined, {
      HUB_URL: proxy.url,
      HUB_STATE_DIR: stateDir,
      CODEX_HOME: codexHome,
      CODEX_THREAD_ID: THREAD,
      HUB_ADAPTER: "",
    });
    expect(joinResult.code).toBe(0);
    await until("listener reaches first poll", () => proxy.requests.some((request) => request.startsWith("GET /v1/messages")));
    const states = existsSync(stateDir) ? readdirSync(stateDir) : [];
    const stateFile = states.map((name) => join(stateDir, name)).find((path) => {
      try { return JSON.parse(readFileSync(path, "utf8")).session === THREAD; } catch { return false; }
    });
    expect(stateFile).toBeDefined();
    const state = JSON.parse(readFileSync(stateFile!, "utf8"));

    ui.kill("SIGTERM");
    await ui.exited;
    await until("listener deletes its register after UI exit", () => proxy.requests.some((request) => request.startsWith("DELETE /v1/register")));
    await until("listener removes state and exits", () => !existsSync(stateFile!) && !running(state.pid));
    expect(server.exitCode).toBeNull();
    expect((await world.call("lead", "GET", "/v1/roles")).body.roles.some((role: any) => role.role === state.role && role.held)).toBe(false);
  } finally {
    proxy.stop();
    if (ui.exitCode === null) { ui.kill("SIGKILL"); await ui.exited; }
    if (server.exitCode === null) { server.kill("SIGKILL"); await server.exited; }
  }
});
