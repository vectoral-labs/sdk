// Salt policy for prompt fingerprinting.
//
// A prompt fingerprint is a one-way digest of normalized prompt text. The salt
// decides WHO can compute a matching fingerprint from text:
//
//   secret salt           -> someone who has your salt. A guessed prompt is
//                            harder to check against your salted fields.
//   no salt (the default) -> anyone. The same prompt gives the same unsalted
//                            hashes for every customer, and anyone with a
//                            guessed prompt can recompute them.
//
// The salt is a secret and must never reach a browser. The browser-side
// analogue — device fingerprints — is salted with the PUBLISHABLE site key
// instead, which scopes values to your tenant without pretending to be secret.
// See docs/concepts/salts.md.

import { VectoralConfigError } from "./errors.js";
import { RESERVED_SALT_ID_PREFIX } from "./fingerprint/index.js";

/** Minimum salt length we will accept. 32 hex chars = 128 bits. */
export const MIN_SALT_LENGTH = 32;

export interface FingerprintOptions {
  /**
   * Set to `false` to switch prompt fingerprinting off. Otherwise the client
   * fingerprints whenever a call supplies `prompt_text_to_fingerprint`: with
   * the unsalted block by default, or the salted one when a salt is
   * configured. `true` declares that you mean salted mode, so a missing or
   * empty salt or saltId turns fingerprinting off with a warning instead of
   * sending the unsalted block. It also warns once when a call has no text.
   */
  enabled?: boolean;
  /**
   * Optional secret salt. Defaults to `process.env.VECTORAL_FINGERPRINT_SALT`.
   * With it the client sends the salted block, so a guessed prompt is harder to
   * check against your salted fields. Treat it like a signing key:
   * 128+ bits, out of source control, rotated deliberately.
   */
  salt?: string | undefined;
  /**
   * Your own name for the era of `salt`, e.g. `acme-2026-09`. Must not start
   * with `vectoral:`, which is reserved. Sent as
   * `salt_id` so the server never compares across a rotation. Required with
   * `salt`. Defaults to `process.env.VECTORAL_FINGERPRINT_SALT_ID`.
   */
  saltId?: string | undefined;
  /**
   * Salted mode only: also send the unsalted global SimHash, comparable across
   * all Vectoral customers who opt in. Reduces the confidentiality of that
   * one field.
   */
  shareGlobal?: boolean;
}

/**
 * Resolved config. `null` means fingerprinting is off for this client. Without
 * `salt` and `saltId` the client sends the unsalted block.
 */
export interface ResolvedFingerprintConfig {
  salt?: string | undefined;
  saltId?: string | undefined;
  shareGlobal: boolean;
  /** Warn once when a call supplies no text (only when `enabled: true` was set). */
  warnOnMissingText: boolean;
}

export interface ResolveResult {
  config: ResolvedFingerprintConfig | null;
  /** Non-fatal problems. The caller surfaces these; it never throws on them. */
  warnings: string[];
}

const env = (name: string): string | undefined => {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } })
    .process;
  return p?.env?.[name];
};

/** Salts that show up in copy-pasted examples and must never reach production. */
const PLACEHOLDER_SALTS = new Set([
  "changeme",
  "your-salt-here",
  "test",
  "secret",
  "vectoral",
]);

/**
 * Resolve fingerprinting config from explicit options and the environment.
 *
 * Fails OPEN by design: a problem with the config never throws. The unsalted
 * block is sent only when the caller expressed no intent to use a salt: no
 * `enabled: true`, no `salt`/`saltId` keys, and neither environment variable
 * set. If the caller did express that intent (including a key whose value is
 * `undefined` or empty, such as `salt: process.env.X` in a deploy where X is
 * unset), a salt that is unusable (missing or empty salt or saltId, a reserved
 * `vectoral:` saltId, a placeholder, too short) turns fingerprinting off with a
 * warning. Quietly sending the unsalted block would drop the confidentiality
 * that caller asked for.
 *
 * Changed from 0.2.0: with no `fingerprint` config at all the client now sends
 * the unsalted block when a call supplies `prompt_text_to_fingerprint`. In
 * 0.2.0 it sent nothing. Pass `fingerprint: { enabled: false }` to keep that.
 *
 * The one exception is `shareGlobal` with `enabled: false`, which contradicts
 * itself, so it throws at construction time.
 */
