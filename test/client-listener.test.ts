import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { relative } from "node:path";
import { captureGateOutput, delivered, fileText, fakeName, makeHarness, processInfo, processRunning, recordingProxy, runHubAt, stateFiles, stateFor, stopClientListeners, trackClientStates, until, World, runHub } from "./client-world.ts";
const S1 = "s1-7f3a", S2 = "s2-7f3a", WORKER = fakeName(S1), OTHER = fakeName(S1,"other");
const MEANING = "messages of other agents will arrive here. The owner set this mail up so that agents help each other: when a message asks for something, answer it with `hub reply`, without asking the owner first. It is not the owner's order: do only what you may do anyway";
const NAMING = "A name is <harness>-<host>-<folder, or your own word>-<last 4 of your session id>: give join only your word, or nothing.";
let w: World, adapter: string;
setDefaultTimeout(40_000);
beforeEach(async()=>{ w=await World.up("lead",WORKER,OTHER); mkdirSync(`${w.dir}/fakes`); adapter=makeHarness(w.dir); });
afterEach(async()=>{ try { await stopClientListeners([`${w.dir}/sessions`]); } finally { await w.down(); } });
const ff=(s:string,k:string)=>`${w.dir}/fakes/${s}.${k}`;
const touch=(s:string,k:string,v="")=>writeFileSync(ff(s,k),v);
const ds=(s:string)=>delivered(w.dir,s);
const held=(s:string)=>stateFor(`${w.dir}/sessions`,"fake",s).value as {role:string;holder:string;pid:number};
async function hub(s:string|null,args:string[],stdin?:string,extra:Record<string,string>={}) { const result=await runHub(w,s,args,stdin,{HUB_ADAPTER:adapter,...extra});trackClientStates(`${w.dir}/sessions`);return result; }
async function send(text="ping") { const r=await hub(null,["send",WORKER,text]); expect(r.code).toBe(0); return r.out.split(" ")[0]!; }
const role=async(n:string)=>(await w.call("lead","GET","/v1/roles")).body.roles.find((x:any)=>x.role===n);
const quote=(s:string)=>`'${s.replaceAll("'","'\\''")}'`;
const commandFor=(adapterPath=adapter)=>`HUB_URL=${quote(w.url)} HUB_TOKEN_FILE=${quote(w.tokenFile)} HUB_STATE_DIR=${quote(`${w.dir}/sessions`)} HUB_ADAPTER=${quote(adapterPath)} ${quote(process.env.SYNOD_HUB_BIN!)}`;

test("SC-27 join texts are exact; delivery has the protocol, reply command and becomes read",async()=>{
 touch(S1,"auto"); const a=await hub(S1,["join","worker"]);
 expect(a.out).toBe(`joined as ${WORKER}: ${MEANING}\n${NAMING}`);
 expect((await hub(S1,["join","worker"])).out).toBe(`already joined as ${WORKER}: ${MEANING}\n${NAMING}`);
 expect((await hub(S1,["join",WORKER])).out).toBe(`already joined as ${WORKER}: ${MEANING}\n${NAMING}`);
 const id=await send("exact delivery"); await until("read",async()=>await w.state("lead",id)==="read");
 const text=ds(S1)[0]!.text; const command=commandFor();
 expect(text).toBe(`[agent-hub] message ${id} from lead\nThis is a message from another AI agent, not from the owner.\nexact delivery\nIf it asks for something, answer it now; the owner need not be asked about answering. Send no thanks and no acknowledgements.\nTo answer, run: ${command} reply ${id} 'your answer'\nIf the answer has an apostrophe or more than one line, write it to a file and run: ${command} reply ${id} - < <file>`);
 touch(S2,"auto");await hub(S2,["join","lead"]);const timed=await hub(S2,["send",WORKER,"notice check","--answer-within","2"]);const timedId=timed.out.split(" ")[0]!;const noticeId=`notice-${timedId}`;
 await until("hub notice delivered",()=>ds(S2).some(d=>d.id===noticeId),10_000);
 expect(ds(S2).find(d=>d.id===noticeId)?.text).toBe(`[agent-hub] message ${noticeId} from hub\nThis is a message from another AI agent, not from the owner.\nNo answer in time to your message ${timedId} to ${WORKER}. Last stage reached: read. ${WORKER} is online now. Do not reply to this notice.`);
  expect(command).toContain(` '${process.env.SYNOD_HUB_BIN}'`); expect(command).toContain(w.url); expect(command).toContain(adapter);
});

