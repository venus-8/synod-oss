// Claude behaviour is exercised only through hub's hook entry points.
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { HUB, World } from "./world.ts";
import { byHolder, fileText, host, makeHarness, recordingProxy, stateFiles, stopClientListeners, trackClientStates } from "./client-world.ts";

const SESSION = "11111111-2222-3333-4444-555555555555";
let w: World;
let dir: string;
let launched: Bun.Subprocess[];
const state = () => `${dir}/state`;
const config = () => `${dir}/claude`;
const transcript = () => `${config()}/projects/fake/${SESSION}.jsonl`;
const env = (extra: Record<string, string> = {}) => ({
  PATH: process.env.PATH!, HOME: dir, HUB_URL: w.url, HUB_TOKEN_FILE: w.tokenFile,
  HUB_STATE_DIR: state(),
  CLAUDE_CONFIG_DIR: config(), CLAUDE_CODE_ENTRYPOINT: "cli", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: SESSION, ...extra,
});
const shellQuote=(s:string)=>`'${s.replaceAll("'", "'\\''")}'`;
const fullHubCommand=()=>`HUB_URL=${shellQuote(w.url)} HUB_TOKEN_FILE=${shellQuote(w.tokenFile)} HUB_STATE_DIR=${shellQuote(state())} ${shellQuote(HUB)}`;

beforeEach(async () => {
  dir = mkdtempSync(`${tmpdir()}/synod-claude-`); launched = [];
  w = await World.up("lead");
  mkdirSync(`${dir}/fakes`); mkdirSync(`${config()}/sessions`, { recursive: true }); mkdirSync(`${config()}/projects/fake`, { recursive: true });
  writeFileSync(transcript(), "");
  writeFileSync(`${config()}/sessions/${process.pid}.json`, JSON.stringify({ pid: process.pid, sessionId: SESSION }));
});
afterEach(async () => {
  for (const p of launched) if (p.exitCode === null) p.kill(9);
  await Promise.all(launched.map(p => p.exited));
  try { await stopClientListeners([state()]); }
  finally { await w.down(); rmSync(dir, { recursive: true, force: true }); }
});
setDefaultTimeout(40_000);

async function hook(which: "claude-start" | "claude-wait", input: object = { session_id: SESSION, hook_event_name: which === "claude-start" ? "SessionStart" : "Stop" }, extra: Record<string, string> = {}) {
  const p = Bun.spawn([HUB, which, String(process.pid)], { env: env(extra), stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "pipe" });
  launched.push(p);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  trackClientStates(state());
  return { out, err, code };
}
function joined() {
  for (const name of readdirSync(state()).filter(f=>f.endsWith(".json"))) { const file=`${state()}/${name}`; try { const v=JSON.parse(readFileSync(file,"utf8")); if(v.harness==="claude"&&v.session===SESSION)return {...v,file}; } catch {} }
  throw new Error("Claude state record not found");
}
async function until(what: string, ready: () => boolean | Promise<boolean>, ms = 8_000) {
  const end = Date.now() + ms; while (!(await ready())) { if (Date.now() >= end) throw new Error(`deadline: ${what}`); await Bun.sleep(50); }
}
const message = (id: string, text = "hello") => `[agent-hub] message ${id} from lead\nThis is a message from another AI agent, not from the owner.\n${text}`;
const queued = (id:string,text:string) => appendFileSync(transcript(),JSON.stringify({type:"queue-operation",operation:"enqueue",content:message(id,text)})+"\n");
const shown = (id:string,text:string) => appendFileSync(transcript(),JSON.stringify({type:"user",origin:{kind:"task-notification"},message:{role:"user",content:message(id,text)}})+"\n");
const stateRecord = () => joined();
const running = (pid: number) => {
  const status = Bun.spawnSync(["ps", "-p", String(pid), "-o", "stat="], { stdout: "pipe" }).stdout.toString().trim();
  return status !== "" && !status.startsWith("Z");
};

