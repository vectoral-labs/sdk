# Server-side integration — API

Agent-facing instructions for adding Vectoral to a project **with no JavaScript
toolchain** — Python, Go, Ruby, PHP, Java, or any stack where you cannot add npm
packages. If the project is TypeScript or JavaScript, read
[`SERVERSIDE_TS.md`](SERVERSIDE_TS.md) instead.

Call the HTTP API directly. Base URL `https://api.vectoral.cloud`; the credential
is a **secret API key** (`vg_live_…`) sent as `Authorization: Bearer`, and it is
**server-side only**.

Vectoral guards **one** endpoint: the backend route that makes your LLM call.
Not every route, not your login page — the expensive one. Three calls are
required; two more sharpen the verdict and confirm it landed.

## Step 1 — Score before the LLM call

From the route that calls the LLM, before you run inference:

```http
POST https://api.vectoral.cloud/v1/score
Authorization: Bearer vg_live_…
Content-Type: application/json
```

```json
{
  "account_id": "<the authenticated user's id>",
  "session_id": "<optional; your session identifier>",
  "request": {
    "ip": "<the IP your server observed>",
    "user_agent": "<the request's user-agent>",
    "model_requested": "<the model you are about to call>",
    "estimated_prompt_tokens": 1200
  }
}
```

The response is one fused verdict over the request and account signals:

```json
{
  "score": 0.83,
  "tier": "high",
  "reasons": ["machine_paced", "birth_cohort"],
  "baseline_ready": true,
  "shadow_mode": false,
  "deep_mode_active": false,
  "blocked": false,
  "signals_fused": false
}
```

`score` is calibrated `[0,1]`; `tier` is `low`, `medium` or `high`, and cannot be
recomputed from `score`. Use the returned `tier` for reporting. To decide whether
to deny a request, use `action` (when your organisation has an Action Policy) and
`blocked`. `reasons` is an open set for your logs and support conversations:
log the full array, which can include operational codes, and never write an
exhaustive `switch` over it.

## Step 2 — Log the verdict, do not block yet

Ship in **log-only** mode first: log `score`, `tier`, and `reasons` alongside the
request, then call the LLM as normal. When you are ready to enforce, deny the
request when `action` is `block` or `blocked` is `true`, and log `tier` for
review. Do not gate that check on `baseline_ready`: a policy can be live before
warm-up ends. If your organisation has no Action Policy, follow its approved
enforcement policy.

If `blocked` is `true`, a human manually blocked the account or a spend cap
tripped. Honour it immediately and reject without calling the LLM.

## Step 3 — Report usage after the call

Once the LLM responds, POST the actual token usage from the same route:

```http
POST https://api.vectoral.cloud/v1/events/post-call
Authorization: Bearer vg_live_…
Content-Type: application/json
```

```json
{
  "account_id": "<the same id as the score call>",
  "session_id": "<optional; the same session>",
  "model": "<the model you called>",
  "prompt_tokens": 1187,
  "completion_tokens": 642,
  "latency_ms": 2310
}
```

This is **not optional telemetry**. Token velocity, cost per account, burst
detection, and model mix all derive from it; a score-only integration gets thin
scores for as long as it lasts. Fire-and-forget it, but **do not swallow
failures** — this call never fails open, so handle or queue its errors.

Token counts have three states, not two: **omitted means "not measured"; `0` is
real evidence**, and a zero completion count is a tell for synthetic traffic. Do
not coalesce a missing count to zero — for a modality with no completion
(embeddings, tts, stt, rerank) that asserts a fraud signal. Omit the field.

## Step 4 — Send identity signals at auth time

At signup, login, and dashboard load, POST a lightweight signal carrying the
user's real IP:

```http
POST https://api.vectoral.cloud/v1/identity
Authorization: Bearer vg_live_…
Content-Type: application/json
```

```json
{
  "account_id": "<the authenticated user's id>",
  "event_type": "signup",
  "ip": "<the client IP>",
  "user_agent": "<the request's user-agent>"
}
```

`event_type` is `"signup"`, `"login"`, or `"dashboard"` (defaults to `login`).
Cheap, no scoring, and best-effort — dedupe to roughly once per session. This is
what makes the per-account baseline ready sooner and feeds the sybil signals from
accounts that have not made an inference call yet.

## Step 5 — Send the high-yield signals

