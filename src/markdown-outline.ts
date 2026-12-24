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

// Identity is structural rather than positional: ordinary body edits can move
// every heading offset without changing the UI tree. Include ancestor identity,
// depth, label and occurrence to distinguish equal titles in different branches.
export interface OutlineEntry extends OutlineHeading { id: string; parentIds: string[] }
export function outlineEntries(headings: readonly OutlineHeading[]): OutlineEntry[] {
  const byOffset = new Map<number, string>();
  const occurrences = new Map<string, number>();
  return headings.map(heading => {
    const parentIds = heading.ancestors.map(offset => byOffset.get(offset)!);
    const segment = JSON.stringify([heading.depth, heading.title]);
    // The ancestor path is already encoded; never JSON-escape it again.
    const base = `${parentIds.at(-1) ?? ""}/${segment.length}:${segment}`;
    const occurrence = (occurrences.get(base) ?? 0) + 1;
    occurrences.set(base, occurrence);
    const id = `${base}:${occurrence}`;
    byOffset.set(heading.offset, id);
    return { ...heading, id, parentIds };
  });
}
