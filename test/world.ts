// A black-box gate world: each test owns NATS, the gate, ports and data.
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { connect } from "@nats-io/transport-node";

export type Reply = { status: number; body: any };
export type RecordedProxy = { url: string; requests: string[]; stop: () => void };
const required = (key: string) => {
  const value = process.env[key];
  if (!value) throw new Error(`${key} must name an absolute executable`);
  if (!value.startsWith("/")) throw new Error(`${key} must be absolute`);
  return value;
};
export const GATE = process.env.SYNOD_GATE_BIN ?? "";
export const HUB = process.env.SYNOD_HUB_BIN ?? "";
export const FAKE = `${import.meta.dir}/fake-adapter.ts`;
export const port = () => {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const p = s.port; s.stop(true); return p;
};

export class World {
  readonly dir = mkdtempSync(`${tmpdir()}/synod-`);
  readonly token = crypto.randomUUID();
  readonly tokenFile = `${this.dir}/token`;
  readonly natsPort = port();
  readonly gatePort = port();
  readonly pass = `p_${crypto.randomUUID().replaceAll("-", "")}`;
  readonly url = `http://127.0.0.1:${this.gatePort}`;
  nats!: Bun.Subprocess;
  gate!: Bun.Subprocess;
  /** A test that reads the gate's log names its file here; else the log shows with the test's. */
  gateLog?: string;
  private readonly children = new Set<Bun.Subprocess>();
  private readonly listeners = new Map<string, { pid: number; holder: string; started: string }>();
  private readonly servers = new Set<ReturnType<typeof Bun.serve>>();

