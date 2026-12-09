// Property-style check of the card guard against key spelling: for every
// flagged card vector, every guarded field at every depth, and every way Go
// would still decode the key (another case, the long s, a repeated key on
// either side), the value never reaches the body that is sent.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { guardRequest } from "./cardguard.js";
import { Vectoral } from "./index.js";

interface Vector {
  input: string;
  flagged: boolean;
}

const flagged = (
  JSON.parse(readFileSync(new URL("./testdata/cardguard_vectors.json", import.meta.url), "utf8")) as Vector[]
)
  .filter((v) => v.flagged)
  .map((v) => v.input);

/** All digits and fails Luhn: flagged only by the identifier's all-digit rule. */
const ALL_DIGITS = "4242424242424241";

type Seg = string | number;

/** Every guarded field, as a path from the context. */
const CONTEXT_FIELDS: Seg[][] = [
  ...[
    "plan_type",
    "trust_label",
    "trial_started_at",
    "card_funding",
    "card_country",
    "issuer_payment_account_reference",
    "made_up_member",
  ].map((f) => [f]),
  ...["provider", "value", "value_sha256"].map((f) => ["customer_scoped_payment_identifier", f]),
  ...["type", "level", "observed_at", "note"].map((f) => ["customer_risk_hints", 0, f]),
];

/** Siblings that make an object one the server would otherwise accept. */
const SIBLINGS: Record<string, Record<string, string>> = {
  customer_scoped_payment_identifier: { provider: "stripe", value: "Xt5EWLLDS7FJjR1c" },
  customer_risk_hints: { type: "other", level: "low" },
};

const MODES = ["Title", "UPPER", "longS", "dupAfter", "dupBefore"] as const;
type Mode = (typeof MODES)[number];

const respell = (key: string, mode: Mode): string => {
  if (mode === "UPPER") return key.toUpperCase();
  if (mode === "longS") return key.replace(/s/g, "ſ");
  return key.replace(/(^|_)([a-z])/g, (_, sep: string, c: string) => sep + c.toUpperCase());
};

/**
 * Builds the object for `path` holding `leaf`, with the key at depth `at`
 * spelled per `mode`. A duplicate mode adds the canonical key too, holding the
 * same subtree with a clean leaf, after (dupAfter) or before (dupBefore) the
 * variant: Go reads the variant in the first case and the clean copy in the
 * second, and neither may send the card number.
 */
function build(path: Seg[], leaf: string, at: number, mode: Mode, siblings?: Record<string, string>): unknown {
  const [head, ...rest] = path;
  if (head === undefined) return leaf;
  if (typeof head === "number") return [build(rest, leaf, at - 1, mode, siblings)];
  const nextSiblings = SIBLINGS[head];
  const child = build(rest, leaf, at - 1, mode, nextSiblings);
  const obj: Record<string, unknown> = { ...(siblings ?? {}) };
  if (rest.length === 0) delete obj[head];
  if (at !== 0) {
    obj[head] = child;
    return obj;
  }
  const clean = build(rest, "clean", at - 1, mode, nextSiblings);
  const variant = respell(head, mode === "dupAfter" || mode === "dupBefore" ? "Title" : mode);
  if (variant === head) return null; // no such spelling for this key
  if (mode === "dupAfter") Object.assign(obj, { [head]: clean, [variant]: child });
  else if (mode === "dupBefore") Object.assign(obj, { [variant]: child, [head]: clean });
  else obj[variant] = child;
  return obj;
}

/** Every request shape for a context field, by scope, with every respelling at every depth. */
function* cases(field: Seg[], leaf: string): Generator<{ scope: "score" | "identity" | "context"; req: unknown; where: string }> {
  const roots: { scope: "score" | "identity" | "context"; prefix: Seg[]; extra: Record<string, unknown> }[] = [
    { scope: "context", prefix: [], extra: {} },
    { scope: "identity", prefix: ["context"], extra: { account_id: "u1" } },
    { scope: "score", prefix: ["account", "context"], extra: { account_id: "u1", request: {} } },
  ];
  for (const root of roots) {
    const path = [...root.prefix, ...field];
    for (let at = 0; at < path.length; at++) {
      if (typeof path[at] === "number") continue;
      for (const mode of MODES) {
        const body = build(path, leaf, at, mode);
        if (body === null || hasNull(body)) continue;
        yield {
          scope: root.scope,
          req: root.scope === "context" ? body : { ...root.extra, ...(body as object) },
          where: `${root.scope} ${path.join(".")} @${at} ${mode}`,
        };
      }
    }
  }
}

const hasNull = (v: unknown): boolean =>
  v === null || (typeof v === "object" && Object.values(v as object).some(hasNull));

