import { chromium } from "@playwright/test"; import { readFileSync, mkdtempSync } from "node:fs"; import { execSync } from "node:child_process";
const S="/tmp/claude-0/s/990314638959/scratchpad", dir=mkdtempSync(S+"/chrome-");
const b=await chromium.connectOverCDP("http://127.0.0.1:9333"); const c=b.contexts()[0];
const p=await c.newPage(); const hits=[]; p.on("request",r=>{if(r.url().includes("/files/"))hits.push(r.url().slice(-8))});
await p.goto("http://10.78.0.1:7990/#join="+readFileSync(S+"/283-join","utf8"));
await p.waitForTimeout(1500); const connect=p.getByRole("button",{name:"Connect"}); if(await connect.count()) await connect.click();
await p.getByRole("button",{name:/Download/}).or(p.getByRole("link",{name:/Download/})).first().click();
await p.waitForTimeout(5000);
const m=await c.newPage(); await m.goto("chrome://downloads"); await m.waitForTimeout(1500);
const text=async()=>(await m.locator("downloads-item").first().locator(".description, #description, #progress, #tag, #file-link, #name").allInnerTexts()).join(" ").replace(/\s+/g," ");
const act=async(n)=>{ await m.locator("downloads-item").first().locator("cr-icon-button:visible").last().click(); await m.waitForTimeout(500); await m.screenshot({path:S+"/283m.png"}); await m.locator(".dropdown-item:visible").filter({hasText:n}).first().click(); };
const tcp=()=>execSync("ss -tno dst 10.78.0.1 | grep -v \"ESTAB 0 \\|^State\" ; nsenter --net=/run/netns/bb283-pc2 ss -tno dst 10.78.0.2 | awk '$3>0' | grep -v ^State || true").toString().trim().replace(/\n/g," | ");
await m.screenshot({path:S+"/283.png"}); console.log("running:",await text(),"\n ",tcp());
await act("Pause");
const t0=Date.now(); const wait=+process.argv[2];
for(let i=0;i<=wait;i+=30){ console.log(Math.round((Date.now()-t0)/1000)+"s paused:",await text(),"\n ",tcp()); await m.waitForTimeout(30000);}
await act("Resume"); await m.waitForTimeout(3000);
console.log("resumed:",await text(),"\n ",tcp());
for(let i=0;i<60&&!/Show in|Delete|Remove from/i.test(await text());i++) await m.waitForTimeout(2000); console.log("end:",await text()); await b.close();
