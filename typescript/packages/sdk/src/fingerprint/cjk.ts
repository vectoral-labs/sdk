// Re-tokenization for text under the 8-token floor. Chinese and Japanese are
// written without spaces, so a whole sentence is one whitespace token. Here
// every CJK code point becomes a token of its own, and length is counted in
// thirds of an English word: a word is 3, a Han or Hangul code point 2, a kana
// 1. So MIN_UNITS is 8 English words: Han and Hangul run at about 1.5
// characters per English word, kana at about 3.

import { splitTokens } from "./normalize.js";

// Pinned as explicit code point ranges rather than \p{Script=…}, whose tables
// follow the runtime's Unicode version while the gate must be bit-exact across
// languages. Inclusive and sorted. CJK punctuation is not included: 。「」, and
// inside the Katakana block ゠ (U+30A0), ・ (U+30FB) and halfwidth ・ (U+FF65).
export const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x11ff], // Hangul Jamo
  [0x2e80, 0x2fdf], // CJK Radicals Supplement, Kangxi Radicals
  [0x3005, 0x3007], // 々 〆 〇
  [0x3021, 0x3029], // Hangzhou numerals
  [0x3031, 0x3035], // kana repeat marks
  [0x3038, 0x303c], // 〸 〹 〺 〻 〼
  [0x3040, 0x309f], // Hiragana
  [0x30a1, 0x30fa], // Katakana letters
  [0x30fc, 0x30ff], // prolonged sound mark, iteration marks, ヿ
  [0x3100, 0x31ff], // Bopomofo, Hangul Compatibility Jamo, Kanbun, CJK Strokes, Katakana Extensions
  [0x3400, 0x4dbf], // CJK Extension A
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0xa960, 0xa97f], // Hangul Jamo Extended-A
  [0xac00, 0xd7ff], // Hangul Syllables, Hangul Jamo Extended-B
  [0xf900, 0xfaff], // CJK Compatibility Ideographs
  [0xff66, 0xffdc], // halfwidth Katakana and Hangul (NFKC folds these anyway)
  [0x1b000, 0x1b16f], // Kana Supplement and extensions
  [0x20000, 0x3ffff], // planes 2 and 3: later CJK Extensions
];

export function isCJK(cp: number): boolean {
  for (const [lo, hi] of CJK_RANGES) {
    if (cp < lo) return false;
    if (cp <= hi) return true;
  }
  return false;
}

/** Units of one CJK code point: kana 1, everything else 2. */
export function cjkWeight(cp: number): number {
  const kana =
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x31f0 && cp <= 0x31ff) ||
    (cp >= 0x1b000 && cp <= 0x1b16f);
  return kana ? 1 : 2;
}

const WORD_UNITS = 3;
const encoder = new TextEncoder();

/**
 * Segment a normalized string and cap it in one pass. A whitespace token with
 * no CJK is emitted whole and counts as a word. In a token with CJK, each CJK
 * code point is its own piece and each run between them is one piece worth
 * nothing. Emission stops for good at the first piece that would take the
 * space-joined stream past maxBytes of UTF-8; units count emitted pieces only.
 */
export function segmentCJK(
  normalized: string,
  maxBytes: number,
): { tokens: string[]; units: number } {
  const tokens: string[] = [];
  let units = 0;
  let bytes = 0;
  const emit = (piece: string, weight: number): boolean => {
    const n = encoder.encode(piece).length + (tokens.length > 0 ? 1 : 0);
    if (bytes + n > maxBytes) return false;
    bytes += n;
    units += weight;
    tokens.push(piece);
    return true;
  };

  for (const token of splitTokens(normalized)) {
    let hasCJK = false;
    let runStart = 0;
    for (let i = 0; i < token.length; ) {
      const cp = token.codePointAt(i)!;
      const next = i + (cp > 0xffff ? 2 : 1);
      if (isCJK(cp)) {
        hasCJK = true;
        if (i > runStart && !emit(token.slice(runStart, i), 0)) return { tokens, units };
        if (!emit(token.slice(i, next), cjkWeight(cp))) return { tokens, units };
        runStart = next;
      }
      i = next;
    }
    if (runStart < token.length && !emit(token.slice(runStart), hasCJK ? 0 : WORD_UNITS)) {
      return { tokens, units };
    }
  }
  return { tokens, units };
}