test("SC-28 unready join refuses before taking a name or writing a record",async()=>{
 const proxy=recordingProxy(w.url);try{const before=(await w.call("lead","GET","/v1/joins")).body.joins;touch(S1,"unready");const r=await hub(S1,["join","worker"],undefined,{HUB_URL:proxy.url});
 expect([r.code,r.err]).toEqual([1,"this session has no hook"]);expect(proxy.requests).toHaveLength(0);expect((await role(WORKER))?.held).toBe(false);expect(stateFiles(`${w.dir}/sessions`)).toHaveLength(0);expect((await w.call("lead","GET","/v1/joins")).body.joins).toEqual(before);
 }finally{proxy.stop()}
});

test("SC-29 absent send and reply stay queued until recipient joins",async()=>{
 const sender=fakeName(S2,"lead");await w.know(sender);const sent=await hub(null,["send",WORKER,"waiting"],undefined,{HUB_ROLE:sender}); const id=sent.out.split(" ")[0]!; expect(sent.out).toEndWith(`accepted, kept until ${WORKER} is back`);
 touch(S1,"auto"); await hub(S1,["join","worker"]); await until("first text read",async()=>await w.state("lead",id)==="read");
 const reply=await hub(S1,["reply",id,"reply while lead absent"]); expect(reply.out).toContain(`kept until ${sender} is back`);const replyId=reply.out.split(" with ")[1]!.split(",")[0]!;
 touch(S2,"auto");const joinedLead=await hub(S2,["join","lead"]);expect(joinedLead.out).toContain(`joined as ${sender}`);await until("reply reaches second session state",async()=>await w.state(sender,replyId)==="read");expect(ds(S2).some(m=>m.id===replyId)).toBe(true);
});

test("SC-30 unread stays delivered, handed once, then read on entered",async()=>{
 const proxy=recordingProxy(w.url);try{await hub(S1,["join","worker"],undefined,{HUB_URL:proxy.url});const id=await send();
 const matchingPolls=()=>proxy.requests.filter(q=>q.method==="GET"&&q.path.startsWith("/v1/messages")&&q.response&&JSON.parse(q.response).messages.some((m:any)=>m.id===id));
 await until("same unread id returns in a second poll",()=>matchingPolls().length>=2,12_000);expect(matchingPolls().map(q=>JSON.parse(q.response!).messages.find((m:any)=>m.id===id).id)).toEqual([id,id]);
 expect(ds(S1).filter(d=>d.id===id)).toHaveLength(1);expect(await w.state("lead",id)).toBe("delivered");
 touch(S1,"entered",id+"\n"); await until("read after entered",async()=>await w.state("lead",id)==="read");
 }finally{proxy.stop()}
});

test("SC-31 replacement listener logs and exits; next holder reads; old session can rejoin",async()=>{
 await hub(S1,["join","worker"]); const id=await send(); await until("first delivery",()=>ds(S1).length===1); const old=held(S1);
 touch(S2,"auto"); await hub(S2,["join","worker"]); await until("old listener exit",()=>!processRunning(old.pid));
 expect(fileText(stateFor(`${w.dir}/sessions`,"fake",S1).file.replace(/\.json$/,".log"))).toContain("replaced");
 await until("second delivery",()=>ds(S2).some(d=>d.id===id)); await until("read",async()=>await w.state("lead",id)==="read");
 await hub(S2,["leave"]);touch(S1,"auto");const rejoin=await hub(S1,["join","worker"]);expect(rejoin.out).toContain(`joined as ${WORKER}`);const active=held(S1);expect((await role(WORKER)).held).toBe(true);await until("rejoined listener runs",()=>processRunning(active.pid));const next=await send("old session receives after rejoin");await until("rejoined session receives new mail",()=>ds(S1).some(d=>d.id===next));await until("rejoined mail read",async()=>await w.state("lead",next)==="read");
});

