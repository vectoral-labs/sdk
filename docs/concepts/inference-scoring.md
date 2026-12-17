# Inference scoring

Score an account's behaviour before you spend money on its LLM call, then report
what the call actually cost.

```ts
const verdict = await vectoral.inference.score({
  account_id: "user_abc123",
  session_id: sessionId,
  request: { ip: req.ip, model_requested: "claude-opus-5" },
});

if (verdict.blocked || verdict.action === "block") return refuse();

const completion = await llm.complete(prompt);

await vectoral.inference.postCall({
  account_id: "user_abc123",
  session_id: sessionId,
  model: "claude-opus-5",
  prompt_tokens: completion.usage.input_tokens,
  completion_tokens: completion.usage.output_tokens,
  latency_ms: elapsed,
});
```

## Both halves, or neither

`postCall()` is not optional telemetry you add later. Token velocity, cost per
account, burst detection, and model mix all derive from it. A score-only
integration asks a question whose evidence it declined to provide, and the
scores it gets back will be thin for as long as that lasts.

It is also the one call in the SDK that **never fails open**: telemetry you
silently drop is telemetry you never notice missing. Handle its errors, retry it
with an `event_id`, or queue it — but do not swallow it.

## Reading the response

```ts
{
  score: 0.83,            // calibrated [0,1]; 0 = clean
  tier: "high",           // low, medium or high; use it for reporting
  reasons: ["machine_paced", "birth_cohort"],
  baseline_ready: true,
  shadow_mode: false,
  deep_mode_active: false,
}
```

**The score is always real.** Unlike registration screening, `inference.score()`
never masks or pins its verdict — there is no warm-up window in which it is safe
to act on the response without thinking.

Two advisory flags come with it:

- **`baseline_ready: true`**: we are actively scoring.
- **`shadow_mode: true`**: shadow mode is on for your account, not per end-user.
  With the Action Policy on, it follows the policy's own shadow setting, which
  can end before warm-up does or run past it. The verdict is still the real one,
  and a suppressed policy block shows as `action: "allow"` with the block in
  `policy_action`. A manual block or enforced spend cap is not suppressed. Do not
  use these flags to hold back a block: refuse when `blocked` is true or `action`
  is `block`, as in the example above. On an idempotent replay `baseline_ready`
  reads `false`; `blocked` and the stored policy `action` are restored, except
  that an older server without the Action Policy can replay a blocked call with
  `blocked: false`. The block's code (`account_blocked`, or one starting with
  `spend_cap_exceeded`) is still in `reasons`, so on a `duplicate: true`
  response refuse on those codes too.

`algorithm`, `algorithm_version` and `service_version` are diagnostics. Log
them; do not branch on them. They are opaque strings and new values can appear
without a version bump.

## Reasons

`reasons` names the contributing factors from the scoring algorithm, plus any operational codes. They are for your logs and for support conversations. Log the
full array; it can include operational codes. To decide whether to deny, use
`action` and `blocked`, and log `tier` for review.

**The set is open.** Reasons are produced by the scoring algorithm running
server-side, which ships independently of the SDK, so a code you have never seen
can arrive in a response without an SDK release and without an API version bump.
The `ReasonCode` type accepts any string for exactly that reason. Never write an
exhaustive `switch` over it; it will fall through in production, on the day a new
signal ships, on the accounts that triggered it.

That is also why the tables below are a *reference for looking a code up*, not a
contract. If you see one that is not here, it is new rather than wrong — log it
and ask us.

### Account behaviour

The ordinary case: the algorithm's own findings. This is the group that grows.

| Reason | What it means |
| --- | --- |
| `machine_paced` | Request timing with no human rhythm — bursts, sub-second cadence, or never idle |
| `hidden_telemetry` | Context that should be present is missing or unusable, e.g. an absent or non-routable client IP |
| `birth_cohort` | One of a set of accounts created together and behaving as a set |
| `probing` | Enumerating models or capabilities rather than using them |
| `resource_shape` | The size and shape of requests reads as extraction rather than use |
| `value_extraction` | Cost accrued fast, or far faster than the account's own estimates implied |
| `resource_extraction` | Sustained high token throughput |
| `datacenter_origin` | The request came from hosting or cloud address space rather than a consumer network |
| `account_risk` | Risk in the account context **you sent us** — unverified email, no payment instrument, prior chargeback |
| `synthetic_noop` | Traffic with the shape of a health check or generated load rather than real use |

### Operational

