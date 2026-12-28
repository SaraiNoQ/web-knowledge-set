/** Local-only browser fixture. Real Worker HTTP handlers and SQLite migrations,
 * synthetic Access JWT identities signed with ephemeral fixture keys. */
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, extname } from "node:path";
import { SignJWT, generateKeyPair, exportJWK } from "jose";
import { handleRequest,type CloudEnv } from "../cloud/worker";
import type { D1Database,D1Result,D1Statement } from "../cloud/extension";

class Statement implements D1Statement {
  constructor(private db:DatabaseSync, readonly sql:string,private values:unknown[] = []) {}
  bind(...values:unknown[]) {return new Statement(this.db,this.sql,values);}
  async first<T>() {return (this.db.prepare(this.sql).get(...this.values as never[])??null) as T|null;}
  async all<T>() {return {results:this.db.prepare(this.sql).all(...this.values as never[]) as T[],meta:{changes:0}};}
  async run<T>() {return {results:[] as T[],meta:{changes:Number(this.db.prepare(this.sql).run(...this.values as never[]).changes)}};}
  execute():Promise<D1Result> {return /^\s*(SELECT|WITH|PRAGMA)\b/iu.test(this.sql)?this.all():this.run();}
}
const db = new DatabaseSync(":memory:");
db.exec("PRAGMA foreign_keys=ON");
for (const f of readdirSync("cloud/migrations").filter(f=>f.endsWith(".sql")).sort()) db.exec(readFileSync("cloud/migrations/"+f,"utf8"));
let chain = Promise.resolve();
const D1: D1Database = {
  prepare(sql) {return new Statement(db,sql);},
  batch(statements) {
    const work = chain.then(async () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results:D1Result[]=[];
        for(const s of statements) results.push(await (s as Statement).execute());
        db.exec("COMMIT");return results;
      } catch(cause) {db.exec("ROLLBACK");throw cause;}
    });
    chain=work.then(()=>undefined,()=>undefined);
    return work;
  },
};
const schemaStamp = "2026-12-28T00:00:00.000Z";
db.prepare(`INSERT INTO cloud_documents(id,source_url,title,markdown,status,source_note,revision,created_at,updated_at)
  VALUES ('collab-browser-doc','zhiye://article/collab-browser-doc','协作测试文章','初始正文 Alpha Beta','ready','',1,?,?)`).run(schemaStamp,schemaStamp);
const issuer = "https://fixture-collaboration.cloudflareaccess.com", audience = "b".repeat(64);
const {privateKey,publicKey}=await generateKeyPair("RS256");
const jwk={...await exportJWK(publicKey),kid:"fixture",alg:"RS256",use:"sig"};
const sign=(who:string)=>new SignJWT({email:who+"@fixture.test"}).setProtectedHeader({alg:"RS256",kid:"fixture"}).setSubject(who).setIssuer(issuer).setAudience(audience).setExpirationTime("1h").sign(privateKey);
const tokens={alice:await sign("alice"),bob:await sign("bob")};
const realFetch=globalThis.fetch;
globalThis.fetch=async(input,init)=>String(input)===issuer+"/cdn-cgi/access/certs"
  ?new Response(JSON.stringify({keys:[jwk]}),{headers:{"Content-Type":"application/json"}})
  :realFetch(input,init);
const noBucket={async get(){return null;},async put(){},async delete(){},async head(){return null;},async list(){return {objects:[],truncated:false};}};
const env={
  DB:D1,COLLABORATION_DEV:"true",COLLABORATION_ACCESS_ISSUER:issuer,COLLABORATION_ACCESS_AUDIENCE:audience,
  ASSETS:{async fetch(request:Request) {const path=new URL(request.url).pathname;const filename=resolve("dist","."+path);const root=resolve("dist");if (!filename.startsWith(root+"/") && filename!==root)return new Response(null,{status:404});
    const types:Record<string,string>={".js":"text/javascript",".css":"text/css",".html":"text/html",".svg":"image/svg+xml",".png":"image/png",".woff2":"font/woff2"};
    try{return new Response(new Uint8Array(readFileSync(filename)),{headers:{"Content-Type":types[extname(filename)]||"application/octet-stream"}});}
    catch{return new Response(readFileSync("dist/index.html","utf8"),{headers:{"Content-Type":"text/html"}});}
  }},
  BACKUPS:noBucket,IMAGES:noBucket,CAPTURE_QUEUE:{async send(){}}, BROWSER:{async quickAction(){return new Response("{}");}},
} as unknown as CloudEnv;
const server=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];
  for await(const chunk of req)chunks.push(Buffer.from(chunk));
  const headers=new Headers();
  for(const [name,value] of Object.entries(req.headers))if(value!==undefined)headers.set(name,Array.isArray(value)?value.join(", "):value);
  // Only a local fixture translates a test-only header to a signed token.
  const actor=headers.get("X-Collab-Test-Actor");
  if(actor==="alice"||actor==="bob")headers.set("Cf-Access-Jwt-Assertion",tokens[actor]);
  headers.delete("X-Collab-Test-Actor");
  try{
    const response=await handleRequest(new Request("http://127.0.0.1:4184"+req.url,{method:req.method,headers,
      ...(chunks.length?{body:Buffer.concat(chunks)}:{})}),env);
    res.writeHead(response.status,Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500);res.end();}
});
server.listen(4184,"127.0.0.1");
for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>server.close(()=>{db.close();process.exit(0);}));
