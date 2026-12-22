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
const TOO_MANY_HINTS = "too_many_hints";

/** How many `customer_risk_hints` elements the server reads; it ignores the rest. */
const HINTS_EXAMINED = 32;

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

/**
 * A key as Go's encoding/json matches it to a field name: case-insensitively,
 * with U+017F (long s) folding to "s", which toLowerCase doesn't do.
 */
export const foldKey = (key: string): string => key.replace(/\u017f/g, "s").toLowerCase();

/**
 * Copies `obj` with every key the server would decode as one of `names`
 * collapsed into that name, spelled as the server spells it. Go keeps the last
 * matching key, so the last one wins here too, and a `null` wins unless the
 * name is in `nullKeeps` (a string or time field, which Go leaves as it was).
 * Other keys are kept as they are.
 */
export function canonicalKeys(
  obj: Record<string, unknown>,
  names: readonly string[],
  nullKeeps: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(obj)) {
    const name = names.find((n) => n === foldKey(key));
    if (name === undefined) put(out, key, v);
    else if (v !== null || !nullKeeps.includes(name)) put(out, name, v);
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An object the server decodes by field name: its fields (a nested object, a
 * list of objects, or `null` for a leaf), and the fields Go leaves as they
 * were on a `null` (strings, times and struct values, as opposed to pointers).
 */
interface Shape {
  fields: Readonly<Record<string, Node>>;
  nullKeeps?: readonly string[];
}
type Node = Shape | { each: Shape } | null;

const leaves = (...names: string[]): Record<string, null> =>
  Object.fromEntries(names.map((n) => [n, null]));

const IDENTIFIER: Shape = { fields: leaves("provider", "value", "value_sha256") };
const HINT: Shape = { fields: leaves("type", "level", "observed_at", "note") };
const CONTEXT: Shape = {
  fields: {
    ...leaves(
      "plan_type",
      "has_payment_method",
      "email_verified",
      "identity_verified",
      "prior_chargeback",
      "billing_delinquent",
      "trust_label",
      "trial_started_at",
      "trial_credit_remaining",
      "card_on_file",
      "card_funding",
      "card_country",
      "issuer_payment_account_reference",
    ),
    customer_scoped_payment_identifier: IDENTIFIER,
    customer_risk_hints: { each: HINT },
  },
};
const ACCOUNT: Shape = {
  fields: { first_seen: null, subscription_tier: null, context: CONTEXT },
  nullKeeps: ["subscription_tier"],
};
// `account` is a struct value on the server, so `"account": null` changes nothing.
const SCORE: Shape = { fields: { account: ACCOUNT }, nullKeeps: ["account"] };
const IDENTITY: Shape = { fields: { context: CONTEXT } };
const IMPORT_EVENT: Shape = {
  fields: { ...leaves("event_id", "type", "event_time", "post_call", "label"), score: SCORE, identity: IDENTITY },
  nullKeeps: ["event_id", "type", "event_time"],
};
const IMPORT_BATCH: Shape = {
  fields: { import_id: null, events: { each: IMPORT_EVENT } },
  nullKeeps: ["import_id"],
};

const SHAPES = {
  score: SCORE,
  identity: IDENTITY,
  context: CONTEXT,
  account: ACCOUNT,
  import: IMPORT_BATCH,
} as const;

function canonicalize(v: unknown, node: Node): unknown {
  if (node === null) return v;
  if ("each" in node) return Array.isArray(v) ? v.map((e) => canonicalize(e, node.each)) : v;
  if (!isRecord(v)) return v;
  const c = canonicalKeys(v, Object.keys(node.fields), node.nullKeeps);
  for (const [name, child] of Object.entries(node.fields)) {
    if (child !== null && Object.hasOwn(c, name)) c[name] = canonicalize(c[name], child);
  }
  return c;
}

/**
 * The body as the server will decode it: at every depth, each object the
 * server reads by field name has its keys matched as Go matches them
 * (case-insensitively, the last one winning) and spelled the server's way.
 * Unknown keys are kept. The guard runs only on this form, so it never has to
 * think about a mis-cased or repeated key.
 */
export function canonicalRequest(scope: keyof typeof SHAPES, body: unknown): unknown {
  return canonicalize(body, SHAPES[scope]);
}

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
function scrubContext(
  ctx: unknown,
  path: string,
  out: ContextWarning[],
  hintIndex: { index?: number[] },
): unknown {
  if (ctx === null) return ctx;
  if (!isRecord(ctx)) return scrub(ctx, path, out);
  return scrubRecordContext(ctx as AccountContextBlock, path, out, hintIndex);
}

function scrubRecordContext(
  ctx: AccountContextBlock,
  path: string,
  out: ContextWarning[],
  hintIndex: { index?: number[] },
): AccountContextBlock {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ctx)) {
    if (dropFlaggedKey(key, path, out)) continue;
    const p = joinPath(path, key);
    let kept: unknown;
    switch (key) {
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
          let hints: unknown[] = [];
          // The caller's index of each hint sent, for mapping the server's
          // warnings back once a dropped hint has shifted the rest down.
          let index: number[] = [];
          value.forEach((h, i) => {
            const hp = `${p}[${i}]`;
            const s = isRecord(h)
              ? scrubObject(h as CustomerRiskHint & Record<string, unknown>, hp, ["type", "level"], out)
              : scrub(h, hp, out);
            if (s !== undefined) {
              hints.push(s);
              index.push(i);
            }
          });
          if (hints.length < value.length) {
            // The server reads only the first 32 elements. Past a dropped
            // hint it would read one the caller placed beyond them, so send
            // only what it would have read, and warn as it would have.
            if (value.length > HINTS_EXAMINED) {
              hints = hints.filter((_, k) => index[k]! < HINTS_EXAMINED);
              index = index.filter((i) => i < HINTS_EXAMINED);
              out.push({ field: p, reason: TOO_MANY_HINTS });
            }
            hintIndex.index = index;
          }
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

/**
 * Where hints the server saw sit in the caller's list, once the guard dropped
 * one. `prefix` is how the server's warnings spell the context's path.
 */
export interface HintIndex {
  prefix: string;
  index: number[];
}

/** A body ready to send, with the guard's warnings. */
export interface Guarded<T> {
  body: T;
  warnings: ContextWarning[];
  /** Set when a dropped hint shifted the ones after it. */
  hintIndex?: HintIndex;
}

/**
 * The requests that carry account context, by where it sits: `account` on a
 * score request, `context` on an identity event, the whole body on the context
 * endpoint. The same three shapes arrive through `/v1/import`.
 */
export type GuardScope = "score" | "identity" | "context";

/** The server's warning prefix for each scope. */
const SERVER_PREFIX: Record<GuardScope, string> = {
  score: "account.context.",
  identity: "context.",
  context: "",
};

/**
 * The one card-number guard every outgoing request with account context goes
 * through. Works on the wire form, so what it checks is what is sent; returns
 * a copy with suspected fields removed, plus a warning per removal, and never
 * mutates the input.
 */
export function guardRequest<T>(scope: GuardScope, req: T): Guarded<T> {
  const warnings: ContextWarning[] = [];
  const hints: { index?: number[] } = {};
  const w = canonicalRequest(scope, wireRequest(req));
  let body: unknown;
  if (scope === "context") {
    body = scrubContext(w, "", warnings, hints);
  } else if (!isRecord(w)) {
    // Not a request at all (plain JS): scan it as a value.
    body = scrub(w, "", warnings);
  } else {
    const member = scope === "score" ? "account" : "context";
    const c = w;
    if (Object.hasOwn(c, member)) {
      const v =
        scope === "score"
          ? guardAccountWire(c[member], member, warnings, hints)
          : scrubContext(c[member], member, warnings, hints);
      if (v === undefined) delete c[member];
      else c[member] = v;
    }
    body = c;
  }
  const out: Guarded<T> = { body: body as T, warnings };
  if (hints.index) out.hintIndex = { prefix: SERVER_PREFIX[scope], index: hints.index };
  return out;
}

function guardAccountWire(
  w: unknown,
  path: string,
  warnings: ContextWarning[],
  hints: { index?: number[] },
): unknown {
  if (!isRecord(w)) {
    // A toJSON that returns a non-object: scan it as a value.
    return scrub(w, path, warnings);
  }
  const c = w;
  for (const key of Object.keys(c)) {
    if (dropFlaggedKey(key, path, warnings)) {
      delete c[key];
      continue;
    }
    // Every member is scanned: `first_seen` and anything the type does not
    // name get the generic walk, so a card number cannot ride in beside `context`.
    const p = joinPath(path, key);
    const v = key === "context" ? scrubContext(c[key], p, warnings, hints) : scrub(c[key], p, warnings);
    if (v === undefined) delete c[key];
    else c[key] = v;
  }
  return c;
}

export interface GuardedAccount {
  account: AccountBlock | undefined;
  warnings: ContextWarning[];
}

/** `guardRequest()` for a lone `account` block. */
export function guardAccount(account: AccountBlock | undefined): GuardedAccount {
  if (!account) return { account, warnings: [] };
  const warnings: ContextWarning[] = [];
  const w = guardAccountWire(canonicalRequest("account", wireRequest(account)), "account", warnings, {});
  return { account: w as AccountBlock | undefined, warnings };
}

/** `guardRequest()` for a bare context, with its warnings rooted at `path`. */
export function guardContext(
  context: AccountContextBlock,
  path: string,
): { context: unknown; warnings: ContextWarning[] } {
  const warnings: ContextWarning[] = [];
  return { context: scrubContext(canonicalRequest("context", wireRequest(context)), path, warnings, {}), warnings };
}

/**
 * The card-number guard for an account event's `data`: every string leaf, every
 * key and every number, scrubbed as a generic value. A suspected member is
 * dropped with a warning, and the rest is sent. The caller has already refused
 * a `data` that is not an object.
 */
export function guardEventData(
  data: Record<string, unknown>,
  root = "data",
): { data: Record<string, unknown> | undefined; warnings: ContextWarning[] } {
  const warnings: ContextWarning[] = [];
  const kept = scrub(wireRequest(data), root, warnings);
  return { data: isRecord(kept) ? kept : undefined, warnings };
}

/** A guard warning as a sentence for `onWarning`. Never holds a value. */
export function describeWarning(w: ContextWarning, at = ""): string {
  return w.reason === TOO_MANY_HINTS
    ? `${at}${w.field} beyond the first ${HINTS_EXAMINED} were not sent (${w.reason}); the server reads no more`
    : `${at}${w.field} was dropped before sending (${w.reason}); Vectoral never accepts card numbers`;
}

/**
 * Rewrites the hint index in each server warning to the caller's own, so
 * `customer_risk_hints[1]` means the same hint in both lists.
 */
function remapHints<W extends { field: string }>(warnings: W[], h: HintIndex): W[] {
  const head = `${h.prefix}customer_risk_hints[`;
  return warnings.map((w) => {
    if (typeof w?.field !== "string" || !w.field.startsWith(head)) return w;
    const close = w.field.indexOf("]", head.length);
    const at = h.index[Number(w.field.slice(head.length, close))];
    if (close < 0 || at === undefined) return w;
    return { ...w, field: `${head}${at}${w.field.slice(close)}` };
  });
}

/**
 * Puts the SDK's own warnings ahead of the server's, with the server's hint
 * indexes mapped back to the caller's list and any warning the SDK already
 * gave left out. `warnings` stays absent when there are none, so a response
 * from an older server is returned as is.
 */
export function withWarnings<W extends { field: string; reason: string }, T extends { warnings?: W[] }>(
  res: T,
  guard: { warnings: W[]; hintIndex?: HintIndex },
): T {
  const local = guard.warnings;
  if (local.length === 0 && !guard.hintIndex) return res;
  let server: W[] = res.warnings ?? [];
  if (guard.hintIndex && Array.isArray(server)) server = remapHints(server, guard.hintIndex);
  if (local.length === 0) return res.warnings ? { ...res, warnings: server } : res;
  const seen = new Set(local.map((w) => `${w.field}\u0000${w.reason}`));
  const rest = Array.isArray(server)
    ? server.filter((w) => !seen.has(`${w?.field}\u0000${w?.reason}`))
    : [];
  return { ...res, warnings: [...local, ...rest] };
}