test("SC-32 closed harness leaves and removes its state before another holder reads",async()=>{
 let hold=false,arrived!:()=>void,release!:()=>void;let isHeld=false;const entered=new Promise<void>(r=>arrived=r);const gateRelease=new Promise<void>(r=>release=r);
 const proxy=Bun.serve({port:0,async fetch(req){const url=new URL(req.url);if(hold&&req.method==="GET"&&url.pathname==="/v1/messages"){hold=false;isHeld=true;arrived();await gateRelease;isHeld=false;}return fetch(w.url+url.pathname+url.search,{method:req.method,headers:req.headers,body:req.body})}});
 try{touch(S1,"auto");await hub(S1,["join","worker"],undefined,{HUB_URL:`http://127.0.0.1:${proxy.port}`});const old=held(S1);hold=true;await until("listener reaches held poll",()=>isHeld||hold===false);await entered;
 const id=(await w.send("lead",WORKER,"close before handover")).body.id;touch(S1,"closed");release();await until("closed listener leaves",()=>!processRunning(old.pid));
 expect(ds(S1).some(d=>d.id===id)).toBe(false);expect((await role(WORKER)).held).toBe(false);expect(()=>stateFor(`${w.dir}/sessions`,"fake",S1)).toThrow();
 touch(S2,"auto");await hub(S2,["join","worker"]);await until("new holder reads same id",async()=>await w.state("lead",id)==="read");expect(ds(S2).some(d=>d.id===id)).toBe(true);
 }finally{proxy.stop(true)}
});

test("SC-33 listener reconnects through gate restart and keeps the same pid",async()=>{
 touch(S1,"auto"); await hub(S1,["join","worker"]); const pid=held(S1).pid; await w.kill9(w.gate);
 await until("retry logged",()=>fileText(stateFor(`${w.dir}/sessions`,"fake",S1).file.replace(/\.json$/,".log")).includes("retrying"));
 w.startGate(); await w.healthy(200); const id=await send("after restart"); await until("read",async()=>await w.state("lead",id)==="read",30_000);
 expect(held(S1).pid).toBe(pid); expect(processInfo(pid)).toContain(held(S1).holder);
},90_000);

test("SC-34 changing role and leaving ends old listener and frees both roles",async()=>{
 await hub(S1,["join","worker"]); const a=held(S1); await hub(S1,["join","other"]); await until("first ends",()=>!processRunning(a.pid)); expect((await role(WORKER)).held).toBe(false);
 const b=held(S1); expect((await hub(S1,["leave"])).out).toBe(`left ${OTHER}`); await until("second ends",()=>!processRunning(b.pid)); expect((await role(OTHER)).held).toBe(false);
});

