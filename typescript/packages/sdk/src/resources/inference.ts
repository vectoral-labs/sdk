// POST /v1/score and POST /v1/events/post-call — the per-inference pair.

import type { Transport } from "../http.js";
import { VectoralError, notifyError } from "../errors.js";
import { assertAck } from "../http.js";
import type { ResolvedFingerprintConfig } from "../salt.js";
import { computeFingerprint, conversationKey } from "../fingerprint/index.js";
import { guardAccount, withWarnings, wireRequest } from "../cardguard.js";
import type {
  ActionReason,
  FlagLevel,
  FlagReason,
  FlagSource,
  ScoreAction,
  SensorDecision,
} from "./shared.js";

/** Risk banding returned alongside the numeric score. */
export type Tier = "low" | "medium" | "high";

/**
 * Reason codes that can appear in a score response, as a hint for autocomplete.
 *
 * **This list is not exhaustive and cannot be made exhaustive.** Reasons are
 * produced by the scoring algorithm running server-side, which ships
 * independently of this package — a new one can appear in a response without an
 * SDK release. The `(string & {})` member is what makes that safe: an unlisted
 * code type-checks. It is also why you must not write an exhaustive `switch`
 * over this type, and why `reasons` is for your logs and support conversations
 * rather than for branching. `tier` is the field to act on.
 *
 * The algorithm returns at most three, ordered by contribution. Operational
 * codes are added on top, so a response can carry more than three.
 *
 * Listed below by where the code comes from, because the three groups behave
 * differently — an operational code means the verdict was overridden and the
 * algorithm's opinion is not what you are looking at. Most are prepended, but
 * `reputation_discount` is appended, so scan the whole array rather than
 * checking `reasons[0]`. See
 * `docs/concepts/inference-scoring.md` for what each one means.
 */
export type ReasonCode =
  // Account behaviour — the scoring algorithm's own findings. These are the
  // ordinary case, and the group that grows.
  | "machine_paced"
  | "hidden_telemetry"
  | "birth_cohort"
  | "probing"
  | "resource_shape"
  | "value_extraction"
  | "resource_extraction"
  | "datacenter_origin"
  | "account_risk"
  | "synthetic_noop"
  // Operational — these do not come from the algorithm. They are prepended when
  // something overrode or replaced the verdict, so they lead the list when they
  // appear, and the codes after them may be from a score that was not acted on.
  | "account_blocked"
  | "spend_cap_exceeded:account"
  | "spend_cap_exceeded:org"
  | "scoring_unavailable"
  | "reputation_discount"
  // Browser signals — present only when a verified token from the browser
  // sensor (the CDN script that posts to `/v1/sensor/collect`, not
  // `@vectoral-labs/browser`) was fused into this score via
  // `request.sensor_token`. Absent entirely if you have not deployed the sensor.
  | "webdriver_present"
  | "automation_signature"
  | "headless_browser"
  | "no_accept_languages"
  | "missing_chrome_object"
  | "no_human_interaction"
  | "no_pointer_activity"
  | "cursor_teleport"
  | "thin_fingerprint"
  | (string & {});

/**
 * Account-context block. All fields optional but recommended.
 *
 * Both fields are sent verbatim in the request body — this block is context you
 * supply, not something derived from the prompt. Worth knowing if anything on
 * your egress path inspects outgoing bodies: a label you chose will appear in
 * them as plain text. See `docs/concepts/inference-scoring.md`.
 */
export interface AccountBlock {
  /** RFC 3339 timestamp of when the account first existed in your system. */
  first_seen?: string;
  /**
   * Customer-attested account facts. Every field is optional and an omitted
   * one means "not provided" — it is gated off rather than defaulted, so a
   * partial block is never read as a favourable answer.
   *
   * `plan_type`, `has_payment_method`, `email_verified`, `prior_chargeback`
   * and `billing_delinquent` feed the `account_risk` reason code.
   * `identity_verified` only earns a trust discount. `trust_label` is
   * deprecated and has no effect. Sent as given, like the rest of the block,
   * except that a value that looks like a card number is dropped first; see
   * `AccountContextBlock`.
   */
  context?: AccountContextBlock;
  /**
   * Free-form tier label, e.g. "free" | "pro" | "enterprise". Sent as given;
   * use a stable internal label rather than anything user-supplied.
   */
  subscription_tier?: string;
}

