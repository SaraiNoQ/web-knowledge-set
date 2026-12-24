import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { remarkCjkBold } from "./markdown-cjk-bold";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).use(remarkCjkBold);

export interface OutlineHeading { offset: number; depth: number; title: string; ancestors: number[] }

export type MarkdownTree = ReturnType<typeof parser.parse>;
export const parseMarkdown = (markdown: string): MarkdownTree => parser.parse(markdown);

export function markdownOutline(markdown: string): OutlineHeading[] {
  return outlineFromTree(parseMarkdown(markdown));
}

export function outlineFromTree(tree: MarkdownTree): OutlineHeading[] {
  const headings: OutlineHeading[] = [];
  const parents: OutlineHeading[] = [];
  type Node = { type: string; value?: string; alt?: string | null; children?: Node[]; depth?: number; position?: { start: { offset?: number } } };
  const text = (node: Node): string => node.value ?? node.alt ?? node.children?.map(text).join("") ?? "";
  const visit = (node: Node) => {
    if (node.type === "heading") {
      const depth = node.depth!;
      while (parents.length && parents[parents.length - 1].depth >= depth) parents.pop();
      const heading = { offset: node.position!.start.offset!, depth, title: text(node) || "无标题", ancestors: parents.map((parent) => parent.offset) };
      headings.push(heading);
      parents.push(heading);
    } else node.children?.forEach(visit);
  };
  visit(tree);
  return headings;
}