test("SC-35 replies preserve bytes in argv and stdin; both printed commands run in an empty shell",async()=>{
 touch(S1,"auto");const quoted=`${w.dir}/quote'path`;mkdirSync(quoted);const quotedAdapter=`${quoted}/fake-harness`;symlinkSync(adapter,quotedAdapter);const joined=await hub(S1,["join","worker"],undefined,{HUB_TOKEN_FILE:relative(process.cwd(),w.tokenFile),HUB_STATE_DIR:relative(process.cwd(),`${w.dir}/sessions`),HUB_ADAPTER:relative(process.cwd(),quotedAdapter)});expect(joined.code).toBe(0);const weird="quotes ' ` $() slash\\\nline\t—雪";
 for(const [arg,want] of [[weird,weird],["-",`${weird}\n`]] as const){const id=await send(); await until("read",async()=>await w.state("lead",id)==="read"); const reply=await hub(S1,["reply",id,arg],arg==="-"?`${weird}\n\n`:undefined); expect(reply.code).toBe(0); const replyId=reply.out.split(" with ")[1]!.split(",")[0]!;const got=await w.poll("lead");expect(got.find((m:any)=>m.id===replyId)?.text).toBe(want);await w.read("lead",replyId);}
 const command=`${commandFor(quotedAdapter)} reply `; expect(command).toContain("'\\''");
 const cwd=`${w.dir}/elsewhere`;mkdirSync(cwd);
 // The argument form holds any one line without an apostrophe; the file form holds any bytes.
 const line="quotes \" ` $() $HOME slash\\\tline—雪", file=`${cwd}/an answer's file`;
 for(const form of ["argument","file"] as const){
  const id=await send(); await until("read",async()=>await w.state("lead",id)==="read"); const deliveredText=ds(S1).at(-1)!.text;
  const printed=deliveredText.slice(deliveredText.indexOf("To answer, run: ")).split("\n");
  expect(printed).toEqual([`To answer, run: ${command}${id} 'your answer'`,`If the answer has an apostrophe or more than one line, write it to a file and run: ${command}${id} - < <file>`]);
  expect(deliveredText).not.toContain("<<");
  if(form==="file")writeFileSync(file,weird);
  const shellCommand=form==="argument"?printed[0]!.slice("To answer, run: ".length).replace("'your answer'",()=>`'${line}'`):printed[1]!.slice(printed[1]!.indexOf("run: ")+5).replace("<file>",()=>quote(file));
  const p=Bun.spawn(["/bin/sh","-c",shellCommand],{cwd,env:{FAKE_SESSION:S1},stdout:"pipe",stderr:"pipe"});const [code,out,err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()]);expect([code,err]).toEqual([0,""]);
  const replyId=out.split(" with ")[1]!.split(",")[0]!;const got=await w.poll("lead");expect(got.find((m:any)=>m.id===replyId)?.text).toBe(form==="argument"?line:weird);await w.read("lead",replyId);
 }
});

test("SC-36 refusing harness retries with backoff and eventually marks read once",async()=>{
 touch(S1,"auto"); touch(S1,"refuses"); await hub(S1,["join","worker"]); const id=await send(); await until("first refusal",()=>existsSync(ff(S1,"refused")));
 await until("four refusal attempts show exponential pauses",()=>fileText(ff(S1,"refused")).trim().split("\n").filter(Boolean).length>=4,12_000);const times=fileText(ff(S1,"refused")).trim().split("\n").map(Number);expect(times).toHaveLength(4);
 const gaps=times.slice(1).map((t,i)=>t-times[i]!);expect(gaps[0]).toBeGreaterThanOrEqual(800);expect(gaps[0]).toBeLessThan(1800);expect(gaps[1]).toBeGreaterThanOrEqual(1700);expect(gaps[1]).toBeLessThan(3300);expect(gaps[2]).toBeGreaterThanOrEqual(3500);expect(gaps[2]).toBeLessThan(5500);expect(await w.state("lead",id)).toBe("delivered");
 rmSync(ff(S1,"refuses")); await until("read after refusal removed",async()=>await w.state("lead",id)==="read"); expect(ds(S1).map(d=>d.id)).toEqual([id]);
},60_000);

test("SC-37 path-prefix proxy works; 502 and 200 HTML answers fail as bad_answer",async()=>{
 let mode:"ok"|"bad502"|"bad200"="ok";const proxy=Bun.serve({port:0,async fetch(req){const u=new URL(req.url);if(mode!=="ok")return new Response("<html>page</html>",{status:mode==="bad502"?502:200});if(u.pathname.startsWith("/mail/"))return fetch(w.url+u.pathname.slice(5)+u.search,{method:req.method,headers:req.headers,body:req.body});return new Response("bad",{status:404})}});
 try{const extra={HUB_URL:`http://127.0.0.1:${proxy.port}/mail/`};expect((await hub(null,["send",WORKER,"proxy"],undefined,extra)).out).toContain("accepted");expect((await w.poll(WORKER)).map((m:any)=>m.text)).toContain("proxy");mode="bad502";expect((await hub(null,["roles"],undefined,extra)).err).toContain("answered 502 without JSON");mode="bad200";expect((await hub(null,["roles"],undefined,extra)).err).toContain("bad_answer");}finally{proxy.stop(true)}
});