/** `plan_type` values the server reads; any other string is treated as unknown. */
export type PlanType = "paid" | "unpaid" | "trial" | (string & {});

/** `card_funding` values. Case-insensitive on the server; `unknown` is the same as omitting it. */
export type CardFunding = "credit" | "debit" | "prepaid" | "unknown" | (string & {});

/**
 * Processors whose card identifier the server validates. Any other provider
 * matching `^[a-z][a-z0-9_]{1,31}$` is accepted and compared only within that
 * exact provider string, with an `unknown_card_provider` warning.
 */
export type KnownCardProvider = "stripe" | "braintree" | "checkout" | "adyen" | "square";

/**
 * Your payment processor's card identifier (Stripe's card fingerprint,
 * Braintree's `unique_number_identifier`, Adyen's alias, ...). Meaningful only
 * within your own processor account. Send `value_sha256` (64 lowercase hex) to
 * keep the processor value on your side; if both are sent, `value` wins. Use
 * one form per provider, since mixing them splits your own card-reuse graph.
 *
 * **Never a card number.** A `value` made only of digits is refused, and the
 * SDK drops the whole identifier before sending.
 */
export type CustomerScopedPaymentIdentifier =
  | {
      provider: KnownCardProvider | (string & {});
      value: string;
      value_sha256?: string;
    }
  | {
      provider: KnownCardProvider | (string & {});
      value?: string;
      value_sha256: string;
    };

/** Suggested `customer_risk_hints[].type` values. Another code is stored as sent and scored as `other`. */
export type KnownHintType =
  | "modified_client"
  | "trial_abuse"
  | "card_testing"
  | "account_sharing"
  | "resale"
  | "other";

/** `none` withdraws one hint type. Anything else drops that hint (`invalid_level`). */
export type HintLevel = "low" | "medium" | "high" | "none";

/**
 * One of your current suspicions about an account. It is your suspicion, not a
 * label: it never lowers a score and does not train models (use `labels` for
 * that). It lasts 14 days from when it was last sent; sending it again renews it.
 */
export interface CustomerRiskHint {
  /** Your own code is trimmed, lowercased, at most 64 bytes of `[a-z0-9_.-]`. */
  type: KnownHintType | (string & {});
  level: HintLevel;
  /** RFC 3339; defaults to now. Not in the future, at most 30 days old. */
  observed_at?: string;
  /**
   * Shown to your reviewers, never sent to a model. At most 500 bytes of its
   * JSON-encoded form; a longer one is dropped and the hint kept
   * (`note_too_long`). Never put a card number here.
   */
  note?: string;
}

/**
 * Customer-attested account facts. Every field is optional, and an omitted one
 * means "not provided" — it is gated off rather than defaulted, so a partial
 * block is never read as a favourable answer or as "no". Omitted fields are
 * left out of the request body, never sent empty.
 *
 * Inline on `inference.score()` the older fields (`plan_type` to
 * `trust_label`) count for that call only; the trial, card and
 * `customer_risk_hints` fields are stored wherever you send them.
 * `accounts.setContext()` and `identity.record()` always store and merge.
 *
 * **Vectoral never accepts card numbers.** Before a request leaves your
 * process the SDK checks every string and number in this block, and drops
 * any that looks like one (13 to 19 digits starting 2 to 6 that pass the Luhn
 * check). The value is never sent or logged; the call goes ahead without it
 * and the response `warnings` name the field, with reason
 * `possible_card_number`.
 */
