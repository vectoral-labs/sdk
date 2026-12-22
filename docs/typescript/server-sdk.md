# `@vectoral-labs/sdk` reference

Server-side only. It holds a secret API key, and the client IP it sends is only
meaningful when your own server observed it.

```ts
import { Vectoral, RegistrationTier, VectoralError } from "@vectoral-labs/sdk";
const vectoral = new Vectoral({ apiKey: process.env.VECTORAL_API_KEY });
```

## `new Vectoral(options)`

| Option | Default | Notes |
| --- | --- | --- |
| `apiKey` | `VECTORAL_API_KEY` | Sent as `Authorization: Bearer` |
| `customerId` | — | `X-Customer-ID` header auth, for self-host. Mutually exclusive with `apiKey` |
| `baseUrl` | `VECTORAL_BASE_URL`, then the hosted `https://api.vectoral.cloud` | Trailing slashes stripped. Set it to your deployment's endpoint when that is not the hosted default |
| `timeoutMs` | `5000` | Per request |
| `retries` | `2` | **Writes: only applied to calls carrying an `event_id`.** Reads are always retried; `inference.score()` never is; `ads.sendTurns()` only with `retryOnBusy` |
| `failOpen` | `true` | Scoring calls degrade instead of throwing |
| `fetch` | global `fetch` | Any `(url, init) => Promise<Response>` |
| `headers` | `{}` | Merged into every request |
| `fingerprint` | unsalted block | `{ salt, saltId }` for the salted block, `{ enabled: false }` to stop the client computing one; `saltId` must not start with `vectoral:`; see [salts](../concepts/salts.md) |
| `onError` | none | `(err, context)` for every fail-open failure. Wire this up |
| `onWarning` | `console.warn` | Non-fatal configuration problems |

Throws `VectoralConfigError` for a missing credential, both credentials, no
`fetch`, or `fingerprint.shareGlobal` together with `enabled: false`. Everything
else about fingerprint configuration warns and disables rather than throwing.

`vectoral.fingerprintingActive` reports whether prompt fingerprinting is on. It
is true by default (unsalted counts) and false after `enabled: false` or a
rejected salt configuration. In that state the client computes no fingerprint,
but a `request.prompt_fingerprint` you pass in yourself (from
`promptFingerprintBlock`, for example) is still sent as is, with any `salt_id`
it carries. The client does not check or replace a block you built.

## `vectoral.registrations`

### `.score(request) → Promise<RegistrationVerdict>`

Screen a signup before creating the account.

```ts
const verdict = await vectoral.registrations.score({
  email: "john.smith@acmecorp.co.uk",
  event_id: pendingSignup.id,      // idempotency; also enables retries
  ip: req.ip,                      // the IP YOUR server observed
  user_agent: req.headers["user-agent"],
  device_fingerprint: signals.device_fingerprint,
  client: signals.client,
  form: signals.form,
  deadline_ms: 600,
});

if (verdict.tier >= RegistrationTier.StepUp) return requireStepUp();
if (verdict.tier >= RegistrationTier.Challenge) return showCaptcha();
```

With the Action Policy on, branch on `action` instead:

```ts
switch (verdict.action) {
  case "block":     return refuse();
  case "review":    return holdForReview(verdict.registration_id);
  case "step_up":   return requireStepUp(verdict.registration_id); // then reportStepUp()
  case "challenge": return showCaptcha();
  default:          return allow();   // "allow", absent, or a value this SDK doesn't know
}
```

**Request**: `email` is the only required field. Also accepts `ip_hash`, `asn`,
`ip_country`, `declared_country`, `sensor_token`, `phone`, `username`,
`referrer`, and `identity` (name, date of birth, nationality, address) for
sanctions screening. See [registration screening](../concepts/registration-screening.md)
for what each is worth.

**Verdict**

