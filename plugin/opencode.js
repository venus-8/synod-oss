// opencode plugin: identifies shell sessions and exposes the in-process SDK over a unix socket.
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

const ENV = "SYNOD_OPENCODE";
const stateDir = () => {
  const home = process.env.HOME || homedir();
  const raw = process.env.HUB_STATE_DIR || `${home}/.synod/sessions`;
  const expanded = raw === "~" ? home : raw.startsWith("~/") ? `${home}/${raw.slice(2)}` : raw;
  return resolve(expanded);
};

async function server({ client }) {
  const state = stateDir();
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chmodSync(state, 0o700);
  const tag = `${process.pid}-${randomBytes(3).toString("hex")}`;
  const path = `${state}/oc-${tag}.sock`;
  const listening = Bun.serve({
    unix: path,
    async fetch(request) {
      const parts = new URL(request.url).pathname.split("/");
      const id = parts[1];
      if (!id) return new Response(null, { status: 404 });
      const sdkPath = { id };
      try {
        let result;
        if (request.method === "POST") {
          result = await client.session.promptAsync({
            path: sdkPath,
            body: { parts: [{ type: "text", text: await request.text() }] },
          });
        } else if (request.method === "GET" && parts[2] === "messages") {
          result = await client.session.messages({ path: sdkPath });
        } else if (request.method === "GET" && parts.length === 2) {
          result = await client.session.get({ path: sdkPath });
        } else {
          return new Response(null, { status: 404 });
        }
        if (result?.error) return new Response(null, { status: result.response.status });
        return Response.json(result?.data ?? null);
      } catch (error) {
        const status = Number(error?.status ?? error?.response?.status);
        return new Response(null, { status: status >= 400 && status <= 599 ? status : 500 });
      }
    },
  });

  return {
    "shell.env": async (input, output) => {
      if (input.sessionID) output.env[ENV] = `${input.sessionID}:${tag}`;
    },
    dispose: async () => {
      // Force-close keep-alive connections before removing the socket path.
      listening.stop(true);
      rmSync(path, { force: true });
    },
  };
}

export default { id: "synod", server };