export interface AccountContextBlock {
  /** "paid" | "unpaid" | "trial". Omit when unknown. */
  plan_type?: PlanType;
  /** Verified payment method on file. Wins over `card_on_file` if both are sent and disagree. */
  has_payment_method?: boolean;
  email_verified?: boolean;
  /** KYC / identity verification. */
  identity_verified?: boolean;
  prior_chargeback?: boolean;
  billing_delinquent?: boolean;
  /**
   * Deprecated: no effect on the score. Accepted, stored and shown on the
   * Account page as a note. Omit when none.
   */
  trust_label?: string;
  /**
   * RFC 3339 start of the free trial. Not after now + 5 minutes and not before
   * 2000-01-01. Send `plan_type: "trial"` as well while the trial runs.
   */
  trial_started_at?: string;
  /** Trial credit left, in US dollars (0 to 1,000,000). Send it whenever it changes. */
  trial_credit_remaining?: number;
  /** The user has attached a payment method. Same meaning as `has_payment_method`. */
  card_on_file?: boolean;
  /** A prepaid card does not count as payment trust. */
  card_funding?: CardFunding;
  /** ISO 3166-1 alpha-2 country of the card's issuer (case-insensitive). */
  card_country?: string;
  customer_scoped_payment_identifier?: CustomerScopedPaymentIdentifier;
  /**
   * The card's EMVCo Payment Account Reference (29 letters and digits).
   * **Sending this opts your organization in to cross-customer card
   * comparison**, in both directions: your cards, as keyed hashes, are compared
   * with other participating Vectoral customers' cards. Don't send it if you
   * don't want that.
   */
  issuer_payment_account_reference?: string;
  /**
   * Your current suspicions about the account. At most 8 per request, and only
   * the first 32 entries are read. Omitting the field leaves stored hints
   * alone; `[]` withdraws every one.
   */
  customer_risk_hints?: CustomerRiskHint[];
}

/** Why a field was ignored. An open set: treat an unknown reason as "field ignored". */
export type ContextWarningReason =
  | "possible_card_number"
  | "unknown_card_provider"
  | "invalid_card_provider"
  | "invalid_payment_account_reference"
  | "card_hashing_unavailable"
  | "invalid_timestamp"
  | "out_of_range"
  | "unknown_value"
  | "not_iso_alpha2"
  | "invalid_level"
  | "observed_at_in_future"
  | "observed_at_too_old"
  | "note_too_long"
  | "invalid_note"
  | "too_many_hints"
  | (string & {});

/**
 * A field that was ignored, by this SDK's card-number guard or by the server.
 * `field` is a path such as `account.context.customer_risk_hints[1].note`
 * (relative to the body on `accounts.setContext()`, and rooted at `context` on
 * `identity.record()`). It never holds a value.
 */
export interface ContextWarning {
  field: string;
  reason: ContextWarningReason;
}

/**
 * Response of the calls that store account context: `identity.record()` and
 * `accounts.setContext()`.
 */
export interface ContextWriteResponse extends OkResponse {
  /**
   * Fields the SDK's card-number guard dropped before sending, then any the
   * server ignored. Absent when nothing was ignored.
   */
  warnings?: ContextWarning[];
}

/**
 * Ad facts known before the model call. Opt in by sending; leaving `ad` out
 * means "unknown", never "no ad".
 */
export interface AdBlock {
  /**
   * This request should carry an ad under your own rules, including your daily
   * cap. Send `false` past the cap, for headless runs and for ad-free plans;
   * leave it out when you don't know. The outcomes (`ad_requested`,
   * `ad_filled`, `ad_shown`) go on `inference.postCall()`. For products where
   * one turn spans many requests, send `ads.sendTurns()` instead.
   */
  eligible?: boolean;
}

/**
 * Per-session behavioral signals.
 *
 * Semantics matter: OMITTING this block entirely differs from sending it with
 * zero values. If absent, session-derived signals are skipped. If present (even
 * as `{}`), they participate — and `interaction_events_count: 0` is a
 * meaningful "scripted-shaped" signal.
 */
export interface SessionSignals {
  ms_since_last_request?: number;
  ms_since_page_load?: number;
  interaction_events_count?: number;
  is_first_request_in_session?: boolean;
  ms_since_signup?: number;
}

/**
 * Wire form of the prompt fingerprint. 64-bit values are strings (hex for
 * hashes, decimal for band keys) because JSON cannot carry 64-bit integers
 * safely through every runtime.
 */
export interface PromptFingerprintBlock {
  v: 1;
  salt_id: string;
  simhash: string;
  exact_hash: string;
  conversation_key?: string;
  minhash?: string;
  band_keys?: string[];
  simhash_global?: string;
}

