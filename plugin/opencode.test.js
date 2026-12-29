import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import plugin from "./opencode.js";

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("plugin tags commands, serves the SDK over a unix socket and force-disposes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "synod-opencode-"));
  dirs.push(dir);
  const previous = process.env.HUB_STATE_DIR;
  const state = join(homedir(), `.synod-opencode-${process.pid}-${Date.now()}`);
  dirs.push(state);
  process.env.HUB_STATE_DIR = `~/${state.slice(homedir().length + 1)}`;
  try {
    const calls = [];
    const client = { session: {
      get: async (arg) => { calls.push(["get", arg]); return { data: { id: arg.path.id } }; },
      messages: async (arg) => { calls.push(["messages", arg]); return { data: [{ info: { role: "user" }, parts: [] }] }; },
      promptAsync: async (arg) => { calls.push(["prompt", arg]); return { data: { accepted: true } }; },
    } };
    const loaded = await plugin.server({ client });
    const output = { env: {} };
    await loaded["shell.env"]({ sessionID: "ses_abc123" }, output);
    expect(output.env.SYNOD_OPENCODE).toMatch(/^ses_abc123:\d+-[0-9a-f]{6}$/);
    const [, tag] = output.env.SYNOD_OPENCODE.split(":");
    const socket = join(state, `oc-${tag}.sock`);
    const request = (path, init = {}) => fetch(`http://opencode/${path}`, { ...init, unix: socket });
    expect((await (await request("ses_abc123")).json()).id).toBe("ses_abc123");
    expect((await (await request("ses_abc123/messages")).json())[0].info.role).toBe("user");
    const sent = await request("ses_abc123", { method: "POST", body: "exact\ntext" });
    expect(await sent.json()).toEqual({ accepted: true });
    expect(calls[2]).toEqual(["prompt", { path: { id: "ses_abc123" }, body: { parts: [{ type: "text", text: "exact\ntext" }] } }]);
    await loaded.dispose();
    await expect(request("ses_abc123", { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
    expect(await Bun.file(socket).exists()).toBe(false);

    const hanging = await plugin.server({ client: { session: { get: () => new Promise(() => {}) } } });
    const hangingOutput = { env: {} };
    await hanging["shell.env"]({ sessionID: "ses_abc123" }, hangingOutput);
    const [, hangingTag] = hangingOutput.env.SYNOD_OPENCODE.split(":");
    const hangingSocket = join(state, `oc-${hangingTag}.sock`);
    const pending = fetch("http://opencode/ses_abc123", { unix: hangingSocket, signal: AbortSignal.timeout(1000) });
    await Bun.sleep(10);
    await hanging.dispose();
    await expect(pending).rejects.toThrow();
    expect(await Bun.file(hangingSocket).exists()).toBe(false);
  } finally {
    if (previous === undefined) delete process.env.HUB_STATE_DIR;
    else process.env.HUB_STATE_DIR = previous;
  }
});

test("plugin expands HUB_STATE_DIR from the process home before tagging commands", async () => {
  const dir = mkdtempSync(join(tmpdir(), "synod-opencode-home-"));
  dirs.push(dir);
  const previousState = process.env.HUB_STATE_DIR;
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  process.env.HUB_STATE_DIR = "~/mail";
  try {
    const loaded = await plugin.server({ client: { session: { get: async () => ({ data: {} }) } } });
    const output = { env: {} };
    await loaded["shell.env"]({ sessionID: "ses_home123" }, output);
    const [, tag] = output.env.SYNOD_OPENCODE.split(":");
    const socket = join(dir, "mail", `oc-${tag}.sock`);
    expect(existsSync(socket)).toBe(true);
    await loaded.dispose();
  } finally {
    if (previousState === undefined) delete process.env.HUB_STATE_DIR;
    else process.env.HUB_STATE_DIR = previousState;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
