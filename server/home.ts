import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { storeEditorImageFile } from "./assets.js";
import type { KnowledgeDatabase } from "./db.js";
import { createHomeRepository, HomeError, sanitizeUploadedCover, HOME_MAX_IMAGE_BYTES } from "../shared/home.js";

export function localHome(database: KnowledgeDatabase, assertCurrent:()=>void) {
  return createHomeRepository({documents:"documents",folders:"folders",
    all:async(sql,values)=>{ assertCurrent(); return database.sql.prepare(sql).all(...values as never[]); },
    batch:async(statements)=>{
      assertCurrent();database.sql.exec("BEGIN IMMEDIATE");
      try { for(const s of statements)database.sql.prepare(s.sql).all(...s.values as never[]);database.sql.exec("COMMIT"); }
      catch(error){database.sql.exec("ROLLBACK");throw error;}
    }
  });
}
export async function uploadHomeCover(database: KnowledgeDatabase, body: Record<string, unknown>, assertCurrent = () => {}) {
  if(Object.keys(body).some(k=>k!=="image") || typeof body.image!=="string" || body.image.length%4!==0 || body.image.length>Math.ceil(HOME_MAX_IMAGE_BYTES/3)*4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.image))throw new HomeError(400,"封面数据无效。");
  const bytes = Buffer.from(await sanitizeUploadedCover(Buffer.from(body.image, "base64")));
  const hash = createHash("sha256").update(bytes).digest("hex");
  assertCurrent();
  storeEditorImageFile(database, hash, bytes);
  database.sql.prepare("INSERT OR IGNORE INTO home_covers(hash,mime,bytes) VALUES(?,'image/png',?)").run(hash,bytes.length);
  return {hash};
}
export function localHomeCover(database:KnowledgeDatabase,hash:string) {
  if(!/^[a-f0-9]{64}$/.test(hash)||!database.sql.prepare("SELECT 1 FROM home_covers WHERE hash=?").get(hash))throw new HomeError(404,"封面不存在。");
  try{return readFileSync(database.assetFilePath(hash));}catch{throw new HomeError(404,"封面文件不存在。");}
}