/** Per-request context. */
export interface RequestBlock {
  /**
   * End-user IP. Drives datacenter / IP-rotation / sybil signals. Use the IP
   * your SERVER observed, not one reported by the browser.
   */
  ip?: string;
  ip_hash?: string;
  /**
   * Your own autonomous system number lookup. When `ip` is present the
   * server looks it up itself and its answer wins; yours fills in when that
   * finds nothing or you sent `ip_hash`. Stored for investigation, not scored.
   */
  asn?: number;
  /**
   * Your own ISO 3166-1 alpha-2 country lookup. Used when no server-side geo
   * lookup succeeded. Stored for investigation, not scored.
   */
  ip_country?: string;
  user_agent?: string;
  /** The model you're about to invoke, e.g. "claude-opus-5". */
  model_requested?: string;
  estimated_prompt_tokens?: number;
  /** Pass `null` or omit to skip session signals entirely. */
  session_signals?: SessionSignals | null;
  /** Ad facts known before the call. See `AdBlock`. */
  ad?: AdBlock;
  /**
   * The signed token from `/v1/sensor/collect`, forwarded by your backend.
   * The trusted, unforgeable way to join this call to the browser verdict —
   * it supersedes the plaintext `session_id` for fusion.
   *
   * Tokens are short-lived (~2 minutes). A token that fails verification or
   * has expired skips fusion ENTIRELY rather than falling back to
   * `session_id`, so a backend that caches one and forwards it later gets
   * less signal than sending none. Forward it on the next call or not at all.
   */
  sensor_token?: string;
  /**
   * Raw prompt text, read only when Deep Mode is enabled.
   *
   * IT IS SENT ON THE WIRE. Intended for self-hosted or in-VPC deployments
   * where the request never leaves your network — against the hosted API this
   * transmits the prompt to Vectoral. If what you want is prompt correlation
   * without sending text, that is `prompt_text_to_fingerprint` below, which is
   * hashed in-process and stripped from every request.
   */
  prompt_text?: string;
  /** Customer-precomputed embedding (alternative to `prompt_text`). */
  prompt_embedding?: number[];
  /**
   * LOCAL-ONLY input for prompt fingerprinting. When fingerprinting is
   * configured, the SDK hashes this in-process and attaches
   * `prompt_fingerprint`. **This field is always stripped before the request
   * leaves the process** — enabled or not — and is independent of
   * `prompt_text`/Deep Mode.
   */
  prompt_text_to_fingerprint?: string;
  /** Normally set by the SDK; pass it yourself only if you precompute. */
  prompt_fingerprint?: PromptFingerprintBlock;
}

/** Body of POST /v1/score. */
export interface ScoreRequest {
  /** Stable end-user identifier; the primary join key for scoring history. */
  account_id: string;
  /** Your own session token; stored for forensic correlation. */
  session_id?: string;
  account?: AccountBlock;
  request: RequestBlock;
  /**
   * Idempotency key. A repeat of the same `event_id` replays the stored
   * verdict and scores nothing, flagged as `duplicate` — useful when your own
   * caller may retry, since it stops one request being billed and recorded
   * twice.
   *
   * The replay is NOT byte-identical: `baseline_ready` and `signals_fused`
   * always come back `false`, `account` is left out, and `score` is rounded to
   * four places. `tier`, `reasons`, `action`, `action_reason` and
   * `policy_action` ARE restored. `blocked` is restored with the Action Policy
   * on and, on servers that have shipped the fix, without it too; on an older
   * server without the policy a replay of a blocked call says `blocked: false`
   * with `tier: "high"` and the block's code first in `reasons` — so on a
   * `duplicate: true` response, enforce on those as well. This is also why
   * `score()` does not retry internally even when you set this.
   */
  event_id?: string;
}

