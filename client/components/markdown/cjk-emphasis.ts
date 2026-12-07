/**
 * CommonMark CJK-friendly emphasis and GFM strikethrough rules for marked.
 *
 * Adapted from tats-u/marked-cjk-friendly (MIT) to run as direct Tokenizer
 * overrides on our vendored marked v18.1.0 lexer without non-ASCII literals
 * (Hermes keeps a single-byte bundle only when the source is 7-bit ASCII).
 */
import type { Tokenizer, Tokens } from "../../vendor/marked";

// Unicode 18 East Asian Width (W, F, H) + Hangul script with Neutral width,
// excluding Emoji_Presentation overlaps and U+3000 (ideographic space).
// Simplified Chinese curly quotes (U+2018..U+201D) and ellipsis (U+2026) are
// included so mixed Latin + Chinese-quote spans also flank cleanly.
const CJK_RANGES =
  "\\u1100-\\u11ff\\u2018\\u2019\\u201c\\u201d\\u2026\\u20a9\\u2329-\\u232a\\u2630-\\u2637\\u268a-\\u268f" +
  "\\u2e80-\\u2e99\\u2e9b-\\u2ef3\\u2f00-\\u2fd5\\u2ff0-\\u2fff\\u3001-\\u303e" +
  "\\u3041-\\u3096\\u3099-\\u30ff\\u3105-\\u312f\\u3131-\\u318e" +
  "\\u3190-\\u31e5\\u31ef-\\u321e\\u3220-\\u3247\\u3250-\\ua48c" +
  "\\ua490-\\ua4c6\\ua960-\\ua97c\\uac00-\\ud7a3\\ud7b0-\\ud7c6" +
  "\\ud7cb-\\ud7fb\\uf900-\\ufaff\\ufe10-\\ufe19\\ufe30-\\ufe52" +
  "\\ufe54-\\ufe66\\ufe68-\\ufe6b\\uff01-\\uffbe\\uffc2-\\uffc7" +
  "\\uffca-\\uffcf\\uffd2-\\uffd7\\uffda-\\uffdc\\uffe0-\\uffe6" +
  "\\uffe8-\\uffee" +
  "\\u{16fe0}-\\u{16fe4}\\u{16ff0}-\\u{16ff6}" +
  "\\u{17000}-\\u{18cda}\\u{18cff}-\\u{18d20}\\u{18d80}-\\u{18df2}" +
  "\\u{18e00}-\\u{19191}\\u{191a0}-\\u{191d2}" +
  "\\u{1aff0}-\\u{1aff3}\\u{1aff5}-\\u{1affb}\\u{1affd}-\\u{1affe}" +
  "\\u{1b000}-\\u{1b128}\\u{1b132}\\u{1b150}-\\u{1b152}\\u{1b155}" +
  "\\u{1b164}-\\u{1b168}\\u{1b170}-\\u{1b2fb}" +
  "\\u{1d300}-\\u{1d356}\\u{1d360}-\\u{1d376}" +
  "\\u{1f1ae}\\u{1f200}\\u{1f202}\\u{1f210}-\\u{1f219}\\u{1f21b}-\\u{1f22e}" +
  "\\u{1f230}-\\u{1f231}\\u{1f237}\\u{1f23b}\\u{1f240}-\\u{1f248}" +
  "\\u{1f260}-\\u{1f265}\\u{1f7da}" +
  "\\u{20000}-\\u{3fffd}";

const cjkTest = new RegExp(`[${CJK_RANGES}]`, "u");
const SPACE_RE = /\s/u;
const PUNCT_RE = /[\p{P}\p{S}]/u;

function buildRDelimAst(punct: string, punctSpace: string, notPunctSpace: string): RegExp {
  return new RegExp(
    "^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)" +
      "|[^*]+(?=[^*])" +
      `|(?!\\*)${punct}(\\*+)(?=[\\s]|$)` +
      `|${notPunctSpace}(\\*+)(?!\\*)(?=${punctSpace}|$)` +
      `|(?!\\*)${punctSpace}(\\*+)(?=${notPunctSpace})` +
      `|[\\s](\\*+)(?!\\*)(?=${punct})` +
      `|(?!\\*)${punct}(\\*+)(?!\\*)(?=${punct})` +
      `|${notPunctSpace}(\\*+)(?=${notPunctSpace})`,
    "gu",
  );
}

