// Black-box checks of `hub install` and `hub uninstall`. Every run gets its own HOME and every variable
// that could point the program at a real config, so nothing outside the temporary folder is touched.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const HUB = process.env.SYNOD_HUB_BIN ?? "";
if (!HUB.startsWith("/")) throw new Error("SYNOD_HUB_BIN must be an absolute path to the built hub");
setDefaultTimeout(60_000);

const TOKEN = "install-test-token-0123456789";
const PLUGIN_SOURCE = readFileSync(`${import.meta.dir}/../plugin/opencode.js`, "utf8");
const SHIPPED = JSON.parse(readFileSync(`${import.meta.dir}/../client/claude.settings.json`, "utf8")).hooks;

let home = "";
let gate: ReturnType<typeof Bun.serve>;
let url = "";
const asked: { path: string; authorization: string | null }[] = [];

beforeEach(() => {
  home = mkdtempSync(`${tmpdir()}/hub-install-`);
  mkdirSync(`${home}/bin`);
  asked.length = 0;
  gate = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    asked.push({ path, authorization: request.headers.get("authorization") });
    if (path === "/v1/messages") { await Bun.sleep(1000); return Response.json({ messages: [] }); }
    return Response.json({ roles: [] });
  } });
  url = `http://127.0.0.1:${gate.port}`;
});
afterEach(() => {
  // Listeners a test started: their records name them.
  const sessions = `${home}/.synod/sessions`;
  if (existsSync(sessions)) for (const file of readdirSync(sessions).filter(name => name.endsWith(".json"))) {
    try {
      const { pid, holder } = JSON.parse(readFileSync(`${sessions}/${file}`, "utf8"));
      if (Bun.spawnSync(["ps", "-p", String(pid), "-o", "command="]).stdout.toString().includes(holder)) process.kill(pid, "SIGKILL");
    } catch {}
  }
  gate.stop(true);
  rmSync(home, { recursive: true, force: true });
});

const at = (path: string) => `${home}/${path}`;
const APP = ".synod/app", SETTINGS = ".claude/settings.json", OPENCODE = ".config/opencode";
const read = (path: string) => readFileSync(at(path), "utf8");
const json = (path: string) => JSON.parse(read(path));
const mode = (path: string) => statSync(at(path)).mode & 0o777;
const put = (path: string, text: string, bits = 0o644) => {
  mkdirSync(at(path).replace(/\/[^/]*$/, ""), { recursive: true });
  writeFileSync(at(path), text);
  chmodSync(at(path), bits);
};
const harnesses = () => { mkdirSync(at(".claude"), { recursive: true }); mkdirSync(at(OPENCODE), { recursive: true }); };