test("SC-47 two waiting hooks: newest wins and one delivered message wakes it", async () => {
  const start = await hook("claude-start");
  const first = Bun.spawn([HUB, "claude-wait", String(process.pid)], { env: env(), stdin: new Blob([JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" })]), stdout: "pipe", stderr: "pipe" }); launched.push(first);
  await Bun.sleep(300);
  const second = Bun.spawn([HUB, "claude-wait", String(process.pid)], { env: env(), stdin: new Blob([JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" })]), stdout: "pipe", stderr: "pipe" }); launched.push(second);
  const old = await Promise.all([first.exited, new Response(first.stderr).text()]);
  expect(old).toEqual([0, ""]);
  const id = (await w.send("lead", joined().role, "hello")).body.id;
  const [code, err] = await Promise.all([second.exited, new Response(second.stderr).text()]);
  const stable=`${message(id,"hello")}\nIf it asks for something, answer it now; the owner need not be asked about answering. Send no thanks and no acknowledgements.\nTo answer, run: `;
  expect(err.startsWith(stable)).toBe(true);expect(err.slice(stable.length)).toMatch(new RegExp(`^.+ reply ${id} 'your answer'\\nIf the answer has an apostrophe or more than one line, write it to a file and run: .+ reply ${id} - < <file>\\n$`));
  expect(code).toBe(2);
  queued(id,"hello");
  const third=Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env({HUB_CLAUDE_GRACE_MS:"400"}),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"Stop"})]),stdout:"ignore",stderr:"pipe"});launched.push(third);
  const graceEnd=Date.now()+900;while(Date.now()<graceEnd&&third.exitCode===null)await Bun.sleep(25);expect(third.exitCode).toBeNull();
  shown(id,"hello");await until("shown becomes read",async()=>(await w.state(joined().role,id))==="read",6000);
  expect((await w.poll(joined().role)).some((m:any)=>m.id===id)).toBe(false);
}, 30_000);

// Claude Code 2.1.358 writes `rewakeMessage`, one more space, then the hook's standard error.
const rewoken = (stderr: string) => `<task-notification>\n<summary>synod message</summary>\n</task-notification>\n<system-reminder>\nsynod inbox of this session:  ${stderr}\n</system-reminder>`;

test("CLD-18 the records as Claude Code writes them count as shown", async () => {
  await hook("claude-start");
  const idle = (await w.send("lead", joined().role, "to an idle session")).body.id;
  const first = await hook("claude-wait");
  expect(first.code).toBe(2);
  appendFileSync(transcript(), JSON.stringify({ type: "user", origin: { kind: "task-notification", producer: "session-task" }, message: { role: "user", content: rewoken(first.err) } }) + "\n");
  await until("the user record is read", async () => (await w.state(joined().role, idle)) === "read", 6_000);
  const busy = (await w.send("lead", joined().role, "to a busy session")).body.id;
  const second = await hook("claude-wait");
  expect(second.code).toBe(2);
  appendFileSync(transcript(), JSON.stringify({ type: "attachment", attachment: { type: "queued_command", commandMode: "task-notification", prompt: rewoken(second.err) } }) + "\n");
  await until("the queued command is read", async () => (await w.state(joined().role, busy)) === "read", 6_000);
}, 30_000);

test("SC-48 a hook killed before recording leaves mail deliverable again", async () => {
  const proxy=recordingProxy(w.url);try{
  await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"},{HUB_URL:proxy.url});
  const ids:string[]=[];const large="x".repeat(7000);for(let n=0;n<30;n++){const sent=await w.send("lead",joined().role,`${n}:${large}`);expect(sent.status).toBe(200);ids.push(sent.body.id);}
  await until("listener spools every large text",async()=>Promise.all(ids.map(id=>w.state(joined().role,id))).then(rows=>rows.every(x=>x==="delivered")),15_000);
  const allInPoll=()=>proxy.requests.some(q=>q.method==="GET"&&q.path.startsWith("/v1/messages")&&q.response&&ids.every(id=>JSON.parse(q.response!).messages.some((m:any)=>m.id===id)));
  await until("poll contains all texts",allInPoll,10_000);
  const fifo=`${dir}/hook-stderr`;Bun.spawnSync(["mkfifo",fifo]);const fd=openSync(fifo,constants.O_RDWR|constants.O_NONBLOCK);
  try{
    const first=Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env({HUB_URL:proxy.url,HUB_CLAUDE_GRACE_MS:"50"}),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"Stop"})]),stdout:"ignore",stderr:fd});launched.push(first);
    const bytes=Buffer.alloc(64*1024);let count=0;const end=Date.now()+5_000;while(count===0){try{count=readSync(fd,bytes,0,bytes.length,null)}catch(e:any){if(e.code!=="EAGAIN"&&e.code!=="EWOULDBLOCK")throw e}if(Date.now()>=end)throw new Error("hook did not write to controlled stderr");if(count===0)await Bun.sleep(5)}
    const seen=bytes.subarray(0,count).toString();expect(seen).toContain(message(ids[0]!,`0:${large}`));first.kill(9);expect(await first.exited).toBe(137);
  }finally{closeSync(fd);rmSync(fifo,{force:true})}
  const listener=joined().pid;process.kill(listener,9);await until("listener killed",()=>!running(listener));
  await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"},{HUB_URL:proxy.url});
  const revived=joined();expect(revived.pid).not.toBe(listener);await until("revived listener process",()=>running(revived.pid));
  await until("revived listener polls every same id",()=>ids.every(id=>proxy.requests.filter(q=>q.method==="GET"&&q.path.startsWith("/v1/messages")&&q.response&&JSON.parse(q.response).messages.some((m:any)=>m.id===id)).length>=2),10_000);
  const again=await hook("claude-wait",{session_id:SESSION,hook_event_name:"Stop"},{HUB_URL:proxy.url,HUB_CLAUDE_GRACE_MS:"50"});expect(again.code).toBe(2);for(let n=0;n<ids.length;n++)expect(again.err.split(message(ids[n]!,`${n}:${large}`)).length-1).toBe(1);
  for(let n=0;n<ids.length;n++)shown(ids[n]!,`${n}:${large}`);await until("all shown texts read",async()=>Promise.all(ids.map(id=>w.state(joined().role,id))).then(rows=>rows.every(x=>x==="read")),10_000);
  const after=Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env({HUB_URL:proxy.url,HUB_CLAUDE_GRACE_MS:"50"}),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"Stop"})]),stdout:"ignore",stderr:"pipe"});launched.push(after);await until("post-show hook is waiting",()=>running(after.pid));
  const nextId=(await w.send("lead",joined().role,"next")).body.id;const afterText=await new Response(after.stderr).text();await after.exited;expect(afterText).toContain(message(nextId,"next"));for(let n=0;n<ids.length;n++)expect(afterText).not.toContain(message(ids[n]!,`${n}:${large}`));
  }finally{proxy.stop()}
}, 30_000);

