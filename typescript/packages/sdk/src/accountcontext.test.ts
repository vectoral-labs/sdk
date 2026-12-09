// Trial, card and risk-hint fields, per-request ad fields, and the card-number
// guard on every path that carries account context.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Vectoral } from "./index.js";
import type { AccountContextBlock } from "./index.js";
import { parseRetryAfter } from "./http.js";
import { startMockServer, type MockServer } from "./test-support/mock-server.js";

let server: MockServer;
let warnings: string[];
let v: Vectoral;

beforeEach(async () => {
  server = await startMockServer();
  warnings = [];
  v = new Vectoral({
    apiKey: "vg_live_test",
    baseUrl: server.url,
    retries: 0,
    onWarning: (m) => warnings.push(m),
  });
});

afterEach(async () => {
  await server.close();
});

const SCORE_OK = {
  score: 0.2,
  tier: "low",
  reasons: [],
  deep_mode_active: false,
  baseline_ready: true,
  shadow_mode: false,
};

const PAN = "4111 1111 1111 1111";

const only = (): (typeof server.requests)[number] => {
  expect(server.requests).toHaveLength(1);
  return server.requests[0]!;
};

const FULL: AccountContextBlock = {
  plan_type: "trial",
  has_payment_method: true,
  trial_started_at: "2026-12-01T09:00:00Z",
  trial_credit_remaining: 3.2,
  card_on_file: true,
  card_funding: "prepaid",
  card_country: "US",
  customer_scoped_payment_identifier: { provider: "stripe", value: "Xt5EWLLDS7FJjR1c" },
  issuer_payment_account_reference: "V0010013018036776999990000000",
  customer_risk_hints: [
    { type: "trial_abuse", level: "medium", observed_at: "2026-12-07T10:00:00Z", note: "third trial on this card" },
  ],
};

describe("inference.score: account context and ad fields", () => {
  it("sends the trial, card and hint fields as given", async () => {
    server.on("POST /v1/score", { body: SCORE_OK });
    const res = await v.inference.score({
      account_id: "u1",
      account: { first_seen: "2026-12-01T09:00:00Z", subscription_tier: "free", context: FULL },
      request: { ip: "203.0.113.9", ad: { eligible: true } },
    });
    expect(only().body).toEqual({
      account_id: "u1",
      account: { first_seen: "2026-12-01T09:00:00Z", subscription_tier: "free", context: FULL },
      request: { ip: "203.0.113.9", ad: { eligible: true } },
    });
    expect(res.warnings).toBeUndefined();
  });

  it("sends only what you set: an omitted field is not in the body", async () => {
    server.on("POST /v1/score", { body: SCORE_OK });
    await v.inference.score({
      account_id: "u1",
      // A JS caller can leave an explicit `undefined` behind; it must not reach the wire.
      account: { context: { card_on_file: false, trial_credit_remaining: undefined } as unknown as AccountContextBlock },
      request: { ip: "203.0.113.9" },
    });
    const body = only().body as { account: { context: object }; request: object };
    expect(body.account).toEqual({ context: { card_on_file: false } });
    expect(Object.keys(body.account.context)).toEqual(["card_on_file"]);
    expect("ad" in body.request).toBe(false);
  });

  it("drops a card-shaped value, scores without it and reports the path", async () => {
    server.on("POST /v1/score", {
      body: { ...SCORE_OK, warnings: [{ field: "account.context.card_country", reason: "not_iso_alpha2" }] },
    });
    const input = {
      account_id: "u1",
      account: {
        context: {
          plan_type: "trial",
          customer_risk_hints: [{ type: "resale" as const, level: "high" as const, note: `paid with ${PAN}` }],
        },
      },
      request: { ip: "203.0.113.9" },
    };
    const before = JSON.stringify(input);
    const res = await v.inference.score(input);
    expect(JSON.stringify(only().body)).not.toContain("4111");
    expect((only().body as { account: unknown }).account).toEqual({
      context: { plan_type: "trial", customer_risk_hints: [{ type: "resale", level: "high" }] },
    });
    // The SDK's warnings come first, then the server's.
    expect(res.warnings).toEqual([
      { field: "account.context.customer_risk_hints[0].note", reason: "possible_card_number" },
      { field: "account.context.card_country", reason: "not_iso_alpha2" },
    ]);
    expect(JSON.stringify(res)).not.toContain("4111");
    expect(JSON.stringify(input)).toBe(before);
  });

  it("never sends [] hints that the guard itself emptied, since [] withdraws them all", async () => {
    server.on("POST /v1/score", { body: SCORE_OK });
    await v.inference.score({
      account_id: "u1",
      account: { context: { customer_risk_hints: [{ type: PAN, level: "high" }] } },
      request: {},
    });
    expect((only().body as { account: { context: object } }).account.context).toEqual({});
  });

  it("still sends an explicit [] (withdraw every hint)", async () => {
    server.on("POST /v1/score", { body: SCORE_OK });
    await v.inference.score({ account_id: "u1", account: { context: { customer_risk_hints: [] } }, request: {} });
    expect((only().body as { account: unknown }).account).toEqual({ context: { customer_risk_hints: [] } });
  });

  it("keeps the guard's warnings on a fail-open verdict", async () => {
    server.on("POST /v1/score", { status: 500, body: { error: "boom" } });
    const res = await v.inference.score({
      account_id: "u1",
      account: { subscription_tier: PAN },
      request: {},
    });
    expect(res.degraded).toBe(true);
    expect(res.warnings).toEqual([{ field: "account.subscription_tier", reason: "possible_card_number" }]);
  });
});

