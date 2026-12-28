import { createServer } from "node:http";
import { createApp } from "../server/app.js";
import { openDatabase } from "../server/db.js";
import test from "node:test";
import assert from "node:assert/strict";
import { localVideoType, videoByteRange, storeLocalVideo, localVideoPath } from "../server/desktop-media.js";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("desktop video stores a bounded content-addressed file, validates format and seek ranges", () => {
  const root = mkdtempSync(join(tmpdir(), "zhiye-media-"));
  try {
    const body = Buffer.concat([Buffer.from([0,0,0,16]), Buffer.from("ftypisom"), Buffer.alloc(4)]);
    assert.equal(localVideoType(body), "mp4");
    assert.equal(localVideoType(Buffer.from("arbitrary data")), null);
    assert.throws(() => storeLocalVideo(root, Buffer.from("invalid")));
    const filename = storeLocalVideo(root, body);
    assert.equal(storeLocalVideo(root, body), filename);
    assert.deepEqual(readFileSync(localVideoPath(root, filename)), body);
    assert.throws(() => localVideoPath(root, "../zhiye.sqlite3"));
    assert.deepEqual(videoByteRange("bytes=5-9", 16), {start:5,end:9});
    assert.deepEqual(videoByteRange("bytes=-4", 16), {start:12,end:15});
    assert.throws(() => videoByteRange("bytes=16-", 16));
    assert.throws(() => videoByteRange("bytes=1-2,4-5", 16));
  } finally { rmSync(root, {recursive:true,force:true}); }
});

test("desktop-only video HTTP API requires session, origin, epoch and supports byte ranges", async () => {
  const root = mkdtempSync(join(tmpdir(), "zhiye-media-api-"));
  const db = openDatabase(root);
  const app = createApp({dataDir:root,database:db,bootstrapToken:"video-test-bootstrap",sessionToken:"video-test-session",startWorker:false,onDesktopCloseReady:()=>undefined});
  const server = createServer((req,res)=>void app.handler(req,res));
  await new Promise<void>(done=>server.listen(0,"127.0.0.1",done));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const base = `http://127.0.0.1:${addr.port}`;
    const url = base+"/api/desktop/videos";
    const video = Buffer.concat([Buffer.from([0,0,0,16]), Buffer.from("ftypisom"),Buffer.alloc(4)]);
    assert.equal((await fetch(url,{method:"POST",body:video})).status,401);
    const launch = await fetch(base+"/launch?token=video-test-bootstrap",{redirect:"manual"});
    const Cookie = launch.headers.get("set-cookie")!.split(";",1)[0]!;
    const data = await fetch(base+"/api/documents",{headers:{Cookie}});
    const headers = {Cookie,Origin:base,"Content-Type":"application/octet-stream","X-Zhiye-Data-Epoch":data.headers.get("x-zhiye-data-epoch")!};
    assert.equal((await fetch(url,{method:"POST",headers:{...headers,Origin:"http://other.example"},body:video})).status,403);
    const saved = await fetch(url,{method:"POST",headers,body:video});
    assert.equal(saved.status,201);
    const { filename } = await saved.json() as {filename:string};
    assert.equal((await fetch(url+"/"+filename)).status,401);
    const partial = await fetch(url+"/"+filename,{headers:{Cookie,Range:"bytes=4-7"}});
    assert.equal(partial.status,206);
    assert.equal(partial.headers.get("content-type"),"video/mp4");
    assert.equal(await partial.text(),"ftyp");
    assert.equal((await fetch(url+"/"+filename,{headers:{Cookie,Range:"bytes=20-"}})).status,416);
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); await app.close(); rmSync(root,{recursive:true,force:true}); }
});
