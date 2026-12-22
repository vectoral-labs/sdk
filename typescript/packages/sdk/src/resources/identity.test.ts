import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Vectoral, VectoralError } from "../index.js";
import type { AccountEvent } from "../index.js";
import { startMockServer, type MockServer } from "../test-support/mock-server.js";

// A Luhn-valid test number, the same one the card-guard tests use.
const PAN = "4242424242424242";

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

const only = () => {
  expect(server.requests).toHaveLength(1);
  return server.requests[0]!;
};

describe("identity.sendAccountEvent", () => {
  it("posts the envelope in snake_case to /v1/identity", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "sanctions_match",
      eventId: "evt-1",
      occurredAt: "2026-12-20T10:00:00Z",
      data: { list: "x", score: 3 },
      ip: "203.0.113.7",
      userAgent: "test-agent",
    });
    expect(only().body).toEqual({
      account_id: "acct_1",
      event_type: "sanctions_match",
      event_id: "evt-1",
      occurred_at: "2026-12-20T10:00:00Z",
      data: { list: "x", score: 3 },
      ip: "203.0.113.7",
      user_agent: "test-agent",
    });
    expect(res).toEqual({ ok: true });
  });

  it("sends only the keys the caller set", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    await v.identity.sendAccountEvent({ accountId: "acct_1", eventType: "login" });
    expect(only().body).toEqual({ account_id: "acct_1", event_type: "login" });
  });

  it("serialises a Date occurredAt as RFC 3339", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "login",
      occurredAt: new Date("2026-12-20T10:00:00Z"),
    });
    expect(only().body).toMatchObject({ occurred_at: "2026-12-20T10:00:00.000Z" });
  });

  it("refuses an invalid Date without sending, rather than dating the event at receipt", async () => {
    await expect(
      v.identity.sendAccountEvent({ accountId: "acct_1", eventType: "login", occurredAt: new Date("nope") }),
    ).rejects.toThrow(TypeError);
    expect(server.requests).toHaveLength(0);
  });

  it("passes the server's duplicate answer through", async () => {
    server.on("POST /v1/identity", { body: { ok: true, duplicate: true } });
    const res = await v.identity.sendAccountEvent({ accountId: "a", eventType: "login", eventId: "e1" });
    expect(res.duplicate).toBe(true);
  });

  it("drops a card-shaped string in data, sends the event, and says where", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "promo_credit_denied",
      eventId: "evt-2",
      data: { note: PAN, amount: 5 },
    });
    expect(only().body).toEqual({
      account_id: "acct_1",
      event_type: "promo_credit_denied",
      event_id: "evt-2",
      data: { amount: 5 },
    });
    expect(res.warnings).toEqual([{ field: "data.note", reason: "possible_card_number" }]);
    expect(JSON.stringify(res)).not.toContain(PAN);
  });

  it("drops a card-shaped number in data, as a JSON number", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "subsidy_granted",
      eventId: "evt-3",
      data: { pan: Number(PAN), amount: 5 },
    });
    expect(JSON.stringify(only().body)).not.toContain(PAN);
    expect(res.warnings).toEqual([{ field: "data.pan", reason: "possible_card_number" }]);
  });

  it("drops a card-shaped key in data", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "custom_type",
      eventId: "evt-4",
      data: { [PAN]: "x", amount: 5 },
    });
    expect(JSON.stringify(only().body)).not.toContain(PAN);
    expect(res.warnings?.[0]?.reason).toBe("possible_card_number");
  });

  it("runs the card guard on context, with the same paths as identity.record", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "payment_method_added",
      context: {
        card_on_file: true,
        customer_scoped_payment_identifier: { provider: "stripe", value: PAN },
      },
    });
    expect(only().body).toEqual({
      account_id: "acct_1",
      event_type: "payment_method_added",
      context: { card_on_file: true },
    });
    expect(res.warnings).toEqual([
      { field: "context.customer_scoped_payment_identifier.value", reason: "possible_card_number" },
    ]);
  });

  it("a toJSON on the event cannot bring a dropped card number back", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const plain = { accountId: "acct_1", eventType: "login", eventId: "e5", data: { note: PAN } };
    await v.identity.sendAccountEvent({ ...plain, toJSON: () => plain } as AccountEvent);
    expect(JSON.stringify(only().body)).not.toContain(PAN);
  });

  it("is retried only when it carries an eventId", async () => {
    server.on("POST /v1/identity", { status: 503, body: { error: "busy" } });
    const retrying = new Vectoral({ apiKey: "vg_live_test", baseUrl: server.url, retries: 1 });
    await expect(retrying.identity.sendAccountEvent({ accountId: "a", eventType: "login" })).rejects.toBeInstanceOf(
      VectoralError,
    );
    expect(server.requests).toHaveLength(1);
  });

  it("surfaces a server warning it does not know about", async () => {
    server.on("POST /v1/identity", {
      body: { ok: true, warnings: [{ field: "data", reason: "event_type_limit" }] },
    });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "novel",
      eventId: "e6",
      data: { a: 1 },
    });
    expect(res.warnings).toEqual([{ field: "data", reason: "event_type_limit" }]);
  });
});

