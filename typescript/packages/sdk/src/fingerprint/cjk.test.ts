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
import { CJK_RANGES, cjkWeight, isCJK, segmentCJK } from "./cjk.js";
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

describe("CJK code points", () => {
  it("has sorted, non-overlapping ranges", () => {
    let previous = -1;
    for (const [lo, hi] of CJK_RANGES) {
      expect(lo).toBeGreaterThan(previous);
      expect(hi).toBeGreaterThanOrEqual(lo);
      previous = hi;
    }
  });

  it("includes both ends of every range and nothing just outside", () => {
    for (const [lo, hi] of CJK_RANGES) {
      expect(isCJK(lo)).toBe(true);
      expect(isCJK(hi)).toBe(true);
      const touches = (cp: number) => CJK_RANGES.some(([a, b]) => cp >= a && cp <= b);
      if (!touches(lo - 1)) expect(isCJK(lo - 1)).toBe(false);
      if (!touches(hi + 1)) expect(isCJK(hi + 1)).toBe(false);
    }
  });

  it("leaves Latin, Thai, emoji and CJK punctuation out", () => {
    for (const ch of "aé0,!。、「」【】　ก🚀゠・･") expect(isCJK(ch.codePointAt(0)!)).toBe(false);
  });

  it("keeps the Katakana around ゠ and ・, with the prolonged sound mark", () => {
    for (const ch of "ゟァヺーヿｦ") expect(isCJK(ch.codePointAt(0)!)).toBe(true);
  });

  it("weighs kana 1 and every other CJK code point 2", () => {
    for (const ch of "のアㇰ𛀀") expect(cjkWeight(ch.codePointAt(0)!)).toBe(1);
    for (const ch of "汉한ᄀㅋㄅ々𠀀") expect(cjkWeight(ch.codePointAt(0)!)).toBe(2);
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
  };
  for (const [name, text] of Object.entries(short)) {
    it(`rejects ${name}`, () => expectTooShort(text));
  }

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

  it("weighs compatibility jamo as Hangul", () => {
    const tokens = expectPasses("ㅋ".repeat(12));
    expect(tokens).toEqual(Array(12).fill("ᄏ"));
    expectTooShort("ㅋ".repeat(11));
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

  it("maps radicals and compatibility ideographs through NFKC", () => {
    // U+2F00 (Kangxi radical one) and U+F900 (compatibility ideograph).
    const tokens = expectPasses("⼀豈".repeat(6));
    expect(tokens.slice(0, 2)).toEqual(["一", "豈"]);
  });
});

describe("the byte cap on the CJK path", () => {
  const han = (unit: string, length: number): string => unit.repeat(length / unit.length);
  // 10,922 three-byte characters are 32,766 bytes; one more crosses the cap.
  const longest = "汉".repeat(10_922);

  it("passes an unspaced run just under the cap, on the head of its pieces", () => {
    expect(normalizeTokens(longest, false)).toEqual([longest]);
    // 8,192 three-byte pieces and their joining spaces are 32,767 bytes.
    expect(expectPasses(longest)).toEqual(Array(8192).fill("汉"));
    const other = "字".repeat(10_922);
    expect(computeFingerprint(other, SALT, opts).exactHash).not.toBe(
      computeFingerprint(longest, SALT, opts).exactHash,
    );
  });

  const overCap: Record<string, string> = {
    "an unspaced run one character over": `${longest}汉`,
    "a long unspaced run": han("汉字测试", 12_000),
    "another long unspaced run": han("天气很好", 12_000),
    "a prefix and a long unspaced run": `翻译: ${han("汉字测试", 12_000)}`,
    "a few words and a long unspaced run": `one two three four five six seven ${longest}汉`,
    // Digit bucketing shrinks this run to "000", but exact_hash keeps it whole.
    "a few characters and a long digit run": `一二三四五六七八九十百千 ${"1".repeat(40_000)}`,
  };
  for (const [name, text] of Object.entries(overCap)) {
    it(`rejects ${name}`, () => {
      expect(normalizeTokens(text, false).length).toBeLessThan(
        splitTokens(normalizedString(text, false)).length,
      );
      expectTooShort(text);
    });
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
const CJK = [
  "汉", "字", "一", "の", "ア", "ｱ", "ㇰ", "가", "ᄀ", "ㅋ", "ㄅ", "々", "𠀀", "𛀀",
];
const MIXED = [...CJK, ...CJK, "a", "b", "7", ",", "。", "！", "🚀", ...SPACES];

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
      expect([...normalizedString(text, true)].some((c) => isCJK(c.codePointAt(0)!))).toBe(false);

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
      if (!chars.some((c) => isCJK(c.codePointAt(0)!))) {
        pieces.push({ piece: token, weight: 3 });
        continue;
      }
      let run = "";
      for (const c of chars) {
        const cp = c.codePointAt(0)!;
        if (!isCJK(cp)) {
          run += c;
          continue;
        }
        if (run) pieces.push({ piece: run, weight: 0 });
        run = "";
        pieces.push({ piece: c, weight: cjkWeight(cp) });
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
