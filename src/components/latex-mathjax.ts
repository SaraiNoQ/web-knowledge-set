import { mathjax } from "@mathjax/src/js/mathjax.js";
import { TeX } from "@mathjax/src/js/input/tex.js";
import "@mathjax/src/js/input/tex/ams/AmsConfiguration.js";
import { liteAdaptor } from "@mathjax/src/js/adaptors/liteAdaptor.js";
import { RegisterHTMLHandler } from "@mathjax/src/js/handlers/html.js";
import { STATE } from "@mathjax/src/js/core/MathItem.js";
import { SerializedMmlVisitor } from "@mathjax/src/js/core/MmlTree/SerializedMmlVisitor.js";

RegisterHTMLHandler(liteAdaptor());
const visitor = new SerializedMmlVisitor();
const inputJax = new TeX({
    packages: ["base", "ams"],
    maxBuffer: 8 * 1024,
    maxTemplateSubtitutions: 1000,
    formatError: (_jax: unknown, error: unknown) => { throw error; },
});
const mathDocument = mathjax.document("", { InputJax: inputJax });

// Build a fresh MathML tree. No custom HTML, style, network URLs or attributes
// that could register event handlers or link out are copied from the renderer.
const namespace = "http://www.w3.org/1998/Math/MathML";
const tags = new Set("math mrow mi mn mo mtext mspace ms mfrac msqrt mroot mstyle mpadded mphantom menclose msub msup msubsup munder mover munderover mmultiscripts mtable mtr mtd mlabeledtr mprescripts none".split(" "));
const attributes = new Set("display mathvariant mathsize mathcolor mathbackground displaystyle scriptlevel scriptsizemultiplier scriptminsize dir stretchy symmetric maxsize minsize largeop movablelimits accent accentunder fence separator lspace rspace form linethickness bevelled width height depth voffset rowalign columnalign rowspacing columnspacing columnwidth rowlines columnlines frame framespacing equalrows equalcolumns align side minlabelspacing rowspan columnspan notation length".split(" "));
function copyMath(element: Element, budget: { nodes: number }, depth = 0): Element {
  const tag = element.localName;
  if (element.namespaceURI !== namespace || !tags.has(tag) || --budget.nodes < 0 || depth > 100) {
    throw new Error("Unsupported MathML output");
  }
  const clean = document.createElementNS(namespace, tag);
  for (const { name, value, namespaceURI } of element.attributes) {
    // Bound lengths so an untrusted formula cannot make page-sized whitespace.
    if (namespaceURI === null && attributes.has(name) && value.length <= 128 &&
        [...value.matchAll(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)/gu)].every(match => Math.abs(Number(match[0])) <= 200)) {
      clean.setAttribute(name, value);
    }
  }
  for (const child of element.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (tag === "mtext" || tag === "ms" || child.textContent?.trim()) clean.append(child.textContent ?? "");
    } else if (child.nodeType === Node.ELEMENT_NODE) clean.append(copyMath(child as Element, budget, depth + 1));
    else throw new Error("Unsupported MathML content");
  }
  return clean;
}

export function renderLatex(source: string, display: boolean) {
  // Do not retain document-global labels, counters or definitions across formulas.
  inputJax.reset();
  const output = mathDocument.convert(source, { display, end: STATE.COMPILED });
  const markup = visitor.visitTree(output);
  if (markup.length > 256_000) throw new Error("MathML output is too large");
  const input = new DOMParser().parseFromString(markup, "application/xml");
  const clean = copyMath(input.documentElement, { nodes: 4000 });
  // HTML serialization omits the XML-only xmlns on descendants and keeps the
  // element in the MathML namespace when a browser parses <math> in HTML.
  clean.setAttribute("display", display ? "block" : "inline");
  return clean.outerHTML;
}
