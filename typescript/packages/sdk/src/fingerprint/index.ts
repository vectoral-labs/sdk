// Public fingerprint API — a port of the normative Go implementation
// (Compute + ConversationKey). Output fields are already in wire encoding
// (hex / base64 / decimal strings) so the client attaches them directly.

import { hex64, utf8, bytesToBase64 } from "./encoding.js";
import { xxh64 } from "./xxhash64.js";
import {
  normalizeTokens,
  normalizedString,
  capDropsTokens,
  MAX_NORMALIZED_BYTES,
  MIN_TOKENS,
  MIN_UNITS,
} from "./normalize.js";
import { segmentCJK } from "./cjk.js";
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

export interface FingerprintOptions {
  /** Also compute the MinHash signature + band keys. */
  minHash: boolean;
  /** Also compute the unsalted global SimHash (cross-customer opt-in). */
  global: boolean;
}

export interface ComputedFingerprint {
  /**
   * True when the prompt gets no fingerprint; no other field is set. The floor
   * is 8 whitespace-separated words, or for text containing CJK the equivalent:
   * about 12 Chinese or Korean characters (24 kana). Text under 8 words gets one
   * only if all of it fits the 32 KiB input cap, both as words and with every
   * CJK character split out: about 8,000 unspaced Chinese characters.
   */
  tooShort: boolean;
  simhash?: string; // 16 hex digits
  exactHash?: string; // 16 hex digits
  minhashB64?: string; // base64 of 128 bytes
  bandKeys?: string[]; // 16 decimal signed int64 strings
  simhashGlobal?: string; // 16 hex digits
}

/**
 * The token stream a fingerprint of text is built from, or null when it gets
 * none. Text with 8 or more whitespace tokens keeps those tokens. Otherwise
 * every CJK code point becomes a token of its own, and the stream is used if it
 * holds at least MIN_UNITS, which text without CJK never does, and if the byte
 * cap dropped nothing from the whitespace stream or from this one.
 */
export function fingerprintTokens(text: string): string[] | null {
  const tokens = normalizeTokens(text, true);
  if (tokens.length >= MIN_TOKENS) return tokens;
  // Below the floor a fingerprint covers the whole text or is not made.
  // exactHash and conversationKey read the capped whitespace tokens, and an
  // unspaced run over the cap is one token: they would hash only what precedes
  // it, the same for different texts. The uncollapsed stream exactHash reads is
  // the longer of the two, so checking it covers both.
  if (capDropsTokens(text, false)) return null;
  const segmented = segmentCJK(normalizedString(text, true), MAX_NORMALIZED_BYTES);
  // Split into characters, the stream gains a space per piece, so it can pass
  // the cap when the whitespace stream does not.
  return !segmented.truncated && segmented.units >= MIN_UNITS ? segmented.tokens : null;
}

/** Run the full normative pipeline over text with the tenant salt. */
export function computeFingerprint(
  text: string,
  salt: string,
  opts: FingerprintOptions,
): ComputedFingerprint {
  const seed = saltSeed(salt);
  const tokens = fingerprintTokens(text);
  if (tokens === null) return { tooShort: true };
  const hashes = shingleSet(tokens, seed);
  const fp: ComputedFingerprint = {
    tooShort: false,
    simhash: hex64(simHash64(hashes)),
    exactHash: hex64(exactHash(text, seed)),
  };
  if (opts.minHash) {
    const sig = minHash64x16(hashes);
    fp.minhashB64 = bytesToBase64(signatureBytes(sig));
    fp.bandKeys = bandKeys(sig, seed).map((k) => k.toString(10));
  }
  if (opts.global) {
    fp.simhashGlobal = hex64(simHash64(shingleSet(tokens, GLOBAL_SEED)));
  }
  return fp;
}

/**
 * Fallback conversation key derived from the first user message:
 * "c_" + hex64(XXH64(normalized text, tenant seed)).
 */
export function conversationKey(firstUserMessage: string, salt: string): string {
  const tokens = normalizeTokens(firstUserMessage, true);
  return "c_" + hex64(xxh64(utf8(tokens.join(" ")), saltSeed(salt)));
}
