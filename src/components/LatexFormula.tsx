import { memo, useEffect, useState } from "react";
import type { LatexEngine } from "../math-preference";
import { createFormulaCache } from "./latex-render-cache";

const loadRenderer = {
  katex: () => import("./latex-katex"),
  mathjax: () => import("./latex-mathjax"),
};

type RenderedFormula = {
  source: string;
  display: boolean;
  engine: LatexEngine;
  markup: string | null;
};

const MAX_SOURCE_LENGTH = 8192;
const MAX_MARKUP_LENGTH = 256_000;
const formulaCache = createFormulaCache();

export const LatexFormula = memo(function LatexFormula({ source, literal, display, engine, offset, readerFrom, readerTo }: {
  source: string; literal: string; display: boolean; engine: LatexEngine | null; offset?: number; readerFrom?: number; readerTo?: number;
}) {
  const [result, setResult] = useState<RenderedFormula | null>(null);
  const withinLimit = Boolean(source.trim()) && source.length <= MAX_SOURCE_LENGTH;
  useEffect(() => {
    if (!engine || !withinLimit) return;
    let active = true;
    void formulaCache.render({ engine, source, display }, async () => {
      const { renderLatex } = await loadRenderer[engine]();
      const markup = renderLatex(source, display);
      return markup.length <= MAX_MARKUP_LENGTH ? markup : null;
    }).then(markup => {
      if (active) setResult({ source, display, engine, markup });
    }).catch(() => {
      if (active) setResult({ source, display, engine, markup: null });
    });
    return () => { active = false; };
  }, [source, display, engine, withinLimit]);

  const rendered = result?.source === source && result.display === display && result.engine === engine ? result : null;
  const Formula = display ? "div" : "span";
  if (rendered?.markup) return <Formula className={display ? "latex-formula latex-block" : "latex-formula"}
    tabIndex={display ? 0 : undefined} data-latex-engine={engine ?? undefined} data-source-offset={offset} data-reader-from={readerFrom} data-reader-to={readerTo}
    dangerouslySetInnerHTML={{ __html: rendered.markup }} />;

  if (display) return <pre className="latex-source" data-source-offset={offset} data-reader-from={readerFrom} data-reader-to={readerTo} tabIndex={0}><code>{literal}</code></pre>;
  return <code className="latex-source" data-source-offset={offset} data-reader-from={readerFrom} data-reader-to={readerTo}>{literal}</code>;
});
