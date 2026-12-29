import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { byHolder, delivered, fakeName, makeHarness, processInfo, processRunning, recordingProxy, stateFiles, stateFor, stopClientListeners, trackClientStates, until, World, runHub, host } from "./client-world.ts";
const S1="s1-7f3a", S2="s2-7f3a", WORKER=fakeName(S1), OTHER=fakeName(S1,"other"); let w:World, adapter:string;
setDefaultTimeout(40_000);
beforeEach(async()=>{w=await World.up("lead",WORKER,OTHER);mkdirSync(`${w.dir}/fakes`);adapter=makeHarness(w.dir)});
afterEach(async()=>{try{await stopClientListeners([`${w.dir}/sessions`])}finally{await w.down()}});
const state=(s:string)=>stateFor(`${w.dir}/sessions`,"fake",s), deliveredFor=(s:string)=>delivered(w.dir,s);

test("CLI-10 state lock sentinels are private", async()=>{
 await hub(S1,["join","worker"]);
 const sentinel=state(S1).file.replace(/([^/]+)$/, ".$1.lock");
 expect(statSync(sentinel).mode & 0o777).toBe(0o600);
});
async function hub(s:string|null,args:string[],extra:Record<string,string>={}){const r=await runHub(w,s,args,undefined,{HUB_ADAPTER:adapter,...extra});trackClientStates(`${w.dir}/sessions`);return r}
const lead=async()=> (await w.call("lead","GET","/v1/roles")).body.roles;
async function untilRead(id:string){await until("message read",async()=>await w.state("lead",id)==="read")}

test("SC-41 joins prints every tab row, filters, and no joins",async()=>{
 const sessions=[S1,S2,"s3-41dd"],words=["worker","other","third"];
 for(let i=0;i<sessions.length;i++){await hub(sessions[i]!,["join",words[i]!]);await hub(sessions[i]!,["leave"])}
 const journal=(await w.call("lead","GET","/v1/joins")).body.joins as any[];const expected=journal.map(x=>[x.first_seen,x.name,x.harness,x.host,x.folder,x.session].map(v=>String(v??"").replace(/\p{Cc}/gu," ")||"-").join("\t"));
 const all=await hub(null,["joins"]);expect(all.out.split("\n")).toEqual(expected);
 const filter=await hub(null,["joins",S2]);expect(filter.out.split("\n")).toEqual(expected.filter(line=>line.includes(S2)));
 expect((await hub(null,["joins","no-such-filter"])).out).toBe("no joins");
});

test("SC-42 roles lists multiple held and absent names in sorted full rows",async()=>{
 await hub(S1,["join","zulu"]);await hub(S2,["join","alpha"]);await hub("s3-42dd",["join","middle"]);
 const rows=(await w.call("lead","GET","/v1/roles")).body.roles as any[];
 const check=(out:string,expected:any[])=>{const lines=out.split("\n");expect(lines.map(x=>x.split("\t")[0])).toEqual(expected.map(x=>x.role).sort());for(const line of lines){const [name,status,last]=line.split("\t");const row=expected.find(x=>x.role===name)!;expect(status).toBe(row.held?`held (${row.harness})`:"absent");if(row.held&&row.last_seen)expect(last).toMatch(/^last seen \d{4}-\d{2}-\d{2}T/);else expect(last).toBeUndefined();}};
 check((await hub(null,["roles"])).out,rows.filter(r=>r.held));check((await hub(null,["roles","--all"])).out,rows);
});

test("SC-43 next hub command revives a killed listener and receives",async()=>{
 await hub(S1,["join","worker"]);const first=state(S1).value as any;process.kill(first.pid,"SIGKILL");await until("listener dead",()=>!processRunning(first.pid));await hub(S1,["roles"]);const revived=state(S1).value as any;
 expect(revived.pid).not.toBe(first.pid);expect(revived.holder).toBe(first.holder);expect(processInfo(revived.pid)).toContain(revived.holder);const id=(await hub(null,["send",WORKER,"revived"])).out.split(" ")[0]!;touch(`${w.dir}/fakes/${S1}.auto`);await untilRead(id);
});

