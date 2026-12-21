import { attention } from "micromark-core-commonmark";
import type { Construct, Extension, Token } from "micromark-util-types";
import type { Processor } from "unified";

const openingPunctuation = /[（［｛【〔〖「『《〈“‘]/u;
const closingPunctuation = /[。！？；：，、．…）］｝】〕〗」』》〉”’]/u;
const wordCharacter = /[\p{L}\p{N}]/u;
const character = (code: number | null) => code !== null && code >= 0 ? String.fromCharCode(code) : "";

// Adjust only double asterisks at a CJK punctuation boundary. Reuse
// CommonMark's resolver for pairing, nesting, and original source positions.
const cjkBold: Construct = {
  ...attention,
  tokenize(effects, ok, nok) {
    const before = character(this.previous);
    let sequence: Token | undefined;
    return attention.tokenize.call(this, {
      ...effects,
      exit(type) {
        sequence = effects.exit(type);
        return sequence;
      },
    }, (code) => {
      const after = character(code);
      if (sequence && sequence.end.offset - sequence.start.offset === 2) {
        if (wordCharacter.test(before) && openingPunctuation.test(after)) sequence._open = true;
        if (closingPunctuation.test(before) && wordCharacter.test(after)) sequence._close = true;
      }
      return ok(code);
    }, nok);
  },
};

const extension: Extension = { text: { 42: cjkBold } };

export function remarkCjkBold(this: Processor) {
  const data = this.data();
  const extensions = (data.micromarkExtensions ??= []) as Extension[];
  extensions.push(extension);
}