async function hub(args: string[], input: string | null = null, extra: Record<string, string> = {}, program = HUB) {
  const env = {
    HOME: home, PATH: at("bin"), XDG_CONFIG_HOME: at(".config"), CLAUDE_CONFIG_DIR: at(".claude"), CODEX_HOME: at(".codex"),
    HUB_ROOT: at(APP), HUB_STATE_DIR: at(".synod/sessions"), HUB_TOKEN_FILE: at(".synod/token"), ...extra,
  };
  const child = Bun.spawn([program, ...args], { cwd: home, env, stdin: input === null ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect(out + err).not.toContain(TOKEN);
  return { out: out.trimEnd(), err: err.trimEnd(), code };
}
const install = (input: string | null = `${TOKEN}\n`, extra: Record<string, string> = {}) => hub(["install", "--url", url], input, extra);

test("CLI-29 CLI-30 one command installs into empty harness folders and a second run changes nothing", async () => {
  harnesses();
  const first = await install();
  expect([first.code, first.err]).toEqual([0, ""]);
  expect(first.out.split("\n").map(line => line.split(": ").slice(0, 2).join(": "))).toEqual(
    ["program: done", "url: done", "token: done", "Claude Code: done", "Codex: skipped", "opencode: done", "gate: done"]);
  expect(asked).toEqual([{ path: "/v1/roles", authorization: `Bearer ${TOKEN}` }]);
  expect(Buffer.compare(readFileSync(at(`${APP}/hub`)), readFileSync(HUB))).toBe(0);
  expect([mode(`${APP}/hub`), mode(".synod"), mode(".synod/token"), mode(".synod/url")]).toEqual([0o755, 0o700, 0o600, 0o600]);
  expect([read(".synod/token"), read(".synod/url")]).toEqual([`${TOKEN}\n`, `${url}\n`]);
  expect(json(SETTINGS)).toEqual({ hooks: SHIPPED });
  expect(read(`${APP}/opencode.js`)).toBe(PLUGIN_SOURCE);
  expect(json(`${OPENCODE}/opencode.json`).plugin).toEqual([`file://${at(APP)}/opencode.js`]);

  const files = [SETTINGS, `${OPENCODE}/opencode.json`, `${APP}/opencode.js`, ".synod/token", ".synod/url"];
  const before = files.map(read);
  const inodes = files.map(path => statSync(at(path)).ino);
  const second = await hub(["install"]);
  expect(second.code).toBe(0);
  for (const name of ["program", "url", "token", "Claude Code", "opencode"]) expect(second.out).toContain(`${name}: already there`);
  expect(files.map(read)).toEqual(before);
  expect(files.map(path => statSync(at(path)).ino)).toEqual(inodes);

  const own = await hub(["install"], null, {}, at(`${APP}/hub`));
  expect(own.out).toContain("program: already there");
  expect(own.code).toBe(0);
});

const guard = 'PATH="$PATH:$HOME/.bun/bin"; export PATH; a="$HOME/src/synod/adapters/claude.ts"; [ -f "$a" ] || exit 0; exec bun "$a"';
const adapter = (verb: string) => ({ type: "command", command: "/bin/sh", args: ["-c", `[ "$CLAUDE_CODE_ENTRYPOINT" = cli ] || exit 0; exec bun "\${HUB_ROOT:-$HOME/.synod/app}/adapters/claude.ts" ${verb}`], timeout: 10 });
const mine = { type: "command", command: "echo mine # <keep> & é", timeout: 3 };

test("CLD-22 other hooks and keys stay in order, older synod hooks are replaced, the mode stays", async () => {
  const settings = {
    model: "opus",
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [mine] }],
      SessionStart: [
        { hooks: [{ type: "command", command: `${guard} start`, timeout: 10 }, adapter("start")] },
        { matcher: "startup", hooks: [mine, adapter("hook")] },
      ],
      UserPromptSubmit: [{ hooks: [{ type: "command", command: `${guard} hook` }] }],
      Stop: [{ hooks: [adapter("hook"), mine] }],
      SessionEnd: [{ hooks: [adapter("hook")] }],
    },
    env: { A: "1" },
  };
  put(SETTINGS, `${JSON.stringify(settings, null, 4)}\n`, 0o640);
  const done = await install();
  expect(done.out).toContain("Claude Code: done: older hooks replaced");
  const after = json(SETTINGS);
  expect(Object.keys(after)).toEqual(["model", "hooks", "env"]);
  expect(after.env).toEqual({ A: "1" });
  expect(Object.keys(after.hooks)).toEqual(["PreToolUse", "SessionStart", "UserPromptSubmit", "Stop"]);
  expect(after.hooks.PreToolUse).toEqual(settings.hooks.PreToolUse);
  expect(after.hooks.SessionStart).toEqual([{ matcher: "startup", hooks: [mine] }, ...SHIPPED.SessionStart]);
  expect(after.hooks.UserPromptSubmit).toEqual(SHIPPED.UserPromptSubmit);
  expect(after.hooks.Stop).toEqual([{ hooks: [mine] }, ...SHIPPED.Stop]);
  expect(read(SETTINGS)).not.toContain("adapters/claude.ts");
  expect(read(SETTINGS)).toContain('"command": "echo mine # <keep> & é"');
  expect(read(SETTINGS).startsWith('{\n    "model": "opus",\n')).toBe(true);
  expect(mode(SETTINGS)).toBe(0o640);
  const bytes = read(SETTINGS);
  expect((await install()).out).toContain("Claude Code: already there");
  expect(read(SETTINGS)).toBe(bytes);
});