test("SC-44 revive cannot retake another holder with live or expired own TTL",async()=>{
 await hub(S1,["join","worker"]);const first=state(S1).value as any;process.kill(first.pid,"SIGKILL");await until("old listener dead",()=>!processRunning(first.pid));
 // Let the first holder's explicit TTL elapse before the replacement registers.
 await w.call(WORKER,"POST","/v1/register",{session:first.holder,harness:"fake",ttl_s:1});await Bun.sleep(1200);
 const s2="s2-7f3a";writeFileSync(`${w.dir}/fakes/${s2}.auto`,"");await hub(s2,["join","worker"]);await hub(S1,["roles"]);const revived=state(S1).value;
 await until("revived loser exits",()=>!processRunning(revived.pid));expect((await w.call("lead","GET","/v1/roles")).body.roles.find((x:any)=>x.role===WORKER).held).toBe(true);
 const id=(await hub(null,["send",WORKER,"second owns it"])).out.split(" ")[0]!;await untilRead(id);expect(deliveredFor(S1)).toHaveLength(0);expect(deliveredFor(s2).some(x=>x.id===id)).toBe(true);
 await hub(S1,["join","other"]);const live=state(S1).value as any;process.kill(live.pid,"SIGKILL");await until("live-ttl listener dead",()=>!processRunning(live.pid));
 await w.call(OTHER,"POST","/v1/register",{session:live.holder,harness:"fake",ttl_s:60});writeFileSync(`${w.dir}/fakes/${s2}.auto`,"");await hub(s2,["join","other"]);await hub(S1,["roles"]);const contender=state(S1).value;
 await until("live-ttl contender loses",()=>!processRunning(contender.pid));expect((await w.call("lead","GET","/v1/roles")).body.roles.find((x:any)=>x.role===OTHER).held).toBe(true);const liveId=(await hub(null,["send",OTHER,"live ttl owner"])).out.split(" ")[0]!;await until("live-ttl owner gets mail",()=>deliveredFor(s2).some(x=>x.id===liveId));expect(deliveredFor(S1).some(x=>x.id===liveId)).toBe(false);
});

test("SC-45 defaults to ~/.synod and names missing token file",async()=>{
 mkdirSync(`${w.dir}/.synod`);writeFileSync(`${w.dir}/.synod/token`,`${w.token}\n`,{mode:0o600});writeFileSync(`${w.dir}/.synod/url`,`${w.url}\n`);
 expect((await hub(null,["send",WORKER,"from config"],{HUB_URL:"",HUB_TOKEN_FILE:""})).out).toContain("accepted");expect((await w.poll(WORKER)).map((m:any)=>m.text)).toContain("from config");
 rmSync(`${w.dir}/.synod/token`);const missing=await hub(null,["roles"],{HUB_URL:"",HUB_TOKEN_FILE:""});expect([missing.code,missing.err]).toEqual([1,`no hub token in ${w.dir}/.synod/token`]);
});

test("GEN-5 redacts a token echoed by a proxy",async()=>{
 let mode:"token"|"bad200"|"bad502"="token";const proxy=recordingProxy(w.url,req=>{if(req.method==="GET"&&req.path==="/v1/roles"){if(mode==="token")return Response.json({error:"proxy_error",message:`credential ${w.token}`},{status:502});if(mode==="bad200")return new Response("{",{status:200});return new Response(new Uint8Array([0xff]),{status:502})}return null});
 try{const first=await hub(null,["roles"],{HUB_URL:proxy.url});expect(first.err).not.toContain(w.token);expect(first.err).toContain("credential [redacted]");}finally{proxy.stop()}
});