const asJSON = (s: string): string => JSON.stringify(s).slice(1, -1);

describe("the guard sees only canonical keys", () => {
  it("never sends a flagged vector from any guarded field, at any depth, under any spelling", () => {
    let checked = 0;
    for (const value of flagged) {
      for (const field of CONTEXT_FIELDS) {
        for (const c of cases(field, value)) {
          const g = guardRequest(c.scope, c.req);
          const sent = JSON.stringify(g.body) + JSON.stringify(g.warnings);
          if (sent.includes(asJSON(value))) throw new Error(`sent the value: vector #${flagged.indexOf(value)}, ${c.where}`);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(flagged.length * CONTEXT_FIELDS.length * 30);
  });

  it("never sends an all-digit identifier value under any spelling", () => {
    let checked = 0;
    for (const c of cases(["customer_scoped_payment_identifier", "value"], ALL_DIGITS)) {
      const g = guardRequest(c.scope, c.req);
      if (JSON.stringify(g.body).includes(ALL_DIGITS)) throw new Error(`sent the value: ${c.where}`);
      // With dupBefore the clean copy is the one Go reads, so nothing is dropped.
      if (!c.where.endsWith("dupBefore")) expect(g.warnings.length, c.where).toBeGreaterThan(0);
      checked++;
    }
    expect(checked).toBeGreaterThan(30);
  });

  it("guards the account's own members under any spelling", () => {
    for (const value of flagged) {
      for (const field of ["subscription_tier", "first_seen", "made_up_member"]) {
        for (let at = 0; at < 2; at++) {
          for (const mode of MODES) {
            const body = build(["account", field], value, at, mode);
            if (body === null) continue;
            const g = guardRequest("score", { account_id: "u1", request: {}, ...(body as object) });
            expect(JSON.stringify(g.body)).not.toContain(asJSON(value));
          }
        }
      }
    }
  });

  it("sends the canonical keys, the last spelling winning as in Go", () => {
    const g = guardRequest("context", {
      customer_scoped_payment_identifier: { provider: "stripe", value: "Xt5EWLLDS7FJjR1c", VALUE: ALL_DIGITS },
      Customer_Risk_Hints: [{ Type: "resale", LEVEL: "high", note: "a", Note: "b" }],
      customer_riſk_hints: [{ type: "other", level: "low" }],
    });
    expect(g.body).toEqual({ customer_risk_hints: [{ type: "other", level: "low" }] });
    expect(g.warnings).toEqual([{ field: "customer_scoped_payment_identifier.value", reason: "possible_card_number" }]);
  });

  it("ignores Account: null, as Go does for a struct value, but lets a later context: null win", () => {
    expect(
      guardRequest("score", { account_id: "u1", account: { subscription_tier: "pro" }, Account: null, request: {} }).body,
    ).toEqual({ account_id: "u1", account: { subscription_tier: "pro" }, request: {} });
    expect(guardRequest("identity", { account_id: "u1", context: { plan_type: "paid" }, Context: null }).body).toEqual({
      account_id: "u1",
      context: null,
    });
  });
});

describe("imports.send() under the same matrix", () => {
  it("never sends a flagged vector from an imported score or identity event", async () => {
    const bodies: string[] = [];
    const v = new Vectoral({
      apiKey: "vg_live_test",
      baseUrl: "http://vectoral.invalid",
      retries: 0,
      onWarning: () => {},
      fetch: async (_url, init) => {
        bodies.push(String(init?.body));
        return new Response(JSON.stringify({ accepted: 0 }), { status: 200, headers: { "content-type": "application/json" } });
      },
    });
    const t = "2026-12-01T00:00:00Z";
    for (const value of [...flagged, ALL_DIGITS]) {
      bodies.length = 0;
      for (const payload of ["score", "identity"] as const) {
        const fields = value === ALL_DIGITS ? [["customer_scoped_payment_identifier", "value"]] : CONTEXT_FIELDS;
        const events: unknown[] = [];
        for (const field of fields) {
          const path = [payload, ...(payload === "score" ? ["account", "context"] : ["context"]), ...field];
          for (let at = 0; at < path.length; at++) {
            if (typeof path[at] === "number") continue;
            for (const mode of MODES) {
              const ev = build(path, value, at, mode);
              if (ev === null || hasNull(ev)) continue;
              events.push({ type: payload, event_id: `e${events.length}`, event_time: t, ...(ev as object) });
            }
          }
        }
        expect(events.length).toBeLessThanOrEqual(1000);
        await v.imports.send({ events } as never);
      }
      expect(bodies).toHaveLength(2);
      for (const b of bodies) expect(b).not.toContain(asJSON(value));
    }
  });
});