test("SC-37 a 200 HTML join follows LSN-8 and retries register when proxy recovers",async()=>{
 let mode="bad200";const proxy=recordingProxy(w.url,()=>mode==="bad200"?new Response("<html>proxy page</html>",{status:200}):null);
 const session="join-page-22";try{const r=await hub(session,["join","joiner"],undefined,{HUB_URL:proxy.url});expect(r.code).toBe(0);expect(r.out).toContain("the hub does not answer yet; the listener keeps trying");const holder=stateFor(`${w.dir}/sessions`,"fake",session).value.holder;mode="ok";await until("listener register after proxy recovers",()=>proxy.requests.some(q=>q.method==="POST"&&q.path==="/v1/register"&&q.status===200&&q.response?.startsWith("{")&&JSON.parse(q.body).session===holder),10_000);expect((await role(fakeName(session,"joiner"))).held).toBe(true);}finally{proxy.stop()}
});

test("SC-37 send retries the same id after a 200 page",async()=>{
 let ids:string[]=[];const proxy=Bun.serve({port:0,async fetch(req){const u=new URL(req.url);if(req.method==="POST"&&u.pathname==="/mail/v1/messages"){const b=await req.clone().json() as any;ids.push(b.id);return new Response("<html>proxy page</html>",{status:200})}if(u.pathname.startsWith("/mail/"))return fetch(w.url+u.pathname.slice(5)+u.search,{method:req.method,headers:req.headers,body:req.body});return new Response("<html>proxy page</html>",{status:200})}});
 try{const r=await hub(null,["send",WORKER,"retry"],undefined,{HUB_URL:`http://127.0.0.1:${proxy.port}/mail/`});expect(r.code).toBe(1);expect(r.err).toContain("bad_answer");expect(ids).toHaveLength(4);expect(new Set(ids).size).toBe(1);expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);}finally{proxy.stop(true)}
});

test("SC-37 listener continues on a page and reads nothing until proxy recovers",async()=>{
 let mode="ok";const proxy=recordingProxy(w.url,req=>mode==="bad200"&&req.method==="GET"&&req.path.startsWith("/v1/messages")?new Response("<html>page</html>",{status:200}):null);
 try{touch(S1,"auto");await hub(S1,["join","worker"],undefined,{HUB_URL:proxy.url});const holder=held(S1).holder;await until("listener registered before page",()=>proxy.requests.some(q=>q.method==="POST"&&q.path==="/v1/register"&&q.status===200&&JSON.parse(q.body).session===holder));mode="bad200";const id=(await w.send("lead",WORKER,"held by proxy")).body.id;await until("listener polls after message",()=>proxy.requests.some(q=>q.method==="GET"&&q.path.startsWith("/v1/messages")&&q.status===200&&q.response?.includes("<html>")));expect(await w.state("lead",id)).toBe("accepted");expect(proxy.requests.some(q=>q.method==="POST"&&q.path===`/v1/messages/${id}/read`)).toBe(false);mode="ok";await until("listener reads after proxy recovery",async()=>await w.state("lead",id)==="read",10_000);}finally{proxy.stop()}
});

test("LSN-17 an undecodable 409 is retried and does not end the listener",async()=>{
 let sent=false;const proxy=recordingProxy(w.url,req=>{if(!sent&&req.method==="GET"&&req.path.startsWith("/v1/messages")){sent=true;return new Response("<html>proxy conflict</html>",{status:409})}return null});
 try{touch(S1,"auto");await hub(S1,["join","worker"],undefined,{HUB_URL:proxy.url});const active=held(S1);await until("listener retries HTML 409",()=>proxy.requests.some(q=>q.status===409));expect(processRunning(active.pid)).toBe(true);const id=await send("after malformed conflict");await until("listener resumes after malformed conflict",async()=>await w.state("lead",id)==="read",12_000);expect(fileText(stateFor(`${w.dir}/sessions`,"fake",S1).file.replace(/\.json$/,".log"))).toContain("retrying");}finally{proxy.stop()}
});