export interface ScoreResponse {
  /** Calibrated [0,1] score. 0 = clean, 1 = certain fraud. */
  score: number;
  /**
   * Banding of `score`: medium at >=0.30, high at >=0.60.
   *
   * Not a pure function of `score`. Traffic that trips the automation floor is
   * lifted from low to medium whatever it scored, so a 0.05 can come back
   * `medium` — that is the system working, not a bug.
   */
  tier: Tier;
  /**
   * Up to 3 from the scoring algorithm, plus any operational codes. Note that
   * `reputation_discount` is appended rather than prepended, so checking only
   * `reasons[0]` for an override will miss it.
   */
  reasons: ReasonCode[];
  deep_mode_active: boolean;
  /** True when we are actively scoring: the verdict is live, not masked. */
  baseline_ready: boolean;
  /** True during the customer's warm-up window. The score is still real. */
  shadow_mode: boolean;
  /**
   * True when a hard control overrode the verdict — a manual block from the
   * dashboard, OR a tripped account/org spend cap. Check `reasons` for which:
   * `account_blocked` vs `spend_cap_exceeded:*`. Do not treat this as proof of
   * fraud; the tier is forced to `high` and the score to `1.0` either way.
   *
   * The tier is forced, so a guard on `tier === "high"` ALONE already refuses
   * these. But the usual guard also requires `baseline_ready`, which is false
   * throughout your warm-up window — so a combined condition lets a blocked
   * account through. Check this field on its own, before the risk branch.
   *
   * Always sent by the server; optional here only because a fail-open
   * verdict does not carry it. On a `duplicate` replay, see
   * `ScoreRequest.event_id` for when it is restored.
   */
  blocked?: boolean;
  /**
   * The Action Policy's decision: `allow` or `block`. Present only when the
   * Action Policy is on for your organisation; when it is, act on this rather
   * than on `tier`. A manual block or spend cap always gives `block` with
   * `action_reason: "enforcement"`, even in shadow mode. **An open set:
   * treat a value you don't recognise as `allow`.**
   */
  action?: ScoreAction;
  /** Why `action` was chosen. Present with `action`. An open set. */
  action_reason?: ActionReason;
  /**
   * In shadow mode, what the policy would have done. `action` is then `allow`
   * and `action_reason` is `shadow`. Absent outside shadow mode.
   */
  policy_action?: ScoreAction;
  /**
   * The account's flag state. Present only when account flags are on for your
   * organisation and the account has been evaluated. It lags by one
   * background pass, so the call that trips a flag does not carry it and the
   * next one does. It is informational: a flag never blocks anything.
   */
  account?: AccountFlagState;
  /** True when a browser sensor event was folded into this score. */
  signals_fused?: boolean;
  /** The standalone bot score for the joined session, when fused. */
  browser_score?: number;
  /** The browser session's decision, when fused. An open set. */
  browser_decision?: SensorDecision;
  /** True when this replays a stored verdict for the request's `event_id`. */
  duplicate?: boolean;
  /** Diagnostic only; treat as an opaque string. */
  algorithm?: string;
  algorithm_version?: string;
  /** The Vectoral release that answered, e.g. `0.1.7`. */
  service_version?: string;
  /**
   * True when this is the SDK's fail-open default rather than a real verdict.
   * See `RegistrationVerdict.degraded`.
   */
  degraded?: boolean;
  /** The underlying failure, when `degraded`. */
  error?: VectoralError;
  /**
   * Fields scored without: dropped by this SDK's card-number guard, then any
   * the server ignored. Absent when nothing was ignored. A fail-open verdict
   * carries only the local ones.
   */
  warnings?: ContextWarning[];
}

/** `ScoreResponse.account`: where the account stands with account flags. */
export interface AccountFlagState {
  /** An open set. `normal` means nothing to see. */
  flag_level: FlagLevel;
  /** Why the account is at this level. Empty at `normal`. An open set. */
  flag_reasons: FlagReason[];
  /**
   * The open flag, `flg_` and a number — the id `flags.get()`, labels and
   * webhooks use. Absent when there is none.
   */
  flag_id?: string;
  /** RFC 3339 time the current level began. */
  flag_since?: string;
  /** What set the current level. An open set. */
  flag_set_by?: FlagSource;
}

/** Body of POST /v1/events/post-call. */
export interface PostCallEvent {
  /** Must match the `account_id` from the preceding score call. */
  account_id: string;
  session_id?: string;
  /** Recommended; omitting it loses model-mix features. */
  model?: string;
  /**
   * Send it when you measured it. Between this, `completion_tokens` and
   * `inference_cost_usd`, send at least one — see `inference_cost_usd` for
   * what omitting all three costs you.
   *
   * OMITTED AND ZERO ARE DIFFERENT. Omitted means "not measured"; `0` is real
   * evidence, and a zero completion count is one of the tells for synthetic
   * traffic. Do not write `completion_tokens: usage.output_tokens ?? 0` — for
   * a modality that produces no completion (embeddings, tts, stt, rerank)
   * that asserts a fraud signal. Omit the field instead.
   */
  prompt_tokens?: number;
  /** Send it when you measured it. See `prompt_tokens`. */
  completion_tokens?: number;
  latency_ms?: number;
  /**
   * If omitted, the server computes cost from its bundled rate table — but
   * only when a token count is present and non-zero.
   *
   * Unlike the token counts above, this is NOT absent-vs-zero: omit all three
   * and a cost of `0` is recorded, which reads as zero-value evidence, the
   * same fraud tell the token counts warn about. Send a token count or an
   * explicit cost.
   */
  inference_cost_usd?: number;
  /**
   * The four `ad_*` fields are per model request and optional. **An omitted
   * one means unknown, never `false`.** This request should have carried an
   * ad under your rules, your cap included.
   */
  ad_eligible?: boolean;
  /** The client asked for an ad for this request. */
  ad_requested?: boolean;
  /** The ad network returned one. `false` means no inventory. */
  ad_filled?: boolean;
  /** The client reported the ad as rendered. */
  ad_shown?: boolean;
  /** Idempotency key. Also what makes an SDK-level retry safe. */
  event_id?: string;
}