describe("identity.sendAccountEvents", () => {
  it("refuses 0 and 101 events without a request, and sends 100", async () => {
    await expect(v.identity.sendAccountEvents([])).rejects.toThrow(RangeError);
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ accountId: "a", eventType: "login", eventId: `e${i}` }));
    await expect(v.identity.sendAccountEvents(many(101))).rejects.toThrow(RangeError);
    expect(server.requests).toHaveLength(0);
    const results = Array.from({ length: 100 }, (_, index) => ({ index, status: "accepted" }));
    server.on("POST /v1/identity", { body: { ok: true, results } });
    const res = await v.identity.sendAccountEvents(many(100));
    expect((only().body as { events: unknown[] }).events).toHaveLength(100);
    expect(res.results).toHaveLength(100);
  });

  it("refuses a non-object element before any request, so nothing unguarded is sent", async () => {
    await expect(v.identity.sendAccountEvents([{ accountId: "a", eventType: "login" }, 42 as unknown as AccountEvent]))
      .rejects.toThrow(TypeError);
    await expect(v.identity.sendAccountEvents([PAN as unknown as AccountEvent])).rejects.toThrow(TypeError);
    await expect(v.identity.sendAccountEvents([[PAN] as unknown as AccountEvent])).rejects.toThrow(TypeError);
    expect(server.requests).toHaveLength(0);
  });

  it("refuses data that is null or an array, instead of dropping it", async () => {
    await expect(
      v.identity.sendAccountEvent({ accountId: "a", eventType: "custom", eventId: "e", data: null as never }),
    ).rejects.toThrow(TypeError);
    await expect(
      v.identity.sendAccountEvent({ accountId: "a", eventType: "custom", eventId: "e", data: [1, 2] as never }),
    ).rejects.toThrow(TypeError);
    await expect(
      v.identity.sendAccountEvents([{ accountId: "a", eventType: "custom", eventId: "e", data: [1] as never }]),
    ).rejects.toThrow(TypeError);
    expect(server.requests).toHaveLength(0);
  });

  it("does not attach local warnings to a rejected result", async () => {
    server.on("POST /v1/identity", {
      body: { ok: true, results: [{ index: 0, status: "rejected", reason: "missing_account" }] },
    });
    const res = await v.identity.sendAccountEvents([
      { accountId: "", eventType: "custom", eventId: "e", data: { note: PAN, n: 1 } },
    ]);
    expect(JSON.stringify(only().body)).not.toContain(PAN);
    expect(res.results[0]).toEqual({ index: 0, status: "rejected", reason: "missing_account" });
  });

  it("guards a number in data, and reports it", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "a",
      eventType: "custom",
      eventId: "e",
      data: { n: 4242424242424242, amount: 5 },
    });
    expect(JSON.stringify(only().body)).not.toContain("4242424242424242");
    expect(res.warnings).toEqual([{ field: "data.n", reason: "possible_card_number" }]);
  });

  it("throws a VectoralError when the server refuses the whole request", async () => {
    server.on("POST /v1/identity", {
      status: 400,
      body: { error: "ambiguous_batch" },
    });
    await expect(
      v.identity.sendAccountEvents([{ accountId: "a", eventType: "login" }]),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("posts { events } in snake_case and returns results in order, with index", async () => {
    server.on("POST /v1/identity", {
      body: {
        ok: true,
        results: [
          { index: 0, status: "accepted", warnings: [] },
          { index: 1, event_id: "e1", status: "duplicate" },
          { index: 2, status: "rejected", reason: "possible_card_number", field: "context.plan_type" },
        ],
      },
    });
    const res = await v.identity.sendAccountEvents([
      { accountId: "a", eventType: "login", eventId: "e1" },
      { accountId: "a", eventType: "login", eventId: "e1" },
      { accountId: "a", eventType: "custom", data: { x: 1 } } as unknown as AccountEvent,
    ]);
    const body = only().body as { events: unknown[]; account_id?: unknown };
    expect(body.account_id).toBeUndefined();
    expect(body.events).toEqual([
      { account_id: "a", event_type: "login", event_id: "e1" },
      { account_id: "a", event_type: "login", event_id: "e1" },
      { account_id: "a", event_type: "custom", data: { x: 1 } },
    ]);
    expect(res.results.map((r) => [r.index, r.status])).toEqual([
      [0, "accepted"],
      [1, "duplicate"],
      [2, "rejected"],
    ]);
    expect(res.results[1]).toMatchObject({ event_id: "e1" });
    expect(res.results[2]).toMatchObject({ reason: "possible_card_number", field: "context.plan_type" });
  });

  it("keeps a rejected batch entry's neighbours and adds the local warning to its own index", async () => {
    server.on("POST /v1/identity", {
      body: {
        ok: true,
        results: [
          { index: 0, status: "accepted" },
          { index: 1, status: "accepted", warnings: [{ field: "data", reason: "data_too_large" }] },
        ],
      },
    });
    const res = await v.identity.sendAccountEvents([
      { accountId: "a", eventType: "login", eventId: "e1" },
      { accountId: "a", eventType: "custom", eventId: "e2", data: { note: PAN, n: 1 } },
    ]);
    expect(JSON.stringify(only().body)).not.toContain(PAN);
    expect(res.results[0]).toEqual({ index: 0, status: "accepted" });
    expect(res.results[1]?.warnings).toEqual([
      { field: "data.note", reason: "possible_card_number" },
      { field: "data", reason: "data_too_large" },
    ]);
  });

  it.each([
    ["empty results", { ok: true, results: [] }],
    ["missing results", { ok: true }],
    ["results not an array", { ok: true, results: {} }],
    ["too few results", { ok: true, results: [{ index: 0, status: "accepted" }] }],
    ["too many results", { ok: true, results: [0, 1, 2].map((index) => ({ index, status: "accepted" })) }],
    ["out-of-order index", { ok: true, results: [{ index: 1, status: "accepted" }, { index: 0, status: "accepted" }] }],
    ["duplicate index", { ok: true, results: [{ index: 0, status: "accepted" }, { index: 0, status: "accepted" }] }],
    ["bad status", { ok: true, results: [{ index: 0, status: "accepted" }, { index: 1, status: "maybe" }] }],
    ["non-object entry", { ok: true, results: [{ index: 0, status: "accepted" }, null] }],
    ["non-string reason", { ok: true, results: [{ index: 0, status: "accepted" }, { index: 1, status: "rejected", reason: 5 }] }],
    ["bad warnings", { ok: true, results: [{ index: 0, status: "accepted" }, { index: 1, status: "accepted", warnings: [{ field: "x" }] }] }],
  ])("throws invalid_response on a malformed batch answer: %s", async (_name, body) => {
    server.on("POST /v1/identity", { body });
    await expect(
      v.identity.sendAccountEvents([
        { accountId: "a", eventType: "login", eventId: "e1" },
        { accountId: "a", eventType: "login", eventId: "e2" },
      ]),
    ).rejects.toMatchObject({ name: "VectoralError", code: "invalid_response" });
  });

  it("is retried only when every event carries an eventId", async () => {
    server.on("POST /v1/identity", { status: 503, body: { error: "busy" } });
    const retrying = new Vectoral({ apiKey: "vg_live_test", baseUrl: server.url, retries: 1 });
    await expect(
      retrying.identity.sendAccountEvents([
        { accountId: "a", eventType: "login", eventId: "e1" },
        { accountId: "a", eventType: "login" },
      ]),
    ).rejects.toBeInstanceOf(VectoralError);
    expect(server.requests).toHaveLength(1);
  });
});

describe("retry needs a non-empty eventId", () => {
  const retrying = () => new Vectoral({ apiKey: "vg_live_test", baseUrl: server.url, retries: 1 });
  const bad: [string, unknown][] = [["empty", ""], ["null", null]];

  it.each(bad)("sendAccountEvent does not retry with an %s eventId", async (_n, eventId) => {
    server.on("POST /v1/identity", { status: 503, body: { error: "busy" } });
    await expect(
      retrying().identity.sendAccountEvent({ accountId: "a", eventType: "login", eventId } as unknown as AccountEvent),
    ).rejects.toBeInstanceOf(VectoralError);
    expect(server.requests).toHaveLength(1);
  });

  it("sendAccountEvent does not retry an empty eventId that carries data", async () => {
    server.on("POST /v1/identity", { status: 503, body: { error: "busy" } });
    await expect(
      retrying().identity.sendAccountEvent({ accountId: "a", eventType: "custom", eventId: "", data: { x: 1 } }),
    ).rejects.toBeInstanceOf(VectoralError);
    expect(server.requests).toHaveLength(1);
  });

  it("sendAccountEvent retries with a valid eventId", async () => {
    server.on("POST /v1/identity", { status: 503, body: { error: "busy" } });
    await expect(
      retrying().identity.sendAccountEvent({ accountId: "a", eventType: "login", eventId: "e1" }),
    ).rejects.toBeInstanceOf(VectoralError);
    expect(server.requests).toHaveLength(2);
  });

  it.each(bad)("sendAccountEvents does not retry a batch with one %s eventId", async (_n, eventId) => {
    server.on("POST /v1/identity", { status: 503, body: { error: "busy" } });
    await expect(
      retrying().identity.sendAccountEvents([
        { accountId: "a", eventType: "login", eventId: "e1" },
        { accountId: "a", eventType: "login", eventId } as unknown as AccountEvent,
      ]),
    ).rejects.toBeInstanceOf(VectoralError);
    expect(server.requests).toHaveLength(1);
  });

  it("sendAccountEvents retries when every eventId is non-empty", async () => {
    server.on("POST /v1/identity", { status: 503, body: { error: "busy" } });
    await expect(
      retrying().identity.sendAccountEvents([
        { accountId: "a", eventType: "login", eventId: "e1" },
        { accountId: "a", eventType: "login", eventId: "e2" },
      ]),
    ).rejects.toBeInstanceOf(VectoralError);
    expect(server.requests).toHaveLength(2);
  });
});

describe("subsidy and promo on account events", () => {
  const subsidy = {
    kind: "credit" as const,
    offer_id: "welcome_v1",
    subsidy_id: "sub-1",
    value_usd: 5,
    granted_at: "2026-12-20T10:00:00Z",
  };

  it("sends a subsidy_granted event's subsidy as given", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "subsidy_granted",
      eventId: "evt-sub-1",
      subsidy,
    });
    expect(only().body).toEqual({
      account_id: "acct_1",
      event_type: "subsidy_granted",
      event_id: "evt-sub-1",
      subsidy,
    });
    expect(res).toEqual({ ok: true });
  });

  it("sends a promo_credit_denied event's promo as given", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "promo_credit_denied",
      eventId: "evt-promo-1",
      promo: { model: "vendor/model-x", offer_id: "launch_promo" },
    });
    expect((only().body as { promo: unknown }).promo).toEqual({ model: "vendor/model-x", offer_id: "launch_promo" });
  });

  it("drops a card number from subsidy and promo, sends the rest, and reports paths only", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "subsidy_granted",
      eventId: "evt-sub-2",
      subsidy: { ...subsidy, offer_id: PAN },
      promo: { model: PAN },
    });
    const body = only().body as { subsidy: Record<string, unknown> };
    expect(JSON.stringify(body)).not.toContain(PAN);
    expect(body.subsidy).not.toHaveProperty("offer_id");
    expect(body.subsidy.subsidy_id).toBe("sub-1");
    expect(res.warnings).toEqual([
      { field: "subsidy.offer_id", reason: "possible_card_number" },
      { field: "promo.model", reason: "possible_card_number" },
    ]);
    expect(JSON.stringify(res)).not.toContain(PAN);
  });

  it("drops a card-shaped key and a card-shaped number in subsidy", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    const res = await v.identity.sendAccountEvent({
      accountId: "acct_1",
      eventType: "subsidy_granted",
      subsidy: { ...subsidy, [PAN]: 1, value_usd: Number(PAN) } as never,
    });
    expect(JSON.stringify(only().body)).not.toContain(PAN);
    expect(res.warnings?.map((w) => w.field)).toEqual(expect.arrayContaining(["subsidy.value_usd"]));
    expect(res.warnings?.every((w) => w.reason === "possible_card_number")).toBe(true);
  });

  it("refuses a subsidy or promo that is not an object, before any request", async () => {
    await expect(
      v.identity.sendAccountEvent({ accountId: "a", eventType: "subsidy_granted", subsidy: [] as never }),
    ).rejects.toThrow(TypeError);
    await expect(
      v.identity.sendAccountEvent({ accountId: "a", eventType: "promo_credit_denied", promo: "x" as never }),
    ).rejects.toThrow(TypeError);
    expect(server.requests).toHaveLength(0);
  });

  it("treats a null promo as absent", async () => {
    server.on("POST /v1/identity", { body: { ok: true } });
    await v.identity.sendAccountEvent({ accountId: "a", eventType: "promo_credit_denied", promo: null as never });
    expect(only().body).not.toHaveProperty("promo");
  });

  it("carries grants and denials in a mixed batch, each on its own event", async () => {
    server.on("POST /v1/identity", {
      body: {
        ok: true,
        results: [0, 1, 2, 3].map((index) => ({ index, status: "accepted" })),
      },
    });
    const res = await v.identity.sendAccountEvents([
      { accountId: "acct_1", eventType: "subsidy_granted", eventId: "m-1", subsidy },
      { accountId: "acct_2", eventType: "promo_credit_denied", eventId: "m-2", promo: { model: "vendor/model-x" } },
      { accountId: "acct_3", eventType: "sanctions_match", eventId: "m-3", data: { list: "x" } },
      { accountId: "acct_4", eventType: "subsidy_granted", subsidy: { ...subsidy, subsidy_id: PAN } },
    ]);
    const events = (only().body as { events: Record<string, any>[] }).events;
    expect(events[0]!.subsidy).toEqual(subsidy);
    expect(events[0]).not.toHaveProperty("promo");
    expect(events[1]!.promo).toEqual({ model: "vendor/model-x" });
    expect(events[1]).not.toHaveProperty("subsidy");
    expect(events[2]!.data).toEqual({ list: "x" });
    expect(events[2]).not.toHaveProperty("subsidy");
    expect(events[3]!.subsidy).not.toHaveProperty("subsidy_id");
    expect(JSON.stringify(events)).not.toContain(PAN);
    expect(res.results[3]!.warnings?.map((w) => w.field)).toEqual(["subsidy.subsidy_id"]);
    expect(res.results[0]!.warnings).toBeUndefined();
  });

  it("refuses the whole batch, sending nothing, when one element's subsidy is malformed", async () => {
    await expect(
      v.identity.sendAccountEvents([
        { accountId: "a", eventType: "subsidy_granted", subsidy },
        { accountId: "a", eventType: "subsidy_granted", subsidy: null as never },
      ]),
    ).rejects.toThrow(TypeError);
    expect(server.requests).toHaveLength(0);
  });
});