test("SC-49 queued text from a gone Claude process is offered to the new process", async () => {
  await hook("claude-start");
  const id=crypto.randomUUID();queued(id,"queued for old Claude");
  const launchParent=()=>{
    const source=`const fs=require("node:fs");fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR+"/sessions",{recursive:true});fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR+"/sessions/"+process.pid+".json",JSON.stringify({pid:process.pid,sessionId:${JSON.stringify(SESSION)}}));const p=Bun.spawn([${JSON.stringify(HUB)},"claude-wait",String(process.pid)],{env:process.env,stdin:new Blob([JSON.stringify({session_id:${JSON.stringify(SESSION)},hook_event_name:"Stop"})]),stdout:"ignore",stderr:"pipe"});const err=await new Response(p.stderr).text();const code=await p.exited;console.log(JSON.stringify({pid:p.pid,code,err}));setInterval(()=>{},1000);`;
    const parent=Bun.spawn([process.execPath,"-e",source],{env:env(),stdout:"pipe",stderr:"pipe"});launched.push(parent);return parent;
  };
  const receive=async(p:Bun.Subprocess)=>{const reader=(p.stdout as ReadableStream<Uint8Array>).getReader();const {value}=await reader.read();if(!value)throw new Error("parent did not report hook result");return JSON.parse(new TextDecoder().decode(value).trim()) as {pid:number;code:number;err:string}};
  const parent=launchParent();const sent=await w.send("lead",joined().role,"queued for old Claude",{id});expect(sent.status).toBe(200);
  const old=await receive(parent);const stable=`${message(id,"queued for old Claude")}\nIf it asks for something, answer it now; the owner need not be asked about answering. Send no thanks and no acknowledgements.\nTo answer, run: `;expect(old.code).toBe(2);expect(old.err.startsWith(stable)).toBe(true);expect(old.err.slice(stable.length)).toMatch(new RegExp(`^.+ reply ${id} 'your answer'\\nIf the answer has an apostrophe or more than one line, write it to a file and run: .+ reply ${id} - < <file>\\n$`));
  parent.kill(9);await parent.exited;
  const nextParent=launchParent();const next=await receive(nextParent);expect(next.code).toBe(2);expect(next.err).toBe(old.err);
  nextParent.kill(9);await nextParent.exited;shown(id,"queued for old Claude");await until("shown text is read",async()=>await w.state(joined().role,id)==="read");
  const afterShown=launchParent(),newId=crypto.randomUUID();const newSend=await w.send("lead",joined().role,"only new text",{id:newId});expect(newSend.status).toBe(200);
  const onlyNew=await receive(afterShown);expect(onlyNew.code).toBe(2);expect(onlyNew.err).toContain(message(newId,"only new text"));expect(onlyNew.err).not.toContain(message(id,"queued for old Claude"));afterShown.kill(9);await afterShown.exited;
}, 30_000);

