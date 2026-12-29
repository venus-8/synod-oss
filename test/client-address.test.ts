// CLI-28: which address of a gate name the built hub connects to. A recording stand-in for the gate
// listens on each family, so no nats-server or gate is needed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { HUB } from "./client-world.ts";

let dir: string;
const open: { stop: (force: boolean) => void }[] = [];
beforeEach(() => {
  dir = mkdtempSync(`${tmpdir()}/synod-address-`);
  writeFileSync(`${dir}/token`, "address-test-token");
});
afterEach(() => {
  for (const server of open.splice(0)) server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function listener(hostname: string, port: number, status = 200) {
  const seen: string[] = [];
  const server = Bun.serve({ hostname, port, fetch(req) {
    seen.push(`${req.method} ${new URL(req.url).pathname}`);
    return status === 200 ? Response.json({ roles: [] }) : new Response("refused", { status });
  } });
  open.push(server);
  return { port: server.port!, seen };
}

async function roles(url: string) {
  const env = { PATH: process.env.PATH!, HOME: dir, HUB_URL: url, HUB_TOKEN_FILE: `${dir}/token`, HUB_STATE_DIR: `${dir}/sessions` };
  const p = Bun.spawn([HUB, "roles"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err: err.trim(), code };
}

test("SC-69 CLI-28 a name with both families is asked over IPv6", async () => {
  const six = listener("::1", 0), four = listener("127.0.0.1", six.port);
  const result = await roles(`http://localhost:${six.port}`);
  expect(result.code).toBe(0);
  expect(six.seen).toEqual(["GET /v1/roles"]);
  expect(four.seen).toEqual([]);
});

test("SC-70 CLI-28 a name falls back to IPv4 when IPv6 refuses the connection", async () => {
  const four = listener("127.0.0.1", 0);
  const result = await roles(`http://localhost:${four.port}`);
  expect([result.code, result.err]).toEqual([0, ""]);
  expect(four.seen).toEqual(["GET /v1/roles"]);
});

test("SC-71 CLI-28 an HTTP refusal over IPv6 is the answer", async () => {
  const six = listener("::1", 0, 403), four = listener("127.0.0.1", six.port);
  const result = await roles(`http://localhost:${six.port}`);
  expect(result.code).toBe(1);
  expect(result.err).toContain("answered 403 without JSON");
  expect(six.seen).toEqual(["GET /v1/roles"]);
  expect(four.seen).toEqual([]);
});

test("SC-72 CLI-28 a request cut off over IPv6 is not sent again over IPv4", async () => {
  let requests = 0;
  const six = Bun.listen({ hostname: "::1", port: 0, socket: { data(socket) { requests++; socket.end(); } } });
  open.push(six);
  const four = listener("127.0.0.1", six.port);
  const result = await roles(`http://localhost:${six.port}`);
  expect(result.code).toBe(1);
  expect(result.err).toContain("did not answer");
  expect(requests).toBe(1);
  expect(four.seen).toEqual([]);
});

test("SC-73 CLI-28 an IP literal is used as written", async () => {
  const six = listener("::1", 0), four = listener("127.0.0.1", six.port);
  expect((await roles(`http://127.0.0.1:${four.port}`)).code).toBe(0);
  expect([four.seen.length, six.seen.length]).toEqual([1, 0]);
  expect((await roles(`http://[::1]:${six.port}`)).code).toBe(0);
  expect([four.seen.length, six.seen.length]).toEqual([1, 1]);
});
