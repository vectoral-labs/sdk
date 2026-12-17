// Public fingerprint API — a port of the normative Go implementation
// (Compute + ConversationKey). Output fields are already in wire encoding
// (hex / base64 / decimal strings) so the client attaches them directly.

import { hex64, utf8, bytesToBase64 } from "./encoding.js";
import type { PromptFingerprintBlock } from "../resources/inference.js";
import { xxh64 } from "./xxhash64.js";
import { normalizeTokens, MIN_TOKENS } from "./normalize.js";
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
  /** True when the prompt is under the 8-token floor; no other field is set. */
  tooShort: boolean;
  simhash?: string; // 16 hex digits
  exactHash?: string; // 16 hex digits
  minhashB64?: string; // base64 of 128 bytes
  bandKeys?: string[]; // 16 decimal signed int64 strings
  simhashGlobal?: string; // 16 hex digits
}

/** Run the full normative pipeline over text with the tenant salt. */
export function computeFingerprint(
  text: string,
  salt: string,
  opts: FingerprintOptions,
): ComputedFingerprint {
  const seed = saltSeed(salt);
  const tokens = normalizeTokens(text, true);
  if (tokens.length < MIN_TOKENS) return { tooShort: true };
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
  const tokens = normalizeTokens(text, true);
  if (tokens.length < MIN_TOKENS) return { tooShort: true };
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
  /** Use this as `conversation_key` instead of deriving one from `text`. */
  conversationKey?: string | undefined;
}

/**
 * Build the ready-to-send `prompt_fingerprint` block for `text`.
 *
 * Unsalted when no salt is given: `salt_id` is `vectoral:unsalted-v1`,
 * `simhash_global` equals `simhash`. Salted when `{ salt, saltId }` is given:
 * `simhash_global` only with `shareGlobal`. Both modes carry a
 * `conversation_key`: your `conversationKey` option when given, else one derived
 * from `text`. `text` should hold the user-authored messages of the request, in
 * order; because that changes every turn, pass a stable `conversationKey`, for
 * example `unsaltedConversationKey(firstUserMessage)`. Returns `undefined` when the text
 * is under the token floor. The text is hashed in-process and never returned.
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
    return {
      v: 1,
      salt_id: UNSALTED_SALT_ID,
      simhash: fp.simhash!,
      exact_hash: fp.exactHash!,
      conversation_key: opts.conversationKey || unsaltedConversationKey(text),
      minhash: fp.minhashB64!,
      band_keys: fp.bandKeys!,
      simhash_global: fp.simhashGlobal!,
    };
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
    conversation_key: opts.conversationKey || conversationKey(text, salt),
    minhash: fp.minhashB64!,
    band_keys: fp.bandKeys!,
  };
  // A salted block must never present its own simhash as the global one.
  if (fp.simhashGlobal !== undefined && fp.simhashGlobal !== fp.simhash) {
    block.simhash_global = fp.simhashGlobal;
  }
  return block;
}

/**
 * Fallback conversation key derived from the first user message:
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
