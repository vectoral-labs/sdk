// Every path that sends account context or a turn id runs the card-number
// guard, against each of the server's flagged vectors, and none of them lets
// the value out: not in the body, not in a warning, not in an error.

import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdTurnValidationError, ImportValidationError, Vectoral } from "./index.js";
import type { CustomerRiskHint } from "./index.js";
import { startMockServer, type MockServer } from "./test-support/mock-server.js";

interface Vector {
  input: string;
  flagged: boolean;
  why: string;
}

const flagged: Vector[] = (
  JSON.parse(readFileSync(new URL("./testdata/cardguard_vectors.json", import.meta.url), "utf8")) as Vector[]
).filter((v) => v.flagged);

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

/** The value as it would appear inside a JSON string. */
const asJSON = (s: string): string => JSON.stringify(s).slice(1, -1);

/** Asserts no request body and no text the caller sees holds the value. */
function expectNotSent(value: string, ...seen: unknown[]): void {
  const needle = asJSON(value);
  for (const r of server.requests) expect(JSON.stringify(r.body)).not.toContain(needle);
  for (const s of [...seen, ...warnings]) expect(JSON.stringify(s) ?? "").not.toContain(needle);
}

describe("the card guard on every path, against the server's vectors", () => {
  it("has flagged vectors to test with", () => {
    expect(flagged.length).toBeGreaterThan(50);
  });

  it("inference.score() drops each one from account.context", async () => {
    server.on("POST /v1/score", { body: SCORE_OK });
    for (const vec of flagged) {
      const res = await v.inference.score({
        account_id: "u1",
        account: {
          context: {
            trust_label: vec.input,
            customer_risk_hints: [{ type: "other", level: "low", note: vec.input }],
          },
        },
        request: {},
      });
      expect(res.warnings?.map((w) => w.reason)).toEqual(["possible_card_number", "possible_card_number"]);
      expectNotSent(vec.input, res);
    }
    expect(server.requests).toHaveLength(flagged.length);
  });

  it("identity.record() drops each one from context", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    for (const vec of flagged) {
      const res = await v.identity.record({
        account_id: "u1",
        event_type: "payment_method_added",
        context: { card_on_file: true, plan_type: vec.input },
      });
      expect(res.warnings).toEqual([{ field: "context.plan_type", reason: "possible_card_number" }]);
      expectNotSent(vec.input, res);
    }
  });

  it("identity.linkRegistration() drops each one from context", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    for (const vec of flagged) {
      const res = await v.identity.linkRegistration("u1", "reg_1", { context: { trust_label: vec.input } });
      expect(res.warnings).toEqual([{ field: "context.trust_label", reason: "possible_card_number" }]);
      expectNotSent(vec.input, res);
    }
  });

  it("identity.sendAccountEvent() and sendAccountEvents() drop each one from data and context", async () => {
    server.on("POST /v1/identity", (req) => {
      const b = req.body as { events?: unknown[] };
      return {
        body: b.events
          ? { ok: true, results: b.events.map((_, i) => ({ index: i, status: "accepted" })) }
          : { ok: true },
      };
    });
    for (const vec of flagged) {
      const data = {
        value: vec.input,
        [vec.input]: 1,
        nested: { a: [vec.input], [vec.input]: { b: 1 } },
        list: [vec.input, "ok"],
      };
      const one = await v.identity.sendAccountEvent({ accountId: "u1", eventType: "custom", eventId: "e1", data });
      expect(one.warnings?.every((w) => w.reason === "possible_card_number")).toBe(true);
      expect(one.warnings?.length).toBeGreaterThan(0);
      expectNotSent(vec.input, one);

      const batch = await v.identity.sendAccountEvents([
        { accountId: "u1", eventType: "custom", eventId: "e2", data },
        { accountId: "u1", eventType: "login", eventId: "e3", context: { trust_label: vec.input } },
      ]);
      expectNotSent(vec.input, batch);
    }
  });

  it("identity.sendAccountEvent() and sendAccountEvents() drop each one from subsidy and promo", async () => {
    server.on("POST /v1/identity", (req) => {
      const b = req.body as { events?: unknown[] };
      return {
        body: b.events
          ? { ok: true, results: b.events.map((_, i) => ({ index: i, status: "accepted" })) }
          : { ok: true },
      };
    });
    for (const vec of flagged) {
      const subsidy = { kind: "credit" as const, offer_id: vec.input, subsidy_id: "s1", [vec.input]: 1 };
      const promo = { model: vec.input, offer_id: "p1" };
      const one = await v.identity.sendAccountEvent({ accountId: "u1", eventType: "subsidy_granted", subsidy, promo });
      expect(one.warnings?.every((w) => w.reason === "possible_card_number")).toBe(true);
      expect(one.warnings?.length).toBeGreaterThan(0);
      expectNotSent(vec.input, one);

      const batch = await v.identity.sendAccountEvents([
        { accountId: "u1", eventType: "subsidy_granted", subsidy },
        { accountId: "u1", eventType: "promo_credit_denied", promo },
      ]);
      expectNotSent(vec.input, batch);
    }
  });

  it("identity.sendAccountEvent() drops a flagged number from data", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    // A number past 2^53 does not keep its digits, so only the vectors a JSON number can hold exactly.
    for (const vec of flagged.filter((f) => /^[0-9]+$/.test(f.input) && String(Number(f.input)) === f.input)) {
      const res = await v.identity.sendAccountEvent({
        accountId: "u1",
        eventType: "custom",
        eventId: "e4",
        data: { n: Number(vec.input), amount: 5 },
      });
      expect(res.warnings).toEqual([{ field: "data.n", reason: "possible_card_number" }]);
      expectNotSent(vec.input, res);
    }
  });

  it("accounts.setContext() drops each one", async () => {
    server.on("POST /v1/accounts/u1/context", { body: { ok: true } });
    for (const vec of flagged) {
      const res = await v.accounts.setContext("u1", {
        customer_scoped_payment_identifier: { provider: "stripe", value: vec.input },
      });
      expect(res.warnings).toEqual([
        { field: "customer_scoped_payment_identifier.value", reason: "possible_card_number" },
      ]);
      expectNotSent(vec.input, res);
    }
  });

  it("imports.send() drops each one from every event kind that carries context", async () => {
    server.on("POST /v1/import", { body: { accepted: 0 } });
    const t = "2026-12-01T00:00:00Z";
    const events = flagged.flatMap((vec, i) => [
      // A score event with a request, and one without.
      {
        type: "score",
        event_id: `s${i}`,
        event_time: t,
        score: { account_id: "u1", account: { context: { trust_label: vec.input } }, request: {} },
      },
      {
        type: "score",
        event_id: `n${i}`,
        event_time: t,
        score: { account_id: "u1", account: { context: { trust_label: vec.input } } },
      },
      // An identity event, the route the review's probe used.
      {
        type: "identity",
        event_id: `i${i}`,
        event_time: t,
        identity: {
          account_id: "u1",
          context: { customer_risk_hints: [{ type: "other", level: "low", note: vec.input }] },
        },
      },
      // Mis-cased keys the server decodes all the same, and a payload that
      // doesn't match `type`: the server rejects that event only on arrival.
      {
        type: "label",
        event_id: `m${i}`,
        event_time: t,
        Identity: { account_id: "u1", Context: { plan_type: vec.input } },
      },
      { type: "post_call", event_id: `p${i}`, event_time: t, post_call: { account_id: "u1" } },
    ]);
    await v.imports.send({ events } as never);
    expect(server.requests).toHaveLength(1);
    for (const vec of flagged) expectNotSent(vec.input);
    // One warning per dropped field, each naming the event, none the value.
    expect(warnings).toHaveLength(flagged.length * 4);
    expect(warnings[0]).toContain("events[0].score.account.context.trust_label");
    expect(warnings[1]).toContain("events[1].score.account.context.trust_label");
    expect(warnings[2]).toContain("events[2].identity.context.customer_risk_hints[0].note");
    // Mis-cased keys are sent, and named, as the server spells them.
    expect(warnings[3]).toContain("events[3].identity.context.plan_type");
    // Everything else is sent as it was.
    const sent = (server.requests[0]!.body as { events: Record<string, unknown>[] }).events;
    expect(sent).toHaveLength(events.length);
    expect(sent[2]).toEqual({
      type: "identity",
      event_id: "i0",
      event_time: t,
      identity: { account_id: "u1", context: { customer_risk_hints: [{ type: "other", level: "low" }] } },
    });
    expect(sent[4]).toEqual(events[4]);
  });

  it("imports.send() guards every key the server decodes as events, and sends one", async () => {
    server.on("POST /v1/import", { body: { accepted: 0 } });
    const t = "2026-12-01T00:00:00Z";
    for (const vec of flagged.slice(0, 20)) {
      const ev = (id: string) => ({
        type: "identity",
        event_id: id,
        event_time: t,
        identity: { account_id: "a", context: { trust_label: vec.input } },
      });
      // Go keeps the last key matching `events`, whatever its case.
      for (const key of ["Events", "EVENTS", "event\u017f"]) {
        server.requests.length = 0;
        await v.imports.send({ events: [ev("first")], [key]: [ev("last")] } as never);
        const body = server.requests[0]!.body as Record<string, unknown>;
        expect(Object.keys(body)).toEqual(["events"]);
        expect((body.events as { event_id: string }[]).map((e) => e.event_id)).toEqual(["last"]);
        expectNotSent(vec.input);
      }
    }
  });

  it("imports.send() collapses mis-cased event members, the last one winning", async () => {
    server.on("POST /v1/import", { body: { accepted: 0 } });
    await v.imports.send({
      Import_ID: "imp-1",
      events: [
        {
          type: "score",
          Event_ID: "e1",
          event_time: "2026-12-01T00:00:00Z",
          Score: { account_id: "u1", account: { context: { plan_type: "pro" } } },
          SCORE: { account_id: "u1", Account: { context: { trust_label: "4242424242424242" } } },
          Identity: null,
          extra: "kept",
        },
      ],
    } as never);
    expect(server.requests[0]!.body).toEqual({
      import_id: "imp-1",
      events: [
        {
          type: "score",
          event_id: "e1",
          event_time: "2026-12-01T00:00:00Z",
          score: { account_id: "u1", account: { context: {} } },
          identity: null,
          extra: "kept",
        },
      ],
    });
    expect(warnings).toEqual([expect.stringContaining("events[0].score.account.context.trust_label")]);
  });

  it("imports.send() sends a batch holding a null event, for the server to reject per event", async () => {
    server.on("POST /v1/import", { body: { accepted: 1 } });
    const ok = { type: "post_call", event_id: "e1", event_time: "2026-12-01T00:00:00Z", post_call: { account_id: "u1" } };
    await v.imports.send({ events: [ok, null] } as never);
    expect(server.requests[0]!.body).toEqual({ events: [ok, null] });
  });

  it("imports.send() refuses a batch without 1 to 1,000 events, before any request", async () => {
    for (const batch of [
      { Events: "nope" },
      {},
      { events: [] },
      { events: null },
      { events: [{}], Events: null },
      { events: Array.from({ length: 1001 }, () => ({})) },
      "nope",
      null,
    ]) {
      const err = await v.imports.send(batch as never).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ImportValidationError);
    }
    expect(server.requests).toHaveLength(0);
  });

  it("identity.record() and inference.score() send one mis-cased context or account, guarded", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const a = await v.identity.record({
      account_id: "u1",
      context: { plan_type: "pro" },
      Context: { trust_label: "4242424242424242" },
    } as never);
    expect(server.requests[0]!.body).toEqual({ account_id: "u1", context: {} });
    expect(a.warnings).toEqual([{ field: "context.trust_label", reason: "possible_card_number" }]);

    server.on("POST /v1/score", { body: SCORE_OK });
    const b = await v.inference.score({
      account_id: "u1",
      account: { subscription_tier: "pro" },
      ACCOUNT: { subscription_tier: "4242424242424242" },
      request: {},
    } as never);
    expect(server.requests[1]!.body).toEqual({ account_id: "u1", account: {}, request: {} });
    expect(b.warnings).toEqual([{ field: "account.subscription_tier", reason: "possible_card_number" }]);
  });

  it("ads.sendTurns() refuses each one as a turn_id, before any request", async () => {
    for (const vec of flagged) {
      const turnId = vec.input.replace(/[^\x21-\x7e]/g, "-");
      // Only an id that is still visible ASCII and still card-shaped reaches
      // the card check; the others fail the ASCII rule first, as on the server.
      const err = await v.ads
        .sendTurns([{ account_id: "a", turn_id: turnId, eligible: 0 }])
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AdTurnValidationError);
      expect((err as AdTurnValidationError).field).toBe("turn_id");
      expectNotSent(vec.input, (err as Error).message, err);
      expectNotSent(turnId, (err as Error).message, err);
    }
    expect(server.requests).toHaveLength(0);
  });
});

