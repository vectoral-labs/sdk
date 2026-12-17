import { describe, it, expect } from "vitest";
import {
  computeFingerprint,
  computeUnsaltedFingerprint,
  promptFingerprintBlock,
  UNSALTED_SALT_ID,
} from "./index.js";

// Short CJK text that only the character-based path fingerprints: one
// whitespace token, well over the unit threshold.
const SHORT_CHINESE = "请帮我写一封给房东的邮件说明下个月房租会晚几天到账";
const SHORT_JAPANESE = "来週の会議の議事録を短くまとめてください";
const SALT = "a-test-salt-that-is-long-enough-to-pass-0123";

describe("the CJK path in unsalted mode", () => {
  it("fingerprints short CJK text in both modes", () => {
    for (const text of [SHORT_CHINESE, SHORT_JAPANESE]) {
      expect(computeFingerprint(text, SALT, { minHash: true, global: false }).tooShort).toBe(false);
      expect(computeUnsaltedFingerprint(text).tooShort).toBe(false);
    }
  });

  it("gives the unsalted block the same hashes as the salted pipeline run with no salt", () => {
    const unsalted = computeUnsaltedFingerprint(SHORT_CHINESE);
    // The global SimHash of the salted pipeline uses the same tokens with seed 0.
    const salted = computeFingerprint(SHORT_CHINESE, SALT, { minHash: true, global: true });
    expect(unsalted.simhash).toBe(salted.simhashGlobal);
    expect(unsalted.simhashGlobal).toBe(unsalted.simhash);
  });

  it("returns a valid unsalted wire block for short CJK text", () => {
    const block = promptFingerprintBlock(SHORT_CHINESE);
    expect(block).toBeDefined();
    expect(block!.salt_id).toBe(UNSALTED_SALT_ID);
    expect(block!.simhash_global).toBe(block!.simhash);
    expect(block!.band_keys).toHaveLength(16);
  });

  it("still gives nothing for CJK text under the threshold", () => {
    expect(computeUnsaltedFingerprint("你好").tooShort).toBe(true);
    expect(promptFingerprintBlock("你好")).toBeUndefined();
  });
});
