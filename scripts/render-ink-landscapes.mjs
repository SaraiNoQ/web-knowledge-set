// node scripts/render-ink-landscapes.mjs <output-directory>
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { landscapeNames, landscapeSvg } from "../src/themes/paper-ink/landscape.ts";

const directory = process.argv[2];
if (!directory) throw new Error("Usage: node scripts/render-ink-landscapes.mjs <output-directory>");
await mkdir(directory, { recursive: true });
const book = await readFile(new URL("../src/themes/paper-ink/paper-ink.webp", import.meta.url));
for (const [index, name] of landscapeNames.entries()) {
  const art = landscapeSvg(index, index === 0 ? "data:image/webp;base64," + book.toString("base64") : undefined);
  await writeFile(join(directory, String(index + 1).padStart(2, "0") + "-" + name + ".svg"), art);
}
