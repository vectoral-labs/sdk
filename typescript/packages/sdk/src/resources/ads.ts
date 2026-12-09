// POST /v1/events/ad-turns — per-turn ad counts, for products where one turn
// spans many model requests and more than one ad can be asked for in it.
//
// The server stays the authority. This rejects a bad batch before it leaves
// the process, with the same rules and the same all-or-nothing outcome, and
// never echoes a rejected value.

import type { Transport } from "../http.js";
import { assertAck } from "../http.js";
import { VectoralError } from "../errors.js";
import { wireRequest, looksLikeCardNumber } from "../cardguard.js";

/** One turn's ad opportunities, counted under your own rules. */
export interface AdTurn {
  /** The same account id as `/v1/score`. At most 256 bytes. */
  account_id: string;
  /**
   * Opaque, unique per account: 1 to 128 bytes of visible ASCII (0x21 to
   * 0x7E). Never a card number. Sending a turn again with the same id replaces
   * its counts, the last one received winning.
   */
  turn_id: string;
  /**
   * When the turn started (RFC 3339). Fixes the turn's UTC day on first
   * receipt; no later than now + 5 minutes and no earlier than now - 7 days.
   * Omitted: the day the server first receives the turn.
   */
  started_at?: string;
  /**
   * Ad opportunities the turn had under your own rules, 0 to 10. Send 0 for a
   * headless, ad-free or capped turn.
   */
  eligible: number;
  /** Opportunities you asked the ad network for, 0 to `eligible`. Omitted: unknown. */
  requested?: number;
  /** Requests the network filled, 0 to `requested`. Needs `requested`. Omitted: unknown. */
  filled?: number;
  /** Fills that rendered, 0 to `filled`. Needs `filled`. Omitted: unknown. */
  shown?: number;
}

/** Response from POST /v1/events/ad-turns, a `202`. */
export interface AdTurnsResponse {
  /** Always `true` on a `202`, like the other event endpoints. */
  ok: boolean;
  /** Turns queued: the whole batch. Queued, not yet folded into the account's counts. */
  accepted: number;
}

/** Most turns in one request. */
export const MAX_AD_TURNS_PER_BATCH = 500;

/** Most ad opportunities one turn can have. */
export const MAX_AD_TURN_ELIGIBLE = 10;

const MAX_ACCOUNT_ID_BYTES = 256;
const MAX_TURN_ID_BYTES = 128;
const STARTED_AT_FUTURE_MS = 5 * 60 * 1000;
const STARTED_AT_PAST_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Thrown by `ads.sendTurns()` for a batch the server would reject, before any
 * request is made. Names the first bad turn and field and says why, in words
 * of ours; it never carries the rejected value.
 */
export class AdTurnValidationError extends Error {
  /** Index into `turns` of the first invalid item, or -1 for the batch itself. */
  readonly index: number;
  /** The invalid field: `turns`, or a member of the turn. */
  readonly field: string;
  /** `possible_card_number` for a card-shaped `turn_id`, else `invalid`. */
  readonly reason: "invalid" | "possible_card_number";

