# Recipe: the inference flow

Score before inference and report actual usage after the model responds.

## The wrapper

```ts
import { Vectoral, VectoralError } from "@vectoral-labs/sdk";
import type { PostCallEvent } from "@vectoral-labs/sdk";

const vectoral = new Vectoral({
  apiKey: process.env.VECTORAL_API_KEY,
  // No fingerprint option: with no salt variables set, the SDK sends the
  // unsalted block. To use a salt, pass fingerprint: { salt, saltId } or set
  // VECTORAL_FINGERPRINT_SALT and VECTORAL_FINGERPRINT_SALT_ID.
  onError: (err, context) => logger.warn({ err, context }, "vectoral degraded"),
});

export async function guardedCompletion(req: Request, prompt: string) {
  const accountId = req.user.id;
  const sessionId = req.session.id;

  const verdict = await vectoral.inference.score({
    account_id: accountId,
    session_id: sessionId,
    account: {
      first_seen: req.user.createdAt.toISOString(),
      subscription_tier: req.user.plan,
    },
    request: {
      ip: req.ip,                              // observed by YOUR server
      user_agent: req.get("user-agent"),
      model_requested: MODEL,
      estimated_prompt_tokens: estimateTokens(prompt),
      session_signals: {
        ms_since_last_request: Date.now() - req.session.lastRequestAt,
        // Count what YOUR server recorded. Every other field in this block is
        // server-derived; this one used to come straight off the request body,
        // and it is the signal that separates scripted traffic from human —
        // so a caller could inflate it to look human and lower its own score.
        interaction_events_count: req.session.interactionEvents,
        is_first_request_in_session: req.session.requestCount === 0,
      },
      prompt_text_to_fingerprint: prompt,      // hashed locally, never sent
    },
  });

  // Refuse on the returned decision, whatever `baseline_ready` says. `blocked`
  // covers a manual block or a tripped spend cap; `action` is your Action
  // Policy's decision. Log `tier` for review. With no Action Policy, follow
  // your organisation's approved enforcement policy.
  if (verdict.blocked || verdict.action === "block") {
    throw new AbuseError(verdict.reasons);
  }
  // A replay (`duplicate: true`) from an older server without the Action
  // Policy can say `blocked: false` for a blocked account. The block still
  // names itself in `reasons`, so check those on a replay too.
  if (
    verdict.duplicate &&
    verdict.reasons.some((r) => r === "account_blocked" || r.startsWith("spend_cap_exceeded"))
  ) {
    throw new AbuseError(verdict.reasons);
  }

  const started = Date.now();
  const completion = await llm.complete({ model: MODEL, prompt });

  await reportUsage({
    account_id: accountId,
    session_id: sessionId,
    model: MODEL,
    prompt_tokens: completion.usage.input_tokens,
    completion_tokens: completion.usage.output_tokens,
    latency_ms: Date.now() - started,
    event_id: req.id,
  });

  return completion;
}
```

## Reporting usage without losing it

`postCall()` never fails open, which is the point: it is the evidence every
later score is computed from. Do not wrap it in a bare `catch {}`.

```ts
async function reportUsage(event: PostCallEvent) {
  try {
    await vectoral.inference.postCall(event);
  } catch (err) {
    if (err instanceof VectoralError && err.transient) {
      // `event_id` makes the replay safe — the server dedupes it.
      await telemetryQueue.enqueue(event);
    } else {
      logger.error({ err, event }, "post-call telemetry rejected");
    }
  }
}
```

Reporting usage is also the one place worth doing out-of-band if your latency
budget is tight: it happens after the user already has their answer.

## Enforcement, carefully

Refuse on the decision the server returns, as in the wrapper: `blocked` is true,
or `action` is `block`. Do not gate that decision on `baseline_ready`. A policy
can be live before warm-up ends, and a block that waits for `baseline_ready`
lets the request through. In policy shadow mode a block the policy would have
made is suppressed: `action` is `allow` and `policy_action` shows the block. That
is the only case where the two fields differ like that. An ordinary allow has no
`policy_action`, and a manual block or an enforced spend cap stays live in shadow
mode, so `blocked` is still `true`. The same check is therefore safe to deploy
before you enforce.

**Replays.** If you send an `event_id` and your own caller retries, the second
response is a replay of the stored verdict, flagged `duplicate: true`. A replay
carries the stored `blocked` state and the stored policy `action` when there was
one. On an older server without the Action Policy, a replayed block can say
`blocked: false`, which is why the recipe also checks `reasons` on a replay. A
replay does not restore `baseline_ready`,
which reads `false`, another reason not to gate on it. Keep `score()`'s
no-retry behaviour separate from this: the SDK never retries `score()`
internally, even with an `event_id`, because a timed-out call may still have been
recorded.

`tier` is for reporting and review. Do not enforce on it: a `medium` tier is a
rate-limit decision, not a fraud decision, and your policy already says what to
do.

### Every signal you send should be one you measured

The verdict is only as trustworthy as its inputs, and a verdict that gates
enforcement is worth attacking. `session_signals` is the exposed surface:
`interaction_events_count` is what distinguishes scripted traffic from human,
so a caller who can set it can lower their own score.

Take these from server-side session state, never from the request body. If a
value genuinely has to come from the client, clamp it to a sane range and treat
it as a hint rather than evidence:

```ts
const events = Math.min(Math.max(Number(req.body.interactionEvents) || 0, 0), 500);
```

The same applies to anything the browser reports —
[`registration screening`](../../concepts/registration-screening.md) makes the
point for `client.fingerprint_anomaly`, and the signup recipe's
`sanitizeClient()` is the pattern.

Start by logging the distribution of `score` against your own outcomes. Enforce
only once you have seen it.

## Login events

Cheap, high-signal, and not per-request:

```ts
await vectoral.identity.record({
  account_id: user.id,
  event_type: "login",
  ip: req.ip,
  event_id: `login-${session.id}`,
});
```

Dedupe on your side — once per session per IP is the intent. Use the same IP
shape here as on `inference.score()`: mixing raw addresses on one and `ip_hash`
tokens on the other splits your own sybil graph.