test("OPC-11 opencode keeps comments and other plugins and replaces the older synod entry", async () => {
  harnesses();
  const head = '{\n  // mine, "plugin": ["not this"]\n  "model": "a/b", /* stays */\n  "plugin": [\n    "other-plugin", // first\n';
  put(`${OPENCODE}/opencode.jsonc`, `${head}    "file:///old/.synod/app/opencode.js",\n  ],\n}\n`);
  put(`${OPENCODE}/opencode.json`, '{ "theme": "x", "plugin": ["file:///repo/synod/plugin/opencode.js"] }\n');
  const done = await install();
  expect([done.code, done.err]).toEqual([0, ""]);
  const jsonc = read(`${OPENCODE}/opencode.jsonc`);
  expect(jsonc.startsWith(head)).toBe(true);
  expect(jsonc).toContain(`"file://${at(APP)}/opencode.js"`);
  expect(jsonc).not.toContain("/old/");
  expect(json(`${OPENCODE}/opencode.json`)).toEqual({ theme: "x" });
  expect((await install()).out).toContain("opencode: already there");
  expect(read(`${OPENCODE}/opencode.jsonc`)).toBe(jsonc);
});

test("CLI-29 without a token nothing is written and the command to run is named", async () => {
  harnesses();
  const refused = await install("");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("hub install --url <gate url> <");
  expect([existsSync(at(".synod")), existsSync(at(SETTINGS))]).toEqual([false, false]);
  const argument = await hub(["install", TOKEN]);
  expect([argument.code, argument.err.includes("usage: hub install")]).toEqual([1, true]);
});

test("CLI-31 a file that does not parse is left alone and reported, the rest is installed", async () => {
  harnesses();
  put(SETTINGS, '{ "hooks": {, }\n');
  put(`${OPENCODE}/opencode.json`, "{ nope\n");
  const done = await install();
  expect(done.code).toBe(1);
  expect(done.out).toContain("Claude Code: failed: ");
  expect(done.out).toContain("opencode: failed: ");
  expect(done.out).toContain("gate: done");
  expect([read(SETTINGS), read(`${OPENCODE}/opencode.json`)]).toEqual(['{ "hooks": {, }\n', "{ nope\n"]);
  expect(existsSync(at(`${APP}/hub`))).toBe(true);
});

test("CLI-31 a symbolic link is not written through and the output says what to add", async () => {
  harnesses();
  put("dotfiles/settings.json", '{"model":"opus"}\n');
  put("dotfiles/opencode.json", '{"plugin":["other"]}\n');
  symlinkSync(at("dotfiles/settings.json"), at(SETTINGS));
  symlinkSync(at("dotfiles/opencode.json"), at(`${OPENCODE}/opencode.json`));
  const done = await install();
  expect([done.code, done.err]).toEqual([0, ""]);
  expect(done.out).toContain("Claude Code: skipped: ");
  expect(done.out).toContain("claude-start");
  expect(done.out).toContain("opencode: skipped: ");
  expect(done.out).toContain(`"file://${at(APP)}/opencode.js"`);
  expect(lstatSync(at(SETTINGS)).isSymbolicLink()).toBe(true);
  expect(lstatSync(at(`${OPENCODE}/opencode.json`)).isSymbolicLink()).toBe(true);
  expect([read("dotfiles/settings.json"), read("dotfiles/opencode.json")]).toEqual(['{"model":"opus"}\n', '{"plugin":["other"]}\n']);
});

test("CLI-29 absent harnesses are skipped, and a gate that is down fails only its own step", async () => {
  url = "http://127.0.0.1:1";
  const done = await install();
  expect(done.code).toBe(1);
  for (const name of ["Claude Code", "Codex", "opencode"]) expect(done.out).toContain(`${name}: skipped: not found`);
  expect(done.out).toContain("gate: failed: unreachable");
  expect([existsSync(at(`${APP}/hub`)), existsSync(at(".synod/token")), existsSync(at(".claude")), existsSync(at(".config"))]).toEqual([true, true, false, false]);
});