  private constructor() {}
  static async up(...names: string[]) {
    return this.upPrepared(async () => {}, ...names);
  }
  static async upPrepared(prepare: (world: World) => Promise<void>, ...names: string[]) {
    let last: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      const w = new World();
      try {
        writeFileSync(w.tokenFile, `${w.token}\n`, { mode: 0o600 });
        w.startNats(); await w.natsReady();
        await prepare(w);
        w.startGate(); await w.ready(); await w.know(...names); return w;
      } catch (error) {
        last = error;
        await w.down();
      }
    }
    throw new Error(`World.up failed after five fresh-port attempts: ${String(last)}`);
  }
  spawn(args: string[], options: Parameters<typeof Bun.spawn>[1]) {
    const child = Bun.spawn(args, options);
    this.children.add(child);
    return child;
  }
  startNats(pass = this.pass) {
    const conf = `${this.dir}/nats.conf`;
    writeFileSync(conf, `host: "127.0.0.1"\nport: ${this.natsPort}\njetstream { store_dir: ${JSON.stringify(`${this.dir}/jetstream`)}, sync_interval: always }\nauthorization { user: hub, password: $HUB_NATS_PASS }\n`, { mode: 0o600 });
    this.nats = this.spawn([process.env.NATS_SERVER_BIN ?? "nats-server", "-c", conf], { env: { PATH: process.env.PATH!, HUB_NATS_PASS: pass }, stdout: "ignore", stderr: "ignore" });
  }
  startGate(env: Record<string, string> = {}) {
    this.gate = this.spawn([required("SYNOD_GATE_BIN")], { env: { PATH: process.env.PATH!, HUB_NATS_URL: `127.0.0.1:${this.natsPort}`, HUB_NATS_PASS: this.pass, HUB_PORT: String(this.gatePort), HUB_TOKEN: this.token, ...env }, stdout: "ignore", stderr: this.gateLog ? Bun.file(this.gateLog) : "inherit" });
  }
  async kill9(...ps: Bun.Subprocess[]) { for (const p of ps) if (p.exitCode === null) p.kill(9); await Promise.all(ps.map(p => p.exited)); }
  async healthy(status: number) {
    const end = Date.now() + 15_000;
    while (Date.now() < end) {
      if (this.nats.exitCode !== null || this.gate.exitCode !== null) throw new Error("a world process exited before readiness");
      const got = await fetch(`${this.url}/healthz`).then(r => r.status, () => 0);
      if (got === status) return;
      await Bun.sleep(50);
    }
    throw new Error(`/healthz never answered ${status}`);
  }
  async ready() {
    await this.healthy(200);
    const reply = await this.call("ann", "GET", "/v1/roles");
    if (reply.status !== 200 || this.nats.exitCode !== null || this.gate.exitCode !== null)
      throw new Error("the endpoints did not prove this world's random credentials and live processes");
  }
  async natsReady(pass = this.pass) {
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      if (this.nats.exitCode !== null) throw new Error("nats-server exited before readiness");
      try {
        const nc = await connect({ servers: `127.0.0.1:${this.natsPort}`, user: "hub", pass, timeout: 500 });
        await nc.close();
        return;
      } catch { await Bun.sleep(25); }
    }
    throw new Error("NATS did not accept this world's random credentials");
  }
  trackListeners(stateDir = `${this.dir}/sessions`) {
    try {
      for (const name of readdirSync(stateDir)) {
        if (!name.endsWith(".json")) continue;
        try {
          const state = JSON.parse(readFileSync(`${stateDir}/${name}`, "utf8"));
          if (state.harness === "fake" && typeof state.pid === "number" && typeof state.holder === "string") {
            const stat = readFileSync(`/proc/${state.pid}/stat`, "utf8");
            const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
            if (fields[19]) this.listeners.set(`${state.pid}:${state.holder}`, { pid: state.pid, holder: state.holder, started: fields[19] });
          }
        } catch { /* a concurrently replaced state file will be seen on the next snapshot */ }
      }
    } catch { /* no state directory means no detached listeners yet */ }
  }
  private async stopListeners() {
    this.trackListeners();
    const failures: Error[] = [];
    for (const { pid, holder, started } of this.listeners.values()) {
      let cmd = "";
      try { cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " "); } catch { continue; }
      let stat = "";
      try { stat = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { continue; }
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (!cmd.includes(holder) || fields[0] === "Z" || fields[0] === "X" || fields[19] !== started) continue;
      const running = () => {
        try {
          const line = readFileSync(`/proc/${pid}/stat`, "utf8");
          const current = line.slice(line.lastIndexOf(")") + 2).split(" ");
          return current[0] !== "Z" && current[0] !== "X" && current[19] === started;
        } catch { return false; }
      };
      try { process.kill(pid, "SIGTERM"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") failures.push(new Error(`could not stop listener ${pid} (${holder}): ${String(error)}`));
        continue;
      }
      const end = Date.now() + 2_000;
      while (Date.now() < end && running()) await Bun.sleep(25);
      if (running()) try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
      const killed = Date.now() + 2_000;
      while (Date.now() < killed && running()) await Bun.sleep(25);
      if (running()) failures.push(new Error(`listener ${pid} (${holder}) did not exit`));
    }
    if (failures.length) throw new AggregateError(failures, "some listeners did not stop");
  }
  async down() {
    this.trackListeners();
    let listenerFailure: unknown;
    try { await this.stopListeners(); } catch (error) { listenerFailure = error; }
    for (const server of this.servers) server.stop(true);
    this.servers.clear();
    const all = [...this.children];
    await this.kill9(...all);
    this.children.clear();
    rmSync(this.dir, { recursive: true, force: true });
    if (listenerFailure) throw listenerFailure;
  }
  recordingProxy(): RecordedProxy {
    const requests: string[] = [];
    const upstream = new URL(this.url);
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 55,
      async fetch(request: Request) {
        requests.push(`${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`);
        const target = new URL(request.url);
        target.host = upstream.host;
        try { return await fetch(new Request(target, request)); }
        catch { return new Response("upstream closed", { status: 502 }); }
      },
    } as any);
    this.servers.add(server);
    return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => { server.stop(true); this.servers.delete(server); } };
  }
  async waitForRequest(proxy: RecordedProxy, expected: string, finished: () => boolean, timeoutMs = 2_000, after = 0) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (proxy.requests.slice(after).includes(expected)) {
        if (finished()) throw new Error(`${expected} answered before the test action`);
        return;
      }
      if (finished()) throw new Error(`${expected} answered before the proxy recorded it`);
      await Bun.sleep(10);
    }
    throw new Error(`proxy did not receive ${expected}`);
  }
  tcpConnections(portNumber: number) {
    const portHex = portNumber.toString(16).toUpperCase().padStart(4, "0");
    return readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1).filter(line => {
      const fields = line.trim().split(/\s+/);
      return fields[1]?.endsWith(`:${portHex}`) && fields[3] === "01";
    }).length;
  }
  startListener(name: string, session: string) {
    const script = `const h={authorization:"Bearer "+process.env.T,"x-synod-name":process.env.N};
      const call=(path,method="GET",body)=>fetch(process.env.URL+path,{method,headers:{...h,...(body?{"content-type":"application/json"}:{})},body:body?JSON.stringify(body):undefined});
      while(true){try{const r=await call("/v1/register","POST",{session:process.env.S,harness:"test"});
        if(r.status!==200){await Bun.sleep(100);continue;}
        const p=await call("/v1/messages?wait=0.5");
        if(p.status===200)for(const m of (await p.json()).messages)await call("/v1/messages/"+m.id+"/read","POST");
      }catch{} await Bun.sleep(100);}`;
    const child = Bun.spawn(["bun", "-e", script], {
      env: { PATH: process.env.PATH!, URL: this.url, T: this.token, N: name, S: session },
      stdout: "ignore", stderr: "ignore",
    });
    this.children.add(child);
    return child;
  }
  async call(name: string | null, method: string, path: string, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = name === null ? {} : { authorization: `Bearer ${this.token}`, "x-synod-name": name };
    if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(this.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let data: any; try { data = await r.json(); } catch { data = null; }
    return { status: r.status, body: data };
  }
  async know(...names: string[]) {
    for (const name of names) for (const [method, body] of [["POST", { session: "seed", harness: "test" }], ["DELETE", { session: "seed" }]] as const) {
      const r = await this.call(name, method, "/v1/register", body); if (r.status !== 200) throw new Error(`cannot seed ${name}: ${r.status}`);
    }
  }
  send(from: string, to: string, text: string, more: object = {}) { return this.call(from, "POST", "/v1/messages", { to, text, ...more }); }
  async poll(name: string, wait = 0): Promise<any[]> { const r = await this.call(name, "GET", `/v1/messages?wait=${wait}`); if (r.status !== 200) throw new Error(`poll answered ${r.status}`); return r.body.messages; }
  read(name: string, id: string) { return this.call(name, "POST", `/v1/messages/${id}/read`); }
  async state(name: string, id: string) { return (await this.call(name, "GET", `/v1/messages/${id}`)).body?.state; }
  async drain(name: string, ms: number) {
    const got: any[] = [], end = Date.now() + ms;
    while (Date.now() < end) { for (const m of await this.poll(name, Math.max(.05, (end - Date.now()) / 1000))) { got.push(m); await this.read(name, m.id); } }
    return got;
  }
}

export async function runHub(w: World, session: string | null, args: string[], stdin?: string, extra: Record<string, string> = {}) {
  const env = { PATH: process.env.PATH!, HOME: w.dir, HUB_URL: w.url, HUB_TOKEN_FILE: w.tokenFile, HUB_STATE_DIR: `${w.dir}/sessions`, HUB_ADAPTER: FAKE, FAKE_DIR: `${w.dir}/fakes`, ...(session === null ? { HUB_ROLE: "lead" } : { FAKE_SESSION: session }), ...extra };
  const p = w.spawn([required("SYNOD_HUB_BIN"), ...args], { env, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout as ReadableStream<Uint8Array>).text(), new Response(p.stderr as ReadableStream<Uint8Array>).text(), p.exited]);
  w.trackListeners(env.HUB_STATE_DIR);
  return { out: out.trimEnd(), err: err.trimEnd(), code };
}
