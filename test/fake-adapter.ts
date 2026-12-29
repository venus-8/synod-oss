#!/usr/bin/env bun
// ADP-4 executable test harness. Files make delivery and entry observable.
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
const [cmd, session, id] = process.argv.slice(2);
const base = `${process.env.FAKE_DIR}/${session}`;
const file = (kind: string) => `${base}.${kind}`;
const lines = (p: string) => existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
switch (cmd) {
  case "name": console.log("fake"); break;
  case "detect": if (process.env.FAKE_SESSION) console.log(process.env.FAKE_SESSION); else process.exit(1); break;
  case "ready": {
    if (existsSync(file("unready"))) { console.log("this session has no hook"); process.exit(1); }
    const barrier=process.env.FAKE_READY_BARRIER;
    if(barrier){mkdirSync(barrier,{recursive:true});writeFileSync(`${barrier}/${process.pid}`,"");const end=Date.now()+5_000;while(readdirSync(barrier).filter(x=>!x.startsWith("ready-")).length<2){if(Date.now()>=end)process.exit(1);await Bun.sleep(5);}}
    break;
  }
  case "deliver": {
    if (existsSync(file("refuses"))) { appendFileSync(file("refused"), `${Date.now()}\n`); process.exit(1); }
    const text = await Bun.stdin.text(); appendFileSync(file("delivered"), JSON.stringify({ id, text }) + "\n"); break;
  }
  case "entered": {
    const delivered = lines(file("delivered")).some(l => { try { return JSON.parse(l).id === id; } catch { return false; } });
    if (!delivered || (!existsSync(file("auto")) && !lines(file("entered")).includes(id!))) process.exit(1); break;
  }
  case "alive": console.log(existsSync(file("closed")) ? "closed" : "open"); break;
  default: process.exit(1);
}
