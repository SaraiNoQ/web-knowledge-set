import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openDatabase } from "../../dist-server/server/db.js";

const data = await mkdtemp(join(tmpdir(),"zhiye-rust-fixture-"));
const binary = resolve("experiments/rust-desktop/target/release/zhiye-rust-prototype" + (process.platform==="win32"?".exe":""));
const children = [];
async function launch(cmd,args,env={}) {
  const child = spawn(cmd,args,{env:{...process.env,...env},stdio:["pipe","pipe","inherit"]});
  children.push(child);
  let value="";
  const endpoint = await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error("startup timeout")),30000);
    child.once("error",err=>{clearTimeout(timer);reject(err)});
    child.once("exit",code=>{clearTimeout(timer);reject(new Error("early exit "+code))});
    child.stdout.on("data",data=>{
      value += data.toString();
      const m=value.match(/ZHIYE_READY (http:\/\/127\.0\.0\.1:\d+\/launch\?token=[\w-]+)\r?\n/);
      if(m){clearTimeout(timer);resolve(m[1]);}
    });
  });
  return {child,endpoint,origin:new URL(endpoint).origin};
}
async function stop(child){
  if(child.exitCode!==null)return;
  child.stdin.write("ZHIYE_SHUTDOWN\n");
  await once(child,"exit");
}
async function response(s,path,headers={},method="GET"){
  const res=await fetch(s.origin+path,{headers,method,redirect:"manual"});
  return {status:res.status,body:await res.json(),epoch:res.headers.get("x-zhiye-data-epoch"),cache:res.headers.get("cache-control"),csp:res.headers.get("content-security-policy")};
}
try {
  await writeFile(join(data,".rust-prototype-fixture"),"fixture-only\n");
  const d=openDatabase(data);
  d.setDesktopTheme("paper-ink");
  d.setOnboarding(true,0);
  const doc=d.createBrowserExtensionClip({sourceUrl:"https://example.org/article",title:"中文 Markdown",author:"Author",publishedAt:null,markdown:"# Hello\n测试 **bold**"});
  d.close();
  const node=await launch(process.execPath,["dist-server/server/index.js"],{KB_DATA_DIR:data,KB_STATIC_DIR:resolve("dist"),KB_DESKTOP:"1",KB_DEV:"0",KB_TRUST_LOCALHOST:"0",KB_PORT:"0",KB_BOOTSTRAP_TOKEN:"",NODE_ENV:"production"});
  // Close Node before Rust opens DB, preventing two services from owning one library.
  async function check(s){
    const before=await response(s,"/api/settings/onboarding");
    assert.equal(before.status,401);assert.ok(before.epoch);
    const wrong=await fetch(s.origin+"/launch?token=invalid",{redirect:"manual"});
    assert.equal(wrong.status,401);
    const launch=await fetch(s.endpoint,{redirect:"manual"});
    assert.equal(launch.status,302);
    const cookie=launch.headers.get("set-cookie");assert.match(cookie,/HttpOnly; SameSite=Strict; Path=\//);
    assert.equal((await fetch(s.endpoint,{redirect:"manual"})).status,401);
    const headers={cookie:cookie.split(";")[0]};
    const invalid=await response(s,"/api/settings/onboarding?bad=1",headers);assert.equal(invalid.status,400);
    const extension=await response(s,"/api/settings/onboarding",{...headers,origin:"chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"});assert.equal(extension.status,403);
    const routes=["/health","/api/settings/desktop-theme","/api/settings/onboarding","/api/documents/"+doc.id,"/api/documents/missing","/api/not-implemented"];
    const values=[];
    for(const path of routes){let r=await response(s,path,headers); if(path.startsWith("/api/")) assert.equal(r.epoch,before.epoch); delete r.epoch; values.push(r);}
    return values;
  }
  const reference=await check(node);
  await stop(node.child);
  const before=await readFile(join(data,"zhiye.sqlite3"));
  const rust=await launch(binary,["--fixture-db",data]);
  const actual=await check(rust);
  assert.deepEqual(actual,reference);
  await stop(rust.child);
  assert.deepEqual(await readFile(join(data,"zhiye.sqlite3")),before);
  console.log("PASS: real Node HTTP parity, health/auth/theme/onboarding/document detail/missing API, database bytes unchanged");
  console.log(JSON.stringify({rustExecutableBytes:(await stat(binary)).size,nodeExecutableBytes:(await stat(process.execPath)).size,platform:process.platform,arch:process.arch}));
} finally {
  for(const c of children){if(c.exitCode===null)c.kill();}
  await rm(data,{recursive:true,force:true});
}