Steps 1–4 work with `account_id`, `ip`, `user_agent`, and `model_requested`, but
several abuse patterns stay undetectable however much traffic accumulates —
most importantly **account farms sharing one script**. Add these where you can:

| Add | Lets us detect |
| --- | --- |
| `session_id` on the score call | abnormal session volume |
| `request.session_signals.ms_since_signup` | accounts that sign up and immediately hammer the API |
| `request.session_signals.interaction_events_count` | scripted use with no real UI interaction |
| `request.prompt_fingerprint` | prompt repetition, known-bad templates |
| `request.prompt_fingerprint.minhash` and `.band_keys` | **account farms sharing one script** |
| `account.context.plan_type`, `has_payment_method` | account risk |
| `account.context` trial, card and hint fields (below) | free-trial abuse, card reuse across accounts |
| `request.ad.eligible`, or per-turn ad counts (below) | ad-shortfall: accounts that suppress or dodge ads |
| `model` on the post-call event | model mix per account |

`session_signals` has three states: omitting the block skips session signals
entirely, while sending it (even `{}`) makes them participate, and
`interaction_events_count: 0` is a meaningful scripted-shaped value, not "no
data". Send it when you can measure it, omit it when you cannot.

`prompt_fingerprint` is computed **in your process** from the prompt text; we
never receive the prompt itself. `minhash` and `band_keys` are optional inside
that block, but they go together: send both or neither, because a block with
only one of them is dropped. Send `band_keys` together with `minhash` to help
find similar prompts across accounts. `band_keys` is 16 signed 64-bit integers written as
decimal strings, and `minhash` is the base64 of 128 bytes.

The default block is **unsalted**: every hash uses the same fixed seed,
`salt_id` is `vectoral:unsalted-v1`, and `simhash_global` is present and equal to
`simhash`. A secret salt of your own, with a `salt_id` you choose for its era, is
optional: kept secret, it makes a guessed prompt harder to check against your
salted fields. A salted block has no `simhash_global` unless you share it
deliberately (that field is unsalted, so anyone with a guess can compare it), and
must never send one equal to its `simhash`.

Fingerprint the user-authored messages of the request in order, leaving out
system and assistant turns. Either kind of block may carry a `conversation_key`
of at most 256 UTF-8 bytes, so the turns of one chat are not read as the same
prompt repeated. Use the same conversation ID on every turn, in either mode. The ID is sent as
you give it, so use an opaque ID and never one that is itself sensitive, such as
an unsalted hash of the first message sent in a salted block. If
an ID is longer than 256 bytes, send `c_` plus 16 hex digits of the XXH64 of its
bytes instead, with the block's seed (0 when unsalted, the salt's seed when
salted), or the server drops the whole block. If you have no ID, derive the key
from the normalized **first** user message, never from the whole growing text:
`c_` plus 16 hex digits of the XXH64 of its normalized tokens joined by single
spaces, with the same seed. A salted block must never carry a key hashed with
seed 0. With neither an ID nor a first message, or a first message that normalizes to no tokens, send no key. Vectoral never
generates or stores your salt.

In TypeScript, `promptFingerprintBlock(text)` from `@vectoral-labs/sdk` builds
the block in one call (see [`SERVERSIDE_TS.md`](SERVERSIDE_TS.md)). In any other
language, follow the recipe at
<https://docs.vectoral.com/integration/prompt-fingerprints> and check your
output against the published test vectors,
[`fingerprint-test-vectors.json`](typescript/packages/sdk/src/fingerprint/testdata/fingerprint-test-vectors.json),
which cover both modes. A malformed block can be dropped while the score call still succeeds, so check your output against the public vectors.

Do **not** implement `request.prompt_text` on your own judgement: it sends actual
prompt content to Vectoral. Use the fingerprint for prompt reuse checks. The SDK
strips only the local input `request.prompt_text_to_fingerprint`; an explicit
`request.prompt_text` is sent as you set it.