function buildRDelimDel(punct: string, punctSpace: string, notPunctSpace: string): RegExp {
  return new RegExp(
    "^[^~]+(?=[^~])" +
      `|(?!~)${punct}(~~?)(?=[\\s]|$)` +
      `|${notPunctSpace}(~~?)(?!~)(?=${punctSpace}|$)` +
      `|(?!~)${punctSpace}(~~?)(?=${notPunctSpace})` +
      `|[\\s](~~?)(?!~)(?=${punct})` +
      `|(?!~)${punct}(~~?)(?!~)(?=${punct})` +
      `|${notPunctSpace}(~~?)(?=${notPunctSpace})`,
    "gu",
  );
}

const cjkPunct = `[\\p{P}\\p{S}${CJK_RANGES}]`;
const cjkPunctSpace = `[\\s\\p{P}\\p{S}${CJK_RANGES}]`;
const cjkNotPunctSpace = `[^\\s\\p{P}\\p{S}${CJK_RANGES}]`;

const cjkPunctGfm = `(?!~)[\\p{P}\\p{S}${CJK_RANGES}]`;
const cjkPunctSpaceGfm = `(?!~)[\\s\\p{P}\\p{S}${CJK_RANGES}]`;
const cjkNotPunctSpaceGfm = `(?:[^\\s\\p{P}\\p{S}${CJK_RANGES}]|~)`;

const cjkDelPunct = `(?![*_])[\\p{P}\\p{S}${CJK_RANGES}]`;
const cjkDelPunctSpace = `(?![*_])[\\s\\p{P}\\p{S}${CJK_RANGES}]`;
const cjkDelNotPunctSpace = `(?:[^\\s\\p{P}\\p{S}${CJK_RANGES}]|[*_])`;

const emStrongRDelimAstCjk = buildRDelimAst(cjkPunct, cjkPunctSpace, cjkNotPunctSpace);
const emStrongRDelimAstCjkGfm = buildRDelimAst(cjkPunctGfm, cjkPunctSpaceGfm, cjkNotPunctSpaceGfm);
const delRDelimCjk = buildRDelimDel(cjkDelPunct, cjkDelPunctSpace, cjkDelNotPunctSpace);

interface AsteriskOpener {
  length: number;
  remaining: number;
  canClose: boolean;
  position: number;
}

function codePointCount(str: string): number {
  let result = str.length;
  const end = result - 1;
  for (let i = 0; i < end; ) {
    const code = str.charCodeAt(i++);
    if (code < 0xd800 || code >= 0xdc00) continue;
    const low = str.charCodeAt(i);
    if (low < 0xdc00 || low >= 0xe000) continue;
    i++;
    result--;
  }
  return result;
}