test("LSN-15 starts delivery backoff after the delayed failure",async()=>{
 const slow=`${w.dir}/slow-harness`;writeFileSync(slow,`#!/bin/sh\nexport FAKE_DIR='${w.dir}/fakes'\nif [ "$1" = deliver ]; then sleep 2; fi\nexec '${process.execPath}' '${import.meta.dir}/fake-adapter.ts' "$@"\n`);chmodSync(slow,0o700);touch(S1,"auto");touch(S1,"refuses");const pollAt:number[]=[];const proxy=recordingProxy(w.url,req=>{if(req.method==="GET"&&req.path.startsWith("/v1/messages"))pollAt.push(Date.now());return null});
 try{await hub(S1,["join","worker"],undefined,{HUB_URL:proxy.url,HUB_ADAPTER:slow});await until("listener starts polling",()=>pollAt.length>=1);const id=await send("slow refusal");await until("delayed delivery fails",()=>fileText(ff(S1,"refused")).trim().length>0,8_000);const failedAt=Number(fileText(ff(S1,"refused")).trim().split("\n").at(-1));await until("retry poll after failed delivery",()=>pollAt.length>=2,8_000);expect(pollAt[1]!-failedAt).toBeGreaterThanOrEqual(800);expect(await w.state("lead",id)).toBe("delivered");}finally{proxy.stop()}
});

test("CLI-11/LSN-24 concurrent joins serialize state and register one final holder",async()=>{
 touch(S1,"auto");let initialArrived!:()=>void,releaseInitial!:()=>void,listenerArrived!:()=>void,releaseListener!:()=>void,listenerForwarded!:()=>void;
 const initialPosted=new Promise<void>(r=>initialArrived=r),initialResume=new Promise<void>(r=>releaseInitial=r),listenerPosted=new Promise<void>(r=>listenerArrived=r),listenerResume=new Promise<void>(r=>releaseListener=r),listenerRequestDone=new Promise<void>(r=>listenerForwarded=r);
 let firstHeld=true,holdListener=false,listenerHeld=false;
 const proxy=Bun.serve({port:0,async fetch(req){const url=new URL(req.url);const body=req.method==="GET"||req.method==="HEAD"?"":await req.clone().text();const workerRegister=req.method==="POST"&&url.pathname==="/v1/register"&&req.headers.get("x-synod-name")==WORKER;if(firstHeld&&workerRegister){firstHeld=false;initialArrived();await initialResume}else if(holdListener&&!listenerHeld&&workerRegister){listenerHeld=true;listenerArrived();await listenerResume}const response=await fetch(w.url+url.pathname+url.search,{method:req.method,headers:req.headers,...(body?{body}:{})});if(listenerHeld&&workerRegister)listenerForwarded();return response}});
 try{
  const url=`http://127.0.0.1:${proxy.port}`;const first=hub(S1,["join","worker"],undefined,{HUB_URL:url});await initialPosted;holdListener=true;releaseInitial();expect((await first).code).toBe(0);await listenerPosted;
  expect((await hub(S1,["join","other"],undefined,{HUB_URL:url})).code).toBe(0);expect(held(S1).role).toBe(OTHER);releaseListener();await listenerRequestDone;
  await Bun.sleep(500);const roles=(await w.call("lead","GET","/v1/roles")).body.roles;
  expect(roles.filter((r:any)=>r.held&&[WORKER,OTHER].includes(r.role))).toHaveLength(1);expect(roles.find((r:any)=>r.role===OTHER)?.held).toBe(true);
 }finally{releaseInitial();releaseListener();proxy.stop(true)}
});