  constructor(index: number, field: string, detail: string, reason: "invalid" | "possible_card_number" = "invalid") {
    super(index < 0 ? `ad turns: ${field}: ${detail}` : `ad turns[${index}].${field}: ${detail}`);
    this.name = "AdTurnValidationError";
    this.index = index;
    this.field = field;
    this.reason = reason;
  }
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Epoch milliseconds of an RFC 3339 timestamp, or undefined when it isn't one. */
function parseRFC3339(s: string): number | undefined {
  // Go's time.Parse(RFC3339) takes only an upper-case T and Z, so this does too.
  const t = s;
  if (!RFC3339.test(t)) return undefined;
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return undefined;
  // Date.parse rolls an impossible day over (Feb 30 -> Mar 2); the server doesn't.
  const [y, mo, d] = [Number(t.slice(0, 4)), Number(t.slice(5, 7)), Number(t.slice(8, 10))];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return undefined;
  if (Number(t.slice(11, 13)) > 23 || Number(t.slice(14, 16)) > 59 || Number(t.slice(17, 19)) > 59) return undefined;
  return ms;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

/** The turn's members, in the server's field order. */
const TURN_FIELDS = ["account_id", "turn_id", "started_at", "eligible", "requested", "filled", "shown"] as const;
type TurnField = (typeof TURN_FIELDS)[number];
const COUNT_FIELDS: ReadonlySet<TurnField> = new Set(["eligible", "requested", "filled", "shown"]);

/** A JSON number Go decodes into an `int`: an integer that fits in 64 bits. */
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= -(2 ** 63) && v < 2 ** 63;

/**
 * Decodes one turn as Go's encoding/json decodes it into the server's struct:
 * keys match case-insensitively, `null` leaves a member absent, unknown keys
 * are ignored, and a member of the wrong type is reported, the first in the
 * object's own order, before any other rule is checked.
 */
function decodeTurn(i: number, raw: unknown): Partial<Record<TurnField, unknown>> {
  // `null` decodes into the struct as no members at all.
  if (raw === null) return {};
  if (!isRecord(raw)) throw new AdTurnValidationError(i, "turn", "must be an object");
  const item: Partial<Record<TurnField, unknown>> = {};
  let wrong: TurnField | undefined;
  for (const [key, v] of Object.entries(raw)) {
    // Go folds U+017F (long s) to "s" when matching keys; toLowerCase doesn't.
    const name = TURN_FIELDS.find((f) => f === key.replace(/\u017f/g, "s").toLowerCase());
    // An undefined member is one JSON leaves out.
    if (name === undefined || v === undefined) continue;
    if (v === null) {
      // A string member keeps what it had; a pointer member becomes absent.
      if (name !== "account_id" && name !== "turn_id") delete item[name];
      continue;
    }
    if (COUNT_FIELDS.has(name) ? !isInt(v) : typeof v !== "string") {
      wrong ??= name;
      continue;
    }
    item[name] = v;
  }
  if (wrong !== undefined) {
    throw new AdTurnValidationError(i, wrong, COUNT_FIELDS.has(wrong) ? "must be an integer" : "must be a string");
  }
  return item;
}

/** A count field: in [0, max]. */
function checkRange(i: number, field: string, v: number, max: number, maxName: string): number {
  if (v < 0 || v > max) {
    throw new AdTurnValidationError(i, field, `must be between 0 and ${maxName}`);
  }
  return v;
}

/**
 * Validates a batch the way the server does and returns the body to send:
 * known members only, in the documented order. Throws `AdTurnValidationError`
 * for the first bad item and, within it, the field the server would name: a
 * member of the wrong type first, then `account_id`, then the rest in field
 * order. `null` counts as omitted, as on the server. `now` is injectable for
 * tests.
 */
export function validateAdTurns(turns: unknown, now: number = Date.now()): { turns: AdTurn[] } {
  if (!Array.isArray(turns)) {
    throw new AdTurnValidationError(-1, "turns", "must be an array");
  }
  if (turns.length < 1 || turns.length > MAX_AD_TURNS_PER_BATCH) {
    throw new AdTurnValidationError(-1, "turns", `must hold 1 to ${MAX_AD_TURNS_PER_BATCH} items`);
  }
  const out: AdTurn[] = [];
  turns.forEach((raw, i) => {
    const t = decodeTurn(i, raw);

    const accountId = (t.account_id as string | undefined) ?? "";
    if (accountId === "") throw new AdTurnValidationError(i, "account_id", "is required");
    if (utf8Bytes(accountId) > MAX_ACCOUNT_ID_BYTES) {
      throw new AdTurnValidationError(i, "account_id", `is over ${MAX_ACCOUNT_ID_BYTES} bytes`);
    }

    const turnId = (t.turn_id as string | undefined) ?? "";
    if (turnId === "") throw new AdTurnValidationError(i, "turn_id", "is required");
    if (utf8Bytes(turnId) > MAX_TURN_ID_BYTES || !/^[\x21-\x7e]+$/.test(turnId)) {
      throw new AdTurnValidationError(i, "turn_id", `must be 1 to ${MAX_TURN_ID_BYTES} bytes of visible ASCII`);
    }
    if (looksLikeCardNumber(turnId)) {
      throw new AdTurnValidationError(i, "turn_id", "looks like a card number; Vectoral never accepts them", "possible_card_number");
    }

    const rebuilt: AdTurn = { account_id: accountId, turn_id: turnId } as AdTurn;

    const startedAt = t.started_at as string | undefined;
    if (startedAt !== undefined) {
      const ms = parseRFC3339(startedAt);
      if (ms === undefined) {
        throw new AdTurnValidationError(i, "started_at", "must be an RFC 3339 timestamp");
      }
      if (ms > now + STARTED_AT_FUTURE_MS) {
        throw new AdTurnValidationError(i, "started_at", "is more than 5 minutes in the future");
      }
      if (ms < now - STARTED_AT_PAST_MS) {
        throw new AdTurnValidationError(i, "started_at", "is more than 7 days in the past");
      }
      rebuilt.started_at = startedAt;
    }

    const eligible = t.eligible as number | undefined;
    if (eligible === undefined) throw new AdTurnValidationError(i, "eligible", "is required");
    rebuilt.eligible = checkRange(i, "eligible", eligible, MAX_AD_TURN_ELIGIBLE, String(MAX_AD_TURN_ELIGIBLE));

    const requested = t.requested as number | undefined;
    const filled = t.filled as number | undefined;
    const shown = t.shown as number | undefined;
    if (requested !== undefined) {
      rebuilt.requested = checkRange(i, "requested", requested, eligible, "eligible");
    }
    if (filled !== undefined) {
      if (requested === undefined) throw new AdTurnValidationError(i, "filled", "needs requested");
      rebuilt.filled = checkRange(i, "filled", filled, requested, "requested");
    }
    if (shown !== undefined) {
      if (filled === undefined) throw new AdTurnValidationError(i, "shown", "needs filled");
      rebuilt.shown = checkRange(i, "shown", shown, filled, "filled");
    }
    out.push(rebuilt);
  });
  return { turns: out };
}

export interface SendTurnsOptions {
  /**
   * Retry a `503 queue_full` (and other transient failures), up to the
   * client's `retries`, after waiting out the server's `Retry-After`. Off by
   * default, because the last turn received wins: a retry that sleeps while
   * you send a newer count for the same turn would overwrite it with the old
   * one. Turn it on when nothing else updates a turn while a call is in
   * flight; otherwise catch the error and resend with fresh counts, using
   * `retryAfterMs`.
   */
  retryOnBusy?: boolean;
}

export interface AdsOptions {
  /** Clock for the `started_at` window. Tests only. */
  now?: () => number;
}

export class Ads {
  constructor(
    private readonly transport: Transport,
    private readonly opts: AdsOptions = {},
  ) {}

  /**
   * Send ad counts for up to 500 turns in one call. The unit is the ad
   * opportunity, under your own rules (your daily cap included), not the turn
   * and not the request. Use this instead of `request.ad.eligible` and the
   * four `ad_*` fields on `inference.postCall()` when one turn can ask for
   * more than one ad; both feed the same ad-shortfall signal. You opt in by
   * sending: an account that never sends a turn is scored exactly as before.
   *
   * **An omitted count means unknown, never zero.** Send `requested` as soon
   * as you know it, and `filled` and `shown` when they settle: a turn whose
   * `shown` is not yet known is sent without it, then sent again once it is.
   *
   * `(account_id, turn_id)` is the key and the last turn received wins, so
   * resending a whole batch is always safe against double-counting. A
   * `503 queue_full` means the server queued none of it; the `VectoralError`
   * carries `retryAfterMs`. By default you handle it. Pass
   * `{ retryOnBusy: true }` to have the SDK retry (up to `retries`) after the
   * `Retry-After`, if nothing else updates these turns meanwhile: a retry
   * would overwrite a newer count sent for the same turn while it waited.
   *
   * Validation is all-or-nothing, on both sides. An invalid batch makes no
   * request and throws `AdTurnValidationError` naming the first bad turn and
   * field; the server's own `400` carries the same `index` and `field` in its
   * body (`error.responseBody`). A `turn_id` that looks like a card number is
   * refused either way. Never fails open: a turn you silently drop is ad data
   * you never notice missing.
   *
   * @throws AdTurnValidationError before any request, for a batch the server would refuse
   * @throws VectoralError for a non-2xx response or a transport failure
   */
  async sendTurns(turns: AdTurn[], options: SendTurnsOptions = {}): Promise<AdTurnsResponse> {
    const body = validateAdTurns(wireRequest(turns), (this.opts.now ?? Date.now)());
    return this.transport
      .post<AdTurnsResponse>("/v1/events/ad-turns", body, {
        // The server keeps the last count received for a turn, so a resend
        // can't double-count. It can still be stale, though: a retry that
        // waits out a Retry-After may land after a newer count, and the last
        // one received wins. So it is the caller's call.
        idempotent: options.retryOnBusy === true,
      })
      .then(assertAck)
      .then((ack) => {
        // `accepted` is the whole batch, by contract. A missing or mistyped
        // count is a gateway or version-skew answer, not a delivery.
        if (ack.accepted !== body.turns.length) {
          throw new VectoralError(
            "vectoral: ad turns not acknowledged (expected `accepted` to equal the batch length)",
            { code: "invalid_response", status: 200, responseBody: JSON.stringify(ack) },
          );
        }
        return ack;
      });
  }
}