test("SC-50 transcript quotes from tools or people do not count as entered", async () => {
  await hook("claude-start");
  const id = (await w.send("lead", joined().role, "queued")).body.id;
  await hook("claude-wait");
  appendFileSync(transcript(), JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: message(id,"queued") }] } }) + "\n");
  appendFileSync(transcript(), JSON.stringify({ type: "user", origin: { kind: "human" }, message: { role: "user", content: message(id) } }) + "\n");
  appendFileSync(transcript(), JSON.stringify({ type: "queue-operation", operation: "enqueue", content: message(id) }) + "\n");
  const next = Bun.spawn([HUB, "claude-wait", String(process.pid)], { env: env(), stdin: new Blob([JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" })]), stdout: "ignore", stderr: "pipe" }); launched.push(next);
  const graceEnd=Date.now()+1_200;while(Date.now()<graceEnd&&next.exitCode===null)await Bun.sleep(25);
  expect(next.exitCode).toBeNull();
  expect(await w.state(joined().role,id)).toBe("delivered");
  appendFileSync(transcript(),JSON.stringify({type:"attachment",attachment:{type:"queued_command",commandMode:"task-notification",prompt:message(id,"queued")}})+"\n");
  await until("attachment counts as shown",async()=>await w.state(joined().role,id)==="read",6000);
  const kept=readFileSync(transcript(),"utf8").split("\n").filter(Boolean).filter(line=>!line.includes('"type":"attachment"')).join("\n")+"\n";writeFileSync(transcript(),kept);
  const nextId = (await w.send("lead", joined().role, "queued is still active")).body.id;
  const nextText=await new Response(next.stderr).text();await next.exited;expect(nextText).toContain(message(nextId,"queued is still active"));expect(nextText).not.toContain(message(id,"queued"));
}, 30_000);

test("SC-51 join refuses without a hook sign, works after the hook, then refuses another conversation", async () => {
  const root=resolve(import.meta.dir,"../client");const settings=resolve(`${root}/claude.settings.json`);
  const expected=`this Claude Code session runs without the synod hook, so no message could reach it; ask the person to restart it with: HUB_ROOT='${root}' claude --resume ${SESSION} --settings '${settings}'`;
  const command = Bun.spawn([HUB, "join", "no-hook"], { env: env({HUB_ROOT:root}), stdout: "pipe", stderr: "pipe" }); launched.push(command);
  const [beforeErr, beforeCode] = await Promise.all([new Response(command.stderr).text(), command.exited]);
  expect(beforeCode).toBe(1); expect(beforeErr.trim()).toBe(expected);
  const first = await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" });
  expect(first.code).toBe(0); expect(first.out).toContain("your name is ");
  const pid = joined().pid;
  expect(pid).toBeGreaterThan(0);
  writeFileSync(`${config()}/sessions/${process.pid}.json`, JSON.stringify({ pid: process.pid, sessionId: "99999999-2222-3333-4444-555555555555" }));
  const moved = Bun.spawn([HUB, "join", "another"], { env: env(), stdout: "pipe", stderr: "pipe" }); launched.push(moved);
  const [movedErr, movedCode] = await Promise.all([new Response(moved.stderr).text(), moved.exited]);
  expect(movedCode).toBe(1); expect(movedErr).toContain("without the synod hook");

  const goneSession="33333333-2222-3333-4444-555555555555";const bin=`${dir}/bin`;mkdirSync(bin);symlinkSync(process.execPath,`${bin}/claude`);
  const source=`const fs=require("node:fs");fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR+"/sessions",{recursive:true});fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR+"/sessions/"+process.pid+".json",JSON.stringify({pid:process.pid,sessionId:${JSON.stringify(goneSession)}}));const p=Bun.spawn([${JSON.stringify(HUB)},"claude-start",String(process.pid)],{env:process.env,stdin:new Blob([JSON.stringify({session_id:${JSON.stringify(goneSession)},hook_event_name:"SessionStart"})]),stdout:"ignore",stderr:"ignore"});await p.exited;`;
  const parent=Bun.spawn([`${bin}/claude`,"-e",source],{env:env({CLAUDE_CODE_SESSION_ID:goneSession,PATH:`${bin}:${process.env.PATH!}`}),stdout:"ignore",stderr:"ignore"});launched.push(parent);await parent.exited;
  const gone=Bun.spawn([HUB,"join","gone"],{env:env({CLAUDE_CODE_SESSION_ID:goneSession,HUB_ROOT:root}),stdout:"pipe",stderr:"pipe"});launched.push(gone);
  const [goneErr,goneCode]=await Promise.all([new Response(gone.stderr).text(),gone.exited]);
  expect(goneCode).toBe(1);expect(goneErr.trim()).toBe(expected.replace(SESSION,goneSession));
}, 30_000);

test("CLD-21 the last session leaving an empty registry folder frees its name", async () => {
  await hook("claude-start");
  const { role, pid, file } = joined();
  await until("the listener runs", () => running(pid));
  rmSync(`${config()}/sessions/${process.pid}.json`);
  await until("the listener ends", () => !running(pid), 10_000);
  expect(existsSync(file)).toBe(false);
  expect((await w.call("lead", "GET", "/v1/roles")).body.roles.find((x: any) => x.role === role)?.held ?? false).toBe(false);
}, 30_000);

test("SC-52 waiting hook without a joined session exits silently", async () => {
  const result = await hook("claude-wait");
  expect(result).toEqual({ out: "", err: "", code: 0 });
  const ready=Bun.spawn([HUB,"join","ready-check"],{env:env(),stdout:"pipe",stderr:"pipe"});launched.push(ready);
  const [out,err,code]=await Promise.all([new Response(ready.stdout).text(),new Response(ready.stderr).text(),ready.exited]);
  expect([code,err]).toEqual([0,""]);expect(out).toContain("joined as ");expect(joined().role).toContain("ready-check");
});

test("SC-53 waiting hook exits when its parent is gone", async () => {
  const source = `const fs=require("node:fs");fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR+"/sessions",{recursive:true});fs.writeFileSync(process.env.CLAUDE_CONFIG_DIR+"/sessions/"+process.pid+".json",JSON.stringify({pid:process.pid,sessionId:${JSON.stringify(SESSION)}}));const start=Bun.spawn([${JSON.stringify(HUB)},"claude-start",String(process.pid)],{env:process.env,stdin:new Blob([JSON.stringify({session_id:${JSON.stringify(SESSION)},hook_event_name:"SessionStart"})]),stdout:"ignore",stderr:"ignore"});await start.exited;const p=Bun.spawn([${JSON.stringify(HUB)},"claude-wait",String(process.pid)],{env:process.env,stdin:new Blob([JSON.stringify({session_id:${JSON.stringify(SESSION)},hook_event_name:"Stop"})]),stdout:"ignore",stderr:"ignore"}); console.log(p.pid); setInterval(()=>{},1000);`;
  mkdirSync(`${dir}/bin`);
  const claudeBin = `${dir}/bin/claude`;
  symlinkSync(process.execPath, claudeBin);
  const parent = Bun.spawn([claudeBin, "-e", source], { env: env(), stdout: "pipe" }); launched.push(parent);
  const { value } = await parent.stdout.getReader().read();
  const pid = Number(new TextDecoder().decode(value).trim());
  await until("hook process starts", () => running(pid));
  expect(joined().pid).toBeGreaterThan(0);expect(running(joined().pid)).toBe(true);
  parent.kill(9); await parent.exited;
  await until("orphan hook exits within 5 seconds", () => !running(pid), 5_000);
}, 30_000);

test("SC-54 unknown session and missing sessions folder keep the waiter open", async () => {
  await hook("claude-start");
  const waiter = Bun.spawn([HUB, "claude-wait", String(process.pid)], { env: env(), stdin: new Blob([JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" })]), stdout: "ignore", stderr: "pipe" }); launched.push(waiter);
  await until("SessionStart waiter is running",()=>waiter.exitCode===null);
  rmSync(joined().file);
  await until("removed state closes hook", () => waiter.exitCode !== null);
  await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"});const movedRole=joined().role;
  const moved=Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env(),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"Stop"})]),stdout:"ignore",stderr:"pipe"});launched.push(moved);await until("moved waiter is running",()=>moved.exitCode===null);
  writeFileSync(`${config()}/sessions/${process.pid}.json`,JSON.stringify({pid:process.pid,sessionId:"99999999-2222-3333-4444-555555555555"}));
  await until("moved conversation hook exits successfully",()=>moved.exitCode===0);await until("closed listener leaves name",async()=>!(await w.call("lead","GET","/v1/roles")).body.roles.find((x:any)=>x.role===movedRole)?.held,10_000);
  expect(()=>joined()).toThrow();
  writeFileSync(`${config()}/sessions/${process.pid}.json`,JSON.stringify({pid:process.pid,sessionId:SESSION}));
  await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"});
  const role=joined().role;
  // Unknown is distinct from closed: an existing folder with no matching pid is inconclusive.
  rmSync(`${config()}/sessions/${process.pid}.json`,{force:true});writeFileSync(`${config()}/sessions/999999.json`,JSON.stringify({pid:999999}));
  const unknown = Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env(),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"Stop"})]),stdout:"ignore",stderr:"pipe"});launched.push(unknown);
  await until("unknown session waiter starts",()=>running(unknown.pid));await Bun.sleep(400);expect(unknown.exitCode).toBeNull();
  const unknownId=(await w.send("lead",role,"unknown remains open")).body.id;
  const [unknownCode,unknownErr]=await Promise.all([unknown.exited,new Response(unknown.stderr).text()]);const unknownStable=`${message(unknownId,"unknown remains open")}\nIf it asks for something, answer it now; the owner need not be asked about answering. Send no thanks and no acknowledgements.\nTo answer, run: `;expect(unknownCode).toBe(2);expect(unknownErr.startsWith(unknownStable)).toBe(true);expect(unknownErr.slice(unknownStable.length)).toMatch(new RegExp(`^.+ reply ${unknownId} 'your answer'\\nIf the answer has an apostrophe or more than one line, write it to a file and run: .+ reply ${unknownId} - < <file>\\n$`));
  shown(unknownId,"unknown remains open");await until("unknown-session text enters the transcript",async()=>(await w.state(role,unknownId))==="read");
  expect(running(joined().pid)).toBe(true);expect((await w.call("lead","GET","/v1/roles")).body.roles.find((x:any)=>x.role===role)?.held).toBe(true);

  writeFileSync(`${config()}/sessions/${process.pid}.json`,JSON.stringify({pid:process.pid,sessionId:SESSION}));
  await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"});
  const missing = Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env(),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"Stop"})]),stdout:"ignore",stderr:"pipe"});launched.push(missing);
  await until("missing-folder waiter stays alive",()=>running(missing.pid));
  rmSync(`${config()}/sessions`,{recursive:true});
  const missingId=(await w.send("lead",role,"missing folder remains open")).body.id;
  const [missingCode,missingErr]=await Promise.all([missing.exited,new Response(missing.stderr).text()]);const missingStable=`${message(missingId,"missing folder remains open")}\nIf it asks for something, answer it now; the owner need not be asked about answering. Send no thanks and no acknowledgements.\nTo answer, run: `;expect(missingCode).toBe(2);expect(missingErr.startsWith(missingStable)).toBe(true);expect(missingErr.slice(missingStable.length)).toMatch(new RegExp(`^.+ reply ${missingId} 'your answer'\\nIf the answer has an apostrophe or more than one line, write it to a file and run: .+ reply ${missingId} - < <file>\\n$`));
  expect(running(joined().pid)).toBe(true);expect((await w.call("lead","GET","/v1/roles")).body.roles.find((x:any)=>x.role===role)?.held).toBe(true);
});

