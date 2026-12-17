import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Vectoral, VectoralError } from "../index.js";
import { AdTurnValidationError } from "../index.js";
import type { AdTurn } from "../index.js";
import { startMockServer, type MockServer } from "../test-support/mock-server.js";
import { validateAdTurns } from "./ads.js";

const NOW = Date.parse("2026-12-08T10:00:30Z");

const turn = (over: { [K in keyof AdTurn]?: AdTurn[K] | undefined } = {}): AdTurn => ({
  account_id: "acct_123",
  turn_id: "conv_9f2:14",
  started_at: "2026-12-08T10:00:00Z",
  eligible: 3,
  requested: 3,
  filled: 2,
  shown: 1,
  ...over,
} as AdTurn);

/** The first error validateAdTurns throws for this batch. */
const reject = (turns: unknown): AdTurnValidationError => {
  try {
    validateAdTurns(turns, NOW);
  } catch (e) {
    expect(e).toBeInstanceOf(AdTurnValidationError);
    return e as AdTurnValidationError;
  }
  throw new Error("expected a rejection");
};

describe("ads.sendTurns", () => {
  let server: MockServer;
  let v: Vectoral;

  beforeEach(async () => {
    server = await startMockServer();
    v = new Vectoral({ apiKey: "vg_live_test", baseUrl: server.url, retries: 2 });
  });
  afterEach(async () => {
    await server.close();
  });

  const only = () => {
    expect(server.requests).toHaveLength(1);
    return server.requests[0]!;
  };

  it("posts the documented body to /v1/events/ad-turns and returns the 202", async () => {
    server.on("POST /v1/events/ad-turns", { status: 202, body: { ok: true, accepted: 1 } });
    // started_at is checked against the real clock, so use a fresh one.
    const startedAt = new Date().toISOString();
    expect(await v.ads.sendTurns([turn({ started_at: startedAt })])).toEqual({ ok: true, accepted: 1 });
    const req = only();
    expect(req.headers.authorization).toBe("Bearer vg_live_test");
    expect(JSON.stringify(req.body)).toBe(
      `{"turns":[{"account_id":"acct_123","turn_id":"conv_9f2:14","started_at":"${startedAt}","eligible":3,"requested":3,"filled":2,"shown":1}]}`,
    );
  });

  it("leaves an unknown count out of the body instead of sending it empty", async () => {
    server.on("POST /v1/events/ad-turns", { status: 202, body: { ok: true, accepted: 2 } });
    await v.ads.sendTurns([
      { account_id: "a", turn_id: "t1", eligible: 0 },
      { account_id: "a", turn_id: "t2", eligible: 2, requested: 2, filled: undefined, shown: undefined } as unknown as AdTurn,
    ]);
    expect(only().body).toEqual({
      turns: [
        { account_id: "a", turn_id: "t1", eligible: 0 },
        { account_id: "a", turn_id: "t2", eligible: 2, requested: 2 },
      ],
    });
  });

  it("sends 500 turns in one call, and refuses 501 without a request", async () => {
    server.on("POST /v1/events/ad-turns", { status: 202, body: { ok: true, accepted: 500 } });
    const many = Array.from({ length: 500 }, (_, i) => ({ account_id: "a", turn_id: `t${i}`, eligible: 1 }));
    expect((await v.ads.sendTurns(many)).accepted).toBe(500);
    server.requests.length = 0;
    await expect(v.ads.sendTurns([...many, { account_id: "a", turn_id: "x", eligible: 1 }])).rejects.toMatchObject({
      name: "AdTurnValidationError",
      index: -1,
      field: "turns",
    });
    expect(server.requests).toHaveLength(0);
  });

  it("makes no request for an invalid batch, and names the first bad turn", async () => {
    await expect(
      v.ads.sendTurns([turn({ started_at: undefined }), turn({ turn_id: "b", eligible: 11, started_at: undefined })]),
    ).rejects.toMatchObject({ name: "AdTurnValidationError", index: 1, field: "eligible" });
    expect(server.requests).toHaveLength(0);
  });

  it("refuses a card-shaped turn_id before sending, without echoing it", async () => {
    const err = await v.ads
      .sendTurns([turn({ turn_id: "4242424242424242", started_at: undefined })])
      .catch((e: unknown) => e as AdTurnValidationError);
    expect(err).toMatchObject({ index: 0, field: "turn_id", reason: "possible_card_number" });
    expect(JSON.stringify(err)).not.toContain("4242");
    expect((err as Error).message).not.toContain("4242");
    expect(server.requests).toHaveLength(0);
  });

  it("validates the wire form, so a toJSON cannot swap in an unchecked turn", async () => {
    const sneaky = { ...turn(), toJSON: () => ({ account_id: "a", turn_id: "4242424242424242", eligible: 1 }) };
    await expect(v.ads.sendTurns([sneaky as AdTurn])).rejects.toMatchObject({ reason: "possible_card_number" });
    expect(server.requests).toHaveLength(0);
  });

  it("fails a request JSON cannot encode as a network_error, before any request", async () => {
    const cyc: Record<string, unknown> = { account_id: "a", turn_id: "t", eligible: 1 };
    cyc["self"] = cyc;
    await expect(v.ads.sendTurns([cyc as unknown as AdTurn])).rejects.toMatchObject({
      name: "VectoralError",
      code: "network_error",
    });
    expect(server.requests).toHaveLength(0);
  });

  it("throws the server's 400 with its index and field, and does not retry it", async () => {
    server.on("POST /v1/events/ad-turns", {
      status: 400,
      body: { error: "out_of_range: eligible must be an integer from 0 to 10", index: 0, field: "turns[0].eligible" },
    });
    const err = (await v.ads
      .sendTurns([{ account_id: "a", turn_id: "t", eligible: 1 }])
      .catch((e: unknown) => e)) as VectoralError;
    expect(err).toBeInstanceOf(VectoralError);
    expect(err.status).toBe(400);
    expect(err.message).toBe("vectoral 400: out_of_range: eligible must be an integer from 0 to 10");
    expect(JSON.parse(err.responseBody!)).toEqual({
      error: "out_of_range: eligible must be an integer from 0 to 10",
      index: 0,
      field: "turns[0].eligible",
    });
    expect(server.requests).toHaveLength(1);
  });

  it("does not retry a 413", async () => {
    server.on("POST /v1/events/ad-turns", { status: 413, body: { error: "payload_too_large: x" } });
    await expect(v.ads.sendTurns([{ account_id: "a", turn_id: "t", eligible: 1 }])).rejects.toMatchObject({ status: 413 });
    expect(server.requests).toHaveLength(1);
  });

  it("does not retry a 503 by default, so a stale count can't overwrite a newer one", async () => {
    server.on("POST /v1/events/ad-turns", [
      { status: 503, headers: { "Retry-After": "1" }, body: { error: "queue_full: x" } },
      { status: 202, body: { ok: true, accepted: 1 } },
    ]);
    await expect(v.ads.sendTurns([{ account_id: "a", turn_id: "t", eligible: 1 }])).rejects.toMatchObject({
      status: 503,
      retryAfterMs: 1000,
    });
    expect(server.requests).toHaveLength(1);
  });

  it("with retryOnBusy, retries a 503 queue_full after the server's Retry-After, resending the whole batch", async () => {
    server.on("POST /v1/events/ad-turns", [
      {
        status: 503,
        headers: { "Retry-After": "1" },
        body: { error: "queue_full: no turn was queued; retry the whole batch" },
      },
      { status: 202, body: { ok: true, accepted: 1 } },
    ]);
    const t0 = Date.now();
    const out = await v.ads.sendTurns([{ account_id: "a", turn_id: "t", eligible: 1 }], { retryOnBusy: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(out.accepted).toBe(1);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1]!.body).toEqual(server.requests[0]!.body);
  });

  it("hands the caller retryAfterMs when retries are off", async () => {
    server.on("POST /v1/events/ad-turns", {
      status: 503,
      headers: { "Retry-After": "7" },
      body: { error: "queue_full: no turn was queued; retry the whole batch" },
    });
    const noRetry = new Vectoral({ apiKey: "vg_live_test", baseUrl: server.url, retries: 0 });
    const err = (await noRetry.ads
      .sendTurns([{ account_id: "a", turn_id: "t", eligible: 1 }], { retryOnBusy: true })
      .catch((e: unknown) => e)) as VectoralError;
    expect(err).toMatchObject({ status: 503, retryAfterMs: 7000, transient: true });
    expect(server.requests).toHaveLength(1);
  });

  it.each([{ ok: true }, { ok: true, accepted: "1" }, { ok: true, accepted: 2 }])(
    "rejects an acknowledgement whose accepted count is not the batch length: %j",
    async (body) => {
      server.on("POST /v1/events/ad-turns", { status: 202, body });
      await expect(v.ads.sendTurns([{ account_id: "a", turn_id: "t", eligible: 1 }])).rejects.toMatchObject({
        code: "invalid_response",
      });
    },
  );

  it("rejects a 2xx that is not an acknowledgement", async () => {
    server.on("POST /v1/events/ad-turns", { status: 200, body: { message: "ok" } });
    await expect(v.ads.sendTurns([{ account_id: "a", turn_id: "t", eligible: 1 }])).rejects.toMatchObject({
      code: "invalid_response",
    });
  });
});