describe("hint indexes after the guard drops a hint", () => {
  const PAN = "4111 1111 1111 1111";

  it("maps the server's warnings back to the caller's list", async () => {
    // The server sees [other, resale] and warns about its own [0] and [1].
    server.on("POST /v1/score", {
      body: {
        ...SCORE_OK,
        warnings: [
          { field: "account.context.customer_risk_hints[0].level", reason: "invalid_level" },
          { field: "account.context.customer_risk_hints[1].observed_at", reason: "invalid_timestamp" },
          { field: "account.context.card_country", reason: "not_iso_alpha2" },
        ],
      },
    });
    const res = await v.inference.score({
      account_id: "u1",
      account: {
        context: {
          card_country: "USA",
          customer_risk_hints: [
            { type: PAN, level: "low" },
            { type: "other", level: "bogus" as never },
            { type: "resale", level: "low", observed_at: "yesterday" },
          ],
        },
      },
      request: {},
    });
    expect(res.warnings).toEqual([
      { field: "account.context.customer_risk_hints[0].type", reason: "possible_card_number" },
      { field: "account.context.customer_risk_hints[1].level", reason: "invalid_level" },
      { field: "account.context.customer_risk_hints[2].observed_at", reason: "invalid_timestamp" },
      { field: "account.context.card_country", reason: "not_iso_alpha2" },
    ]);
  });

  it("maps them on identity.record() and accounts.setContext() too", async () => {
    const hints = [{ type: "x", level: PAN }, { type: "other", level: "bogus" }] as unknown as CustomerRiskHint[];
    server.on("POST /v1/identity", {
      body: { ok: true, warnings: [{ field: "context.customer_risk_hints[0].level", reason: "invalid_level" }] },
    });
    const a = await v.identity.record({ account_id: "u1", context: { customer_risk_hints: hints } });
    expect(a.warnings).toEqual([
      { field: "context.customer_risk_hints[0].level", reason: "possible_card_number" },
      { field: "context.customer_risk_hints[1].level", reason: "invalid_level" },
    ]);
    server.on("POST /v1/accounts/u1/context", {
      body: { ok: true, warnings: [{ field: "customer_risk_hints[0].level", reason: "invalid_level" }] },
    });
    const b = await v.accounts.setContext("u1", { customer_risk_hints: hints });
    expect(b.warnings).toEqual([
      { field: "customer_risk_hints[0].level", reason: "possible_card_number" },
      { field: "customer_risk_hints[1].level", reason: "invalid_level" },
    ]);
  });

  it("leaves the server's warnings alone when no hint was dropped", async () => {
    const warnings = [{ field: "customer_risk_hints[0].level", reason: "invalid_level" }];
    server.on("POST /v1/accounts/u1/context", { body: { ok: true, warnings } });
    const res = await v.accounts.setContext("u1", {
      customer_risk_hints: [{ type: "other", level: "bogus" as never, note: PAN }],
    });
    expect(res.warnings).toEqual([
      { field: "customer_risk_hints[0].note", reason: "possible_card_number" },
      ...warnings,
    ]);
  });

  it("sends only the 32 hints the server reads once one is dropped, and says so once", async () => {
    server.on("POST /v1/accounts/u1/context", {
      body: { ok: true, warnings: [{ field: "customer_risk_hints", reason: "too_many_hints" }] },
    });
    const hints: CustomerRiskHint[] = Array.from({ length: 40 }, (_, i) => ({ type: `t${i}`, level: "low" }));
    hints[0] = { type: PAN, level: "low" };
    const res = await v.accounts.setContext("u1", { customer_risk_hints: hints });
    const sent = (server.requests[0]!.body as { customer_risk_hints: { type: string }[] }).customer_risk_hints;
    // The caller's [1] to [31]: what the server would have read, less the dropped one.
    expect(sent.map((h) => h.type)).toEqual(Array.from({ length: 31 }, (_, i) => `t${i + 1}`));
    expect(res.warnings).toEqual([
      { field: "customer_risk_hints[0].type", reason: "possible_card_number" },
      { field: "customer_risk_hints", reason: "too_many_hints" },
    ]);
  });

  it("does not trim a long list when nothing was dropped", async () => {
    server.on("POST /v1/accounts/u1/context", { body: { ok: true } });
    const hints = Array.from({ length: 40 }, (_, i) => ({ type: `t${i}`, level: "low" as const }));
    await v.accounts.setContext("u1", { customer_risk_hints: hints });
    expect((server.requests[0]!.body as { customer_risk_hints: unknown[] }).customer_risk_hints).toHaveLength(40);
  });
});