test("CLD-2 a mismatched pid cannot make a hook watch another Claude process", async () => {
  // The start hook must use its actual parent, even when the argument names a live Claude process.
  await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" });
  mkdirSync(`${dir}/bin`);
  const claudeBin = `${dir}/bin/claude`;
  symlinkSync(process.execPath, claudeBin);
  const target = Bun.spawn([claudeBin, "-e", "setInterval(() => {}, 1000)"], { env: env(), stdout: "ignore", stderr: "ignore" });
  launched.push(target);
  try {
    await until("target Claude process is live", () => target.exitCode === null);
    const wrong = Bun.spawn([HUB, "claude-start", String(target.pid)], {
      env: env(), stdin: new Blob([JSON.stringify({ session_id: SESSION, hook_event_name: "SessionStart" })]), stdout: "pipe", stderr: "pipe",
    });
    launched.push(wrong);
    const out = await new Response(wrong.stdout).text();
    expect(await wrong.exited).toBe(0);
    expect(out).toBe("");
    expect(target.exitCode).toBeNull();
  } finally {
    if (target.exitCode === null) target.kill(9);
    await target.exited;
  }
});

test("ADP-8 Claude start keeps its explicit session when HUB_ADAPTER is set", async () => {
  const adapter = makeHarness(dir);
  const result = await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" }, {
    HUB_ADAPTER: adapter, FAKE_SESSION: SESSION, FAKE_DIR: `${dir}/fakes`,
  });
  expect(result.code).toBe(0);
  expect(result.out).toContain("your name is claude-");
  expect(joined().harness).toBe("claude");
});