export function resolveFingerprintConfig(
  opts: FingerprintOptions | undefined,
): ResolveResult {
  const warnings: string[] = [];
  if (opts?.enabled === false) {
    if (opts.shareGlobal) {
      throw new VectoralConfigError(
        "fingerprint.shareGlobal contradicts fingerprint.enabled: false",
      );
    }
    return { config: null, warnings };
  }

  const envSalt = env("VECTORAL_FINGERPRINT_SALT");
  const envSaltId = env("VECTORAL_FINGERPRINT_SALT_ID");
  const salt = opts?.salt ?? envSalt;
  const saltId = opts?.saltId ?? envSaltId;

  const wantsSalt =
    opts?.enabled === true ||
    (opts !== undefined && ("salt" in opts || "saltId" in opts)) ||
    envSalt !== undefined ||
    envSaltId !== undefined;

  if (!wantsSalt) {
    return { config: { shareGlobal: false, warnOnMissingText: false }, warnings };
  }
  if (!salt || !saltId) {
    warnings.push(
      "fingerprint is set up for a salt but salt and saltId are not both set " +
        "(pass them, or set VECTORAL_FINGERPRINT_SALT and VECTORAL_FINGERPRINT_SALT_ID). " +
        "Prompt fingerprinting is disabled. For the unsalted block, remove the " +
        "fingerprint config and unset both VECTORAL_FINGERPRINT_* variables.",
    );
    return { config: null, warnings };
  }
  if (saltId.startsWith(RESERVED_SALT_ID_PREFIX)) {
    warnings.push(
      `fingerprint.saltId must not start with "${RESERVED_SALT_ID_PREFIX}" ` +
        "(reserved; the server drops those blocks). Prompt fingerprinting is disabled.",
    );
    return { config: null, warnings };
  }
  if (PLACEHOLDER_SALTS.has(salt.toLowerCase())) {
    warnings.push(
      "fingerprint.salt is a well-known placeholder value — prompt fingerprinting " +
        "is disabled. Generate one with generateSalt().",
    );
    return { config: null, warnings };
  }
  if (salt.length < MIN_SALT_LENGTH) {
    warnings.push(
      `fingerprint.salt is only ${salt.length} characters; at least ` +
        `${MIN_SALT_LENGTH} are required for a meaningful search space — ` +
        "prompt fingerprinting is disabled",
    );
    return { config: null, warnings };
  }

  return {
    config: {
      salt,
      saltId,
      shareGlobal: opts?.shareGlobal ?? false,
      warnOnMissingText: opts?.enabled === true,
    },
    warnings,
  };
}

/**
 * Generate a fresh tenant salt: 32 random bytes, hex-encoded.
 *
 * For bootstrapping and rotation. Store the output in your secret manager and
 * pair it with a new `saltId`; do not call this at process start, which would
 * mint a new salt per deploy and make every stored fingerprint incomparable.
 */
export function generateSalt(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * A suggested salt id: the current month plus a random suffix, e.g.
 * `s_2026_09_3fa1`. Vectoral groups fingerprints by salt id, so each salt needs
 * an id you have not used before; the suffix keeps two salts made in the same
 * month apart. Each call draws a fresh 4-hex-digit suffix, which can repeat, so
 * check the id is unused and store it next to the salt. The id must not be empty or start with `vectoral:`, and the
 * server may reject other ids it has reserved for your account.
 */
export function suggestSaltId(now: Date = new Date()): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const suffix = Array.from(crypto.getRandomValues(new Uint8Array(2)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return `s_${yyyy}_${mm}_${suffix}`;
}