| Field | Notes |
| --- | --- |
| `registration_id` | Pass to `identity.linkRegistration()`. `null` when `degraded` |
| `tier` | Open ordered scale. **Compare, never switch** |
| `score` | `[0,1]`. For logging, and for policy layered *on top of* `tier` — **`tier` is not determined by score alone and cannot be recomputed from it** ([why](../concepts/registration-screening.md#score-is-not-the-tier-and-you-cannot-recompute-one-from-the-other)) |
| `reasons` | Up to three, most significant first. Never `null` — `[]` instead |
| `duplicate` | True on an idempotent replay |
| `shadow_mode` | True in shadow mode. Without the Action Policy `tier` is then pinned to `0`; with it the real tier comes back and `action` is `allow` |
| `action` | Action Policy only. `allow`, `challenge`, `step_up`, `review` or `block`. Open set: treat unknown as `allow` |
| `action_reason` | Why. Open set (`score_threshold`, `shadow`, `policy_floor`, `domain_rule`, `sanctions_match`, …) |
| `policy_action` | In shadow mode, what the policy would have done |
| `step_up_fails` | Next to a `step_up`: your "When step-up fails" setting, `review` or `block` |
| `screening` | Sanctions screening. `{ status: "not_screened" }` unless you opted in. Absent when `degraded` |
| `degraded_facts` | The API's `degraded` list: facts whose lookups Vectoral owns failed. Renamed because `degraded` below already has a meaning |
| `degraded` | **True when this is the SDK's fail-open default, not a real answer** |
| `error` | The underlying `VectoralError`, when `degraded` |

Every other field the API sends is passed through as well.

`RegistrationTier` exports `Allow: 0`, `Challenge: 1`, `StepUp: 2` as named
constants for comparison. It is not an exhaustive enum.

### After scoring

None of these fail open. They throw `VectoralError` like any other call.

| Method | Endpoint | Notes |
| --- | --- | --- |
| `.get(id)` | `GET /v1/registrations/{id}` | The stored verdict, for a decision made later. `action` is as stored now (a failed step-up moves it); `step_up_result` and `review_decision` say what happened. Retried |
| `.reportStepUp(id, { passed })` | `POST …/step-up` | Returns the action now stored. `409` if the signup wasn't told `step_up` or a result is already in. Not retried |
| `.label(id, { label, notes? })` | `POST …/label` | Labels a signup, including one that never became an account. Not retried |
| `.getScreening(id)` | `GET …/screening` | The screening audit record. `input` is personal data. `404` when screening is off or never ran |
| `.createClearance(id, { entry_uid, note })` | `POST …/screening/clearances` | Clears a sanctions match as a false positive. Not retried |
| `.revokeClearance(id, entryUid)` | `DELETE …/screening/clearances/{entry_uid}` | `revoked: false` when there was nothing to revoke |

```ts
const result = await vectoral.registrations.reportStepUp(registrationId, { passed: false });
result.action; // "review" or "block", from your policy
```

## `vectoral.inference`

### `.score(request) → Promise<ScoreResponse>`

```ts
const verdict = await vectoral.inference.score({
  account_id: "user_abc123",
  session_id: sessionId,
  account: { first_seen: "2026-01-04T10:00:00Z", subscription_tier: "free" },
  request: {
    ip: req.ip,
    model_requested: "claude-opus-5",
    estimated_prompt_tokens: 1200,
    session_signals: { ms_since_last_request: 4200, interaction_events_count: 7 },
    prompt_text_to_fingerprint: userPrompt,   // local only; never sent
  },
});
```

Returns `score`, `tier` (`"low" | "medium" | "high"`; use it for reporting, and
`action` and `blocked` to decide whether to deny), `reasons`,
`baseline_ready`, `shadow_mode`, `deep_mode_active`, `blocked`, and on a fail-open failure
`degraded: true`.

With the Action Policy on, it also returns `action` (`allow` or `block`; treat
an unknown value as `allow`), `action_reason` and, in shadow mode,
`policy_action`. With account flags on, `account` carries the flag state:
`flag_level`, `flag_reasons`, `flag_id`, `flag_since` and `flag_set_by`. It
lags the call that raised the flag by a few seconds, and a flag never blocks
anything by itself.

`request` also takes `asn` and `ip_country`, your own lookups, stored for
investigation, and `ad: { eligible }`: whether this request should carry an ad
under your own rules, your daily cap included. Send `false` past the cap, for
headless runs and ad-free plans, and leave `ad` out when you don't know.

#### Account context

`account.context` is what you know about the account that Vectoral can't see.
Every field is optional, and **a field you don't send means "unknown", never
"no"**: omitted fields are left out of the request body, not sent empty. You opt
in to each by sending it.

```ts
await vectoral.inference.score({
  account_id: "user_abc123",
  account: {
    context: {
      plan_type: "trial",
      trial_started_at: "2026-12-01T09:00:00Z",
      trial_credit_remaining: 3.2,        // US dollars, 0 to 1,000,000
      card_on_file: true,
      card_funding: "prepaid",            // credit | debit | prepaid | unknown
      card_country: "US",                 // the card issuer's country, ISO 3166-1 alpha-2
      customer_scoped_payment_identifier: { provider: "stripe", value: cardFingerprint },
      customer_risk_hints: [
        { type: "trial_abuse", level: "medium", note: "third trial on this card" },
      ],
    },
  },
  request: { ip: req.ip },
});
```

| Field | Notes |
| --- | --- |
| `trial_started_at` | RFC 3339. Not after now + 5 minutes, not before 2000-01-01. Send `plan_type: "trial"` too while the trial runs |
| `trial_credit_remaining` | US dollars, 0 to 1,000,000 |
| `card_on_file` | Same meaning as `has_payment_method`; when both are sent and disagree, `has_payment_method` wins |
| `card_funding` | `credit`, `debit`, `prepaid` or `unknown` (the same as omitting it). A prepaid card doesn't count as payment trust |
| `card_country` | ISO 3166-1 alpha-2 of the card's issuer |
| `customer_scoped_payment_identifier` | `{ provider, value }` or `{ provider, value_sha256 }`: your processor's card fingerprint (`stripe`, `braintree`, `checkout`, `adyen`, `square`; another lowercase provider code is accepted with an `unknown_card_provider` warning). Send `value_sha256` (64 lowercase hex) to keep the processor value on your side; if both are sent, `value` wins. A `value` made only of digits is always refused |
| `issuer_payment_account_reference` | The card's 29-character Payment Account Reference. **Sending it opts your organization in to cross-customer card comparison**, in both directions. Don't send it if you don't want that |
| `customer_risk_hints` | Up to 8, each `{ type, level, observed_at?, note? }`. `level` is `low`, `medium`, `high`, or `none` to withdraw that type. A hint lasts 14 days from when it was last sent. `[]` withdraws all of them; omit the field to change nothing. A hint is your suspicion, not a label: it never lowers a score, and on its own it raises an account to `medium` at most |

The trial, card and hint fields are **stored wherever you send them**
(`inference.score()`, `identity.record()`, `accounts.setContext()`). The older
fields (`plan_type` to `billing_delinquent`) count for that call only when sent
inline on a score request.

**Vectoral never accepts card numbers.** Before a request leaves your process
the SDK checks every string and number in `account` (including each hint's
`type` and `note`), and drops any value that looks like one: 13 to 19 digits
starting with 2 to 6 that pass the Luhn check, with single spaces or hyphens
between digit groups. The value is never sent or logged, and the call goes
ahead without it. The result's `warnings` names the field, never the value:

```ts
verdict.warnings;
// [{ field: "account.context.customer_risk_hints[0].note", reason: "possible_card_number" }]
```

`warnings` lists the SDK's own drops first, then any field the server ignored
(`out_of_range`, `invalid_level`, `unknown_card_provider`, and others: an open
set, so treat an unknown reason as "field ignored"). It is absent when nothing
was ignored. A hint list the guard emptied is omitted rather than sent as `[]`,
which would withdraw every stored hint.

A hint's index is always its position in the list you passed. When the guard
drops a hint, the ones after it reach the server one place earlier, so the SDK
maps the server's warnings back to your indexes before merging them. The server
reads only the first 32 hints; once the guard drops one from a longer list, the
SDK sends only those 32 (less the dropped ones) and warns `too_many_hints`, as
the server would have.

The same guard runs on `identity.record()`'s `context`, on
`accounts.setContext()`, and on every event in `imports.send()`: a score
event's `account` (with or without `request`) and an identity event's
`context`. An import has no per-event response, so each dropped field goes to
`onWarning` as `events[i].<payload>.<path>`. The server matches keys
case-insensitively and keeps the last, so the SDK does the same, at every
depth, before guarding: a mis-cased or repeated key the server reads by name
(`events`, an event member, `account`, `context`, a context field, an
identifier or hint member) is sent once, under the server's own name. `imports.send()` throws
`ImportValidationError`, before any request, for a batch without 1 to 1,000
events.

For inference scoring, `shadow_mode` is true while shadow mode is on for your
account. With the Action Policy on, it follows the policy's shadow setting rather
than the warm-up window. In that state a policy block the server would have made
is suppressed: `action` is `"allow"` and `policy_action` holds the block. A manual block or
an enforced spend cap is not suppressed, so check `blocked` as well.

`request.prompt_text_to_fingerprint` is **always stripped from the wire**, in
either mode and with fingerprinting off, and your request object is never
mutated. Pass it and the SDK attaches the unsalted `prompt_fingerprint` block
with no other configuration; add a salt to get the salted block instead.

### `.postCall(event) → Promise<OkResponse>`

```ts
await vectoral.inference.postCall({
  account_id: "user_abc123",
  session_id: sessionId,
  model: "claude-opus-5",
  prompt_tokens: usage.input_tokens,
  completion_tokens: usage.output_tokens,
  latency_ms: elapsed,
  event_id: requestId,        // makes a retry safe
});
```

The four per-request ad outcomes are `ad_eligible`, `ad_requested`, `ad_filled`
and `ad_shown`, all booleans. **An omitted one means unknown, never `false`.**
For a product where one turn spans many requests, use
[`ads.sendTurns()`](#vectoralads) instead.

**Never fails open** — handle or queue its errors. Omit `inference_cost_usd`
and the server computes cost from its own rate table, but only when a token
count is present and non-zero. Omit all three and a cost of `0` is recorded,
which reads as zero-value evidence — send a token count or an explicit cost.

Token counts have three states, not two. Omitted means "not measured"; `0` is
real evidence, and a zero completion count is a tell for synthetic traffic. Do
not coalesce a missing count to zero — for a modality that produces no
completion (embeddings, tts, stt, rerank) that asserts a fraud signal. Omit the
field instead.

## `vectoral.ads`

### `.sendTurns(turns) → Promise<AdTurnsResponse>`

Ad counts per conversation turn, for products where one turn spans many model
requests and more than one ad can be asked for in it. Up to **500 turns per
call**. It feeds the same ad-shortfall signal as `request.ad` and the `ad_*`
post-call fields; use it instead of them, not as well. You opt in by sending:
an account that never sends a turn is scored exactly as before.

```ts
const { accepted } = await vectoral.ads.sendTurns([
  {
    account_id: "acct_123",
    turn_id: "conv_9f2:14",
    started_at: "2026-12-08T10:00:00Z",
    eligible: 3,     // ad opportunities under your own rules, your cap included
    requested: 3,    // how many you asked the ad network for
    filled: 2,       // how many it filled
    shown: 1,        // how many rendered
  },
]);
// accepted === 1
```

The unit is the **ad opportunity**, not the turn and not the request.

| Field | Notes |
| --- | --- |
| `account_id` | Required. The same id as `inference.score()`. At most 256 bytes |
| `turn_id` | Required. Your id for the turn, unique per account: 1 to 128 bytes of visible ASCII (`0x21` to `0x7E`, so no spaces). Never a card number |
| `started_at` | RFC 3339. Fixes the turn's UTC day on first receipt. No later than 5 minutes from now and no earlier than 7 days ago. Omitted: the day the server first receives the turn |
| `eligible` | Required. Integer 0 to 10. `0` for a headless, ad-free or capped turn |
| `requested` | Integer 0 to `eligible`. Omitted means unknown, never zero |
| `filled` | Integer 0 to `requested`. Needs `requested` |
| `shown` | Integer 0 to `filled`. Needs `filled` |

`(account_id, turn_id)` is the key and **the last turn received wins**, so
resend a turn when a count settles late (a `shown` that arrives after the turn
was first sent). A late update applies for up to 7 days after the turn's day.

A `202` means every turn was queued: `{ ok: true, accepted }`. Queued, not yet
folded into the account's counts, which normally takes a couple of seconds.

Validation is **all-or-nothing**, on both sides. The SDK checks the batch before
sending, with the server's rules, and throws `AdTurnValidationError` naming the
first bad turn without making a request. It names the field the server would: a
member of the wrong type first, then `account_id`, then the rest in field order
(`turn_id`, `started_at`, `eligible`, `requested`, `filled`, `shown`), each
range checked before the next field. `null` counts as omitted, as it does on the
server:

```ts
import { AdTurnValidationError } from "@vectoral-labs/sdk";

try {
  await vectoral.ads.sendTurns(turns);
} catch (err) {
  if (err instanceof AdTurnValidationError) {
    err.index;   // 2: which turn (-1 when the batch itself is at fault)
    err.field;   // "eligible"
    err.reason;  // "invalid" | "possible_card_number"
    // The message never holds the rejected value.
  }
}
```

If the server rejects a batch anyway, you get a `VectoralError` with `status`
`400` and `responseBody` of the form
`{"error":"out_of_range: eligible must be an integer from 0 to 10","index":2,"field":"turns[2].eligible"}`;
none of the turns was queued. A `413` (a record too large to queue) is not
reachable within the limits above.

A `503 queue_full` means the scoring queue had no room and **none** of the
batch was queued. The `VectoralError` carries the server's `Retry-After` as
`retryAfterMs`, and resending the whole batch is safe against double-counting:

```ts
catch (err) {
  if (err instanceof VectoralError && err.status === 503) {
    setTimeout(() => retryLater(turns), err.retryAfterMs ?? 1000);
  }
}
```

The SDK does not retry on its own, because the last turn received wins: a retry
that waits out `Retry-After` while you send a newer count for the same turn
(`shown: 1` after `shown: 0`) would overwrite it with the old one. If nothing
else updates a turn while a call is in flight, pass `{ retryOnBusy: true }` and
the SDK retries up to `retries` times, waiting at least the `Retry-After` (at
most 10 seconds). Otherwise resend with your current counts.

Never fails open: a turn you silently drop is ad data you never notice missing.

## `vectoral.identity`

### `.record(event) → Promise<ContextWriteResponse>`

Signup, login, and dashboard events. Low-volume by design: dedupe on your side,
e.g. once per session per IP.

```ts
await vectoral.identity.record({
  account_id: "user_abc123",
  event_type: "login",
  ip: req.ip,
  event_id: `login-${sessionId}`,
});
```

`event_type` also takes `trial_started` and `payment_method_added`. Send them
with `context` (the [account context](#account-context) fields) when a trial
begins or a card is attached:

```ts
await vectoral.identity.record({
  account_id: "user_abc123",
  event_type: "payment_method_added",
  context: {
    card_on_file: true,
    card_funding: "credit",
    customer_scoped_payment_identifier: { provider: "stripe", value: cardFingerprint },
  },
});
```

`context` is stored and merged exactly as `accounts.setContext()` stores it, and
is dated when the server receives the call: a card's link time is when this call
arrives, which is what card-velocity detection uses. The card-number guard and
`warnings` work as on `inference.score()`, with paths rooted at `context`.

### `.sendAccountEvent(event) → Promise<AccountEventResponse>`

Records one typed account event. `eventType` is any string. `occurredAt` is
when the event happened (a `Date` or an RFC 3339 string); absent, the server
dates it at receipt. Events may be up to 7 days old and 5 minutes ahead.

```ts
await vectoral.identity.sendAccountEvent({
  accountId: "user_abc123",
  eventType: "quota_exceeded",
  eventId: "quota-exceeded-7781",
  occurredAt: new Date("2026-12-20T10:00:00Z"),
  data: { quota: "monthly_calls", limit: 500 },
});
```

`data` is a JSON object of up to 4 KiB, nested at most two levels, with strings
up to 256 bytes. Setting `data` requires `eventId`, which makes a repeat send a
`duplicate` rather than a second event. The SDK retries a transient failure only
when `eventId` is a non-empty string; an empty one is sent as is, and the server
reads it as absent. `data` that is `null` or an array is
refused with a `TypeError` before any request, as is an event that is not an
object. The card-number guard checks every string, key and number in `data`: a
suspected one is dropped, reported in `warnings` with its path, and the rest of
the event is sent.

`subsidy` and `promo` are the typed objects of two event types. A
`subsidy_granted` event carries the grant in `subsidy`: `kind` (`credit`,
`free_tier`, `trial`, `referral` or `promo`), `offer_id` and `subsidy_id` are
required; `granted_at`, `expires_at`, `value_usd` and `referrer_account_id` are
optional. The server refuses the event without it (`missing_subsidy`), and a
`data` on that type is dropped, so send the grant as `subsidy`. A
`promo_credit_denied` event may carry `promo` with `model` and `offer_id`, both
optional. On any other event type either is ignored, with a warning.

```ts
await vectoral.identity.sendAccountEvent({
  accountId: "user_abc123",
  eventType: "subsidy_granted",
  eventId: "grant-8812",
  subsidy: { kind: "credit", offer_id: "welcome_v1", subsidy_id: "grant_8812", value_usd: 5 },
});

await vectoral.identity.sendAccountEvent({
  accountId: "user_abc123",
  eventType: "promo_credit_denied",
  eventId: "promo-denied-8812",
  promo: { model: "vendor/model-x", offer_id: "launch_promo" },
});
```

The card-number guard checks every string, key and number in `subsidy` and
`promo` as it does in `data`, with warning paths rooted at `subsidy` or
`promo`. A `subsidy` or `promo` that is not an object is refused with a
`TypeError` before any request (a `null` `promo` is sent as absent).

### `.sendAccountEvents(events) → Promise<AccountEventsResponse>`

The same events, 1 to 100 per call; 0 or more than 100 is refused without a
request. Events of different types, with their own `subsidy`, `promo` or `data`, can share a batch. Each one is stored or refused on its own. `results` comes back in the
batch's order: each entry has its `index`, its `event_id` when the event sent
one, and a `status` (`accepted`, `duplicate` or `rejected`). A rejected entry
has a `reason` and, for a suspected card number, the `field` path. A whole
request the server refuses (`ambiguous_batch`, `invalid_batch_size`, `decode`,
`account_events_disabled`) stores nothing and throws a `VectoralError`. An
element that is not an object, or a `data` that is not an object, is refused
with a `TypeError` before anything is sent. The SDK's own card-guard warnings
are attached only to `accepted` and `duplicate` results; a `rejected` result
carries the server's `reason` and nothing else. A batch is retried on a
transient failure only when every event has a non-empty `eventId`.

### `.linkRegistration(accountId, registrationId, extra?) → Promise<ContextWriteResponse>`

Shorthand for the `signup` event that connects a registration to the account it
became. Safe to send late — see
[registration screening](../concepts/registration-screening.md#linking-the-account-back).

## `vectoral.labels`

```ts
await vectoral.labels.fraud("user_abc123", "chargeback 2026-09-14");
await vectoral.labels.legitimate("user_def456");
await vectoral.labels.submit({ account_id: "user_1", label: "fraud" });
```

Label legitimate accounts too — a fraud-only corpus teaches a model nothing
about the boundary.

A label also settles the account's open flag: `legitimate` dismisses it and
`fraud` confirms it. Send the `flag_id` your team reviewed so the label can't
land on a newer flag, and `cleared_reasons` to dismiss only some of its reasons.
The response's `flag` says what happened.

```ts
const { flag } = await vectoral.labels.legitimate("user_abc123", "nightly job", {
  flag_id: "flg_1234",
  reason_code: "batch_job",
  event_id: `review-${reviewId}`,   // makes the label retryable
});
flag?.status;            // "dismissed"
flag?.suppressed_until;  // when each cleared reason may flag again
```

Labels are retried only when they carry an `event_id`.

## `vectoral.sensor`

### `.verify({ token, action? }) → Promise<SensorVerifyResponse>`

Checks a browser sensor token from your server and returns `decision`
(`allow`, `challenge`, `deny`), `score`, `is_bot`, `is_human` and `reasons`.
Pass `action` to require the token was minted for that action. A server that
checks it answers a mismatch with `400` (`token action mismatch`); older ones
ignore the field. Other `400`s mean the token is missing, expired or invalid,
and `403` means it belongs to another organisation. Branch on `err.status`.

If you only want the browser verdict folded into a score, pass the token as
`request.sensor_token` on `inference.score()` instead.

## `vectoral.flags`

```ts
const page = await vectoral.flags.list({ status: "open", level: "flagged" });
for await (const flag of vectoral.flags.iterate({ status: "open" })) { /* every page */ }
const flag = await vectoral.flags.get("flg_1234");
```

Filters are checked strictly, so a typo is a `400`. Every value a flag carries
(`status`, `level`, `reasons`, `source`, `reraise_cause`) is an open set.

## `vectoral.accounts`

| Method | Endpoint |
| --- | --- |
| `.list(params?)` | `GET /v1/accounts`: `limit`, `offset`, `sort`, `order`, `label`, `tier`, `min_score`, `flag_level`, `window` |
| `.get(id, { window? })` | `GET /v1/accounts/{id}`: latest score, linked `registration`, usage `window`, `model_mix`, open `flag` |
| `.scores(id, { limit?, offset? })` | `GET /v1/accounts/{id}/scores` |
| `.setContext(id, context)` | `POST /v1/accounts/{id}/context`. Merged with what's stored: a field you send wins, one you omit keeps its stored value. Not retried. Takes the [account context](#account-context) fields, runs the card-number guard, and returns `warnings` with paths relative to `context` |
| `.recordCommerce(id, event)` | `POST /v1/accounts/{id}/commerce`. `event_id` is required, so it is retried. Hash the instrument yourself |
| `.stats()` | `GET /v1/stats` |

## `vectoral.imports` and `vectoral.data`

```ts
const result = await vectoral.imports.send({ import_id: "csv-2026-05", events });
result.rejected;                                // per-event rejections don't fail the batch
await vectoral.imports.get("csv-2026-05");      // totals across every batch
await vectoral.data.status();                   // imported history and its signal coverage
await vectoral.data.integrationStatus({ window: "7d" }); // which signals live traffic carries
```

Every import event needs an `event_id`, so a batch is retried on a transient
failure and a repeat reports `duplicate`. Its timeout is at least 30 seconds.

A `score` event goes through the same preparation as `inference.score()`:
`request.prompt_text_to_fingerprint` is stripped, and becomes a
`prompt_fingerprint` under your live salt when fingerprinting is on, so imported
and live fingerprints can match. An imported row reads back with `score: 0` and
`tier: ""` until it is scored (`StoredTier` in the read types); that `0` means
"not scored".

## Webhooks

```ts
import { parseWebhook, isWebhookEvent, WebhookVerificationError } from "@vectoral-labs/sdk";

app.post("/hooks/vectoral", express.raw({ type: "application/json" }), async (req, res) => {
  let event;
  try {
    event = await parseWebhook({
      payload: req.body,                              // the raw bytes, not parsed JSON
      header: req.get("x-vectoral-signature"),
      secret: process.env.VECTORAL_WEBHOOK_SECRET!,   // whsec_…
    });
  } catch (err) {
    if (err instanceof WebhookVerificationError) return res.sendStatus(400);
    throw err;
  }
  if (isWebhookEvent(event, "account.flagged")) await openCase(event.data.flag_id);
  res.sendStatus(200); // acknowledge every event, including types you don't handle
});
```

`verifyWebhookSignature()` checks without parsing. Both reject with a `reason`
of `malformed`, `stale` (more than 5 minutes off your clock; change it with
`toleranceSeconds`) or `mismatch`. Verify the body exactly as it arrived: JSON
that was parsed and re-serialised will not match. During a secret rotation a
request carries a signature for each secret and either one verifies.
`signWebhookPayload()` produces a header the same way Vectoral does, for testing
your receiver.

Deliveries are at least once. Deduplicate on the envelope's `id`.

## Open value sets

Most string values the API returns can gain new members without a new API
version: `action`, `action_reason`, reasons, flag levels and reasons, screening
status, sensor decisions, webhook event types. The SDK passes an unknown value
through unchanged and never throws on one. The types list the known values for
autocomplete and also accept any string, so code like the `switch` above
compiles against a newer API. Always keep a default branch, and give it the
safest behaviour you handle: `allow` for `action`, and "acknowledge and ignore"
for a webhook type.

## Errors

```ts
import { VectoralError, VectoralConfigError } from "@vectoral-labs/sdk";

try {
  await vectoral.inference.postCall(event);
} catch (err) {
  if (err instanceof VectoralError) {
    err.code;          // "http_error" | "network_error" | "timeout" | "invalid_response"
    err.status;        // HTTP status, or 0 for network/timeout
    err.transient;     // network / timeout / 5xx — safe to retry WITH an event_id
    err.responseBody;  // raw body, when there was one
    err.retryAfterMs;  // the server's Retry-After in ms, when it sent one (a 503)
  }
}
```

`VectoralConfigError` is thrown at construction time only, never at call time.

## Salt helpers

```ts
import { generateSalt, suggestSaltId } from "@vectoral-labs/sdk";
```

`generateSalt()` returns 32 random bytes as hex. `suggestSaltId()` returns the
current month plus a random suffix, such as `s_2026_09_3fa1`. Each call draws a
fresh suffix, which can repeat, so check the ID is not one you have used. Both are for bootstrapping and rotation: call them in
a one-off script, never at process start, and **store the generated ID next to
the salt** instead of recomputing it on each server. See
[salts](../concepts/salts.md).

## Low-level fingerprinting

```ts
import { promptFingerprintBlock } from "@vectoral-labs/sdk";

// Unsalted (default): the block to put in request.prompt_fingerprint.
const prompt_fingerprint = promptFingerprintBlock(promptText);

// Salted: pass your own salt and the name of its era.
const salted = promptFingerprintBlock(promptText, { salt, saltId: "acme-2026-09" });
```

`promptFingerprintBlock(text, opts?)` returns the wire block, or `undefined`
when the text is under the minimum length (8 words, or the CJK equivalent). Without `salt` it is the unsalted
block (`salt_id` `vectoral:unsalted-v1`, `simhash_global` equal to `simhash`).
With `{ salt, saltId }` it is the salted block, with no `simhash_global` unless
you pass `shareGlobal`. Pass the user-authored messages of the request in order
as `text`, leaving out system and assistant turns.

The `conversation_key` is your `conversationKey` option, else a hash of
`firstUserMessage` (with your salt when salted, with the global seed when
unsalted), else none. A `firstUserMessage` that is empty or only whitespace
gives no key. It is never derived from `text`, which grows every turn.
Pass the same `conversationKey`, or the chat's first user message, on every turn.
A `conversationKey` of 256 UTF-8 bytes or fewer is sent exactly as you pass it, so
use an opaque conversation id, not one that is itself sensitive (for example a
hash you computed without your salt). When you want the SDK to hash for you,
pass `firstUserMessage` instead: it is hashed with your salt when salted. An id
over 256 bytes is replaced with `c_` plus a hash of it, so the server does not
drop the block. The automatic client sends your `session_id` as
the key, or no key when there is none.

```ts
const block = promptFingerprintBlock(allUserMessagesJoined, {
  firstUserMessage,      // the same on every turn of the chat
});
```

It throws when only one of `salt` and `saltId` is set, when either is empty, or
when `saltId` starts with the reserved `vectoral:` prefix.

Use it for integrations that precompute fingerprints (a proxy, a batch
importer) and attach `request.prompt_fingerprint` themselves. Most callers
should use `prompt_text_to_fingerprint` and let the SDK do it.
`computeUnsaltedFingerprint(text)`, `computeFingerprint(text, salt, opts)` and
`conversationKey(firstUserMessage, salt)` and
`unsaltedConversationKey(firstUserMessage)` are the lower-level pieces.