test("CLI-29 uninstall removes what install added and keeps the token, the address and the records", async () => {
  harnesses();
  const own = { model: "opus", hooks: { Stop: [{ hooks: [mine] }] } };
  put(SETTINGS, `${JSON.stringify(own, null, 2)}\n`);
  put(`${OPENCODE}/opencode.json`, '{ "plugin": ["other"] }\n');
  await install();
  put(".synod/sessions/record.json", "{}");
  const gone = await hub(["uninstall"], null, {}, at(`${APP}/hub`));
  expect([gone.code, gone.err]).toEqual([0, ""]);
  expect(gone.out).toContain("kept: ");
  expect(read(SETTINGS)).toBe(`${JSON.stringify(own, null, 2)}\n`);
  expect(read(`${OPENCODE}/opencode.json`)).toBe('{ "plugin": ["other"] }\n');
  expect([existsSync(at(`${APP}/hub`)), existsSync(at(`${APP}/opencode.js`))]).toEqual([false, false]);
  expect([existsSync(at(".synod/token")), existsSync(at(".synod/url")), existsSync(at(".synod/sessions/record.json"))]).toEqual([true, true, true]);
  const again = await hub(["uninstall"]);
  expect(again.code).toBe(0);
  expect(again.out).toContain("program: skipped");
});

test("CLI-32 the version is printed without settings or a gate", async () => {
  const version = await hub(["--version"]);
  expect([version.code, version.out]).toEqual([0, "hub dev"]);
  expect(asked).toEqual([]);
});

const CODEX_HOOK = '/bin/sh -c \'exec "${HUB_ROOT:-$HOME/.synod/app}/hub" codex-start\'';
const CODEX_GROUP = { hooks: [{ type: "command", command: CODEX_HOOK, timeout: 10 }] };
const BLOCK = `\n[[hooks.SessionStart]]\n\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(CODEX_HOOK)}\ntimeout = 10\n`;

test("CDX-11 the Codex hook is appended last in hooks.json and config.toml stays", async () => {
  const other = { hooks: [{ type: "command", command: "echo other", timeout: 3 }] };
  put(".codex/hooks.json", `${JSON.stringify({ hooks: { SessionStart: [other], Stop: [other] } }, null, 2)}\n`);
  put(".codex/config.toml", 'model = "x"\n');
  const done = await install();
  expect([done.code, done.err]).toEqual([0, ""]);
  expect(done.out).toContain("Codex: done: ");
  expect(done.out).toContain("at the next start of codex approve the synod hook once; a session is in the mail from its first message on");
  expect(json(".codex/hooks.json")).toEqual({ hooks: { SessionStart: [other, CODEX_GROUP], Stop: [other] } });
  expect(read(".codex/config.toml")).toBe('model = "x"\n');
  const bytes = read(".codex/hooks.json");
  expect((await install()).out).toContain("Codex: already there");
  expect(read(".codex/hooks.json")).toBe(bytes);
  expect((await hub(["uninstall"])).out).toContain("Codex: done");
  expect(json(".codex/hooks.json")).toEqual({ hooks: { SessionStart: [other], Stop: [other] } });
});

test("CDX-11 a hooks.json this install made is gone after uninstall", async () => {
  mkdirSync(at(".codex"));
  await install();
  expect(json(".codex/hooks.json")).toEqual({ hooks: { SessionStart: [CODEX_GROUP] } });
  expect(existsSync(at(".codex/config.toml"))).toBe(false);
  expect((await hub(["uninstall"])).code).toBe(0);
  expect(existsSync(at(".codex/hooks.json"))).toBe(false);
});

