// Public fingerprint API — a port of the normative Go implementation
// (Compute + ConversationKey). Output fields are already in wire encoding
// (hex / base64 / decimal strings) so the client attaches them directly.

import { hex64, utf8, bytesToBase64 } from "./encoding.js";
import type { PromptFingerprintBlock } from "../resources/inference.js";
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
 * The same pipeline with the global seed (0) on every hash: simhash,
 * exact_hash, minhash and band_keys. Nothing secret goes in, so anyone holding
 * the same text computes the same values. That is what makes the unsalted
 * block comparable across the Vectoral customers who send it.
 * `simhashGlobal` equals `simhash` here by definition.
 */
export function computeUnsaltedFingerprint(
  text: string,
  opts: { minHash?: boolean } = {},
): ComputedFingerprint {
  const tokens = fingerprintTokens(text);
  if (tokens === null) return { tooShort: true };
  const hashes = shingleSet(tokens, GLOBAL_SEED);
  const simhash = hex64(simHash64(hashes));
  const fp: ComputedFingerprint = {
    tooShort: false,
    simhash,
    exactHash: hex64(exactHash(text, GLOBAL_SEED)),
    simhashGlobal: simhash,
  };
  if (opts.minHash ?? true) {
    const sig = minHash64x16(hashes);
    fp.minhashB64 = bytesToBase64(signatureBytes(sig));
    fp.bandKeys = bandKeys(sig, GLOBAL_SEED).map((k) => k.toString(10));
  }
  return fp;
}

/** `salt_id` of the unsalted block. */
export const UNSALTED_SALT_ID = "vectoral:unsalted-v1";

/** The `prompt_fingerprint` object of a score request, in wire form. */
export type PromptFingerprintWire = PromptFingerprintBlock;

/** `salt_id` values starting with this prefix are reserved; the server drops them. */
export const RESERVED_SALT_ID_PREFIX = "vectoral:";

export interface PromptFingerprintOptions {
  /** Secret salt. Omit for the unsalted block. Needs `saltId`. */
  salt?: string | undefined;
  /** Your name for this salt's era, for example `acme-2026-09`. Sent as `salt_id`. */
  saltId?: string | undefined;
  /** Salted only: also send the global simhash (comparable across customers). */
  shareGlobal?: boolean | undefined;
  /**
   * Your conversation id, sent as `conversation_key`. Use the same one on every
   * turn of a chat. An id of 256 UTF-8 bytes or fewer is sent exactly as you
   * pass it, so pass an opaque id and never one that is itself sensitive, such as
   * a hash you computed without your salt. An id over 256 bytes is replaced with
   * `c_` plus the XXH64 of its bytes (seeded like the block), so the server does
   * not drop the block.
   */
  conversationKey?: string | undefined;
  /**
   * The conversation's first user message. Used only when `conversationKey` is
   * not given: the key becomes a hash of this message, with your salt when
   * salted and with the global seed when unsalted. Pass it on every turn.
   * Leave both out, or pass an empty or whitespace-only message, and the block
   * carries no `conversation_key`.
   */
  firstUserMessage?: string | undefined;
}

const MAX_CONVERSATION_KEY_BYTES = 256;

/** True when the message has at least one token, so hashing it means something. */
function hasTokens(message: string | undefined): message is string {
  return message !== undefined && normalizeTokens(message, true).length > 0;
}

/** The key as sent: a caller id that is too long for the server is hashed. */
function wireConversationKey(id: string, seed: bigint): string {
  const bytes = utf8(id);
  if (bytes.length <= MAX_CONVERSATION_KEY_BYTES) return id;
  return "c_" + hex64(xxh64(bytes, seed));
}

