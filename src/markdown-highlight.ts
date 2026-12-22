
export const HIGHLIGHT_COLORS = {
  yellow: "浅黄色",
  orange: "橙色",
  green: "绿色",
  blue: "蓝色",
  pink: "粉色",
  amber: "琥珀",
  coral: "珊瑚",
  lime: "嫩绿",
  mint: "薄荷",
  cyan: "湖蓝",
  lavender: "浅紫",
  rose: "玫瑰",
} as const;
export type HighlightColor = keyof typeof HIGHLIGHT_COLORS;

export const highlightClose = "</mark>";
export const highlightOpen = (color: HighlightColor) => `<mark data-zhiye-highlight="${color}">`;
const paletteAlternatives = Object.keys(HIGHLIGHT_COLORS).join("|");
export const highlightPattern = () => new RegExp(`<mark data-zhiye-highlight="(${paletteAlternatives})">([^\\r\\n]+?)<\\/mark>`, "gu");
export function isHighlightColor(value: string): value is HighlightColor {
  return Object.prototype.hasOwnProperty.call(HIGHLIGHT_COLORS, value);
}

interface Node {
  type: string;
  value?: string;
  children?: Node[];
  data?: { hName: string; hProperties: Record<string, string> };
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } };
}
const openToken = new RegExp(`^<mark data-zhiye-highlight="(${paletteAlternatives})">
export const HIGHLIGHT_COLORS = {
  yellow: "浅黄色",
  orange: "橙色",
  green: "绿色",
  blue: "蓝色",
  pink: "粉色",
  amber: "琥珀",
  coral: "珊瑚",
  lime: "嫩绿",
  mint: "薄荷",
  cyan: "湖蓝",
  lavender: "浅紫",
  rose: "玫瑰",
} as const;
export type HighlightColor = keyof typeof HIGHLIGHT_COLORS;

export const highlightClose = "</mark>";
export const highlightOpen = (color: HighlightColor) => `<mark data-zhiye-highlight="${color}">`;
const paletteAlternatives = Object.keys(HIGHLIGHT_COLORS).join("|");
export const highlightPattern = () => new RegExp(`<mark data-zhiye-highlight="(${paletteAlternatives})">([^\\r\\n]+?)<\\/mark>`, "gu");
export function isHighlightColor(value: string): value is HighlightColor {
  return Object.prototype.hasOwnProperty.call(HIGHLIGHT_COLORS, value);
}

interface Node {
  type: string;
  value?: string;
  children?: Node[];
  data?: { hName: string; hProperties: Record<string, string> };
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } };
}
, "u");
const inlineContainers = new Set(["paragraph", "heading", "strong", "emphasis", "delete", "link", "tableCell"]);

// Markdown still does not render raw HTML. Only matching tokens become a new
// node, with fixed tag and palette classes; unrecognized HTML stays untouched.
export function remarkHighlight() {
  return (root: unknown) => {
    const walk = (parent: Node) => {
      const children = parent.children;
      if (!children) return;
      if (inlineContainers.has(parent.type)) {
        const result: Node[] = [];
        for (let i = 0; i < children.length; i++) {
          const opening = children[i]!;
          const color = opening.type === "html" ? openToken.exec(opening.value ?? "")?.[1] : undefined;
          if (!color) { result.push(opening); continue; }
          let end = i + 1;
          while (end < children.length && children[end]!.type !== "html" &&
              children[end]!.position?.end.line === opening.position?.start.line) end++;
          const closing = children[end];
          if (end <= i + 1 || closing?.type !== "html" || closing.value !== highlightClose ||
              closing.position?.end.line !== opening.position?.start.line || !opening.position || !closing.position) {
            result.push(opening);
            continue;
          }
          result.push({
            type: "zhiyeHighlight",
            children: children.slice(i + 1, end),
            position: { start: opening.position.start, end: closing.position.end },
            data: { hName: "mark", hProperties: { className: `editor-highlight editor-highlight--${color}` } },
          });
          i = end;
        }
        parent.children = result;
      }
      parent.children?.forEach(walk);
    };
    walk(root as unknown as Node);
  };
}
