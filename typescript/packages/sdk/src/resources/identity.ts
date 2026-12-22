// POST /v1/identity — low-volume, high-signal authentication events, and the
// place a registration gets linked to the account it became.

import type { Transport } from "../http.js";
import { assertAck } from "../http.js";
import { VectoralError } from "../errors.js";
import { guardEventData, guardRequest, withWarnings, wireRequest, type HintIndex } from "../cardguard.js";
import type { AccountContextBlock, ContextWriteResponse } from "./inference.js";

/**
 * `trial_started` and `payment_method_added` carry the trial and card fields in
 * `context`. Any other value is accepted and stored as sent, but only the
 * literal `signup` feeds signup detection.
 */
export type IdentityEventType =
  | "signup"
  | "login"
  | "dashboard"
  | "trial_started"
  | "payment_method_added";

export interface IdentityEvent {
  /** Created if not already present, so identity-only accounts still surface. */
  account_id: string;
  /** Defaults to `login` server-side. */
  event_type?: IdentityEventType;
  /** The user's real browser IP at that moment. */
  ip?: string;
  /** Your own keyed token instead of `ip`. */
  ip_hash?: string;
  asn?: number;
  ip_country?: string;
  user_agent?: string;
  /** Idempotency key. Also what makes an SDK-level retry safe. */
  event_id?: string;
  /**
   * The handle from `registrations.score()`. Send it once, on the `signup`
   * event, and the fraud labels you later report reach back to the registration
   * that produced the account. That is the feedback loop.
   *
   * It can arrive late — if you gate account creation on email verification,
   * store the id with your pending-signup record and send it whenever the
   * account is finally created. An unknown or already-linked id is ignored,
   * never rejected.
   */
  registration_id?: string;
  /**
   * Account context, stored and merged exactly like `accounts.setContext()`.
   * Send `trial_started` with `trial_started_at`, and `payment_method_added`
   * with `card_on_file`, `customer_scoped_payment_identifier` and the other
   * card fields. The call is dated when the server receives it; there is no
   * event timestamp, so a card's link time is when this call arrives.
   *
   * Never a card number: a value that looks like one is dropped before
   * sending, and named in the response `warnings`.
   */
  context?: AccountContextBlock;
}

/** What a `subsidy_granted` event says was given away. */
export interface Subsidy {
  /** What was granted. A subsidy is compared with others of its kind. */
  kind: "credit" | "free_tier" | "trial" | "referral" | "promo";
  /** Your name for the offer, such as `welcome_v1`. At most 256 bytes. */
  offer_id: string;
  /** Your id for this grant, unique per customer; it is what dedupes a resend. At most 256 bytes. */
  subsidy_id: string;
  /** RFC 3339. Absent means receipt time. */
  granted_at?: string;
  /** RFC 3339. Not before `granted_at`, at most ten years ahead. */
  expires_at?: string;
  /** What it is worth, 0 to 99,999,999. Leave it out for an offer with no amount. */
  value_usd?: number;
  /** The account that referred this one. At most 256 bytes. */
  referrer_account_id?: string;
}

/** The `promo` object of a `promo_credit_denied` event. Every field is optional. */
export interface PromoCreditDenial {
  /** The model the credit was refused for, as sent on `/v1/score` in `request.model_requested`. */
  model?: string;
  /** Your name for the promo offer. At most 256 bytes. */
  offer_id?: string;
}

/**
 * One event on the account event stream. Write it in camelCase; the SDK sends
 * snake_case. A single call and each element of a batch take the same shape.
 */
interface AccountEventFields {
  /** The account the event belongs to. Created if not already present. */
  accountId: string;
  /**
   * Any string. The server stores `data` as sent for an event type it does not
   * name, and ignores it for the existing types that do not read it (`signup`,
   * `login`, `dashboard`, and the others).
   */
  eventType: string;
  /**
   * Idempotency key. Required when `data` is set; a repeat is answered `duplicate`.
   */
  eventId?: string;
  /**
   * When the event happened. Absent means receipt time. Accepted from 7 days
   * ago to 5 minutes ahead, measured at receipt.
   */
  occurredAt?: Date | string;
  /** The user's real browser IP at that moment. */
  ip?: string;
  userAgent?: string;
  /** Account context, merged exactly like `identity.record()`'s `context`. */
  context?: AccountContextBlock;
  /**
   * What was given away, on a `subsidy_granted` event. The server requires it
   * for that type (`missing_subsidy` otherwise) and ignores it, with a warning,
   * on any other. Not `data`: a `subsidy_granted` event's `data` is dropped.
   */
  subsidy?: Subsidy;
  /**
   * What the refused promo credit was for, on a `promo_credit_denied` event
   * (optional there). Ignored, with a warning, on any other type.
   */
  promo?: PromoCreditDenial;
}

/** An account event. Its typed payload, `data`, comes with a required `eventId`. */
export type AccountEvent =
  | (AccountEventFields & { data?: undefined })
  | (AccountEventFields & { eventId: string; data: Record<string, unknown> });

