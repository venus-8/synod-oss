// Black-box helpers for client tests; state discovery follows CLI-11's free layout.
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { GATE, HUB, World, runHub } from "./world.ts";
export { GATE, HUB, World, runHub };
export const makeHarness = (dir: string) => {
  const path = `${dir}/fake-harness`;
  writeFileSync(path, `#!/bin/sh\nexport FAKE_DIR='${dir}/fakes'\nexec '${process.execPath}' '${import.meta.dir}/fake-adapter.ts' "$@"\n`);
  chmodSync(path, 0o700);
  return path;
};
export const host = hostname().split(".")[0]!;
const clean = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
export const fakeName = (session: string, word = "worker") => {
  const tail = clean(session.split(":", 1)[0]!).replaceAll("-", "").slice(-4);
  return `fake-${clean(host)}-${clean(word)}-${tail}`;
};
// CLI-11 deliberately leaves filenames and subdirectories free; inspect only top-level state files.
export const stateFiles = (dir: string) => existsSync(dir) ? readdirSync(dir).filter(f => f.endsWith(".json")).map(f => `${dir}/${f}`) : [];
export function stateFor(dir: string, harness: string, session: string): { file: string; value: any } {
  for (const file of stateFiles(dir)) {
    try { const value = JSON.parse(readFileSync(file, "utf8")); if (value.harness === harness && value.session === session) { remember(value); return { file, value }; } } catch {}
  }
  throw new Error(`no state record for ${harness}/${session}`);
}
export const fileText = (path: string) => existsSync(path) ? readFileSync(path, "utf8") : "";
export const processInfo = (pid: number) => Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat=,command="], { stdout: "pipe" }).stdout.toString().trim();
export const processRunning = (pid: number) => { const s = processInfo(pid); return !!s && !s.startsWith("Z"); };
type Listener = { pid: number; holder: string };
const listeners = new Map<number, Listener>();
function remember(value: any) {
  if (Number.isInteger(value?.pid) && typeof value?.holder === "string") listeners.set(value.pid, { pid: value.pid, holder: value.holder });
}
export function trackClientStates(dir: string) {
  for (const file of stateFiles(dir)) {
    try {
      const value=JSON.parse(readFileSync(file,"utf8"));remember(value);
      if(typeof value?.holder==="string")for(const line of byHolder(value.holder)){const pid=Number(line.trim().split(/\s+/)[0]);if(Number.isInteger(pid)&&pid>0)remember({...value,pid});}
    } catch {}
  }
}
export async function stopClientListeners(dirs: string[]) {
  for (const dir of dirs) trackClientStates(dir);
  for (const listener of listeners.values()) {
    if (processInfo(listener.pid).includes(listener.holder)) { try { process.kill(listener.pid, "SIGKILL"); } catch {} }
  }
  const end = Date.now() + 5_000;
  while ([...listeners.values()].some(x => processRunning(x.pid))) {
    if (Date.now() >= end) throw new Error("client listener did not exit during teardown");
    await Bun.sleep(25);
  }
  listeners.clear();
}
export const byHolder = (holder: string) => {
  const rows = Bun.spawnSync(["ps", "-axo", "pid=,stat=,command="], { stdout: "pipe" }).stdout.toString().split("\n");
  return rows.filter(s => !s.includes(" Z") && !s.includes("ps -axo pid=,stat=,command=") && s.includes(holder));
};
export const delivered = (dir: string, session: string) => fileText(`${dir}/fakes/${session}.delivered`).split("\n").filter(Boolean).map(s => JSON.parse(s));
export async function runHubAt(w: World, session: string | null, args: string[], cwd: string, extra: Record<string, string> = {}) {
  const env = { PATH: process.env.PATH!, HOME: w.dir, HUB_URL: w.url, HUB_TOKEN_FILE: w.tokenFile, HUB_STATE_DIR: `${w.dir}/sessions`, HUB_ADAPTER: `${import.meta.dir}/fake-adapter.ts`, FAKE_DIR: `${w.dir}/fakes`, ...(session === null ? { HUB_ROLE: "lead" } : { FAKE_SESSION: session }), ...extra };
  const p = Bun.spawn([HUB, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trimEnd(), err: err.trimEnd(), code };
}
export async function until(label: string, fn: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await fn())) { if (Date.now() >= end) throw new Error(`deadline: ${label}`); await Bun.sleep(50); }
}

export type ProxyRequest = { method: string; path: string; body: string; status?: number; response?: string };
export function recordingProxy(target: string, intercept?: (request: ProxyRequest) => Response | null | Promise<Response | null>) {
  const requests: ProxyRequest[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    const url = new URL(req.url); const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.clone().text();
    const record: ProxyRequest = { method: req.method, path: `${url.pathname}${url.search}`, body }; requests.push(record);
    const override = await intercept?.(record);
    const answer = override ?? await fetch(`${target}${record.path}`, { method: req.method, headers: req.headers, ...(body ? { body } : {}) });
    record.status = answer.status;
    try { record.response = await answer.clone().text(); } catch { record.response = ""; }
    return answer;
  }});
  return { url: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

export async function captureGateOutput(w: World) {
  await w.kill9(w.gate);
  const gate=Bun.spawn([GATE],{env:{PATH:process.env.PATH!,HUB_NATS_URL:`127.0.0.1:${w.natsPort}`,HUB_NATS_PASS:w.pass,HUB_PORT:String(w.gatePort),HUB_TOKEN:w.token},stdout:"pipe",stderr:"pipe"});
  w.gate=gate;
  const stdout=new Response(gate.stdout).text(),stderr=new Response(gate.stderr).text();let closed:Promise<{stdout:string;stderr:string}>|undefined;
  const close=()=>closed??=(async()=>{await w.kill9(gate);return{stdout:await stdout,stderr:await stderr}})();
  try{await w.healthy(200)}catch(error){await close();throw error}
  return{close};
}