/**
 * Build the ready-to-send `prompt_fingerprint` block for `text`.
 *
 * Unsalted when no salt is given: `salt_id` is `vectoral:unsalted-v1`,
 * `simhash_global` equals `simhash`. Salted when `{ salt, saltId }` is given:
 * `simhash_global` only with `shareGlobal`. `text` should hold the
 * user-authored messages of the request, in order.
 *
 * `conversation_key`, in either mode: your `conversationKey` when given, else a
 * hash of `firstUserMessage` (salted with your salt, or with the global seed
 * when unsalted), else none. A `firstUserMessage` that is empty or only
 * whitespace gives no key. The key must stay the same across the turns of a
 * chat, so pass your conversation id or the first user message on every turn;
 * never derive it from `text`, which grows. The salted derivation from
 * `firstUserMessage` always uses your salt. A `conversationKey` you pass is sent
 * as is when it fits in 256 bytes, so the helper cannot vouch for it. Returns `undefined` when the text is under the token
 * floor. The text is hashed in-process and never returned.
 *
 * Pass both `salt` and `saltId`, or neither (both `undefined` is "neither", so
 * `{ salt: process.env.X, saltId: process.env.Y }` gives the unsalted block when
 * both variables are unset). Anything else throws: one of the two missing, an
 * empty string, or a `saltId` starting with `vectoral:`, which is reserved.
 * This helper does not check salt strength; the client does.
 */
export function promptFingerprintBlock(
  text: string,
  opts: PromptFingerprintOptions = {},
): PromptFingerprintWire | undefined {
  const { salt, saltId } = opts;
  if (salt === undefined && saltId === undefined) {
    const fp = computeUnsaltedFingerprint(text);
    if (fp.tooShort) return undefined;
    const block: PromptFingerprintWire = {
      v: 1,
      salt_id: UNSALTED_SALT_ID,
      simhash: fp.simhash!,
      exact_hash: fp.exactHash!,
      minhash: fp.minhashB64!,
      band_keys: fp.bandKeys!,
      simhash_global: fp.simhashGlobal!,
    };
    const key = opts.conversationKey
      ? wireConversationKey(opts.conversationKey, GLOBAL_SEED)
      : hasTokens(opts.firstUserMessage)
        ? unsaltedConversationKey(opts.firstUserMessage)
        : undefined;
    if (key !== undefined) block.conversation_key = key;
    return block;
  }
  if (!salt || !saltId) {
    throw new TypeError(
      "promptFingerprintBlock: salted mode needs both a non-empty `salt` and `saltId` " +
        "(pass neither for the unsalted block)",
    );
  }
  if (saltId.startsWith(RESERVED_SALT_ID_PREFIX)) {
    throw new TypeError(
      `promptFingerprintBlock: saltId must not start with "${RESERVED_SALT_ID_PREFIX}" (reserved)`,
    );
  }
  const fp = computeFingerprint(text, salt, {
    minHash: true,
    global: opts.shareGlobal ?? false,
  });
  if (fp.tooShort) return undefined;
  const block: PromptFingerprintWire = {
    v: 1,
    salt_id: saltId,
    simhash: fp.simhash!,
    exact_hash: fp.exactHash!,
    minhash: fp.minhashB64!,
    band_keys: fp.bandKeys!,
  };
  const key = opts.conversationKey
    ? wireConversationKey(opts.conversationKey, saltSeed(salt))
    : hasTokens(opts.firstUserMessage)
      ? conversationKey(opts.firstUserMessage, salt)
      : undefined;
  if (key !== undefined) block.conversation_key = key;
  // A salted block must never present its own simhash as the global one.
  if (fp.simhashGlobal !== undefined && fp.simhashGlobal !== fp.simhash) {
    block.simhash_global = fp.simhashGlobal;
  }
  return block;
}

/**
 * Salted conversation key derived from the first user message:
 * "c_" + hex64(XXH64(normalized text, tenant seed)).
 */
export function conversationKey(firstUserMessage: string, salt: string): string {
  const tokens = normalizeTokens(firstUserMessage, true);
  return "c_" + hex64(xxh64(utf8(tokens.join(" ")), saltSeed(salt)));
}

/**
 * Unsalted conversation key, the counterpart of `conversationKey` with
 * the global seed: "c_" + hex64(XXH64(normalized text, 0)).
 */
export function unsaltedConversationKey(firstUserMessage: string): string {
  const tokens = normalizeTokens(firstUserMessage, true);
  return "c_" + hex64(xxh64(utf8(tokens.join(" ")), GLOBAL_SEED));
}
