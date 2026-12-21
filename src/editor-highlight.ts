import { EditorSelection } from "@codemirror/state";
import { isolateHistory } from "@codemirror/commands";
import { syntaxTree } from "@codemirror/language";
import { Decoration, type DecorationSet, type Command, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { highlightClose, highlightOpen, highlightPattern, type HighlightColor } from "./markdown-highlight";

function blocked(view: EditorView, from: number, to: number) {
  let blocked = false;
  syntaxTree(view.state).iterate({
    from, to,
    enter(node) {
      if (/^(FencedCode|CodeBlock|InlineCode|HTMLBlock|Comment|Link|Image|URL|Autolink)$/u.test(node.name) &&
          node.from < to && node.to > from && (from > node.from || to < node.to || /^(FencedCode|CodeBlock|HTMLBlock|Comment)$/u.test(node.name))) {
        blocked = true;
        return false;
      }
    },
  });
  return blocked;
}

export function applyHighlight(color: HighlightColor | "clear"): Command {
  return (view) => {
    const { state } = view;
    const { from, to, empty } = state.selection.main;
    if (state.readOnly || empty) return false;
    const first = state.doc.lineAt(from), last = state.doc.lineAt(to);
    const lines = state.sliceDoc(from, to).split("\n");
    const open = color === "clear" ? "" : highlightOpen(color);
    const close = color === "clear" ? "" : highlightClose;
    // Recolor/remove a single existing highlight when selected anywhere in it.
    if (first.number === last.number) {
      for (const match of first.text.matchAll(highlightPattern())) {
        const start = first.from + match.index!, end = start + match[0].length;
        if (from <= end && to >= start && !(from === end || to === start)) {
          const inside = start + highlightOpen(match[1] as HighlightColor).length;
          if (from < start || to > end || blocked(view, start, end)) return false;
          const text = match[2]!;
          view.dispatch({
            changes: { from: start, to: end, insert: open + text + close },
            selection: EditorSelection.range(start + open.length, start + open.length + text.length),
            userEvent: "input.format", annotations: isolateHistory.of("full"), scrollIntoView: true,
          });
          view.focus();
          return true;
        }
      }
    }
    if (color === "clear") return false;
    const changes: { from: number; to: number; insert: string }[] = [];
    let offset = from;
    for (const line of lines) {
      const trimStart = line.trimStart();
      const prefix = offset === state.doc.lineAt(offset).from
        ? /^(?:> ?)*(?:#{1,6}\s+|[-+*]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?/u.exec(trimStart)![0].length
        : 0;
      const text = trimStart.slice(prefix).trimEnd();
      if (text) {
        const start = offset + line.length - trimStart.length + prefix;
        const end = start + text.length;
        if (blocked(view, start, end) || /<\/?mark\b/iu.test(state.doc.lineAt(start).text)) return false;
        changes.push({ from: start, to: end, insert: open + text + close });
      }
      offset += line.length + 1;
    }
    if (!changes.length) return false;
    const changeSet = state.changes(changes);
    const head = changes.at(-1)!;
    view.dispatch({
      changes: changeSet,
      selection: EditorSelection.range(changes[0]!.from + open.length, changeSet.mapPos(head.to, 1) - close.length),
      userEvent: "input.format", annotations: isolateHistory.of("full"), scrollIntoView: true,
    });
    view.focus();
    return true;
  };
}

function decorations(view: EditorView) {
  const builder = [];
  for (const range of view.visibleRanges) {
    const start = view.state.doc.lineAt(range.from).from;
    const end = view.state.doc.lineAt(range.to).to;
    let lastEnd = -1;
    for (const match of view.state.sliceDoc(start, end).matchAll(highlightPattern())) {
      const from = start + match.index!, to = from + match[0].length;
      const contentFrom = from + highlightOpen(match[1] as HighlightColor).length;
      if (from < lastEnd || to <= range.from || from >= range.to || blocked(view, from, to)) continue;
      lastEnd = to;
      builder.push(Decoration.mark({ class: `editor-highlight editor-highlight--${match[1]}` }).range(contentFrom, to - highlightClose.length));
    }
  }
  return Decoration.set(builder, true);
}

export const editorHighlights = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = decorations(view); }
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = decorations(update.view);
    }
  }
}, { decorations: plugin => plugin.decorations });