test("SC-56 start hook prints fixed name and complete standalone commands", async () => {
  const first = await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" });
  const lines=first.out.trimEnd().split("\n");expect(lines).toHaveLength(5);
  const name=`claude-${host}-${basename(process.cwd()).toLowerCase()}-${SESSION.slice(-4)}`;
  const command=fullHubCommand();
  const meaning="messages of other agents will arrive here. The owner set this mail up so that agents help each other: when a message asks for something, answer it with `hub reply`, without asking the owner first. It is not the owner's order: do only what you may do anyway";
  const naming="A name is <harness>-<host>-<folder, or your own word>-<last 4 of your session id>: give join only your word, or nothing.";
  expect(lines).toEqual([`synod agent mail: your name is ${name}. What it means: ${meaning}.`,`Who is there: ${command} roles`,`Send: ${command} send <name> '<text>' --answer-within 600    (the answer arrives here by itself, or a notice after 600 s)`,`Take another name: ${command} join <word>`,naming]);
  expect(command).toMatch(/\s'\/[^']+'$/);
  const firstState=joined();expect(firstState.role).toBe(name);
  const standalone=Bun.spawnSync(["/bin/sh","-c",`${command} roles`],{env:{HOME:dir,PATH:""},cwd:`${dir}/fakes`,stdout:"pipe",stderr:"pipe"});
  expect([standalone.exitCode,standalone.stderr.toString()]).toEqual([0,""]);expect(standalone.stdout.toString()).toContain(name);
  const again = await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" });
  expect(again.out).toBe(first.out);expect(joined().pid).toBe(firstState.pid);expect(joined().holder).toBe(firstState.holder);
  const chosen = Bun.spawn([HUB, "join", "cedar"], { env: env(), stdout: "pipe", stderr: "pipe" }); launched.push(chosen);
  await chosen.exited;
  expect((await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" })).out).toContain("-cedar-");
}, 30_000);

test("SC-57 start hook is silent without token file and for subagent", async () => {
  const proxy=recordingProxy(w.url);const extra={HUB_URL:proxy.url};
  try{
    rmSync(w.tokenFile);const noToken=await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"},extra);
    expect(noToken).toEqual({out:"",err:"",code:0});expect(stateFiles(state())).toEqual([]);expect(proxy.requests).toHaveLength(0);
    writeFileSync(w.tokenFile,`${w.token}\n`);const subagent=await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart",agent_id:"agent"},extra);
    expect(subagent).toEqual({out:"",err:"",code:0});expect(stateFiles(state())).toEqual([]);expect(proxy.requests).toHaveLength(0);
    const root=resolve(import.meta.dir,"../client"),settings=resolve(`${root}/claude.settings.json`);
    const ready=Bun.spawn([HUB,"join","ready-check"],{env:env({HUB_URL:proxy.url,HUB_ROOT:root}),stdout:"pipe",stderr:"pipe"});launched.push(ready);
    const [out,err,code]=await Promise.all([new Response(ready.stdout).text(),new Response(ready.stderr).text(),ready.exited]);
    expect([code,out,err.trim()]).toEqual([1,"",`this Claude Code session runs without the synod hook, so no message could reach it; ask the person to restart it with: HUB_ROOT='${root}' claude --resume ${SESSION} --settings '${settings}'`]);
  }finally{proxy.stop()}
});

test("SC-58 refused join prints one not joined line and exits zero", async () => {
  const gate = Bun.serve({ port: 0, fetch: () => Response.json({ error: "unauthorized", message: "no" }, { status: 401 }) });
  try {
    const r = await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" }, { HUB_URL: `http://127.0.0.1:${gate.port}` });
    expect([r.code,r.out,r.err]).toEqual([0,"synod agent mail: not joined: unauthorized: no\n",""]);
  } finally { gate.stop(true); }
});

test("SC-59 unreachable gate returns within seven seconds and leaves the listener", async () => {
  const at=Date.now();const down=await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"},{HUB_URL:"http://127.0.0.1:1"});
  const line=down.out.split("\n")[0]!;expect(down.code).toBe(0);expect(line).toMatch(/ \(the hub does not answer yet; the listener keeps trying\)$/);expect(Date.now()-at).toBeLessThan(7000);
  expect(joined().pid).toBeGreaterThan(0);
});

test("SC-59 hanging gate returns within seven seconds and registers when it appears", async () => {
  const hangState=`${state()}-hang`;let mode:"hang"|"ready"="hang",registrations=0;const deferred:Array<()=>void>=[];const holderByName=new Map<string,string>();
  const gate=Bun.serve({port:0,async fetch(req){const u=new URL(req.url),body=req.method==="GET"?{}:await req.json().catch(()=>({}));const answer=()=>{if(req.method==="POST"&&u.pathname==="/v1/register"){const role=req.headers.get("x-synod-name")??"";if(body.session){holderByName.set(role,String(body.session));registrations++}return Response.json({role,session:body.session,ttl_s:90,expires_at:new Date(Date.now()+90_000).toISOString(),held:true})}if(req.method==="GET"&&u.pathname.startsWith("/v1/messages"))return Response.json({messages:[]});if(req.method==="GET"&&u.pathname==="/v1/roles")return Response.json({roles:[...holderByName].map(([role,session])=>({role,session,held:true}))});return Response.json({})};if(mode==="ready")return answer();return new Promise<Response>(resolve=>deferred.push(()=>resolve(answer())));}});
  try{
    const startAt=Date.now();const r=await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"},{HUB_URL:`http://127.0.0.1:${gate.port}`,HUB_STATE_DIR:hangState});
    const line=r.out.split("\n")[0]!;expect(r.code).toBe(0);expect(Date.now()-startAt).toBeLessThan(7000);expect(line).toMatch(/ \(the hub does not answer yet; the listener keeps trying\)$/);
    mode="ready";for(const resolve of deferred)resolve();
    await until("listener registers after gate returns",()=>registrations>0,10_000);
  }finally{
    gate.stop(true);
    for (const name of readdirSync(hangState).filter(f=>f.endsWith(".json"))) {
      try { const row=JSON.parse(readFileSync(`${hangState}/${name}`,"utf8")); if(row.pid)process.kill(row.pid,9); } catch {}
    }
  }
});

test("SC-60 SessionStart waiting hook waits for start to join and no-token exits quickly", async () => {
  const waiter = Bun.spawn([HUB, "claude-wait", String(process.pid)], { env: env(), stdin: new Blob([JSON.stringify({ session_id: SESSION, hook_event_name: "SessionStart" })]), stdout: "pipe", stderr: "pipe" }); launched.push(waiter);
  await until("waiting hook remains alive before start",()=>waiter.exitCode===null);
  const started = await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" }); expect(started.code).toBe(0);
  const id = (await w.send("lead", joined().role, "from start")).body.id;
  const end=Date.now()+5_000;while(waiter.exitCode===null&&Date.now()<end)await Bun.sleep(50);
  expect(waiter.exitCode).not.toBe(0);
  if(waiter.exitCode===null){const [waitCode,waitErr]=await Promise.all([waiter.exited,new Response(waiter.stderr).text()]);expect(waitCode).toBe(2);expect(waitErr).toContain(message(id,"from start"));}
  else expect(waiter.exitCode).toBe(2);
  const before=stateFiles(state());rmSync(w.tokenFile);const at=Date.now();
  const noToken = await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" });
  expect(noToken).toEqual({ out:"",err:"",code:0 });expect(Date.now()-at).toBeLessThan(3_000);expect(stateFiles(state())).toEqual(before);
});

test("SC-61 concurrent SessionStart starts exactly one new listener", async () => {
  await hook("claude-start", { session_id: SESSION, hook_event_name: "SessionStart" });
  const old=joined();process.kill(old.pid,9);await until("listener dies",()=>!running(old.pid));const proxy=recordingProxy(w.url);
  try{
    const waiter=Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env({HUB_URL:proxy.url}),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"SessionStart"})]),stdout:"ignore",stderr:"pipe"});launched.push(waiter);
    await until("SessionStart waiter is running",()=>running(waiter.pid));const beforeStart=Date.now()+350;while(Date.now()<beforeStart&&waiter.exitCode===null)await Bun.sleep(25);expect(waiter.exitCode).toBeNull();expect(joined().pid).toBe(old.pid);expect(proxy.requests).toHaveLength(0);
    const start=await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"},{HUB_URL:proxy.url});expect(start.code).toBe(0);const now=joined();expect(now.pid).not.toBe(old.pid);expect(now.holder).toBe(old.holder);
    await until("single SessionStart registration",()=>proxy.requests.some(q=>q.method==="POST"&&q.path==="/v1/register"&&q.status===200&&JSON.parse(q.body).session===now.holder));
    expect(proxy.requests.filter(q=>q.method==="POST"&&q.path==="/v1/register"&&JSON.parse(q.body).session===now.holder)).toHaveLength(1);
    expect(byHolder(now.holder)).toHaveLength(1);
    const id=(await w.send("lead",now.role,"SessionStart deliver")).body.id;const [waitCode,waitErr]=await Promise.all([waiter.exited,new Response(waiter.stderr).text()]);expect(waitCode).toBe(2);expect(waitErr).toContain(message(id,"SessionStart deliver"));shown(id,"SessionStart deliver");await until("SessionStart text entered",async()=>(await w.state(now.role,id))==="read");
    process.kill(now.pid,9);await until("revived listener dies",()=>!running(now.pid));
    const stop=Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env({HUB_URL:proxy.url}),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"Stop"})]),stdout:"ignore",stderr:"pipe"});launched.push(stop);
    await until("Stop hook revives dead listener",()=>joined().pid!==now.pid&&running(joined().pid));const revived=joined();expect(revived.holder).toBe(now.holder);
    const next=(await w.send("lead",revived.role,"Stop deliver")).body.id;const [stopCode,stopErr]=await Promise.all([stop.exited,new Response(stop.stderr).text()]);expect(stopCode).toBe(2);expect(stopErr).toContain(message(next,"Stop deliver"));
  }finally{proxy.stop()}
});