**Trial, card and risk-hint fields.** `account.context` (inline on `/v1/score`,
or stored with `POST /v1/accounts/{id}/context` and `POST /v1/identity`, which
takes `event_type: "trial_started"` or `"payment_method_added"` with a
`context`) also takes `trial_started_at`, `trial_credit_remaining` (US dollars),
`card_on_file`, `card_funding` (`credit`, `debit`, `prepaid`, `unknown`),
`card_country`, `customer_scoped_payment_identifier` (`{ provider, value }` or
`{ provider, value_sha256 }`: your processor's card fingerprint),
`issuer_payment_account_reference` (**sending it opts you in to cross-customer
card comparison**) and `customer_risk_hints` (up to 8 of `{ type, level,
observed_at?, note? }`; `[]` withdraws them all). Every field is optional and
one you don't send means "unknown", never "no".

**We never accept card numbers.** A value that looks like one (13 to 19 digits
starting 2 to 6 that pass the Luhn check, with single spaces or hyphens between
digit groups) is refused: dropped, with a `possible_card_number` warning, on
`/v1/score`, and a `400` on `/v1/accounts/{id}/context` and `/v1/identity`. Check
before you send, so a card number typed into a note never leaves your process;
the TypeScript SDK does it for you.

**Ad data.** Send `request.ad: { "eligible": true }` on `/v1/score` and the four
`ad_eligible`, `ad_requested`, `ad_filled`, `ad_shown` booleans on post-call. An
omitted one means unknown, never `false`. If one conversation turn spans many
requests, send counts per turn instead, with
`POST /v1/events/ad-turns`: `{ "turns": [{ "account_id", "turn_id",
"started_at"?, "eligible": 0 to 10, "requested"?, "filled"?, "shown"? }] }`, 1 to
500 turns per request. Counts nest (`shown` ≤ `filled` ≤ `requested` ≤ `eligible`),
an omitted one means unknown, and the last turn received for an
`(account_id, turn_id)` wins. A `202` is `{ "ok": true, "accepted": n }`. One
invalid turn is a `400` for the whole batch with `{ "error", "index", "field" }`
and nothing queued; a `503` with `Retry-After` means the queue had no room for
any of it, and resending the whole batch is safe.

**If you cannot send raw client IPs,** send `ip_hash` instead — a one-way token
you compute with your own key — alongside `asn` and `ip_country` for coarse
equivalents. Use **one stable key for your whole fleet**, hash the canonicalised
address, and do not truncate; rotating the key or mixing raw `ip` on some calls
and `ip_hash` on others splits your own sybil graph, silently. Use the same IP
shape on `/v1/score` and `/v1/identity` — the accounts-per-IP query unions both.

## Step 6 — Check what your integration is actually sending

One call tells you which signals your requests carry and, therefore, which abuse
patterns you cannot yet detect:

```http
GET https://api.vectoral.cloud/v1/integration/status?window=7d
Authorization: Bearer vg_live_…
```

It lists each of the three request endpoints — `/v1/score`,
`/v1/events/post-call`, `/v1/identity` — with the live calls it received in the
window, and per signal the fraction of those calls that carried it. Use
`window=1h` to confirm a change you just deployed. `window` is one of `1h`,
`24h`, `7d` (default), or `30d`.

- All three endpoints are always listed, even at `calls: 0`.
- `present` is **`null` when `calls` is `0`** — that means "no traffic in this
  window", not "you are not sending it". Do not read it as a missing field.
- `detections_unavailable` is the set of abuse patterns nothing in the window
  backs. It is empty when you have no traffic: absence of data is not absence of
  signal.
- This one is **not** behind a flag — every integration has it, and it is useful
  **before** you have sent anything, because it answers "what could I send".
  Imported history never counts toward `calls`.

## Step 7 — Backload your history (optional)

If you have an export of past events, load it at its original timestamps so
Vectoral can score your history instead of waiting out the warm-up window. This
is the one step here that is **only available where the import feature is
enabled for your account**; where it is off, both routes are a plain `404`. If
you get a `404`, stop and ask — do not retry or invent another route.

```http
POST https://api.vectoral.cloud/v1/import
Authorization: Bearer vg_live_…
Content-Type: application/json
```

```json
{
  "import_id": "csv-export-2026-05",
  "events": [
    {
      "event_id": "evt-001",
      "type": "score",
      "event_time": "2026-05-01T09:12:00Z",
      "score": {
        "account_id": "user_abc123",
        "request": { "ip": "203.0.113.10", "model_requested": "gpt-4o", "estimated_prompt_tokens": 900 }
      }
    },
    {
      "event_id": "evt-002",
      "type": "post_call",
      "event_time": "2026-05-01T09:12:04Z",
      "post_call": { "account_id": "user_abc123", "model": "gpt-4o", "prompt_tokens": 900, "completion_tokens": 210 }
    },
    {
      "event_id": "evt-003",
      "type": "label",
      "event_time": "2026-05-02T00:00:00Z",
      "label": { "account_id": "user_abc123", "label": "legitimate" }
    }
  ]
}
```

- **Batch 1–1,000 events, body ≤ 8 MiB.** Exceeding either is a whole-batch
  `400`, not a per-event rejection.
- **`event_id` is required and yours.** Re-POSTing the same id reports
  `duplicate` rather than inserting again — that is what makes a large load over
  a flaky connection safely retryable.
- **`event_time` must be in the past**, and no older than 400 days by default. It
  becomes the row's own timestamp, not the load time.
- **The payload key must be exactly the event's `type`** — `score`, `post_call`,
  `identity`, or `label` — and exactly one of them must be set. Wrapping the
  payload in `event`, `data`, or `payload` is still **accepted**, but lands an
  empty payload and carries almost no signal. That failure is silent: the
  response reports it as accepted and `rejected` stays `0`. Verify by checking
  that loaded rows actually carry `model_requested` and token counts.
- **Partial success is per-event.** A malformed event is rejected individually
  with a `reason` (e.g. `event_time_in_future`) and the rest of the batch is
  accepted. Order does not matter; post batches in any order, in parallel, under
  one stable `import_id`.

Export **post-call events, not just score requests**. Token velocity, model mix,
and per-account spend all derive from `post_call` events; a score-only import
leaves that whole block empty once the backfill runs — the single most common way
to waste a large load.

Watch the job:

```http
GET https://api.vectoral.cloud/v1/import/csv-export-2026-05
Authorization: Bearer vg_live_…
```

Returns cumulative `received` / `accepted` / `duplicate` / `rejected` across every
batch under that `import_id`, the event-time span actually covered
(`first_event_time` / `last_event_time`), and up to the first 100 rejections with
reasons. `rejections_truncated: true` means that list is a sample.

**Imported rows are inert and carry no verdict until backfilled.** An import never
scores at ingest, never evaluates spend caps, never fires alerts, and is not
counted in live metrics — which is what makes a backload safe to run against a
production account. Until a background backfill computes features and scores each
row, it reads back from every endpoint with `score: 0` and `tier: ""`. A `0` there
means **"not scored", not "scored low-risk"**, and the two are indistinguishable
by the numbers alone — so do not compute accuracy, AUC, or any quality metric
against a freshly-loaded history; you would be measuring a column of zeros. Use
`GET /v1/data/status` to see how much of the load has been featured (`pending` /
`featured` / `failed`) before you read verdicts.

## Guardrails

- **Scoring calls fail open.** Give the score call a short timeout (1s is
  generous). On any error, timeout, or non-2xx, log it and serve the request as
  normal. **Writes do not fail open** — retry or queue a failed write, including
  a post-call usage report, without blocking the user's response. A silently
  dropped usage report is telemetry you never notice missing.
- **`account_id` must be stable.** It is the join key for all scoring history; a
  per-session or per-request id makes every request look like a brand-new account
  and nothing accumulates.
- **The key is server-side only.** Never ship `vg_live_…` to a browser or a
  mobile binary.
- **Pass an `event_id`** on anything your caller may retry. A repeated `event_id`
  replays the stored verdict instead of scoring twice. A replay carries the
  stored `blocked` state and the stored policy `action` when there was one, so the
  same deny check works. It does not restore `baseline_ready`, which reads
  `false`. One exception: an older server without the Action Policy can replay a
  blocked call with `blocked: false`. The block's code (`account_blocked`, or one
  starting with `spend_cap_exceeded`) is still in `reasons`, so on a replay
  refuse on those codes as well.

## Browser-side signals

Separate and optional. If the project also has a signup or app page in a browser,
it can collect device, automation, and form-fill signals and POST them to your
backend, which forwards them into the score call — see
[`BROWSER.md`](BROWSER.md). The standalone `<script>` there needs no build step,
so it fits an API-path project.

## Verify

- `POST /v1/score` returns a JSON verdict with a numeric `score` and a non-empty
  `tier`; the post-call and identity calls return `{ "ok": true }`.
- `GET /v1/integration/status?window=1h` then shows the calls landing and which
  signals are present.

## Where to read more

- [Inference scoring](docs/concepts/inference-scoring.md) — the score → call → telemetry loop
- [Registration screening](docs/concepts/registration-screening.md) — scoring a signup before the account exists
- [Salts](docs/concepts/salts.md): choosing a salt, or the unsalted default
