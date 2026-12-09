// Client-side card-number guard.
//
// We never accept card numbers. This is a safety net that keeps one typed into
// a note or the wrong field from leaving the customer's process: a suspected
// field is dropped from the outgoing body and reported as a local warning. The
// value is never hashed, logged or transmitted, and never appears in a warning;
// only the field path does.

import { VectoralError } from "./errors.js";
import type {
  AccountBlock,
  AccountContextBlock,
  CustomerRiskHint,
  CustomerScopedPaymentIdentifier,
  ContextWarning,
} from "./resources/inference.js";

const POSSIBLE_CARD_NUMBER = "possible_card_number";

/** Digit groups joined by a single space or dash. */
const DIGIT_RUN = /\d+(?:[ -]\d+)*/g;

const luhn = (digits: string): boolean => {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
};

const isCardShaped = (digits: string): boolean => {
  if (digits.length < 13 || digits.length > 19) return false;
  const first = digits.charCodeAt(0) - 48;
  return first >= 2 && first <= 6 && luhn(digits);
};

/** ASCII letters only, the same definition the server uses. */
const isAsciiLetter = (c: string): boolean => /^[A-Za-z]$/.test(c);

/**
 * Tests every span of whole groups in a run (a lone group for an unseparated
 * run). A span's inner edges are separators; an edge at the end of the run takes
 * the run's own neighbour, so an Adyen alias glued to a letter shields only its
 * own group.
 */
function anySpanIsCardShaped(run: string, leftOK: boolean, rightOK: boolean): boolean {
  const groups = run.split(/[ -]/);
  const last = groups.length - 1;
  for (let i = 0; i <= last; i++) {
    if (i === 0 && !leftOK) continue;
    const first = groups[i]!.charCodeAt(0) - 48;
    if (first < 2 || first > 6) continue;
    let digits = "";
    for (let j = i; j <= last; j++) {
      digits += groups[j];
      if (digits.length > 19) break;
      if (j === last && !rightOK) break;
      if (isCardShaped(digits)) return true;
    }
  }
  return false;
}

/**
 * True when `s` holds a suspected card number: a run of digits (single space or
 * dash between groups) with no ASCII letter directly on either side, or a span
 * of whole groups inside such a run, of 13 to 19 digits that starts with 2 to 6
 * and passes Luhn. The letter check spares Adyen aliases ("A" + 15 digits); the
 * first-digit check spares 13-digit millisecond timestamps. The span check
 * catches a number with a stray group beside it ("9 4242 4242 4242 4242") or two
 * numbers joined by one space or dash. An unseparated run keeps the exact rule,
 * so one over 19 digits is not flagged.
 */
export function looksLikeCardNumber(s: string): boolean {
  for (const m of s.matchAll(DIGIT_RUN)) {
    const start = m.index;
    const end = start + m[0].length;
    const leftOK = start === 0 || !isAsciiLetter(s[start - 1]!);
    const rightOK = end === s.length || !isAsciiLetter(s[end]!);
    if (anySpanIsCardShaped(m[0], leftOK, rightOK)) return true;
  }
  return false;
}

/** What a path spells for a flagged key, so a warning never carries a card number. Matches the server. */
const REDACTED = "[removed: possible_card_number]";

/** Sets an own property, so a `__proto__` key from parsed JSON stays data. */
const put = (obj: Record<string, unknown>, k: string, v: unknown): void => {
  Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
};

/**
 * The value as `JSON.stringify` will send it: `toJSON` applied, boxed strings
 * unboxed, non-enumerable and function members gone. The guard runs on this
 * copy, so what it checks is exactly what leaves the process.
 */
export function wire<T>(x: T): T {
  const text = JSON.stringify(x);
  return text === undefined ? (undefined as T) : (JSON.parse(text) as T);
}

/**
 * `wire()` for a request about to be sent. A value JSON can't encode (a BigInt,
 * a cycle, a throwing `toJSON`) fails here the way it does when sent: as a
 * `network_error`, before any request is made.
 */