These do not come from the algorithm. Each means something overrode or replaced
the verdict, so most of them lead the list when present, and any codes after
them may belong to a score that was not the one acted on.

`reputation_discount` is the exception: it is **appended**, not prepended, so it
arrives last. Scan the whole array for operational codes rather than checking
`reasons[0]`.

| Reason | What it means |
| --- | --- |
| `account_blocked` | You blocked this account; the verdict reflects your decision, not ours |
| `spend_cap_exceeded:account` | The account's spend cap is tripped |
| `spend_cap_exceeded:org` | The organisation's spend cap is tripped |
| `scoring_unavailable` | Scoring did not run. **Fail-open**: the response is a clean verdict that means "no opinion", not "clean account" |
| `reputation_discount` | An established good history pulled the score down |

### Browser signals

Present only when a verified sensor token was fused into this score. If you have
not deployed `@vectoral-labs/browser`, you will never see one.

`webdriver_present`, `automation_signature`, `headless_browser`,
`no_accept_languages`, `missing_chrome_object`, `no_human_interaction`,
`no_pointer_activity`, `cursor_teleport`, `thin_fingerprint`.

> Registration screening has its **own, separate** reason vocabulary — a
> `registrations.score()` verdict never returns a code from this page. See
> [registration screening](registration-screening.md).

## What to send

| Field | Why it matters |
| --- | --- |
| `account_id` | Required. The join key for all scoring history — stable per end user, not per session |
| `request.ip` | The IP **your server** observed, from your trusted proxy header. A browser-reported IP is worth nothing |
| `session_id` | Stored for forensic correlation. The SDK also sends it as the prompt fingerprint's `conversation_key`, in either mode (ids over 256 UTF-8 bytes are hashed down). Without a `session_id` the SDK sends no key |
| `request.model_requested` | Model-mix features |
| `request.estimated_prompt_tokens` | Cost projection before the call |
| `account.first_seen` | Account age; sharply improves early scoring |
| `request.session_signals` | Behavioural shape — see below |

### What actually goes on the wire

Every field above is sent as you supply it. That is obvious for `account_id` and
`request.ip`, and easy to forget for the free-form ones — `account.subscription_tier`
is your own label, transmitted verbatim, so `"trial_restricted"` leaves your
network as those exact characters.

It matters if anything on your egress path inspects outgoing request bodies. A
DLP rule or prompt-leak self-check that scans for words from the user's prompt
will match a label that happens to share one, and blame the SDK for a leak that
did not happen. Prefer stable internal labels, and never put user-supplied text
in these fields.

The local fingerprint input is the exception that matters.
`prompt_text_to_fingerprint` is **always** stripped before the request is built,
whether or not fingerprinting is configured. An explicit `request.prompt_text`
(Deep Mode) is not stripped and is sent as you set it. Verify it on your own wire
if you like.

What is *not* unconditional is the fingerprint. One is computed and attached only
when the call actually carries text, fingerprinting has not been switched off
(`fingerprint: { enabled: false }`), and that text clears the minimum length: 8 words, or about 12 Chinese or Korean
characters (24 kana). That
describes the block the client computes. A `request.prompt_fingerprint` you
build yourself and pass in is sent as is, even when the client is switched off or
holds a different salt.
Below it there is not enough to hash stably, so nothing is sent rather
than something noisy. With no salt configured the block is unsalted; with a
salt and `saltId` it is salted. See [fingerprinting](fingerprinting.md).

### `session_signals` has three states, not two

Omitting the block and sending `{}` mean different things:

- **absent** — session-derived signals are skipped entirely.
- **present** — they participate, even if every field inside is zero.

And `interaction_events_count: 0` is not "no data"; it is a meaningful
scripted-shaped signal. Send the block when you can measure it, omit it when you
cannot, and do not fill it with zeros to look complete.

## Prompt fingerprinting

On by default for eligible `prompt_text_to_fingerprint` input. Pass the user's
message in `request.prompt_text_to_fingerprint` to check for prompt reuse. The
text never leaves your process:

```ts
request: { prompt_text_to_fingerprint: userPrompt }
```

See [fingerprinting](fingerprinting.md) and [salts](salts.md).

## Labels

```ts
await vectoral.labels.fraud("user_abc123", "chargeback, 2026-09-14");
await vectoral.labels.legitimate("user_def456");
```

Report the verdicts you reach yourself — chargebacks, bans, support
resolutions. **Label legitimate accounts too.** A corpus of only-fraud labels
teaches a model nothing about where the boundary is.