test("CDX-11 with hooks.json a symbolic link the group goes to the end of config.toml", async () => {
  const toml = '# mine\nmodel = "x"\n\n[[hooks.Stop]]\n\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo"\n';
  put("dotfiles/hooks.json", '{"hooks":{}}\n');
  put(".codex/config.toml", toml, 0o640);
  symlinkSync(at("dotfiles/hooks.json"), at(".codex/hooks.json"));
  const done = await install();
  expect([done.code, done.err]).toEqual([0, ""]);
  expect(read(".codex/config.toml")).toBe(toml + BLOCK);
  expect(mode(".codex/config.toml")).toBe(0o640);
  expect(Bun.TOML.parse(read(".codex/config.toml"))).toMatchObject({ hooks: { SessionStart: [CODEX_GROUP] } });
  expect(read("dotfiles/hooks.json")).toBe('{"hooks":{}}\n');
  expect((await install()).out).toContain("Codex: already there");
  expect(read(".codex/config.toml")).toBe(toml + BLOCK);
  await hub(["uninstall"]);
  expect(read(".codex/config.toml")).toBe(toml);
});

test("CDX-11 with both files symbolic links the step fails and prints what to add", async () => {
  put("dotfiles/hooks.json", "{}\n");
  put("dotfiles/config.toml", 'model = "x"\n');
  mkdirSync(at(".codex"));
  symlinkSync(at("dotfiles/hooks.json"), at(".codex/hooks.json"));
  symlinkSync(at("dotfiles/config.toml"), at(".codex/config.toml"));
  const done = await install();
  expect(done.code).toBe(1);
  expect(done.out).toContain("Codex: failed: ");
  expect(done.out).toContain(BLOCK.trim());
  expect([read("dotfiles/hooks.json"), read("dotfiles/config.toml")]).toEqual(["{}\n", 'model = "x"\n']);
});

