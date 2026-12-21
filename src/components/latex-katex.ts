import katex from "katex";
import "katex/dist/katex.min.css";

export function renderLatex(source: string, display: boolean) {
  return katex.renderToString(source, {
    displayMode: display,
    throwOnError: true,
    trust: false,
    strict: "ignore",
    maxExpand: 500,
    maxSize: 20,
    globalGroup: false,
  });
}
