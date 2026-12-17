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
| `retries` | `2` | **Only applied to calls carrying an `event_id`** |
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

**Request** — `email` is the only required field. Also accepts `ip_hash`, `asn`,
`ip_country`, `declared_country`, `sensor_token`, `phone`, `username`,
`referrer`. See [registration screening](../concepts/registration-screening.md)
for what each is worth.

**Verdict**

| Field | Notes |
| --- | --- |
| `registration_id` | Pass to `identity.linkRegistration()`. `null` when `degraded` |
| `tier` | Open ordered scale. **Compare, never switch** |
| `score` | `[0,1]`. For logging, and for policy layered *on top of* `tier` — **`tier` is not determined by score alone and cannot be recomputed from it** ([why](../concepts/registration-screening.md#score-is-not-the-tier-and-you-cannot-recompute-one-from-the-other)) |
| `reasons` | Up to three, most significant first. Never `null` — `[]` instead |
| `duplicate` | True on an idempotent replay |
| `shadow_mode` | True during the warm-up window, when `tier` is pinned to `0`. A registration verdict carries no `action` or `policy_action` |
| `degraded` | **True when this is the SDK's fail-open default, not a real answer** |
| `error` | The underlying `VectoralError`, when `degraded` |

`RegistrationTier` exports `Allow: 0`, `Challenge: 1`, `StepUp: 2` as named
constants for comparison. It is not an exhaustive enum.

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
`baseline_ready`, `shadow_mode`, `deep_mode_active`, and on a fail-open failure
`degraded: true`.

For inference scoring, `shadow_mode` is true while shadow mode is on for your
account. With the Action Policy on, it follows the policy's shadow setting rather
than the warm-up window. In that state a policy block the server would have made
is suppressed: `action` is `"allow"` and `policy_action` holds the block.
`action`, `action_reason` and `policy_action` come back only from
`inference.score()`; a registration verdict has none of them. A manual block or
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

**Never fails open** — handle or queue its errors. Omit `inference_cost_usd`
and the server computes cost from its own rate table, but only when a token
count is present and non-zero. Omit all three and a cost of `0` is recorded,
which reads as zero-value evidence — send a token count or an explicit cost.

Token counts have three states, not two. Omitted means "not measured"; `0` is
real evidence, and a zero completion count is a tell for synthetic traffic. Do
not coalesce a missing count to zero — for a modality that produces no
completion (embeddings, tts, stt, rerank) that asserts a fraud signal. Omit the
field instead.

## `vectoral.identity`

### `.record(event) → Promise<OkResponse>`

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

### `.linkRegistration(accountId, registrationId, extra?) → Promise<OkResponse>`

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
when the text is under the 8-token floor. Without `salt` it is the unsalted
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