/**
 * A warning on an accepted event: a field the SDK's card-number guard dropped
 * before sending, or one the server ignored or truncated.
 */
export interface AccountEventWarning {
  field: string;
  reason: string;
}

/** The answer to a single account event. */
export interface AccountEventResponse {
  ok: true;
  /** `true` when an event with the same `eventId` was already stored. */
  duplicate?: boolean;
  warnings?: AccountEventWarning[];
}

/** One entry of a batch answer. `index` is the event's position in the batch. */
export interface AccountEventResult {
  /** The event's position in the batch. Always present. */
  index: number;
  /** The event's `eventId`, when it sent one. */
  event_id?: string;
  status: "accepted" | "duplicate" | "rejected";
  /**
   * Set only on a `rejected` event: the refusal's code, such as
   * `possible_card_number`, `missing_account` or `store_error`. Nothing of a
   * rejected event is stored.
   */
  reason?: string;
  /** Set only with `reason: "possible_card_number"`: the path of the field, never its value. */
  field?: string;
  /** On an accepted or duplicate event, as in the single-event answer. */
  warnings?: AccountEventWarning[];
}

/**
 * The answer to a batch. Each event is judged on its own, and the answer is 200
 * whenever the body parsed, even if every event was rejected.
 */
export interface AccountEventsResponse {
  ok: true;
  results: AccountEventResult[];
}

/** The event as the server reads it. */
interface WireAccountEvent {
  account_id: string;
  event_type: string;
  event_id?: string | undefined;
  /** RFC 3339. A Date arrives here already serialised. */
  occurred_at?: string | undefined;
  data?: Record<string, unknown> | undefined;
  ip?: string | undefined;
  user_agent?: string | undefined;
  context?: AccountContextBlock | undefined;
  subsidy?: Record<string, unknown> | undefined;
  promo?: Record<string, unknown> | undefined;
}

interface PreparedAccountEvent {
  body: WireAccountEvent;
  guard: { warnings: AccountEventWarning[]; hintIndex?: HintIndex };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * One event as it will be sent, scrubbed. Reads the caller's object the way
 * JSON.stringify will, so a `toJSON` cannot swap back a value the guard
 * dropped. The card-number guard runs on `context` and on `data`, `subsidy` and
 * `promo` (strings, keys and numbers); a suspected field is dropped, and the event is still sent.
 * Anything the server would refuse for its shape is refused here, before a
 * request, so nothing reaches the wire unguarded.
 */
function prepareAccountEvent(event: AccountEvent): PreparedAccountEvent {
  const e = wireRequest(event);
  if (!isRecord(e)) throw new TypeError("vectoral: an account event must be an object");
  // A Date that is not a date serialises to null: refuse it rather than
  // silently date the event at receipt.
  if (e.occurredAt === null) throw new TypeError("vectoral: occurredAt is not a valid date");
  // The server answers `invalid_data` for null or an array; say so here rather
  // than sending the event without its payload.
  if (e.data !== undefined && !isRecord(e.data)) {
    throw new TypeError("vectoral: data must be a JSON object, not null or an array");
  }
  // `subsidy` must be an object; `promo` may be null, which the server reads as absent.
  if (e.subsidy !== undefined && !isRecord(e.subsidy)) {
    throw new TypeError("vectoral: subsidy must be a JSON object");
  }
  if (e.promo !== undefined && e.promo !== null && !isRecord(e.promo)) {
    throw new TypeError("vectoral: promo must be a JSON object");
  }
  const guarded = guardRequest("identity", {
    account_id: e.accountId,
    event_type: e.eventType,
    event_id: e.eventId,
    occurred_at: e.occurredAt === undefined ? undefined : String(e.occurredAt),
    ip: e.ip,
    user_agent: e.userAgent,
    context: e.context,
  } satisfies WireAccountEvent);
  const body: WireAccountEvent = guarded.body;
  const warnings = [...guarded.warnings];
  if (e.data !== undefined) {
    const d = guardEventData(e.data);
    body.data = d.data;
    warnings.push(...d.warnings);
  }
  for (const name of ["subsidy", "promo"] as const) {
    const value = e[name];
    if (value === undefined || value === null) continue;
    const g = guardEventData(value as Record<string, unknown>, name);
    body[name] = g.data;
    warnings.push(...g.warnings);
  }
  return { body, guard: guarded.hintIndex ? { warnings, hintIndex: guarded.hintIndex } : { warnings } };
}

const invalidBatch = (body: unknown, why: string): VectoralError =>
  new VectoralError(`vectoral: malformed batch answer (${why})`, {
    code: "invalid_response",
    status: 200,
    responseBody: JSON.stringify(body),
  });

const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === "string";

/**
 * A batch answer must carry exactly one well-formed result per event sent, at
 * its own index. Anything else is a gateway or version-skew artefact, and
 * resolving it would report delivery for events the server never judged.
 */
function assertBatchResults(body: AccountEventsResponse, expected: number): AccountEventsResponse {
  const results: unknown = (body as { results?: unknown }).results;
  if (!Array.isArray(results)) throw invalidBatch(body, "`results` is not an array");
  if (results.length !== expected) {
    throw invalidBatch(body, `expected ${expected} results, got ${results.length}`);
  }
  results.forEach((r: unknown, i) => {
    if (!isRecord(r)) throw invalidBatch(body, `result ${i} is not an object`);
    if (r.index !== i) throw invalidBatch(body, `result ${i} has index ${String(r.index)}`);
    if (r.status !== "accepted" && r.status !== "duplicate" && r.status !== "rejected") {
      throw invalidBatch(body, `result ${i} has an unknown status`);
    }
    if (!isOptionalString(r.event_id) || !isOptionalString(r.reason) || !isOptionalString(r.field)) {
      throw invalidBatch(body, `result ${i} has a malformed field`);
    }
    if (
      r.warnings !== undefined &&
      !(
        Array.isArray(r.warnings) &&
        r.warnings.every((w: unknown) => isRecord(w) && typeof w.field === "string" && typeof w.reason === "string")
      )
    ) {
      throw invalidBatch(body, `result ${i} has malformed warnings`);
    }
  });
  return body;
}

/** The most events one `sendAccountEvents` call carries. */
const MAX_ACCOUNT_EVENTS_PER_BATCH = 100;

export class Identity {
  constructor(private readonly transport: Transport) {}

