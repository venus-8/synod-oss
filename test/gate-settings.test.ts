// HTTP-27: a HUB_NATS_URL that can never name a server is refused at start.
import { expect, test } from "bun:test";
import { GATE, port } from "./world.ts";
import { parseLog } from "./gate-log.ts";

const start = (url: string, ms: number) => Bun.spawn([GATE], {
  env: { HUB_TOKEN: "t", HUB_NATS_PASS: "p", HUB_NATS_URL: url, HUB_PORT: String(port()) },
  stdout: "ignore", stderr: "pipe", timeout: ms, killSignal: "SIGKILL",
});

test("SC-95 a malformed HUB_NATS_URL exits 2 with one line", async () => {
  for (const url of ["[", "a b:c d", "[::1", "127.0.0.1:99999", "127.0.0.1:0", "127.0.0.1", "[]:4222", "nats://127.0.0.1:4222"]) {
    const p = start(url, 3_000);
    const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
    expect([url, code]).toEqual([url, 2]);
    const log = parseLog(err);
    expect(log).toHaveLength(1);
    expect(log[0]!.level).toBe("error");
    expect(log[0]!.message).toContain("HUB_NATS_URL");
  }
}, 40_000);

test("SC-97 a well-formed address that does not answer keeps the gate running", async () => {
  for (const url of [`127.0.0.1:${port()}`, `[::1]:${port()}`]) {
    const p = start(url, 10_000);
    await Bun.sleep(1_500);
    expect([url, p.exitCode]).toEqual([url, null]);
    p.kill("SIGTERM");
    expect(await p.exited).toBe(0);
  }
}, 30_000);
