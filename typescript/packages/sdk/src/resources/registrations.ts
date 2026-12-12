// POST /v1/registrations/score — screen a signup BEFORE the account exists.

import type { Transport } from "../http.js";
import { VectoralError, notifyError } from "../errors.js";
import type { ActionReason } from "../policy.js";

/** Browser-environment tells, as collected by `@vectoral-labs/browser`. */
export interface RegistrationClientBlock {
  /** `navigator.webdriver`. Cheap, and a strong tell when true. */
  webdriver?: boolean;
  /** Your own [0,1] canvas/WebGL/capability-consistency score. */
  fingerprint_anomaly?: number;
  /** Milliseconds from page load to submit. */
  load_to_submit_ms?: number;
  /** IANA zone, compared against the observed origin. */
  timezone?: string;
}

/** Per-field fill behaviour. `pasted` is the highest-value bit. */
export interface RegistrationFormField {
  pasted?: boolean;
  keystrokes?: number;
  corrections?: number;
  focus_ms?: number;
}

export interface RegistrationFormBlock {
  load_to_submit_ms?: number;
  fields?: Record<string, RegistrationFormField>;
}

/**
 * Body of POST /v1/registrations/score.
 *
 * Every optional field you omit produces an **absent** signal, never a
 * favourable one: no `device_fingerprint` does not mean "no device reuse", and
 * no `form` does not mean "a human typed it".
 */
export interface RegistrationRequest {
  /** The submitted address. The only required field. */
  email: string;
  /**
   * Idempotency key. A repeat of the same `(customer, event_id)` returns the
   * original verdict with `duplicate: true` and writes nothing.
   *
   * Strongly recommended, and the SDK only retries transient failures when it
   * is present. Derive it from your own pending-signup record, not from a
   * transport message id.
   */
  event_id?: string;
  /** The user's browser IP at submit — the one your server observed. */
  ip?: string;
  /** Your own keyed token instead of `ip`. Disables per-subnet velocity. */
  ip_hash?: string;
  asn?: number;
  ip_country?: string;
  /** The country the user claimed, if your form collects one. */
  declared_country?: string;
  user_agent?: string;
  /**
   * Client-side device identifier. **The single highest-value optional field** —
   * one device across many registrations is the strongest farm signal there is.
   * `@vectoral-labs/browser`'s `deviceFingerprint()` produces one.
   */
  device_fingerprint?: string;
  /** A token from the browser sensor, if deployed. */
  sensor_token?: string;
  client?: RegistrationClientBlock;
  form?: RegistrationFormBlock;
  phone?: string;
  username?: string;
  referrer?: string;
  /**
   * Whole-call budget in ms for the server's external lookups. Defaults to 400
   * server-side and is clamped to [250, 6000] rather than rejected. The SDK
   * keeps its own HTTP timeout above whatever you set here.
   *
   * The 6s ceiling is a ceiling, not a recommendation — most integrations
   * should stay near the 400ms default. A tight deadline costs first-sightings
   * of a domain, not correctness.
   */
  deadline_ms?: number;
}

/**
 * What to do with the signup. An **open, ordered scale** — higher means more
 * friction. Compare (`tier >= Tier.StepUp`); never switch exhaustively, because
 * new tiers can be added without a new API version.
 */
export const RegistrationTier = {
  Allow: 0,
  Challenge: 1,
  StepUp: 2,
} as const;

/**
 * What to do with the signup, per your Action Policy. **An open set, and a
 * value you do not recognise means `"allow"`** — a newer policy than your code,
 * not an instruction to refuse. Enforce the actions you handle:
 *
 * ```ts
 * if (verdict.action === "block") return reject();
 * if (verdict.action === "step_up") return requireStepUp();
 * if (verdict.action === "review") return holdForReview();
 * if (verdict.action === "challenge") return showCaptcha();
 * // any other action you do not handle: allow
 * ```
 *
 * Never `if (verdict.action !== "allow") reject()`: that turns every new
 * action into an outage.
 *
 * `action` is absent unless the Action Policy is on for your org. **When it is
 * absent there is no action to read, and the tier is what you enforce on**
 * (`RegistrationTier.Challenge` is a captcha, `RegistrationTier.StepUp` a
 * step-up), so "unknown means allow" applies to an unrecognised action, never
 * to a missing one. The SDK's own fail-open default sets `"allow"`.
 */
export type RegistrationAction =
  | "allow"
  | "challenge"
  | "step_up"
  | "review"
  | "block"
  | (string & {});

