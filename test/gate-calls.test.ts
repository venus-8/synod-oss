// HTTP-20, HTTP-28: what a call that needs no body does with one, and the grammar of wait.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { World } from "./world.ts";

setDefaultTimeout(40_000);
let world: World;
afterEach(() => world?.down());

// fetch sends no body with a GET, so the request is written by hand.
async function raw(method: string, path: string, body: string) {
  let answer = "";
  const done = Promise.withResolvers<void>();
  const socket = await Bun.connect({
    hostname: "127.0.0.1", port: world.gatePort,
    socket: { data(_s, chunk) { answer += chunk.toString(); }, close() { done.resolve(); }, error(_s, error) { done.reject(error); } },
  });
  socket.write([
    `${method} ${path} HTTP/1.1`, "Host: gate", `Authorization: Bearer ${world.token}`, "X-Synod-Name: bob",
    "Content-Type: application/json", `Content-Length: ${body.length}`, "Connection: close", "", body,
  ].join("\r\n"));
  const timer = setTimeout(() => done.reject(new Error(`no answer to ${method} ${path}`)), 5_000);
  await done.promise.finally(() => { clearTimeout(timer); socket.end(); });
  const text = answer.slice(answer.indexOf("\r\n\r\n") + 4);
  return { status: Number(answer.slice(9, 12)), body: text ? JSON.parse(text) : null };
}

test("SC-94 a small body on a call that needs none is ignored and a refusal stays JSON", async () => {
  world = await World.up("ann", "bob");
  const id = (await world.send("ann", "bob", "hello")).body.id as string;
  for (const [method, path] of [
    ["POST", `/v1/messages/${id}/read`], ["GET", "/healthz"], ["GET", "/v1/roles"], ["GET", "/v1/joins"],
    ["GET", "/v1/messages?wait=0"], ["GET", `/v1/messages/${id}`],
  ] as const) {
    for (const body of ["{}", "not json"]) {
      const got = await raw(method, path, body);
      expect([method, path, body, got.status]).toEqual([method, path, body, 200]);
      expect(got.body).toBeObject();
    }
  }
  expect(await world.state("bob", id)).toBe("read");
  const refused = await raw("POST", "/v1/messages/no-such-message/read", "{}");
  expect([refused.status, refused.body.error]).toEqual([404, "not_found"]);
});

test("SC-96 wait needs a digit before the point", async () => {
  world = await World.up("bob");
  for (const wait of [".1", ".", "1."]) {
    const reply = await world.call("bob", "GET", `/v1/messages?wait=${wait}`);
    expect([wait, reply.status, reply.body?.error]).toEqual([wait, 400, "bad_request"]);
  }
  expect((await world.call("bob", "GET", "/v1/messages?wait=0.1")).status).toBe(200);
});