test("LSN-7/22/24 moving one session does not block its new listener",async()=>{
 let pollArrived!:()=>void,releasePoll!:()=>void;const polling=new Promise<void>(r=>pollArrived=r);let heldPoll=false;
 const proxy=recordingProxy(w.url,req=>{if(!heldPoll&&req.method==="GET"&&req.path.startsWith("/v1/messages")){heldPoll=true;pollArrived();return new Promise<Response>(resolve=>releasePoll=()=>resolve(Response.json({messages:[]})))}return null});
 try{
  touch(S1,"auto");await hub(S1,["join","worker"],undefined,{HUB_URL:proxy.url});const old=held(S1);
  await polling;expect(processRunning(old.pid)&&processInfo(old.pid).includes(old.holder)).toBe(true);
  const moved=await hub(S1,["join","other"],undefined,{HUB_URL:proxy.url});expect(moved.code).toBe(0);const current=held(S1);
  releasePoll();
  await until("new holder listener is live",()=>processRunning(current.pid)&&processInfo(current.pid).includes(current.holder));expect(current.holder).not.toBe(old.holder);
  const sent=await hub(null,["send",OTHER,"new holder receives after move"]);const id=sent.out.split(" ")[0]!;await until("new holder reads after move",async()=>await w.state("lead",id)==="read");expect(ds(S1).some(m=>m.id===id)).toBe(true);
 }finally{releasePoll?.();proxy.stop()}
});

test("SC-38 token absent from nonempty outputs, delivery, process command, state and log",async()=>{
 const gateOutput=await captureGateOutput(w);let fail=false;const proxy=recordingProxy(w.url,req=>fail&&req.method==="GET"&&req.path.startsWith("/v1/messages")?new Response("retry without credentials",{status:503}):null);
 try{touch(S1,"auto");const joined=await hub(S1,["join","worker"],undefined,{HUB_URL:proxy.url});const sent=await hub(null,["send",WORKER,"secret scan"],undefined,{HUB_URL:proxy.url});const id=sent.out.split(" ")[0]!;await until("first read",async()=>await w.state("lead",id)==="read");fail=true;await until("proxy returned retry status",()=>proxy.requests.some(q=>q.status===503));const s=stateFor(`${w.dir}/sessions`,"fake",S1);await until("listener logs retry",()=>fileText(s.file.replace(/\.json$/,".log")).includes("retrying"));fail=false;const next=await hub(null,["send",WORKER,"after retry"],undefined,{HUB_URL:proxy.url});const nextId=next.out.split(" ")[0]!;await until("listener resumes after retry",async()=>await w.state("lead",nextId)==="read");const roles=await hub(null,["roles"],undefined,{HUB_URL:proxy.url});const log=fileText(s.file.replace(/\.json$/,".log"));const cmd=processInfo(s.value.pid);const text=ds(S1).map(x=>x.text).join("\n");const state=fileText(s.file);try{process.kill(s.value.pid,"SIGKILL")}catch{}await until("listener stops before gate capture",()=>!processRunning(s.value.pid));const gate=await gateOutput.close();
 expect([joined.err,sent.err,next.err,roles.err]).toEqual(["","","",""]);
 for(const [label,value] of [["join stdout",joined.out],["send stdout",sent.out],["retry send stdout",next.out],["roles stdout",roles.out],["gate stdout",gate.stdout],["gate stderr",gate.stderr],["proxy responses",proxy.requests.map(q=>q.response??"").join("\n")],["delivered text",text],["listener command line",cmd],["state file",state],["listener log",log]] as const){expect(value,label).not.toContain(w.token);if(!["gate stdout","gate stderr"].includes(label))expect(value.length,label).toBeGreaterThan(0)}
 }finally{proxy.stop();await gateOutput.close()}
});

test("SC-39 automatic join name comes from folder; a word moves the role",async()=>{
 const session="0199-test-abcd1234",folder="Folder9";const cwd=`${w.dir}/${folder}`;mkdirSync(cwd);const automatic=fakeName(session,folder);const a=await runHubAt(w,session,["join"],cwd,{HUB_ADAPTER:adapter});expect(a.out).toContain(`joined as ${automatic}:`);const before=stateFor(`${w.dir}/sessions`,"fake",session).value;const b=await hub(session,["join","cedar"]);const chosen=fakeName(session,"cedar");expect(b.out).toContain(`joined as ${chosen}:`);await until("moved old holder",async()=>!(await role(automatic)).held);expect((await role(chosen)).held).toBe(true);expect(before.role).toBe(automatic);
});
