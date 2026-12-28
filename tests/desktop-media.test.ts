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
