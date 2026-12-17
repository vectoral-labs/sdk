import { describe, it, expect } from "vitest";
import { computeFingerprint, fingerprintTokens } from "./index.js";
import {
  normalizeTokens,
  normalizedString,
  splitTokens,
  MAX_NORMALIZED_BYTES,
  MIN_TOKENS,
  MIN_UNITS,
} from "./normalize.js";
import { CJK_RANGES, cjkWeight, segmentCJK } from "./cjk.js";
import { hex64, bytesToBase64 } from "./encoding.js";
import {
  saltSeed,
  GLOBAL_SEED,
  shingleSet,
  simHash64,
  minHash64x16,
  signatureBytes,
  bandKeys,
  exactHash,
} from "./similarity.js";

const SALT = "cjk-test-salt-0123456789abcdef00";
const opts = { minHash: true, global: true };

const units = (text: string): number =>
  segmentCJK(normalizedString(text, true), MAX_NORMALIZED_BYTES).units;

const distinctShingles = (tokens: string[]): number => shingleSet(tokens, 0n).length;

/** Asserts the text is fingerprinted, with at least 6 shingles; returns its tokens. */
function expectPasses(text: string): string[] {
  const tokens = fingerprintTokens(text)!;
  expect(tokens).not.toBeNull();
  expect(tokens.length - 2).toBeGreaterThanOrEqual(6);
  const fp = computeFingerprint(text, SALT, opts);
  expect(fp.tooShort).toBe(false);
  expect(fp.simhash).not.toBe("0000000000000000");
  expect(fp.simhashGlobal).not.toBe("0000000000000000");
  expect(fp.bandKeys).toHaveLength(16);
  return tokens;
}

function expectTooShort(text: string): void {
  expect(fingerprintTokens(text)).toBeNull();
  expect(computeFingerprint(text, SALT, opts)).toEqual({ tooShort: true });
}

const cp = (ch: string): number => ch.codePointAt(0)!;

describe("the CJK table", () => {
  it("has sorted, non-overlapping ranges with units 1 or 2", () => {
    let previous = -1;
    for (const [lo, hi, weight] of CJK_RANGES) {
      expect(lo).toBeGreaterThan(previous);
      expect(hi).toBeGreaterThanOrEqual(lo);
      expect([1, 2]).toContain(weight);
      previous = hi;
    }
  });

  // [name, code point, units; 0 means not CJK]
  const boundaries: Array<[string, number, number]> = [
    ["before Extension A", 0x33ff, 0],
    ["first of Extension A", 0x3400, 2],
    ["last of Extension A", 0x4dbf, 2],
    ["Yijing hexagram", 0x4dc0, 0],
    ["first unified ideograph", 0x4e00, 2],
    ["last unified ideograph", 0x9fff, 2],
    ["first Yi syllable", 0xa000, 0],
    ["before the Hangul syllables", 0xabff, 0],
    ["first Hangul syllable", 0xac00, 2],
    ["last Hangul syllable", 0xd7a3, 2],
    ["unassigned after the syllables", 0xd7a4, 0],
    ["first Jamo Extended-B", 0xd7b0, 1],
    ["before hiragana", 0x3040, 0],
    ["first hiragana", 0x3041, 1],
    ["last hiragana letter before the marks", 0x3096, 1],
    ["unassigned after it", 0x3097, 0],
    ["first Jamo", 0x1100, 1],
    ["last Jamo before the fillers", 0x115e, 1],
    ["choseong filler", 0x115f, 0],
    ["jungseong filler", 0x1160, 0],
    ["first Jamo after the fillers", 0x1161, 1],
    ["compatibility Hangul filler", 0x3164, 0],
    ["halfwidth Hangul filler", 0xffa0, 0],
    ["first Kana Supplement", 0x1b000, 1],
    ["last of the long kana run", 0x1b122, 1],
    ["unassigned after it", 0x1b123, 0],
    ["before plane 2", 0x1ffff, 0],
    ["first of Extension B", 0x20000, 2],
    ["last of Extension B", 0x2a6df, 2],
    ["unassigned after Extension B", 0x2a6e0, 0],
    ["last of Extension H", 0x323af, 2],
    ["unassigned after Extension H", 0x323b0, 0],
    ["unassigned in plane 3", 0x3ffff, 0],
  ];
  for (const [name, code, units] of boundaries) {
    it(`gives U+${code.toString(16).toUpperCase()}, ${name}, ${units} units`, () => {
      expect(cjkWeight(code)).toBe(units);
    });
  }

  it("weighs Han and Hangul syllables 2, kana and lone jamo 1", () => {
    for (const ch of "汉한가𠀀豈") expect(cjkWeight(cp(ch))).toBe(2);
    for (const ch of "のアㇰ𛀀ｱᄀㅋﾡ") expect(cjkWeight(cp(ch))).toBe(1);
  });

  it("leaves other scripts, punctuation, symbols and modifiers out", () => {
    const out = [
      ..."aé0,!。、「」【】　ก🚀゠・･", // other scripts and punctuation
      ..."々〻〇ゝゞヽヾ〱〵ーｰﾞ゙゛", // iteration, length and voicing marks
      ..."⼀⺀ㄅ㆐㇀〆〼", // radicals, Bopomofo, Kanbun, strokes, Common-script letters
      String.fromCodePoint(0x1aff0), // Minnan tone letter, a modifier
    ];
    for (const ch of out) expect(cjkWeight(cp(ch))).toBe(0);
  });
});

