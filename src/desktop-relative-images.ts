import { fromMarkdown } from "mdast-util-from-markdown";

type MdNode = {
  type: string; url?: string; identifier?: string; alt?: string; title?: string | null; children?: MdNode[];
  position?: { start: {offset?: number}; end: {offset?: number} };
};

function localPath(url: string): string | null {
  try {
    if (/^[a-z][a-z\d+.-]*:|^[\\/]|[?#]/iu.test(url)) return null;
    const path = decodeURIComponent(url);
    if (!/\.(?:png|jpe?g|webp|mp4|webm)$/iu.test(path) || /[\\:\0]/u.test(path) || path.split("/").includes("..") || path.startsWith("/")) return null;
    return path;
  } catch { return null; }
}

/** Only rewrite actual Markdown image nodes, not code or ordinary links. */
export async function importRelativeImages(markdown: string, importImage: (path: string) => Promise<string>) {
  const root = fromMarkdown(markdown) as MdNode;
  const definitions = new Map<string, MdNode>();
  const images: MdNode[] = [];
  const visit = (node: MdNode) => {
    if (node.type === "definition" && node.identifier) definitions.set(node.identifier, node);
    if (node.type === "image" || node.type === "imageReference" || (node.type === "link" && /\.(?:mp4|webm)$/iu.test(node.url ?? ""))) images.push(node);
    node.children?.forEach(visit);
  };
  visit(root);
  const rewritten: { start: number; end: number; value: string }[] = [];
  const hashes = new Map<string, string | null>();
  let failed = 0;
  for (const image of images) {
    const definition = image.type === "imageReference" ? definitions.get(image.identifier ?? "") : image;
    const path = localPath(definition?.url ?? "");
    const start = image.position?.start.offset;
    const end = image.position?.end.offset;
    if (!path || start === undefined || end === undefined) continue;
    const video = /\.(?:mp4|webm)$/iu.test(path);
    let hash = hashes.get(path);
    if (hash === undefined && hashes.size < 64) {
      try { hash = await importImage(path); } catch { hash = null; }
      hashes.set(path, hash);
    }
    if (!hash || !(video ? /^[a-f0-9]{64}\.(?:mp4|webm)$/u : /^[a-f0-9]{64}$/u).test(hash)) { failed++; continue; }
    const alt = (image.alt ?? "").replace(/[\[\]\\]/gu, "\\$&");
    const title = definition?.title ? ` "${definition.title.replace(/["\\\\]/gu, "\\$&")}"` : "";
    rewritten.push({ start, end, value: video ? `![本地视频](zhiye://video/${hash})` : `![${alt}](zhiye://asset/${hash}${title})` });
  }
  for (const replacement of rewritten.reverse()) {
    markdown = markdown.slice(0, replacement.start) + replacement.value + markdown.slice(replacement.end);
  }
  return {markdown, failed};
}