const THREAD = "019b8700-0000-7000-8000-00000000cafe";
const rollout = (originator: string, source: string) => {
  const meta = { type: "session_meta", payload: { originator, thread_source: source, cwd: "/elsewhere", base_instructions: "x".repeat(40_000) } };
  put("rollout.jsonl", `${JSON.stringify(meta)}\n{"type":"other"}\n`);
};
const payload = (extra: object = {}) => JSON.stringify({ session_id: THREAD, transcript_path: at("rollout.jsonl"), cwd: "/work/myproj", hook_event_name: "SessionStart", model: "m", permission_mode: "default", source: "startup", ...extra });
const records = () => existsSync(at(".synod/sessions")) ? readdirSync(at(".synod/sessions")).filter(name => name.endsWith(".json")) : [];
// The command Codex is given, run as a shell runs it, with the daemon's folder and no thread variable.
async function hook(input: string) {
  const env = { HOME: home, PATH: at("bin"), CODEX_HOME: at(".codex"), HUB_URL: url, HUB_STATE_DIR: at(".synod/sessions"), HUB_TOKEN_FILE: at(".synod/token") };
  const started = Date.now();
  const child = Bun.spawn(["/bin/sh", "-c", CODEX_HOOK], { cwd: home, env, stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code, ms: Date.now() - started };
}

test("CDX-9 CDX-10 an interactive Codex session joins at its first turn, named by the folder of the input", async () => {
  mkdirSync(at(".codex"));
  await install();
  rollout("codex-tui", "user");
  const first = await hook(payload());
  expect([first.code, first.err]).toEqual([0, ""]);
  const name = first.out.match(/your name is (\S+?)\. /)?.[1] ?? "";
  expect(name).toMatch(/^codex-.*-myproj-cafe$/);
  expect(first.out).toContain(`'${at(APP)}/hub' send <name>`);
  expect(records().length).toBe(1);
  const record = json(`.synod/sessions/${records()[0]}`);
  expect([record.harness, record.session, record.role, record.folder]).toEqual(["codex", THREAD, name, "myproj"]);
  const resumed = await hook(payload({ source: "resume" }));
  expect([resumed.code, resumed.out.includes(`your name is ${name}.`), records().length]).toEqual([0, true, 1]);
});

test("CDX-9 exec, a subagent, a broken input and no token do not join and do not fail", async () => {
  mkdirSync(at(".codex"));
  await install();
  for (const [originator, source] of [["codex_exec", "user"], ["codex-tui", "subagent"]] as const) {
    rollout(originator, source);
    const quiet = await hook(payload());
    expect([quiet.code, quiet.out, quiet.err]).toEqual([0, "", ""]);
  }
  rollout("codex-tui", "user");
  for (const input of ["not json", payload({ session_id: "abc" }), payload({ transcript_path: at("none") })]) {
    const quiet = await hook(input);
    expect([quiet.code, quiet.out, quiet.err]).toEqual([0, "", ""]);
  }
  rmSync(at(".synod/token"));
  const bare = await hook(payload());
  expect([bare.code, bare.out, records().length]).toEqual([0, "", 0]);
});

test("CDX-9 a gate that does not answer delays the start by a few seconds at most", async () => {
  mkdirSync(at(".codex"));
  await install();
  rollout("codex-tui", "user");
  gate.stop(true);
  url = "http://127.0.0.1:1";
  const start = await hook(payload());
  expect([start.code, start.err]).toEqual([0, ""]);
  expect(start.out).toContain("the hub does not answer yet");
  expect(start.ms).toBeLessThan(8_000);
});

// An agent runs commands with a standard input that stays open and silent.
async function held(write: (sink: { write(text: string): unknown; flush(): unknown; end(): unknown }) => Promise<void>, deadlineMs: number) {
  const env = {
    HOME: home, PATH: at("bin"), XDG_CONFIG_HOME: at(".config"), CLAUDE_CONFIG_DIR: at(".claude"), CODEX_HOME: at(".codex"),
    HUB_ROOT: at(APP), HUB_STATE_DIR: at(".synod/sessions"), HUB_TOKEN_FILE: at(".synod/token"),
  };
  const started = Date.now();
  const child = Bun.spawn([HUB, "install", "--url", url], { cwd: home, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), deadlineMs);
  const writing = write(child.stdin);
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  clearTimeout(timer);
  const ms = Date.now() - started;
  await writing;
  expect(out + err).not.toContain(TOKEN);
  return { out: out.trimEnd(), err: err.trimEnd(), code, ms };
}
const silent = async () => {};

test("CLI-34 an open silent standard input is no token: without a saved one install refuses", async () => {
  const refused = await held(silent, 15_000);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("nothing came on standard input within 3 s");
  expect(refused.err).toContain("hub install --url <gate url> <");
  expect(refused.ms).toBeLessThan(8_000);
  expect(existsSync(at(".synod"))).toBe(false);
});

test("CLI-34 an open silent standard input is no token: the saved one is used", async () => {
  put(".synod/token", `${TOKEN}\n`, 0o600);
  const done = await held(silent, 15_000);
  expect([done.code, done.err]).toEqual([0, ""]);
  expect(done.out).toContain("token: already there: ");
  expect(done.out).toContain("nothing came on standard input within 3 s, so the saved one is used");
  expect(done.ms).toBeLessThan(8_000);
  expect(read(".synod/token")).toBe(`${TOKEN}\n`);
});

test("CLI-34 a token that starts in time is read to its end", async () => {
  const done = await held(async sink => {
    await Bun.sleep(500); sink.write(TOKEN.slice(0, 5)); sink.flush();
    await Bun.sleep(4_000); sink.write(`${TOKEN.slice(5)}\n`); sink.end();
  }, 20_000);
  expect([done.code, done.err]).toEqual([0, ""]);
  expect(read(".synod/token")).toBe(`${TOKEN}\n`);
});

test("CLI-34 a token that does not end within 30 s is refused, never half taken", async () => {
  put(".synod/token", "older-token\n", 0o600);
  const refused = await held(async sink => { sink.write(TOKEN.slice(0, 5)); sink.flush(); }, 45_000);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("did not end within 30 s");
  expect(refused.ms).toBeGreaterThan(29_000);
  expect(refused.ms).toBeLessThan(40_000);
  expect([read(".synod/token"), existsSync(at(`${APP}/hub`))]).toEqual(["older-token\n", false]);
});