  /**
   * Record one account event. Returns once the server has stored it, with any
   * warnings the card-number guard or the server attached.
   */
  async sendAccountEvent(event: AccountEvent): Promise<AccountEventResponse> {
    const p = prepareAccountEvent(event);
    const res = await this.transport
      .post<AccountEventResponse>("/v1/identity", p.body, {
        idempotent: p.body.event_id !== undefined,
      })
      .then(assertAck);
    return withWarnings(res, p.guard);
  }

  /**
   * Record 1 to 100 account events in one call. Each event is stored in its own
   * transaction, and a rejected one does not affect the others. Results come
   * back in the batch's order, with `index` set on each.
   *
   * Refuses 0 or more than 100 events without a request. A whole request the
   * server refuses (`ambiguous_batch`, `invalid_batch_size`, `decode`,
   * `account_events_disabled`) stores nothing and throws a `VectoralError`.
   */
  async sendAccountEvents(events: AccountEvent[]): Promise<AccountEventsResponse> {
    if (!Array.isArray(events) || events.length < 1 || events.length > MAX_ACCOUNT_EVENTS_PER_BATCH) {
      throw new RangeError(
        `vectoral: sendAccountEvents takes 1 to ${MAX_ACCOUNT_EVENTS_PER_BATCH} events, got ${Array.isArray(events) ? events.length : "a non-array"}`,
      );
    }
    // Every element is prepared before anything is sent, so one refused element
    // stops the whole batch and nothing unguarded goes out.
    const prepared = events.map((event) => prepareAccountEvent(event));
    const res = await this.transport
      .post<AccountEventsResponse>("/v1/identity", { events: prepared.map((p) => p.body) }, {
        idempotent: prepared.every(
          (p) => typeof p.body === "object" && p.body !== null && p.body.event_id !== undefined,
        ),
      })
      .then(assertAck)
      .then((body) => assertBatchResults(body, prepared.length));
    return {
      ...res,
      results: res.results.map((r) => {
        const p = prepared[r.index];
        // The SDK's local warnings say what it dropped before sending. A rejected
        // event is not stored and carries no warnings in the contract, so they are
        // not attached to its result; the caller's own events list has them.
        return p === undefined || r.status === "rejected" ? r : withWarnings(r, p.guard);
      }),
    };
  }

  /**
   * Record an authentication event.
   *
   * Use the same IP shape here as on `inference.score()`: the accounts-per-IP
   * query unions both sources, so mixing raw addresses on one and tokens on the
   * other splits your own sybil graph.
   */
  async record(event: IdentityEvent): Promise<ContextWriteResponse> {
    // The guard works on what JSON.stringify will send: an event's own
    // `toJSON` must not be able to swap the scrubbed context back in.
    const guarded = guardRequest("identity", event);
    const res = await this.transport
      .post<ContextWriteResponse>("/v1/identity", guarded.body, {
        idempotent: event.event_id !== undefined,
      })
      .then(assertAck);
    return withWarnings(res, guarded);
  }

  /**
   * Convenience for the common signup case: record the event and link the
   * registration in one call.
   */
  linkRegistration(
    accountId: string,
    registrationId: string,
    extra: Omit<IdentityEvent, "account_id" | "registration_id" | "event_type"> = {},
  ): Promise<ContextWriteResponse> {
    return this.record({
      ...extra,
      account_id: accountId,
      event_type: "signup",
      registration_id: registrationId,
    });
  }
}