describe("inference.postCall: ad outcomes", () => {
  it("sends the four ad_* fields, and false stays false", async () => {
    server.on("POST /v1/events/post-call", { body: { ok: true } });
    await v.inference.postCall({
      account_id: "u1",
      prompt_tokens: 10,
      ad_eligible: true,
      ad_requested: true,
      ad_filled: false,
    });
    expect(only().body).toEqual({
      account_id: "u1",
      prompt_tokens: 10,
      ad_eligible: true,
      ad_requested: true,
      ad_filled: false,
    });
  });
});

describe("identity.record: context", () => {
  it("sends a trial_started event with its context, merged warnings and all", async () => {
    server.on("POST /v1/identity", {
      body: { ok: true, warnings: [{ field: "context.card_country", reason: "not_iso_alpha2" }] },
    });
    const res = await v.identity.record({
      account_id: "u1",
      event_type: "trial_started",
      context: { trial_started_at: "2026-12-01T09:00:00Z", plan_type: "trial" },
    });
    expect(only().body).toEqual({
      account_id: "u1",
      event_type: "trial_started",
      context: { trial_started_at: "2026-12-01T09:00:00Z", plan_type: "trial" },
    });
    expect(res.warnings).toEqual([{ field: "context.card_country", reason: "not_iso_alpha2" }]);
  });

  it("drops a card number from a payment_method_added context, and says where", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.record({
      account_id: "u1",
      event_type: "payment_method_added",
      context: {
        card_on_file: true,
        customer_scoped_payment_identifier: { provider: "stripe", value: "4242424242424242" },
      },
    });
    expect(only().body).toEqual({
      account_id: "u1",
      event_type: "payment_method_added",
      context: { card_on_file: true },
    });
    expect(res.warnings).toEqual([
      { field: "context.customer_scoped_payment_identifier.value", reason: "possible_card_number" },
    ]);
  });

  it("sends no context key when there is none", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.record({ account_id: "u1" });
    expect(only().body).toEqual({ account_id: "u1" });
    expect(res.warnings).toBeUndefined();
  });

  it("linkRegistration() still links", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    await v.identity.linkRegistration("u1", "reg_1");
    expect(only().body).toEqual({ account_id: "u1", event_type: "signup", registration_id: "reg_1" });
  });
});

describe("a toJSON on the request cannot bring the card number back", () => {
  const withToJSON = <T extends object>(plain: T): T =>
    ({ ...plain, toJSON: () => plain }) as T;

  it("identity.record()", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.record(
      withToJSON({
        account_id: "u1",
        context: { customer_scoped_payment_identifier: { provider: "stripe", value: "4242424242424242" } },
      }),
    );
    expect(JSON.stringify(only().body)).not.toContain("4242");
    expect(res.warnings).toHaveLength(1);
  });

  it("inference.score()", async () => {
    server.on("POST /v1/score", { body: SCORE_OK });
    await v.inference.score(
      withToJSON({ account_id: "u1", account: { subscription_tier: PAN }, request: {} }),
    );
    expect(JSON.stringify(only().body)).not.toContain("4111");
  });
});

describe("accounts.setContext: the card guard", () => {
  it("sends the context as the body, with paths relative to it", async () => {
    server.on("POST /v1/accounts/u1/context", { body: { ok: true } });
    const res = await v.accounts.setContext("u1", {
      card_on_file: true,
      customer_risk_hints: [{ type: "card_testing", level: "low", note: `retry ${PAN}` }],
    });
    expect(only().body).toEqual({
      card_on_file: true,
      customer_risk_hints: [{ type: "card_testing", level: "low" }],
    });
    expect(res.warnings).toEqual([{ field: "customer_risk_hints[0].note", reason: "possible_card_number" }]);
  });

  it("passes a clean context through untouched", async () => {
    server.on("POST /v1/accounts/u1/context", { body: { ok: true } });
    const res = await v.accounts.setContext("u1", FULL);
    expect(only().body).toEqual(FULL);
    expect(res).toEqual({ ok: true });
  });
});

describe("imports.send: the card guard", () => {
  it("drops a card-shaped value from an imported score event and reports it through onWarning", async () => {
    server.on("POST /v1/import", { body: { accepted: 1 } });
    await v.imports.send({
      events: [
        {
          type: "score",
          event_id: "e1",
          event_time: "2026-12-01T00:00:00Z",
          score: { account_id: "u1", account: { subscription_tier: PAN }, request: {} },
        },
      ],
    } as never);
    expect(JSON.stringify(only().body)).not.toContain("4111");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("account.subscription_tier");
    expect(warnings[0]).not.toContain("4111");
  });
});

describe("parseRetryAfter", () => {
  it("reads delta-seconds and an HTTP-date, and ignores anything else", () => {
    expect(parseRetryAfter("1")).toBe(1000);
    expect(parseRetryAfter(" 30 ")).toBe(30000);
    expect(parseRetryAfter("Tue, 08 Dec 2026 10:00:05 GMT", Date.parse("2026-12-08T10:00:00Z"))).toBe(5000);
    expect(parseRetryAfter("Tue, 08 Dec 2026 09:00:00 GMT", Date.parse("2026-12-08T10:00:00Z"))).toBe(0);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter("-5")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