export interface OkResponse {
  ok: boolean;
  duplicate?: boolean;
}

export interface InferenceOptions {
  failOpen: boolean;
  fingerprint: ResolvedFingerprintConfig | null;
  onError: ((err: VectoralError, context: string) => void) | undefined;
  onWarning: ((message: string) => void) | undefined;
}

/** The verdict returned when a score call fails open. */
const FAIL_OPEN_SCORE: Omit<ScoreResponse, "error"> = {
  score: 0,
  tier: "low",
  reasons: [],
  deep_mode_active: false,
  baseline_ready: false,
  shadow_mode: false,
  degraded: true,
};

export class Inference {
  private warnedMissingFingerprintInput = false;

  constructor(
    private readonly transport: Transport,
    private readonly opts: InferenceOptions,
  ) {}

  /** Pre-call risk score. Call before invoking the LLM. */
  async score(req: ScoreRequest): Promise<ScoreResponse> {
    let local: ContextWarning[] = [];
    try {
      const prepared = this.prepareGuarded(req);
      local = prepared.warnings;
      const body = await this.transport.post<ScoreResponse>(
        "/v1/score",
        prepared.body,
        // DELIBERATELY false even when `event_id` is set, which is not the
        // pattern the other endpoints follow. The server's replay response is
        // rebuilt from the stored verdict and always reports `baseline_ready`
        // as `false` (and, on servers without the Action Policy that predate
        // the replay fix, `blocked` too). Retrying here would therefore turn a
        // timeout into a verdict that silently fails the usual enforcement
        // guard — worse than the fail-open zero it was meant to avoid.
        { idempotent: false },
      );
      // See the matching check in registrations.score(): syntactically valid
      // JSON is not proof of a verdict, and a silent pass-through would hand
      // the caller a score of `undefined` with `degraded` unset.
      //
      // Every field below is unconditional server-side, and callers branch on
      // all of them — the documented enforcement guard reads `baseline_ready`,
      // so a response missing it would read as "not enforcement-grade" and
      // permit the request while claiming to be healthy.
      //
      // `tier` is checked for being a non-empty string and NOT against a list
      // of known values. Bands are an open scale server-side; an allowlist
      // would fail-open every call the day a new one ships, which is the very
      // bug this check exists to prevent.
      //
      // Validated through an untrusted view: `body` is typed as ScoreResponse,
      // so TypeScript would reject a check for a shape that type cannot hold —
      // which is exactly the shape a misbehaving server can send.
      const raw = body as unknown as Record<string, unknown>;
      if (
        typeof raw?.score !== "number" ||
        typeof raw?.tier !== "string" ||
        raw.tier === "" ||
        typeof raw?.deep_mode_active !== "boolean" ||
        typeof raw?.baseline_ready !== "boolean" ||
        typeof raw?.shadow_mode !== "boolean" ||
        !(Array.isArray(raw?.reasons) || raw?.reasons === null)
      ) {
        throw new VectoralError(
          "vectoral: response is not a score verdict (missing or malformed required fields)",
          { code: "invalid_response", status: 200, responseBody: JSON.stringify(body) },
        );
      }
      // Go marshals a nil slice as `null`; that is the server's own shape for
      // "no reasons", so normalise rather than hand the caller a null array.
      const verdict = raw.reasons === null ? { ...body, reasons: [] } : body;
      return withWarnings(verdict, local);
    } catch (err) {
      if (!this.opts.failOpen || !(err instanceof VectoralError)) throw err;
      notifyError(this.opts.onError, err, "inference.score");
      return withWarnings({ ...FAIL_OPEN_SCORE, error: err }, local);
    }
  }

