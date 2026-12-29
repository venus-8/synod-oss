import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
// @ts-expect-error the plugin is plain JavaScript, with no types
import plugin from "../plugin/opencode.js";
import { World, runHub, until } from "./client-world.ts";

setDefaultTimeout(40_000);
let active: World | undefined;
afterEach(async () => {
  if (active) await active.down();
  active = undefined;
});

test("SC-63 opencode plugin and hub agree on session identity, entered text, and disposal", async () => {
  const world = await World.up("lead");
  active = world;
  const stateDir = join(world.dir, "sessions");
  mkdirSync(stateDir, { recursive: true });
  const oldState = process.env.HUB_STATE_DIR;
  process.env.HUB_STATE_DIR = stateDir;
  const sessions = new Map<string, { messages: Array<{ info: { role: string }; parts: Array<{ type: string; text?: string }> }> }>();
  const client = { session: {
    get: async ({ path }: any) => sessions.has(path.id) ? { data: { id: path.id } } : { error: true, response: { status: 404 } },
    messages: async ({ path }: any) => sessions.has(path.id) ? { data: sessions.get(path.id)!.messages } : { error: true, response: { status: 404 } },
    promptAsync: async ({ path, body }: any) => {
      const session = sessions.get(path.id);
      if (!session) throw Object.assign(new Error("unknown session"), { status: 404 });
      session.messages.push({ info: { role: "user" }, parts: body.parts });
      return { data: { accepted: true } };
    },
  } };
  const loaded = await plugin.server({ client });
  const env = { env: {} as Record<string, string> };
  await loaded["shell.env"]({ sessionID: "ses_known123" }, env);
  const identity = env.env.SYNOD_OPENCODE!;
  const [, tag] = identity.split(":");
  sessions.set("ses_known123", { messages: [] });
  const proxy = world.recordingProxy();
  try {
    const joinResult = await runHub(world, null, ["join", "known"], undefined, {
      HUB_URL: proxy.url,
      HUB_STATE_DIR: stateDir,
      SYNOD_OPENCODE: identity,
      HUB_ADAPTER: "",
    });
    expect(joinResult.code).toBe(0);
    const joinedRole = joinResult.out.match(/joined as ([a-z0-9-]+):/)?.[1];
    expect(joinedRole).toBeDefined();
    const accepted = await world.send("lead", joinedRole!, "SC-63 exact text");
    expect(accepted.status).toBeGreaterThanOrEqual(200);
    expect(accepted.status).toBeLessThan(300);
    await until("opencode user turn is recorded and acknowledged", async () => await world.state("lead", accepted.body.id) === "read");
    const recorded = sessions.get("ses_known123")!.messages;
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.info.role).toBe("user");
    expect(recorded[0]!.parts).toEqual([{ type: "text", text: expect.stringContaining(`[agent-hub] message ${accepted.body.id} from lead`) }]);

    const unknownIdentity = `ses_unknown123:${tag}`;
    const unknownJoin = await runHub(world, null, ["join", "unknown"], undefined, {
      HUB_URL: proxy.url,
      HUB_STATE_DIR: stateDir,
      SYNOD_OPENCODE: unknownIdentity,
      HUB_ADAPTER: "",
    });
    expect(unknownJoin.code).toBe(0);
    const unknownRole = unknownJoin.out.match(/joined as ([a-z0-9-]+):/)?.[1];
    expect(unknownRole).toBeDefined();
    await until("unknown plugin session closes its listener", () => proxy.requests.some((request) => request.startsWith("DELETE /v1/register")));
    await until("unknown plugin session state is removed", () => !readdirSync(stateDir).some((name) => {
      try { return JSON.parse(readFileSync(join(stateDir, name), "utf8")).session === unknownIdentity; } catch { return false; }
    }));

    await loaded.dispose();
    const afterDisposeIdentity = `ses_after123:${tag}`;
    const afterDispose = await runHub(world, null, ["join", "after-dispose"], undefined, {
      HUB_URL: proxy.url,
      HUB_STATE_DIR: stateDir,
      SYNOD_OPENCODE: afterDisposeIdentity,
      HUB_ADAPTER: "",
    });
    expect(afterDispose.code).toBe(0);
    await until("disposed plugin socket is closed to the listener", () => !readdirSync(stateDir).some((name) => {
      try { return JSON.parse(readFileSync(join(stateDir, name), "utf8")).session === afterDisposeIdentity; } catch { return false; }
    }));
    await until("existing listener leaves after plugin disposal", () => !readdirSync(stateDir).some((name) => {
      try { return JSON.parse(readFileSync(join(stateDir, name), "utf8")).session === identity; } catch { return false; }
    }));
    expect(existsSync(join(stateDir, `oc-${tag}.sock`))).toBe(false);
  } finally {
    proxy.stop();
    if (existsSync(join(stateDir, `oc-${tag}.sock`))) await loaded.dispose();
    if (oldState === undefined) delete process.env.HUB_STATE_DIR;
    else process.env.HUB_STATE_DIR = oldState;
  }
});

test("OPC-8 a refused opencode delivery is logged with its HTTP status", async () => {
  const world = await World.up("lead");
  active = world;
  const stateDir = join(world.dir, "sessions");
  mkdirSync(stateDir, { recursive: true });
  const tag = "4242-0a1b2c";
  const identity = `ses_refuses1:${tag}`;
  const posts: string[] = [];
  const socket = join(stateDir, `oc-${tag}.sock`);
  const fake = Bun.serve({ unix: socket, async fetch(request) {
    if (request.method === "POST") {
      posts.push(await request.text());
      return new Response(null, { status: 503 });
    }
    return Response.json(new URL(request.url).pathname.endsWith("/messages") ? [] : { id: "ses_refuses1" });
  } });
  const env = { HUB_STATE_DIR: stateDir, SYNOD_OPENCODE: identity, HUB_ADAPTER: "" };
  const logged = () => readdirSync(stateDir).filter((name) => name.endsWith(".log"))
    .map((name) => readFileSync(join(stateDir, name), "utf8")).join("");
  const held = () => readdirSync(stateDir).some((name) => name.endsWith(".json"));
  try {
    const joined = await runHub(world, null, ["join", "refuses"], undefined, env);
    expect(joined.code).toBe(0);
    const role = joined.out.match(/joined as ([a-z0-9-]+):/)![1]!;
    const sent = await world.send("lead", role, "refused text");
    await until("the refused delivery is logged", () => logged().includes("opencode answered 503"));
    expect(logged()).toContain(`delivery of ${sent.body.id} failed: opencode answered 503; retrying`);
    expect(posts[0]).toContain("refused text");
    expect(await world.state("lead", sent.body.id)).toBe("delivered");
  } finally {
    fake.stop(true);
    rmSync(socket, { force: true });
    await until("the listener leaves the closed session", () => !held());
  }
});