// The table is pinned to Unicode 16.0; the running Node has its own version.
describe("the CJK table against the runtime's Unicode data", () => {
  const script = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const letter = /\p{General_Category=Lo}/u;
  const unassigned = /\p{General_Category=Cn}/u;
  const fillers = [0x115f, 0x1160, 0x3164, 0xffa0];
  // Letters of these scripts that Unicode added to the BMP and plane 2 after
  // 16.0. A Node with a newer Unicode than 18.0 may need more rows.
  const addedLater: Array<[number, number]> = [
    [0x2b73a, 0x2b73f], // 17.0
    [0x2b81e, 0x2b81e], // 18.0
    [0x2cea2, 0x2cead], // 17.0
  ];
  const hex = (code: number) => code.toString(16);

  it("lists only code points the runtime, where it knows them, calls letters", () => {
    const wrong: string[] = [];
    for (const [lo, hi] of CJK_RANGES) {
      for (let code = lo; code <= hi; code++) {
        const ch = String.fromCodePoint(code);
        if (unassigned.test(ch)) continue;
        if (!script.test(ch) || !letter.test(ch)) wrong.push(hex(code));
      }
    }
    expect(wrong).toEqual([]);
  });

  it("lists every such letter of the BMP and plane 2", () => {
    const missing: string[] = [];
    for (const [first, last] of [[0, 0xffff], [0x20000, 0x2ffff]] as const) {
      for (let code = first; code <= last; code++) {
        const ch = String.fromCodePoint(code);
        if (!script.test(ch) || !letter.test(ch) || cjkWeight(code) > 0) continue;
        if (fillers.includes(code)) continue;
        if (addedLater.some(([lo, hi]) => code >= lo && code <= hi)) continue;
        missing.push(hex(code));
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("CJK text under the 8-token floor", () => {
  const passing: Record<string, string> = {
    "long unspaced Chinese": "请帮我写一封邮件给我的老板说明项目进度",
    "Japanese, kana only": "これはとてもおいしいりょうりなのでぜひたべてみてください",
    "Japanese, kanji only": "東京都港区芝公園四丁目二番八号",
    "Japanese, mixed": "今日の会議の資料をまとめてメールで送ってください",
    "Korean, spaced": "회의 자료를 정리해서 이메일로 보내주세요",
    "Korean, unspaced": "회의자료를정리해서이메일로보내주세요",
    "mixed Chinese and English": "帮我 debug 一下这个 python function 的报错",
    "supplementary-plane Han": "𠀀𠀁𠀂𠀃𠀄𠀅𠀆𠀇𠀈𠀉𠀊𠀋",
  };
  for (const [name, text] of Object.entries(passing)) {
    it(`fingerprints ${name}`, () => {
      expect(normalizeTokens(text, true).length).toBeLessThan(MIN_TOKENS);
      expectPasses(text);
    });
  }

  const short: Record<string, string> = {
    "short Chinese": "今天天气很好",
    "short Japanese": "こんにちはよろしくおねがいします",
    "short kanji": "東京都港区",
    "short Korean": "안녕하세요",
    "short mixed": "帮我 debug 这个",
    "emoji only": "🚀🎉🔥😀🍕👍💯✨🙏🎯🧠⚡".repeat(4),
    "emoji with a little Chinese": "今天天气很好🌞🌞🌞🌞🌞🌞🌞🌞🌞🌞🌞🌞",
    "ASCII punctuation only": "!!!???...---;;;:::///!!!???...---",
    "fullwidth punctuation only": "。「」！".repeat(20),
    "spaced fullwidth punctuation": "。 「 」 ！ 。 「 」",
    "katakana middle dots": "・".repeat(24),
    "halfwidth middle dots": "･".repeat(24),
    "katakana double hyphens": "゠".repeat(24),
    "an unassigned code point": String.fromCodePoint(0x3ffff).repeat(12),
    "jungseong fillers": "\u1160".repeat(24),
    "choseong fillers": "\u115f".repeat(24),
    "compatibility Hangul fillers": "\u3164".repeat(24),
    "halfwidth Hangul fillers": "\uffa0".repeat(24),
    "vertical kana repeat marks": "〱".repeat(24),
    "ideographic iteration marks": "々".repeat(24),
    "prolonged sound marks": "ー".repeat(24),
    "Minnan tone letters": String.fromCodePoint(0x1aff0).repeat(24),
    "a radical with no decomposition": "⺀".repeat(24),
  };
  for (const [name, text] of Object.entries(short)) {
    it(`rejects ${name}`, () => expectTooShort(text));
  }

  // The counts above and below are the ones that tell inclusion apart: a filler
  // counted as a jamo would pass at 24, an unassigned code point as Han at 12.
  it("rejects 12 fillers too", () => {
    for (const filler of ["\u115f", "\u1160", "\u3164"]) expectTooShort(filler.repeat(12));
  });

  it("emits one token per CJK code point", () => {
    expect(expectPasses("请帮我写一封邮件给我的老板")).toEqual([..."请帮我写一封邮件给我的老板"]);
  });
});

describe("the threshold", () => {
  // [name, text, units]
  const cases: Array<[string, string, number]> = [
    ["11 Han", "一二三四五六七八九十百", 22],
    ["12 Han", "一二三四五六七八九十百千", 24],
    ["Japanese, 5 Han and 13 kana", "日本語学校ひらがなとカタカナのれんし", 23],
    ["Japanese, 5 Han and 14 kana", "日本語学校ひらがなとカタカナのれんしゅ", 24],
    ["11 Hangul syllables", "가나다라마바사아자차카", 22],
    ["12 Hangul syllables", "가나다라마바사아자차카타", 24],
    ["23 jamo", "ᄏ".repeat(23), 23],
    ["24 jamo", "ᄏ".repeat(24), 24],
    // NFKC folds a compatibility jamo to a conjoining one.
    ["23 compatibility jamo", "ㅋ".repeat(23), 23],
    ["24 compatibility jamo", "ㅋ".repeat(24), 24],
    ["23 supplementary kana", String.fromCodePoint(0x1b000).repeat(23), 23],
    ["24 supplementary kana", String.fromCodePoint(0x1b000).repeat(24), 24],
    ["6 words and 2 Han", "one two three four five six 你好", 22],
    ["6 words and 3 Han", "one two three four five six 你好吗", 24],
    ["6 words and 1 kana", "one two three four five six の", 19],
    // The kana is glued to the seventh word, which then counts for nothing.
    ["6 words and a word ending in kana", "one two three four five six sevenの", 19],
    ["5 words and 8 kana", `one two three four five ${"あ".repeat(8)}`, 23],
    ["5 words and 9 kana", `one two three four five ${"あ".repeat(9)}`, 24],
  ];
  for (const [name, text, want] of cases) {
    it(`${name}: ${want} units`, () => {
      expect(normalizeTokens(text, true).length).toBeLessThan(MIN_TOKENS);
      expect(units(text)).toBe(want);
      if (want >= MIN_UNITS) expectPasses(text);
      else expectTooShort(text);
    });
  }

  it("leaves 7 words and a separate kana to the 8-token gate", () => {
    const text = "one two three four five six seven の";
    expect(expectPasses(text)).toEqual(normalizeTokens(text, true));
  });
});

describe("normalization on the CJK path", () => {
  it("gives an unspaced Latin word no weight", () => {
    const glued = "一二三四五python六七八九十百";
    expect(units(glued)).toBe(22);
    expectTooShort(glued);
    const spaced = "python 一二三四五六七八九十百";
    expect(units(spaced)).toBe(25);
    expect(expectPasses(spaced)[0]).toBe("python");
  });

  it("keeps a digit bucket as its own piece", () => {
    const tokens = expectPasses("第123章讲述了主角的冒险故事");
    expect(tokens.slice(0, 3)).toEqual(["第", "00", "章"]);
  });

  it("emits each compatibility jamo as a conjoining one", () => {
    expect(expectPasses("ㅋ".repeat(24))).toEqual(Array(24).fill("ᄏ"));
  });

  it("passes repeated laughter on its length, with one distinct shingle", () => {
    expect(distinctShingles(expectPasses("哈".repeat(12)))).toBe(1);
  });

  it("keeps fullwidth punctuation as weightless pieces", () => {
    const short = "一二三四五，六七八九十百！";
    expect(units(short)).toBe(22);
    expectTooShort(short);
    const tokens = expectPasses("一二三四五，六七八九十百千！");
    expect(tokens).toContain(",");
    expect(tokens).toContain("!");
  });

  it("gives a middle dot between kana no weight", () => {
    const short = `${"あ".repeat(12)}・${"い".repeat(11)}`;
    expect(units(short)).toBe(23);
    expectTooShort(short);
    const text = `${"あ".repeat(12)}・${"い".repeat(12)}`;
    expect(units(text)).toBe(24);
    expect(expectPasses(text)[12]).toBe("・");
  });

  it("treats the halfwidth middle dot like the fullwidth one", () => {
    const full = `${"あ".repeat(12)}・${"い".repeat(12)}`;
    const half = full.replace("・", "･");
    expect(fingerprintTokens(half)).toEqual(fingerprintTokens(full));
    expect(computeFingerprint(half, SALT, opts)).toEqual(computeFingerprint(full, SALT, opts));
  });

  it("counts only the letters of a word with a prolonged sound mark", () => {
    expect(units("コーヒー")).toBe(2);
    expect(segmentCJK("コーヒー", MAX_NORMALIZED_BYTES).tokens).toEqual(["コ", "ー", "ヒ", "ー"]);
  });

  it("gives a modifier between letters no units", () => {
    expect(units("人々")).toBe(2);
    for (const mark of ["ー", "々", "ゝ", "〱"]) {
      const short = `${"あ".repeat(12)}${mark}${"い".repeat(11)}`;
      expect(units(short)).toBe(23);
      expectTooShort(short);
    }
  });

  it("maps radicals and compatibility ideographs through NFKC", () => {
    // U+2F00 (Kangxi radical one) and U+F900 (compatibility ideograph).
    const tokens = expectPasses("⼀豈".repeat(6));
    expect(tokens.slice(0, 2)).toEqual(["一", "豈"]);
  });
});

describe("the byte cap on the CJK path", () => {
  const han = (unit: string, length: number): string => unit.repeat(length / unit.length);
  // n three-byte pieces and their joining spaces take 4n - 1 bytes: 32,767 here.
  const longest = "汉".repeat(8192);
  const bytes = (tokens: string[]): number => new TextEncoder().encode(tokens.join(" ")).length;

  it("passes an unspaced run whose character stream just fits", () => {
    const tokens = expectPasses(longest);
    expect(tokens).toEqual(Array(8192).fill("汉"));
    expect(bytes(tokens)).toBe(MAX_NORMALIZED_BYTES - 1);
  });

  it("rejects one character more, though the whitespace stream still fits", () => {
    const text = `${longest}汉`;
    expect(normalizeTokens(text, false)).toEqual([text]);
    expect(segmentCJK(text, MAX_NORMALIZED_BYTES).truncated).toBe(true);
    expect(segmentCJK(longest, MAX_NORMALIZED_BYTES).truncated).toBe(false);
    expectTooShort(text);
  });

  it("counts a prefix against the same cap", () => {
    // "翻 译 : " takes 9 bytes, then each character takes 4 with its space.
    const text = `翻译: ${"汉".repeat(8189)}`;
    expect(bytes(expectPasses(text))).toBe(MAX_NORMALIZED_BYTES - 3);
    expectTooShort(`${text}汉`);
  });

  const overCap: Record<string, string> = {
    "an unspaced run just under the cap as a word": "汉".repeat(10_922),
    "a long unspaced run": han("汉字测试", 12_000),
    "another long unspaced run": han("天气很好", 12_000),
    "a prefix and a long unspaced run": `翻译: ${han("汉字测试", 12_000)}`,
    "a few words and a run past the cap": `one two three four five six seven ${"汉".repeat(10_923)}`,
    "a few words and a run only splitting overflows": `one two three ${longest}`,
    // Digit bucketing shrinks this run to "000", but exact_hash keeps it whole.
    "a few characters and a long digit run": `一二三四五六七八九十百千 ${"1".repeat(40_000)}`,
  };
  for (const [name, text] of Object.entries(overCap)) {
    it(`rejects ${name}`, () => expectTooShort(text));
  }

  it("leaves text the 8-token gate accepts alone when the cap drops its tail", () => {
    const text = `one two three four five six seven eight ${han("汉字测试", 12_000)}`;
    expect(expectPasses(text)).toEqual(normalizeTokens(text, true));
  });
});

// ---- Properties -------------------------------------------------------------

/** Seeded PRNG (mulberry32), so a failure reproduces. */
function prng(seed: number) {
  let a = seed;
  const next = (): number => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number): number => Math.floor(next() * n);
  const pick = <T>(items: readonly T[]): T => items[int(items.length)]!;
  const string = (alphabet: readonly string[], length: number): string =>
    Array.from({ length }, () => pick(alphabet)).join("");
  return { int, pick, string };
}

const SPACES = [" ", " ", " ", "  ", "\n", "\t", " ", "\u0085", " ", "　"];
const NON_CJK = [
  "a", "b", "c", "Z", "é", "ß", "İ", "ﬁ", "①", "１", "Ж", "α", "ا", "ก",
  "0", "7", "!", ".", "。", "「", "，", "🚀", "́", "﻿",
];
const CJK = ["汉", "字", "一", "の", "ア", "ｱ", "ㇰ", "가", "ᄀ", "ㅋ", "ヿ", "𠀀", "𛀀"];
// Never CJK, though they sit among the code points that are.
const NEAR_CJK = ["々", "ー", "〱", "ㄅ", "⺀", "\u3164", "\u{3ffff}"];
const MIXED = [...CJK, ...CJK, ...NEAR_CJK, "a", "b", "7", ",", "。", "！", "🚀", ...SPACES];

describe("properties", () => {
  it("never changes the decision or tokens for text without CJK", () => {
    const r = prng(1);
    let passed = 0;
    let rejected = 0;
    for (let n = 0; n < 3000; n++) {
      const words = Array.from({ length: r.int(15) }, () => r.string(NON_CJK, 1 + r.int(5)));
      // Now and then a word that crosses the byte cap on its own.
      if (n % 100 === 0) words.splice(r.int(words.length + 1), 0, "x".repeat(40_000));
      const text = words.map((w) => w + r.pick(SPACES)).join("");
      expect([...normalizedString(text, true)].some((c) => cjkWeight(cp(c)) > 0)).toBe(false);

      const shipped = normalizeTokens(text, true);
      if (shipped.length >= MIN_TOKENS) {
        passed++;
        expect(fingerprintTokens(text)).toEqual(shipped);
      } else {
        rejected++;
        expect(fingerprintTokens(text)).toBeNull();
      }
    }
    expect(passed).toBeGreaterThan(500);
    expect(rejected).toBeGreaterThan(500);
  });

  it("never changes a fingerprint the 8-token gate produces", () => {
    const r = prng(2);
    let checked = 0;
    for (let n = 0; n < 200; n++) {
      const alphabet = n % 2 ? NON_CJK : MIXED;
      const text = Array.from({ length: 8 + r.int(20) }, () => r.string(alphabet, 1 + r.int(6)))
        .join(" ");
      const tokens = normalizeTokens(text, true);
      if (tokens.length < MIN_TOKENS) continue;
      checked++;
      const seed = saltSeed(SALT);
      const hashes = shingleSet(tokens, seed);
      const sig = minHash64x16(hashes);
      expect(computeFingerprint(text, SALT, opts)).toEqual({
        tooShort: false,
        simhash: hex64(simHash64(hashes)),
        exactHash: hex64(exactHash(text, seed)),
        minhashB64: bytesToBase64(signatureBytes(sig)),
        bandKeys: bandKeys(sig, seed).map((k) => k.toString(10)),
        simhashGlobal: hex64(simHash64(shingleSet(tokens, GLOBAL_SEED))),
      });
    }
    expect(checked).toBeGreaterThan(150);
  });

  // The same rule in two steps: segment everything, then cap.
  function segmentThenCap(normalized: string, maxBytes: number) {
    const pieces: Array<{ piece: string; weight: number }> = [];
    for (const token of normalized.split(/\p{White_Space}+/u).filter((t) => t !== "")) {
      const chars = [...token];
      if (!chars.some((c) => cjkWeight(cp(c)) > 0)) {
        pieces.push({ piece: token, weight: 3 });
        continue;
      }
      let run = "";
      for (const c of chars) {
        const weight = cjkWeight(cp(c));
        if (weight === 0) {
          run += c;
          continue;
        }
        if (run) pieces.push({ piece: run, weight: 0 });
        run = "";
        pieces.push({ piece: c, weight });
      }
      if (run) pieces.push({ piece: run, weight: 0 });
    }
    const encoder = new TextEncoder();
    let bytes = 0;
    let kept = 0;
    for (; kept < pieces.length; kept++) {
      const n = encoder.encode(pieces[kept]!.piece).length + (kept > 0 ? 1 : 0);
      if (bytes + n > maxBytes) break;
      bytes += n;
    }
    const head = pieces.slice(0, kept);
    return {
      tokens: head.map((p) => p.piece),
      units: head.reduce((sum, p) => sum + p.weight, 0),
      truncated: kept < pieces.length,
    };
  }

  it("segments and caps in one pass like segmenting, then capping", () => {
    const r = prng(3);
    for (let n = 0; n < 3000; n++) {
      const s = normalizedString(r.string(MIXED, r.int(60)), true);
      const maxBytes = n % 3 === 0 ? MAX_NORMALIZED_BYTES : r.int(160);
      const got = segmentCJK(s, maxBytes);
      expect(got).toEqual(segmentThenCap(s, maxBytes));
      // No piece is worth more than a word, so MIN_UNITS implies MIN_TOKENS pieces.
      expect(got.units).toBeLessThanOrEqual(3 * got.tokens.length);
    }
  });

  it("agrees with the two-step reference at the real byte cap", () => {
    const r = prng(4);
    for (let n = 0; n < 5; n++) {
      const s = normalizedString(r.string(MIXED, 20_000), true);
      const got = segmentCJK(s, MAX_NORMALIZED_BYTES);
      expect(got).toEqual(segmentThenCap(s, MAX_NORMALIZED_BYTES));
      expect(got.tokens.length).toBeLessThan(segmentCJK(s, Infinity).tokens.length);
    }
  });

  it("treats unspaced CJK like the same characters spaced out", () => {
    const r = prng(5);
    for (let n = 0; n < 500; n++) {
      const s = normalizedString(r.string(CJK, r.int(40)), true);
      expect(segmentCJK(s, MAX_NORMALIZED_BYTES).tokens).toEqual(splitTokens([...s].join(" ")));
    }
  });
});
