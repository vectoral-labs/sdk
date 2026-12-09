// POST /v1/identity — low-volume, high-signal authentication events, and the
// place a registration gets linked to the account it became.

import type { Transport } from "../http.js";
import { assertAck } from "../http.js";
import { guardContext, withWarnings, wireRequest } from "../cardguard.js";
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

export class Identity {
  constructor(private readonly transport: Transport) {}

  /**
   * Record an authentication event.
   *
   * Use the same IP shape here as on `inference.score()`: the accounts-per-IP
   * query unions both sources, so mixing raw addresses on one and tokens on the
   * other splits your own sybil graph.
   */
  async record(event: IdentityEvent): Promise<ContextWriteResponse> {
    // Guard what JSON.stringify will send: an event's own `toJSON` must not be
    // able to swap the scrubbed context back in when the body is serialised.
    const wired = wireRequest(event);
    let body = wired;
    let local: ReturnType<typeof guardContext>["warnings"] = [];
    if (wired.context !== undefined) {
      const g = guardContext(wired.context, "context");
      const { context: _unguarded, ...rest } = wired;
      body = g.context === undefined ? rest : { ...rest, context: g.context as AccountContextBlock };
      local = g.warnings;
    }
    const res = await this.transport
      .post<ContextWriteResponse>("/v1/identity", body, {
        idempotent: event.event_id !== undefined,
      })
      .then(assertAck);
    return withWarnings(res, local);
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