function lastCodePoint(text: string, end: number): string {
  if (end <= 0) return "";
  const low = text.charCodeAt(end - 1);
  if (low >= 0xdc00 && low <= 0xdfff && end >= 2) {
    const high = text.charCodeAt(end - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(end - 2, end);
  }
  return text.charAt(end - 1);
}

function unwrapVariationSelector(
  prevChar: string,
  maskedSrc: string,
  src: string,
): { baseChar: string; isIvs: boolean } {
  const prevIdx = maskedSrc.length - src.length;
  if (!prevChar || prevIdx < 1) return { baseChar: prevChar, isIvs: false };

  let idx = prevIdx - 1;
  let code = maskedSrc.charCodeAt(idx);
  if (code >= 0xfe00 && code <= 0xfe0e && idx >= 1) {
    idx--;
    code = maskedSrc.charCodeAt(idx);
  }

  if ((code & 0xfc00) === 0xdc00 && idx >= 1) {
    const cp = maskedSrc.codePointAt(idx - 1);
    if (cp !== undefined && cp > 0xffff) {
      return {
        baseChar: String.fromCodePoint(cp),
        isIvs: cp >= 0xe0100 && cp <= 0xe01ef,
      };
    }
  }
  return { baseChar: String.fromCharCode(code), isIvs: false };
}

function isPrevCharCjk(prevChar: string, maskedSrc: string, src: string): boolean {
  if (!prevChar) return false;
  if (cjkTest.test(prevChar)) return true;
  const { baseChar, isIvs } = unwrapVariationSelector(prevChar, maskedSrc, src);
  return isIvs || cjkTest.test(baseChar);
}

function isCjkAdjacentToDelimiter(rightMatch: RegExpExecArray, clippedMaskedSrc: string): boolean {
  const firstCp = rightMatch[0].codePointAt(0);
  const charBefore = firstCp === undefined ? "" : String.fromCodePoint(firstCp);
  const afterPos = rightMatch.index + rightMatch[0].length;
  const afterCp = afterPos < clippedMaskedSrc.length ? clippedMaskedSrc.codePointAt(afterPos) : undefined;
  const charAfter = afterCp === undefined ? "" : String.fromCodePoint(afterCp);
  return cjkTest.test(charBefore) || cjkTest.test(charAfter);
}

function initialAsteriskOpener(
  length: number,
  maskedSrc: string,
  offset: number,
  prevChar: string,
  nextPunctuation: string,
  touchesCjk: boolean,
  isGfm: boolean | undefined,
): AsteriskOpener {
  let runStart = offset;
  if (prevChar === "*") {
    while (runStart > 0 && maskedSrc[runStart - 1] === "*") runStart--;
  }
  let before = prevChar;
  const firstCode = prevChar ? prevChar.charCodeAt(0) : 0;
  if (runStart < offset || (firstCode >= 0xdc00 && firstCode <= 0xdfff)) {
    before = lastCodePoint(maskedSrc, runStart);
  }
  const beforeIsPunctuation = PUNCT_RE.test(before);
  const canClose = Boolean(
    before &&
      !SPACE_RE.test(before) &&
      (!beforeIsPunctuation || touchesCjk || cjkTest.test(before) || nextPunctuation || (isGfm && before === "~")),
  );
  return {
    length: length + offset - runStart,
    remaining: length,
    canClose,
    position: 0,
  };
}

// CommonMark rules 9-10 compare the original lengths of paired delimiter runs.
function matchAsteriskCloser(
  openers: AsteriskOpener[],
  lowerBounds: number[],
  position: number,
  length: number,
  canOpen: boolean,
): { end: number; width: number } | undefined {
  let remaining = length;
  const bucket = (length % 3) + (canOpen ? 3 : 0);
  for (let i = openers.length - 1; i >= 0 && remaining; i--) {
    const opener = openers[i]!;
    if (opener.position <= lowerBounds[bucket]!) break;
    if ((canOpen || opener.canClose) && length % 3 !== 0 && (length + opener.length) % 3 === 0) continue;

    const used = Math.min(remaining, opener.remaining);
    remaining -= used;
    opener.remaining -= used;
    openers.length = opener.remaining ? i + 1 : i;
    if (i === 0 && !opener.remaining) {
      return { end: position + length - remaining, width: used % 2 || 2 };
    }
  }
  if (remaining) {
    lowerBounds[bucket] = position - 1;
    if (canOpen) openers.push({ length, remaining, canClose: true, position });
  }
  return undefined;
}

export function wrapCjkEmphasis(tokenizer: Tokenizer): void {
  const markedEmStrong = tokenizer.emStrong;
  tokenizer.emStrong = function (
    src: string,
    maskedSrc: string,
    prevChar = "",
  ): Tokens.Em | Tokens.Strong | undefined {
    if (src[0] === "_") {
      const prevCode = prevChar ? prevChar.charCodeAt(0) : 0;
      if (prevCode >= 0xfe00 && prevCode <= 0xfe0e) {
        const { baseChar } = unwrapVariationSelector(prevChar, maskedSrc, src);
        if (baseChar && this.rules.inline.punctuation.test(baseChar)) {
          return markedEmStrong.call(this, src, maskedSrc, baseChar);
        }
      }
      return markedEmStrong.call(this, src, maskedSrc, prevChar);
    }

    if (src[0] !== "*") {
      return markedEmStrong.call(this, src, maskedSrc, prevChar);
    }

    const match = this.rules.inline.emStrongLDelim.exec(src);
    if (!match || (!match[1] && !match[2] && !match[3] && !match[4])) return undefined;

    const nextChar = match[1] || "";
    let touchesCjk = isPrevCharCjk(prevChar, maskedSrc, src) || cjkTest.test(match[0]);

    if (!nextChar || !prevChar || this.rules.inline.punctuation.exec(prevChar) || touchesCjk) {
      const lLength = codePointCount(match[0]) - 1;
      const isGfm = this.options.gfm && !this.options.pedantic;
      const endReg = isGfm ? emStrongRDelimAstCjkGfm : emStrongRDelimAstCjk;
      endReg.lastIndex = 0;

      const clippedMaskedSrc = maskedSrc.slice(-1 * src.length + lLength);
      const openers: AsteriskOpener[] = [
        initialAsteriskOpener(
          lLength,
          maskedSrc,
          maskedSrc.length - src.length,
          prevChar,
          nextChar,
          touchesCjk,
          isGfm,
        ),
      ];
      const lowerBounds = Array<number>(6).fill(-1);

      let rMatch: RegExpExecArray | null;
      while ((rMatch = endReg.exec(clippedMaskedSrc)) !== null) {
        const rDelim = rMatch[1] || rMatch[2] || rMatch[3] || rMatch[4] || rMatch[5] || rMatch[6];
        if (!rDelim) continue;

        const rLength = codePointCount(rDelim);
        const isCjkAdjacent = isCjkAdjacentToDelimiter(rMatch, clippedMaskedSrc);
        touchesCjk ||= isCjkAdjacent;
        const isCjkBoth = isCjkAdjacent && Boolean(rMatch[2] || rMatch[3]);
        const isLeftOnly = Boolean(rMatch[3] || rMatch[4]);
        const isBoth = Boolean(rMatch[5] || rMatch[6]);
        const delimiterStart = lLength + rMatch.index + rMatch[0].length - rDelim.length;

        if (isLeftOnly && !isCjkBoth) {
          openers.push({ length: rLength, remaining: rLength, canClose: false, position: delimiterStart });
          continue;
        }
        const pair = matchAsteriskCloser(openers, lowerBounds, delimiterStart, rLength, isBoth || isCjkBoth);
        if (!pair) continue;

        if (!touchesCjk) return markedEmStrong.call(this, src, maskedSrc, prevChar);
        const raw = src.slice(0, pair.end);
        const text = raw.slice(pair.width, -pair.width);
        return {
          type: pair.width === 1 ? "em" : "strong",
          raw,
          text,
          tokens: this.lexer.inlineTokens(text),
        };
      }
    }

    return touchesCjk ? undefined : markedEmStrong.call(this, src, maskedSrc, prevChar);
  };

  const markedDel = tokenizer.del;
  tokenizer.del = function (src: string, maskedSrc: string, prevChar = ""): Tokens.Del | undefined {
    if (src[0] !== "~" || !this.rules.inline.delLDelim) {
      return markedDel.call(this, src, maskedSrc, prevChar);
    }

    const match = this.rules.inline.delLDelim.exec(src);
    if (!match) return markedDel.call(this, src, maskedSrc, prevChar);

    const nextChar = match[1] || "";
    let touchesCjk = isPrevCharCjk(prevChar, maskedSrc, src) || cjkTest.test(match[0]);

    if (!nextChar || !prevChar || this.rules.inline.punctuation.exec(prevChar) || touchesCjk) {
      const lLength = codePointCount(match[0]) - 1;
      let delimTotal = lLength;
      delRDelimCjk.lastIndex = 0;

      const clippedMaskedSrc = maskedSrc.slice(-1 * src.length + lLength);
      let rMatch: RegExpExecArray | null;
      while ((rMatch = delRDelimCjk.exec(clippedMaskedSrc)) !== null) {
        const rDelim = rMatch[1] || rMatch[2] || rMatch[3] || rMatch[4] || rMatch[5] || rMatch[6];
        if (!rDelim) continue;

        let rLength = codePointCount(rDelim);
        if (rLength !== lLength) continue;

        const isCjkAdjacent = isCjkAdjacentToDelimiter(rMatch, clippedMaskedSrc);
        touchesCjk ||= isCjkAdjacent;
        if (rMatch[4] || (rMatch[3] && !isCjkAdjacent)) {
          delimTotal += rLength;
          continue;
        }

        delimTotal -= rLength;
        if (delimTotal > 0) continue;

        if (!touchesCjk) return markedDel.call(this, src, maskedSrc, prevChar);
        rLength = Math.min(rLength, rLength + delimTotal);
        const firstCp = rMatch[0].codePointAt(0);
        const lastCharLength = firstCp !== undefined && firstCp > 0xffff ? 2 : 1;
        const raw = src.slice(0, lLength + rMatch.index + lastCharLength + rLength);
        const text = raw.slice(lLength, -lLength);
        return {
          type: "del",
          raw,
          text,
          tokens: this.lexer.inlineTokens(text),
        };
      }
    }

    return touchesCjk ? undefined : markedDel.call(this, src, maskedSrc, prevChar);
  };
}