  /**
   * Post-call token/cost telemetry. Call after the LLM responds.
   *
   * This is the feedback that makes every later score meaningful — it is where
   * token velocity and cost signals come from. It never fails open: telemetry
   * you silently drop is telemetry you never notice missing.
   */
  postCall(event: PostCallEvent): Promise<OkResponse> {
    return this.transport
      .post<OkResponse>("/v1/events/post-call", event, {
        idempotent: event.event_id !== undefined,
      })
      .then(assertAck);
  }

  /**
   * Prepare a score request for the wire: run the card-number guard over
   * `account`, then fingerprint. The caller's object is never mutated.
   *
   * Also applied to every imported score event (`imports.send()`), so the
   * local-only text never leaves the process by that route either, an
   * imported fingerprint shares the live salt, and a card-shaped value is
   * dropped from an imported account. An import has no per-event response to
   * carry `warnings`, so each dropped field goes to `onWarning` instead.
   *
   * @internal
   */
  prepare(req: ScoreRequest): ScoreRequest {
    const { body, warnings } = this.prepareGuarded(req);
    for (const w of warnings) {
      this.opts.onWarning?.(
        `${w.field} was dropped before sending (${w.reason}); Vectoral never accepts card numbers`,
      );
    }
    return body;
  }

  /** `prepare()`, keeping the card guard's warnings for the caller to report. */
  private prepareGuarded(req: ScoreRequest): {
    body: ScoreRequest;
    warnings: ContextWarning[];
  } {
    // Work from the wire form of the whole request, so a `toJSON` on it cannot
    // replace the guarded body when it is serialised.
    const wired = wireRequest(req);
    const body = this.fingerprint(wired);
    if (wired.account === undefined) return { body, warnings: [] };
    // The guard works on the wire form, so a dropped account must not fall
    // back to the original.
    const guarded = guardAccount(wired.account);
    if (guarded.account !== undefined) body.account = guarded.account;
    else delete body.account;
    return { body, warnings: guarded.warnings };
  }

  /**
   * Consume `prompt_text_to_fingerprint` (always stripped from the wire,
   * enabled or not) and attach the computed block when fingerprinting is
   * active.
   */
  private fingerprint(req: ScoreRequest): ScoreRequest {
    const { prompt_text_to_fingerprint: text, ...rest } = req.request;
    const out: ScoreRequest = { ...req, request: rest };
    const cfg = this.opts.fingerprint;
    if (!cfg) {
      if (text !== undefined && text !== "" && !this.warnedMissingFingerprintInput) {
        this.warnedMissingFingerprintInput = true;
        this.opts.onWarning?.(
          "request.prompt_text_to_fingerprint was supplied but prompt " +
            "fingerprinting is not configured — the text was stripped and no " +
            "fingerprint was sent. Set `fingerprint: { enabled: true, salt, saltId }`",
        );
      }
      return out;
    }
    // A caller who precomputed their own block (a proxy, a batch importer)
    // asked for exactly that. Recomputing over it would silently discard work
    // the docs tell them to do.
    if (rest.prompt_fingerprint !== undefined) return out;
    if (text === undefined || text === "") {
      if (!this.warnedMissingFingerprintInput) {
        this.warnedMissingFingerprintInput = true;
        this.opts.onWarning?.(
          "prompt fingerprinting is configured but this score request has no " +
            "request.prompt_text_to_fingerprint — no fingerprint sent",
        );
      }
      return out;
    }
    const fp = computeFingerprint(text, cfg.salt, {
      minHash: true,
      global: cfg.shareGlobal,
    });
    // Under the 8-token floor there is not enough text for a stable
    // fingerprint; send nothing rather than something noisy.
    if (fp.tooShort) return out;
    const block: PromptFingerprintBlock = {
      v: 1,
      salt_id: cfg.saltId,
      simhash: fp.simhash!,
      exact_hash: fp.exactHash!,
      conversation_key: req.session_id ?? conversationKey(text, cfg.salt),
      minhash: fp.minhashB64!,
      band_keys: fp.bandKeys!,
    };
    if (cfg.shareGlobal) block.simhash_global = fp.simhashGlobal!;
    out.request = { ...rest, prompt_fingerprint: block };
    return out;
  }
}
