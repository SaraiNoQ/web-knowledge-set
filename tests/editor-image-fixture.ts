import { deflateSync } from "node:zlib";

// One red RGB pixel, with an ordinary authoring metadata chunk.
export function editorImageFixture(filter = 0) {
  function chunk(type: string, body: Uint8Array) {
    const name = Buffer.from(type);
    let crc = 0xffffffff;
    for (const byte of Buffer.concat([name, body])) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const header = Buffer.alloc(8);
    header.writeUInt32BE(body.length);
    name.copy(header, 4);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([header, body, tail]);
  }
  const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
    chunk("tEXt", Buffer.from("Author\0Test")), chunk("IDAT", deflateSync(Buffer.from([filter, 255, 0, 0]))),
    chunk("IEND", Buffer.alloc(0))]);
}