/** Outcome of sanctions screening. An open set; see `RegistrationScreening`. */
export type ScreeningStatus =
  | "clear"
  | "hit"
  | "cleared"
  | "unavailable"
  | "not_screened"
  | (string & {});

/** One list match inside `RegistrationScreening.matches`. */
export interface ScreeningMatch {
  source: string;
  entry_uid: string;
  entry_type?: string;
  name?: string;
  matched_alias?: string;
  matched_on?: string[];
  score?: number;
  programs?: string[];
  /** True when a reviewer's clearance covers this match. */
  cleared?: boolean;
}

/**
 * Sanctions screening outcome. `{ status: "not_screened" }` unless you have
 * opted in.
 *
 * `"unavailable"` means the signup could not be screened. It never blocks and
 * never means `"clear"`: if screening is a compliance obligation, fall back to
 * your own check. The SDK's fail-open default reports `"unavailable"` for the
 * same reason.
 */
export interface RegistrationScreening {
  status: ScreeningStatus;
  screening_id?: string;
  list_versions?: { source: string; version: string; published_at?: string }[];
  matches?: ScreeningMatch[];
  embargo?: { status: string; country?: string; region?: string; basis?: string };
}

/**
 * A fact the server could not fully evidence because one of its own lookups
 * failed or timed out, e.g. `"email_reputation"`. An open set.
 */
export type DegradedFact = string;

export interface RegistrationVerdict {
  /**
   * Opaque handle to pass back on `identity.record()` when the account is
   * created. `null` only when the call failed open — there is nothing to link.
   */
  registration_id: string | null;
  /** See `RegistrationTier`. Compare, do not switch. */
  tier: number;
  /** The underlying risk score in [0,1], for your own tuning. */
  score: number;
  /** Up to three contributing facts, most significant first. Do not branch on these. */
  reasons: string[];
  /** True on an idempotent replay of a previous `event_id`. */
  duplicate?: boolean;
  /**
   * True during the warm-up window. Without the Action Policy this pins `tier`
   * to 0. With it, `tier`, `score` and `reasons` are the real values, and the
   * policy's own outcome is suppressed: `action` is `"allow"` and
   * `policy_action` holds what the policy would have done. A sanctions outcome
   * is the exception and stays live, so a signup can come back in shadow mode
   * with `action: "review"` or `"block"`.
   */
  shadow_mode?: boolean;
  /**
   * What to do with this signup. **Enforce on this**, not on `tier`: the Action
   * Policy is where thresholds, floors, domain rules and sanctions outcomes
   * are combined. See `RegistrationAction`; an unknown value means allow.
   * `undefined` when the Action Policy is off for your org.
   */
  action?: RegistrationAction;
  /** Why `action` was chosen. Log it; do not branch on it. */
  action_reason?: ActionReason;
  /**
   * Shadow mode only: what the policy would have done had shadow mode not
   * suppressed it. Same values as `action`. Usually `action` is `"allow"`
   * beside it; when a sanctions outcome is live, `action` is that outcome and
   * `policy_action` is the stronger one the rest of the policy reached. Use it
   * to see the effect of turning enforcement on before you do.
   */
  policy_action?: RegistrationAction;
  /**
   * Present when `action` or `policy_action` is `"step_up"`: what happens to a
   * signup that fails the step-up you run, `"review"` or `"block"`. This is not
   * an instruction to refuse now. The SDK has no method for reporting the
   * step-up result; do that with the step-up endpoint of the HTTP API.
   */
  step_up_fails?: "review" | "block" | (string & {});
  /** Sanctions screening outcome. */
  screening?: RegistrationScreening;
  /**
   * Facts whose evidence was incomplete because a lookup **Vectoral** owns
   * failed or ran out of time (the server's own `degraded` array, renamed here
   * because `degraded` is the SDK's fail-open boolean). Absent when everything
   * resolved, which is nearly always. Log it; a floored fact appearing here
   * means the floor could not have fired. Does not make the verdict
   * `degraded`.
   */
  degraded_reasons?: DegradedFact[];
  /**
   * True when this verdict is the SDK's fail-open default rather than a real
   * answer — the call errored and `failOpen` was on. This is the SDK's own
   * flag and is unrelated to the server's `degraded` array, which is
   * `degraded_reasons`. Log it: a flow silently
   * running at `tier: 0` because Vectoral is unreachable looks identical to one
   * where every signup is clean.
   */
  degraded: boolean;
  /** The underlying failure, when `degraded`. */
  error?: VectoralError;
}