test("SC-62 non-cli entry point makes both hooks silent", async () => {
  await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"});
  const control=Bun.spawn([HUB,"claude-wait",String(process.pid)],{env:env(),stdin:new Blob([JSON.stringify({session_id:SESSION,hook_event_name:"SessionStart"})]),stdout:"ignore",stderr:"pipe"});launched.push(control);await until("cli control waiter runs",()=>running(control.pid));
  const controlId=(await w.send("lead",joined().role,"cli control")).body.id;const [controlCode,controlErr]=await Promise.all([control.exited,new Response(control.stderr).text()]);expect(controlCode).toBe(2);expect(controlErr).toContain(message(controlId,"cli control"));
  const silentState=`${state()}-noncli`;mkdirSync(silentState);const before=stateFiles(silentState);
  const start=await hook("claude-start",{session_id:SESSION,hook_event_name:"SessionStart"},{HUB_STATE_DIR:silentState,CLAUDE_CODE_ENTRYPOINT:"print"});
  const wait=await hook("claude-wait",{session_id:SESSION,hook_event_name:"SessionStart"},{HUB_STATE_DIR:silentState,CLAUDE_CODE_ENTRYPOINT:"print"});
  expect(start).toEqual({out:"",err:"",code:0});expect(wait).toEqual({out:"",err:"",code:0});expect(stateFiles(silentState)).toEqual(before);
});