describe("validateAdTurns", () => {
  it("accepts a minimal turn and the full example, in the documented member order", () => {
    expect(JSON.stringify(validateAdTurns([{ eligible: 0, turn_id: "t", account_id: "a" }], NOW))).toBe(
      '{"turns":[{"account_id":"a","turn_id":"t","eligible":0}]}',
    );
    expect(JSON.stringify(validateAdTurns([turn()], NOW))).toBe(
      '{"turns":[{"account_id":"acct_123","turn_id":"conv_9f2:14","started_at":"2026-12-08T10:00:00Z","eligible":3,"requested":3,"filled":2,"shown":1}]}',
    );
  });

  it("drops members it doesn't know and never reads a missing count as zero", () => {
    const out = validateAdTurns([{ ...turn(), requested: undefined, filled: undefined, shown: undefined, extra: 1 }], NOW);
    expect(out.turns[0]).toEqual({
      account_id: "acct_123",
      turn_id: "conv_9f2:14",
      started_at: "2026-12-08T10:00:00Z",
      eligible: 3,
    });
  });

  it("accepts the boundaries", () => {
    const many = Array.from({ length: 500 }, (_, i) => turn({ turn_id: `t${i}` }));
    expect(validateAdTurns(many, NOW).turns).toHaveLength(500);
    expect(() => validateAdTurns([turn({ eligible: 10, requested: 10, filled: 10, shown: 10 })], NOW)).not.toThrow();
    expect(() => validateAdTurns([turn({ turn_id: "x".repeat(128) })], NOW)).not.toThrow();
    expect(() => validateAdTurns([turn({ account_id: "a".repeat(256) })], NOW)).not.toThrow();
    expect(() => validateAdTurns([turn({ started_at: "2026-12-08T10:05:30Z" })], NOW)).not.toThrow();
    expect(() => validateAdTurns([turn({ started_at: "2026-12-01T10:00:30Z" })], NOW)).not.toThrow();
  });

  it("rejects a batch that is not 1 to 500 turns", () => {
    expect(reject([])).toMatchObject({ index: -1, field: "turns" });
    expect(reject(Array.from({ length: 501 }, () => turn()))).toMatchObject({ index: -1, field: "turns" });
    expect(reject("nope")).toMatchObject({ index: -1, field: "turns" });
    expect(reject([[]])).toMatchObject({ index: 0, field: "turn" });
    // The server decodes a null turn as one with no members.
    expect(reject([null])).toMatchObject({ index: 0, field: "account_id" });
  });

  it("names the first bad index and field", () => {
    expect(reject([turn(), turn(), turn({ eligible: -1 }), turn({ account_id: "" })])).toMatchObject({
      index: 2,
      field: "eligible",
    });
  });

  it("rejects a missing or oversize account_id", () => {
    expect(reject([turn({ account_id: "" })])).toMatchObject({ index: 0, field: "account_id" });
    expect(reject([{ ...turn(), account_id: undefined }])).toMatchObject({ field: "account_id" });
    expect(reject([turn({ account_id: "a".repeat(257) })])).toMatchObject({ field: "account_id" });
    // 129 two-byte characters: under 256 characters, over 256 bytes.
    expect(reject([turn({ account_id: "é".repeat(129) })])).toMatchObject({ field: "account_id" });
  });

  it("rejects a turn_id that is empty, too long, or not visible ASCII", () => {
    for (const id of ["", "x".repeat(129), "has space", "tab\t", "café", "nul\u0000", "del\u007f"]) {
      expect(reject([turn({ turn_id: id })])).toMatchObject({ index: 0, field: "turn_id", reason: "invalid" });
    }
    expect(reject([{ ...turn(), turn_id: 12 }])).toMatchObject({ field: "turn_id" });
  });

  it("rejects a card-shaped turn_id without echoing it", () => {
    for (const id of ["4242424242424242", "4242-4242-4242-4242", "conv_9_4242424242424242", "x".repeat(10) + "-4111111111111111"]) {
      const e = reject([turn({ turn_id: id })]);
      expect(e).toMatchObject({ index: 0, field: "turn_id", reason: "possible_card_number" });
      expect(e.message).not.toContain("4242");
      expect(e.message).not.toContain("4111");
      expect(JSON.stringify(e)).not.toContain("4242");
    }
    // Not card-shaped: a millisecond timestamp and an Adyen-style alias.
    expect(() => validateAdTurns([turn({ turn_id: "1765188000000" }), turn({ turn_id: "A123456789012345" })], NOW)).not.toThrow();
  });

  it("rejects a bad started_at", () => {
    for (const s of ["yesterday", "2026-12-08", "2026-12-08 10:00:00Z", "2026-02-30T10:00:00Z", "2026-12-08T25:00:00Z", "2026-12-08T10:00:00", "2026-12-08t10:00:00Z", "2026-12-08T10:00:00z"]) {
      expect(reject([turn({ started_at: s })])).toMatchObject({ field: "started_at" });
    }
    expect(reject([{ ...turn(), started_at: 5 }])).toMatchObject({ field: "started_at" });
    expect(reject([turn({ started_at: "2026-12-08T10:06:00Z" })])).toMatchObject({ field: "started_at" });
    expect(reject([turn({ started_at: "2026-12-01T10:00:00Z" })])).toMatchObject({ field: "started_at" });
  });

  it("rejects eligible that is missing, not an integer, or outside 0 to 10", () => {
    expect(reject([{ ...turn(), eligible: undefined }])).toMatchObject({ field: "eligible" });
    for (const v of [-1, 11, 1.5, NaN, "3"]) {
      expect(reject([{ ...turn(), eligible: v }])).toMatchObject({ field: "eligible" });
    }
  });

  it("rejects counts that break requested <= eligible, filled <= requested, shown <= filled", () => {
    expect(reject([turn({ requested: 4 })])).toMatchObject({ field: "requested" });
    expect(reject([turn({ filled: 4 })])).toMatchObject({ field: "filled" });
    expect(reject([turn({ shown: 3 })])).toMatchObject({ field: "shown" });
    expect(reject([turn({ requested: -1 })])).toMatchObject({ field: "requested" });
    expect(reject([{ ...turn(), shown: 0.5 }])).toMatchObject({ field: "shown" });
  });

  it("treats null as omitted, as the server does", () => {
    const out = validateAdTurns([{ ...turn(), started_at: null, requested: 1, filled: null, shown: null }], NOW);
    expect(out.turns[0]).toEqual({ account_id: "acct_123", turn_id: "conv_9f2:14", eligible: 3, requested: 1 });
    expect(reject([{ ...turn(), eligible: null }])).toMatchObject({ field: "eligible", message: expect.stringContaining("is required") });
    expect(reject([{ ...turn(), requested: null }])).toMatchObject({ field: "filled", message: expect.stringContaining("needs requested") });
    expect(reject([{ ...turn(), account_id: null }])).toMatchObject({ field: "account_id" });
    expect(reject([{ ...turn(), turn_id: null }])).toMatchObject({ field: "turn_id" });
  });

  it("reports the field the server reports first", () => {
    // Range before "needs": requested is out of range before shown lacks filled.
    expect(reject([turn({ eligible: 1, requested: 5, filled: undefined, shown: 1 })])).toMatchObject({ field: "requested" });
    expect(reject([turn({ requested: 2, filled: 3, shown: undefined })])).toMatchObject({ field: "filled" });
    // A wrong type anywhere in the turn comes before every other rule.
    expect(reject([{ ...turn({ account_id: "", eligible: 20 }), shown: "1" }])).toMatchObject({ field: "shown", message: expect.stringContaining("integer") });
    expect(reject([{ ...turn(), eligible: 1e21 }])).toMatchObject({ field: "eligible", message: expect.stringContaining("integer") });
    // The first wrong type in the turn's own key order.
    expect(reject([{ account_id: "a", turn_id: "t", shown: "x", eligible: "y" }])).toMatchObject({ field: "shown" });
    expect(reject([{ account_id: "a", turn_id: "t", eligible: "y", shown: "x" }])).toMatchObject({ field: "eligible" });
    // Keys match case-insensitively, as Go decodes them.
    expect(validateAdTurns([{ Account_ID: "a", TURN_ID: "t", Eligible: 2, requested: 1 }], NOW).turns[0]).toEqual({
      account_id: "a",
      turn_id: "t",
      eligible: 2,
      requested: 1,
    });
  });

  it("rejects filled without requested and shown without filled", () => {
    expect(reject([turn({ requested: undefined })])).toMatchObject({ field: "filled" });
    expect(reject([turn({ filled: undefined })])).toMatchObject({ field: "shown" });
    expect(() => validateAdTurns([turn({ filled: undefined, shown: undefined })], NOW)).not.toThrow();
  });
});