/** Wire shape, before the SDK adds `degraded`. */
interface RegistrationResponseBody {
  registration_id: string;
  tier: number;
  score: number;
  reasons: string[] | null;
  duplicate?: boolean;
  shadow_mode?: boolean;
  action?: RegistrationAction;
  action_reason?: ActionReason;
  policy_action?: RegistrationAction;
  step_up_fails?: string;
  screening?: RegistrationScreening;
  /** The server's `degraded` array of fact names (not the SDK's boolean). */
  degraded?: DegradedFact[];
}

const DEADLINE_MIN_MS = 250;
// Matches the server's ceiling. If these drift apart the SDK aborts a request
// the server is still working on, which is the exact fail-open this file exists
// to prevent — previously 2000 against a server ceiling of 6000.
const DEADLINE_MAX_MS = 6000;
/** Headroom over the server-side deadline for TLS, queueing, and the response. */
const DEADLINE_OVERHEAD_MS = 300;

export interface RegistrationsOptions {
  failOpen: boolean;
  onError: ((err: VectoralError, context: string) => void) | undefined;
}

export class Registrations {
  constructor(
    private readonly transport: Transport,
    private readonly opts: RegistrationsOptions,
  ) {}

  /**
   * Score a registration at form submit.
   *
   * With `failOpen` (the default) this never throws: any network failure,
   * timeout, or HTTP error yields `tier: 0, action: "allow", degraded: true`. A screening check
   * that can take your signup page down is worse than no screening check.
   */
  async score(req: RegistrationRequest): Promise<RegistrationVerdict> {
    try {
      const body = await this.transport.post<RegistrationResponseBody>(
        "/v1/registrations/score",
        req,
        {
          idempotent: req.event_id !== undefined,
          ...(req.deadline_ms !== undefined
            ? { timeoutMs: httpTimeoutFor(req.deadline_ms) }
            : {}),
        },
      );
      // A 2xx body is not automatically a verdict: a proxy or a version-skewed
      // service can return well-formed JSON with no `tier` at all. Left
      // unchecked, `undefined >= RegistrationTier.StepUp` is false and the call
      // reads as a clean allow with `degraded` unset — the one failure the
      // reliability contract promises is always visible.
      if (typeof body?.tier !== "number" || typeof body?.score !== "number") {
        throw new VectoralError(
          "vectoral: response is not a registration verdict (missing numeric `tier`/`score`)",
          { code: "invalid_response", status: 200, responseBody: JSON.stringify(body) },
        );
      }
      return {
        registration_id: body.registration_id,
        tier: body.tier,
        score: body.score,
        reasons: body.reasons ?? [],
        ...(body.duplicate !== undefined ? { duplicate: body.duplicate } : {}),
        ...(body.shadow_mode !== undefined ? { shadow_mode: body.shadow_mode } : {}),
        ...(body.action !== undefined ? { action: body.action } : {}),
        ...(body.action_reason !== undefined ? { action_reason: body.action_reason } : {}),
        ...(body.policy_action !== undefined ? { policy_action: body.policy_action } : {}),
        ...(body.step_up_fails !== undefined ? { step_up_fails: body.step_up_fails } : {}),
        ...(body.screening !== undefined ? { screening: body.screening } : {}),
        // The server's `degraded` is a string array; ours is a boolean. Never
        // spread the body, or the array would land on the boolean's name.
        ...(Array.isArray(body.degraded) ? { degraded_reasons: body.degraded } : {}),
        degraded: false,
      };
    } catch (err) {
      if (!this.opts.failOpen || !(err instanceof VectoralError)) throw err;
      notifyError(this.opts.onError, err, "registrations.score");
      return {
        registration_id: null,
        tier: RegistrationTier.Allow,
        score: 0,
        reasons: [],
        // Unknown action means allow, so say so rather than leave a caller
        // that enforces on `action` reading `undefined`. Screening could not
        // run, and `unavailable` is the one status that never reads as clear.
        action: "allow",
        screening: { status: "unavailable" },
        degraded: true,
        error: err,
      };
    }
  }
}

/**
 * The HTTP timeout must sit ABOVE the server's own deadline, or we abort a
 * request the server was about to answer and turn a usable verdict into a
 * fail-open 0.
 */
export function httpTimeoutFor(deadlineMs: number): number {
  const clamped = Math.min(Math.max(deadlineMs, DEADLINE_MIN_MS), DEADLINE_MAX_MS);
  return clamped + DEADLINE_OVERHEAD_MS;
}