export function wireRequest<T>(x: T): T {
  try {
    return wire(x);
  } catch (err) {
    throw new VectoralError(
      `network error: ${err instanceof Error ? err.message : String(err)}`,
      { code: "network_error", status: 0, cause: err },
    );
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** A leaf we scan: strings, plus every number by its exact JSON text (a PAN passed as a number). */
const suspect = (v: unknown): boolean => {
  if (typeof v === "string") return looksLikeCardNumber(v);
  if (typeof v === "number") return looksLikeCardNumber(JSON.stringify(v));
  return false;
};

/** A key that looks like a card number is dropped with its member, as on the server. */
function dropFlaggedKey(key: string, path: string, out: ContextWarning[]): boolean {
  if (!looksLikeCardNumber(key)) return false;
  out.push({ field: joinPath(path, REDACTED), reason: POSSIBLE_CARD_NUMBER });
  return true;
}

/**
 * Generic walk for fields with no special shape. Returns `undefined` when the
 * value itself is suspected (caller drops it), else a copy with suspected
 * leaves removed. Arrays lose the suspected element.
 */
function scrub(v: unknown, path: string, out: ContextWarning[]): unknown {
  if (suspect(v)) {
    out.push({ field: path, reason: POSSIBLE_CARD_NUMBER });
    return undefined;
  }
  if (Array.isArray(v)) {
    const kept: unknown[] = [];
    v.forEach((el, i) => {
      const s = scrub(el, `${path}[${i}]`, out);
      if (s !== undefined) kept.push(s);
    });
    return kept;
  }
  if (isRecord(v)) {
    const copy: Record<string, unknown> = {};
    for (const [k, child] of Object.entries(v)) {
      if (dropFlaggedKey(k, path, out)) continue;
      const s = scrub(child, joinPath(path, k), out);
      if (s !== undefined) put(copy, k, s);
    }
    return copy;
  }
  return v;
}

/**
 * Copies `obj`, scrubbing every field. If a member named in `required` is
 * suspected, the whole object is useless without it and `undefined` is returned.
 */
function scrubObject(
  obj: Record<string, unknown>,
  path: string,
  required: readonly string[],
  out: ContextWarning[],
  extra?: (key: string, value: unknown) => boolean,
): Record<string, unknown> | undefined {
  const copy: Record<string, unknown> = {};
  let dropAll = false;
  for (const [k, v] of Object.entries(obj)) {
    if (dropFlaggedKey(k, path, out)) continue;
    const before = out.length;
    const s = scrub(v, joinPath(path, k), out);
    const flagged = out.length > before;
    if (flagged && required.includes(k)) dropAll = true;
    if (!flagged && extra?.(k, v)) {
      out.push({ field: joinPath(path, k), reason: POSSIBLE_CARD_NUMBER });
      if (required.includes(k)) dropAll = true;
      continue;
    }
    if (s !== undefined) put(copy, k, s);
  }
  return dropAll ? undefined : copy;
}

const joinPath = (parent: string, key: string): string =>
  parent === "" ? key : `${parent}.${key}`;

const digitsOnly = (v: unknown): boolean =>
  typeof v === "string" && /^\d+$/.test(v.trim());

/**
 * Scrubs a context of any shape. An object gets the field-aware walk; null is
 * sent as it was; anything else (a type violation from plain JS) is scanned as
 * a value, never spread into an object.
 */
function scrubContext(ctx: unknown, path: string, out: ContextWarning[]): unknown {
  if (ctx === null) return ctx;
  if (!isRecord(ctx)) return scrub(ctx, path, out);
  return scrubRecordContext(ctx as AccountContextBlock, path, out);
}

function scrubRecordContext(
  ctx: AccountContextBlock,
  path: string,
  out: ContextWarning[],
): AccountContextBlock {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx)) {
    if (dropFlaggedKey(key, path, out)) continue;
    const p = joinPath(path, key);
    let kept: unknown;
    switch (key.toLowerCase()) {
      case "customer_scoped_payment_identifier":
        kept = isRecord(value)
          ? scrubObject(
              value as CustomerScopedPaymentIdentifier & Record<string, unknown>,
              p,
              ["provider", "value", "value_sha256"],
              out,
              // No accepted provider issues an all-digit value.
              (k, v) => k === "value" && digitsOnly(v),
            )
          : scrub(value, p, out);
        break;
      case "customer_risk_hints":
        if (Array.isArray(value)) {
          const hints: unknown[] = [];
          value.forEach((h, i) => {
            const hp = `${p}[${i}]`;
            const s = isRecord(h)
              ? scrubObject(h as CustomerRiskHint & Record<string, unknown>, hp, ["type", "level"], out)
              : scrub(h, hp, out);
            if (s !== undefined) hints.push(s);
          });
          // `[]` withdraws every stored hint, so a list we emptied ourselves
          // must be omitted, not sent as `[]`.
          kept = hints.length > 0 || value.length === 0 ? hints : undefined;
        } else {
          kept = scrub(value, p, out);
        }
        break;
      default:
        kept = scrub(value, p, out);
    }
    if (kept !== undefined) put(result, key, kept);
  }
  return result as AccountContextBlock;
}

export interface GuardedAccount {
  account: AccountBlock | undefined;
  warnings: ContextWarning[];
}

/**
 * Returns a copy of `account` with suspected fields removed, plus a warning per
 * removal. Never mutates the input.
 */
export function guardAccount(account: AccountBlock | undefined): GuardedAccount {
  if (!account) return { account, warnings: [] };
  const warnings: ContextWarning[] = [];
  const w = wireRequest(account) as unknown;
  if (!isRecord(w)) {
    // A toJSON that returns a non-object: scan it as a value.
    const v = scrub(w, "account", warnings);
    return { account: v as AccountBlock | undefined, warnings };
  }
  const copy = w as AccountBlock;
  const bag = copy as Record<string, unknown>;
  // The server decodes keys case-insensitively, so `Context` is the context.
  for (const key of Object.keys(bag)) {
    const name = key.toLowerCase();
    const path = joinPath("account", key);
    if (dropFlaggedKey(key, "account", warnings)) {
      delete bag[key];
      continue;
    }
    // Every member is scanned: `first_seen` and anything the type does not
    // name get the generic walk, so a card number cannot ride in beside `context`.
    const v =
      name === "context"
        ? scrubContext(bag[key], path, warnings)
        : scrub(bag[key], path, warnings);
    if (v === undefined) delete bag[key];
    else bag[key] = v;
  }
  return { account: copy, warnings };
}

/** Guard for the bare `context` body of identify()/setAccountContext(). */
export function guardContext(
  context: AccountContextBlock,
  path: string,
): { context: unknown; warnings: ContextWarning[] } {
  const warnings: ContextWarning[] = [];
  return { context: scrubContext(wireRequest(context), path, warnings), warnings };
}

/**
 * Puts the SDK's own warnings ahead of the server's. `warnings` stays absent
 * when there are none, so a response from an older server is returned as is.
 */
export function withWarnings<T extends { warnings?: ContextWarning[] }>(
  res: T,
  local: ContextWarning[],
): T {
  if (local.length === 0) return res;
  return { ...res, warnings: [...local, ...(res.warnings ?? [])] };
}
