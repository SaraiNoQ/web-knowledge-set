import { markdownOutline } from "./markdown-outline";

self.addEventListener("message", (event: MessageEvent<{ id: number; markdown: string }>) => {
  const { id, markdown } = event.data;
  try {
    self.postMessage({ id, headings: markdownOutline(markdown) });
  } catch {
    self.postMessage({ id });
  }
});