test("CLI-7/9 keep HTTP status when JSON is incomplete or not UTF-8",async()=>{
 let mode:"bad200"|"bad502"="bad200";const proxy=recordingProxy(w.url,req=>req.method==="GET"&&req.path==="/v1/roles"?mode==="bad200"?new Response("{",{status:200}):new Response(new Uint8Array([0xff]),{status:502}):null);
 try{expect((await hub(null,["roles"],{HUB_URL:proxy.url})).err).toContain("answered 200 without JSON");mode="bad502";expect((await hub(null,["roles"],{HUB_URL:proxy.url})).err).toContain("answered 502 without JSON");}finally{proxy.stop()}
});

test("CLI-6/20/22 reject over-budget redirects, empty text and nonfinite durations",async()=>{
 let hops=0;const proxy=recordingProxy(w.url,req=>{if(req.method==="GET"&&req.path==="/v1/roles"){hops++;return new Response(null,{status:302,headers:{location:"/next"}})}return null});
 const messages=recordingProxy(w.url);
 try{const redirect=await hub(null,["roles"],{HUB_URL:proxy.url});expect(redirect.code).toBe(1);expect(hops).toBe(1);const empty=await hub(null,["send",WORKER,""],{HUB_URL:messages.url});const infinite=await hub(null,["send",WORKER,"x","--answer-within","inf"],{HUB_URL:messages.url});expect([empty.code,infinite.code]).toEqual([1,1]);expect(empty.err).toContain("usage: hub");expect(infinite.err).toContain("usage: hub");expect(messages.requests.filter(q=>q.method==="POST"&&q.path==="/v1/messages")).toHaveLength(0);}finally{proxy.stop();messages.stop()}
});

test("ADP-2 a non-detecting external adapter falls through to Codex",async()=>{
 const broken=`${w.dir}/broken-adapter`;writeFileSync(broken,"#!/bin/sh\n[ \"$1\" = name ] && { echo fake; exit 0; }\nexit 1\n");chmodSync(broken,0o700);const id="00000000-0000-7000-8000-000000000001";const joined=await hub(null,["join","worker"],{HUB_ADAPTER:broken,CODEX_THREAD_ID:id});expect(joined.code).toBe(0);expect(joined.out).toContain("joined as codex-");expect(stateFor(`${w.dir}/sessions`,"codex",id).value.harness).toBe("codex");
});

test("SC-46 two simultaneous revives leave one process whose command includes holder",async()=>{
 const proxy=recordingProxy(w.url);try{await hub(S1,["join","worker"],{HUB_URL:proxy.url});const first=state(S1).value as any;await until("join and listener registrations settle",()=>{const requests=proxy.requests.filter(q=>q.method==="POST"&&q.path==="/v1/register"&&JSON.parse(q.body).session===first.holder);return requests.length>=2&&requests.every(q=>q.status===200)});const baseline=proxy.requests.filter(q=>q.method==="POST"&&q.path==="/v1/register"&&JSON.parse(q.body).session===first.holder).length;process.kill(first.pid,"SIGKILL");await until("listener dead",()=>!processRunning(first.pid));
 const race=`${w.dir}/race`;mkdirSync(race);const [a,b]=await Promise.all([hub(S1,["roles"],{HUB_URL:proxy.url,FAKE_READY_BARRIER:race}),hub(S1,["roles"],{HUB_URL:proxy.url,FAKE_READY_BARRIER:race})]);expect([a.code,b.code]).toEqual([0,0]);expect([a.err,b.err]).toEqual(["",""]);
 const current=state(S1).value as any;await until("revived pid is live",()=>current.pid!==first.pid&&processRunning(current.pid));const matches=processInfo(current.pid);expect(matches).toContain(current.holder);
 const registers=()=>proxy.requests.filter(q=>q.method==="POST"&&q.path==="/v1/register"&&JSON.parse(q.body).session===current.holder).slice(baseline);await until("revived listener registration is answered",()=>registers().some(q=>q.status!==undefined));const requests=registers();expect(requests).toHaveLength(1);expect(requests[0]!.status).toBe(200);expect(state(S1).value.pid).toBe(current.pid);
 expect(byHolder(current.holder)).toHaveLength(1);
 }finally{proxy.stop()}
});

function touch(path:string){writeFileSync(path,"")}
