import { outlineFromTree, parseMarkdown } from "./markdown-outline";

self.addEventListener("message", (event: MessageEvent<{ id: number; markdown: string }>) => {
  const { id, markdown } = event.data;
  try {
    const tree = parseMarkdown(markdown);
    self.postMessage({ id, document: { tree, headings: outlineFromTree(tree) } });
  } catch {
    self.postMessage({ id });
  }
});
