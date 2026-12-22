# Changelog

Both packages are versioned together. Dates are ISO-8601.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the project follows [Semantic Versioning](https://semver.org/) — with the usual
`0.x` caveat that minor bumps may break.

## [Unreleased]

### Added

- `@vectoral-labs/sdk`: `identity.sendAccountEvent(event)` and
  `identity.sendAccountEvents(events)` record typed account events. An event
  takes `accountId`, `eventType`, `eventId`, `occurredAt` (a `Date` or an RFC
  3339 string), `data` (a JSON object, which requires `eventId`), `ip`,
  `userAgent`, `context`, `subsidy` (a `subsidy_granted` event's grant) and
  `promo` (a `promo_credit_denied` event's refused credit); the SDK sends them in snake_case. The batch form
  takes up to 100 events and returns a result per event, in order. The card-number
  guard runs on `context` and on every string, key and number of `data`, `subsidy` and `promo`: a
  suspected field is dropped and reported in `warnings`, and the rest of the
  event is sent. `data` that is null or an array, and a batch element that is
  not an object, are refused before any request with a `TypeError`. New exports: `AccountEvent`, `AccountEventResponse`,
  `AccountEventsResponse`, `AccountEventResult`, `AccountEventWarning`, `Subsidy`, `PromoCreditDenial`.

### Changed

- The vendored fingerprint test vectors now include the normative
  implementation's Chinese, Japanese and Korean cases and its two final-sigma
  cases, plus three public cases with supplementary-plane CJK characters. No
  code changes: 0.3.0 already reproduces all of them.

## [0.3.0]

`@vectoral-labs/sdk` catches up with the API: the Action Policy, account flags,
sanctions screening, the registration follow-up calls, and webhooks. Apart from the
prompt fingerprint default (under Changed), everything is additive. No method
or field from 0.2.0 was renamed, removed or retyped.
`@vectoral-labs/browser` has no changes and moves to 0.3.0 because both packages
share a version.

### Added

- `@vectoral-labs/sdk`: unsalted prompt fingerprints. New exports
  `promptFingerprintBlock(text, opts?)`, which returns the ready-to-send
  `prompt_fingerprint` block (unsalted without a salt, salted with
  `{ salt, saltId }`, `undefined` under the minimum length), and
  `computeUnsaltedFingerprint(text)`. The unsalted block uses `salt_id`
  `vectoral:unsalted-v1`, seeds every hash with the global seed, sets
  `simhash_global` equal to `simhash`. Both kinds of block take a
  `conversation_key`: the `conversationKey` option (the client sends your
  `session_id`), else a hash of the new `firstUserMessage` option, else none. A
  salted block hashes with its salt, an unsalted one with the global seed
  (`unsaltedConversationKey`, also exported), and an id over 256 UTF-8 bytes is
  replaced with `c_` plus a hash of it so the server does not drop the block.
  Verified
  against the public cross-language vectors, vendored as
  `fingerprint-test-vectors.json`.
- `inference.score()` returns `action`, `action_reason` and `policy_action`
  when the Action Policy is on for your organisation, and `account` (the flag
  state: `flag_level`, `flag_reasons`, `flag_id`, `flag_since`, `flag_set_by`)
  when account flags are on. The request accepts `request.asn` and
  `request.ip_country`.
- `registrations.score()` returns the whole verdict. 0.2.0 rebuilt it field by
  field and dropped `action`, `action_reason`, `policy_action`,
  `step_up_fails` and `screening`; they now come through, along with any field
  the API adds later. The API's `degraded` list arrives as `degraded_facts`,
  because `degraded` already means "the SDK failed open" and keeps that
  meaning. The request accepts `identity` for sanctions screening.
- `registrations.get()`, `reportStepUp()`, `label()`, `getScreening()`,
  `createClearance()` and `revokeClearance()`, for `GET /v1/registrations/{id}`,
  `POST …/step-up`, `POST …/label`, `GET …/screening`, and `POST`/`DELETE
  …/screening/clearances`.
- `labels.submit()` accepts `event_id`, `flag_id`, `reason_code` and
  `cleared_reasons`, and returns `flag` when the label settled a flag.
  `fraud()` and `legitimate()` take the same fields as a third argument.
- `sensor.verify()` for `POST /v1/sensor/verify`, with an optional `action`.
  Servers that check it refuse a token minted for another action with a 400
  (`token action mismatch`).
- `flags.list()`, `flags.iterate()` (follows `next_cursor`) and `flags.get()`.
- `accounts.list()`, `get()`, `scores()`, `setContext()`, `recordCommerce()`
  and `stats()`.
- `imports.send()` and `imports.get()` for `POST /v1/import` and its status;
  `data.status()` and `data.integrationStatus()`. Imported `score` events are
  prepared like `inference.score()` requests: `prompt_text_to_fingerprint` is
  stripped and fingerprinted with your salt. Score history types allow the
  `tier: ""` an imported row has until it is scored.
- `verifyWebhookSignature()`, `parseWebhook()` and `signWebhookPayload()` for
  the `x-vectoral-signature` scheme, tested against vectors produced by the
  server's own signer. Typed envelopes for every webhook event, and
  `isWebhookEvent()` to narrow one.
- Types for the open value sets (`Action`, `ActionReason`, `FlagLevel`,
  `FlagReason`, `SensorDecision` and the rest). Each includes `string`, so a
  value added to the API later type-checks and passes through untouched.
- Account context: `account.context` (on `inference.score()`, imported score
  events and `accounts.setContext()`) and `identity.record()`'s new `context`
  take the trial, card and risk-hint fields: `trial_started_at`,
  `trial_credit_remaining`, `card_on_file`, `card_funding`, `card_country`,
  `customer_scoped_payment_identifier`, `issuer_payment_account_reference` and
  `customer_risk_hints`. `identity.record()` accepts the `trial_started` and
  `payment_method_added` event types. Omitted fields are omitted from the body.
- A card-number guard on every path that carries account context. A value that
  looks like a card number (13 to 19 digits starting 2 to 6 that pass Luhn) is
  dropped before the request leaves your process, and the result's `warnings`
  names the field, never the value. `inference.score()`, `identity.record()` and
  `accounts.setContext()` now return `warnings`. `imports.send()` guards every
  imported score event's `account` and identity event's `context`, and reports
  each drop through `onWarning`. Mis-cased or repeated keys (`Events`,
  `Account`, `Context`, an identifier's `Value`, a hint's `Type`) are collapsed
  at every depth the way the server decodes them, last one winning, so none can carry a value around the guard. `imports.send()` throws
  `ImportValidationError` for a batch without 1 to 1,000 events. A hint index in `warnings` is always the
  hint's position in your list, the server's included. Tested against the same
  vectors as the server-side check.
- `request.ad.eligible` on `inference.score()` and the `ad_eligible`,
  `ad_requested`, `ad_filled` and `ad_shown` fields on `inference.postCall()`.
- `ads.sendTurns()` for `POST /v1/events/ad-turns`: per-turn ad counts, up to 500
  turns per call. It validates the batch with the server's rules before sending
  and throws `AdTurnValidationError` for one the server would refuse, naming the
  same field the server would, with `null` treated as omitted. It is
  retried only with `{ retryOnBusy: true }`, because the last turn received wins
  and a retry could overwrite a newer count. A `503 queue_full` throws a
  `VectoralError` with `retryAfterMs`.

### Changed

- `@vectoral-labs/sdk`: **prompt fingerprinting is now on by default, and the
  default block is unsalted (a change from 0.2.0).** In 0.2.0 a
  client with no fingerprint config stripped `prompt_text_to_fingerprint` and
  sent nothing. Now, when a score call carries that field and you have not
  configured a salt, the client sends the unsalted `vectoral:unsalted-v1` block.
  The prompt text still never leaves the process, but anyone with a guessed
  prompt can compute the same unsalted hashes and compare them. To stop the
  client computing one, set `fingerprint: { enabled: false }`, or stop passing
  `prompt_text_to_fingerprint`. A `request.prompt_fingerprint` you pass in
  yourself is always sent as is, as in 0.2.0. For a salted block, which makes a
  guessed prompt harder to check, pass `fingerprint: { salt, saltId }`.
  `fingerprint.enabled` is no longer required, and `vectoral.fingerprintingActive`
  is now true by default.
- `@vectoral-labs/sdk`: **salted clients that send no `session_id` now send no
  `conversation_key`.** In 0.2.0 the client hashed the prompt text into a
  conversation key when `session_id` was absent. That key changed with every turn
  of a growing chat, so the client no longer derives one. To keep a conversation
  key, send a stable `session_id` on every score call, or precompute the block
  with `promptFingerprintBlock(text, { salt, saltId, firstUserMessage })` and pass
  it as `request.prompt_fingerprint`. Unsalted clients behave the same way.
- `@vectoral-labs/sdk`: **`fingerprint: { enabled: true }` still means salted
  mode.** If you write `enabled: true`, or pass `salt`/`saltId` keys or set the
  `VECTORAL_FINGERPRINT_SALT*` variables, and the salt or `saltId` ends up
  missing or empty (for example an unset environment variable in a deploy), the
  client turns fingerprinting off and warns, as 0.2.0 did. An `undefined` value
  first falls back to the standard `VECTORAL_FINGERPRINT_SALT*` variable, as in
  0.2.0. It never falls back to the unsalted block. For the unsalted block,
  remove the `fingerprint` config and unset both standard variables.
- `@vectoral-labs/sdk`: the lowercase prefix `vectoral:` is reserved for salt
  IDs. The server accepts `vectoral:unsalted-v1` only for the standard unsalted
  block, so choose a different prefix for your own IDs. A `saltId` starting with
  it turns the client's fingerprinting off with a warning, and
  `promptFingerprintBlock` throws.
- `@vectoral-labs/sdk`: `suggestSaltId()` now ends in a random suffix
  (`s_2026_09_3fa1`) and draws a fresh suffix on each call; in 0.2.0 it returned
  `s_2026_09` for the whole month. Vectoral groups fingerprints by salt
  ID, so two salts made in the same month need different IDs. Store the
  generated ID with the salt instead of computing it independently on each
  server. The suffix is four hex digits, so a repeat is possible: check that the
  ID is not one you have already used.
- `@vectoral-labs/sdk`: more Chinese, Japanese and Korean prompts are now
  fingerprinted, salted or unsalted. Text with fewer than 8 whitespace-separated words that contains
  CJK characters is measured by character: about 12 Chinese or Korean
  characters, or 24 kana, count as 8 words. The characters that count are the
  Han, Hiragana, Katakana and Hangul letters of Unicode 16.0. Such a text gets
  a fingerprint only if all of it fits the 32 KiB input cap, about 8,000
  unspaced Chinese characters. Fingerprints of text that already had one are
  unchanged, as is text without CJK characters.
- Reads (`GET`) and `sensor.verify()` are retried on transient failures. Writes
  keep the 0.2.0 rule: retried only with an `event_id`. That now covers
  `labels.submit()` with an `event_id`, `accounts.recordCommerce()` and
  `imports.send()`. `inference.score()` is still never retried.
- `registrations.score()` with `deadline_ms` keeps its HTTP timeout at least
  1,000 ms above the deadline, up from 300. The server's domain rules and save
  run outside `deadline_ms` and can take about 750 ms, so the old margin could
  abort a signup the server was about to answer.

### Fixed

- The `ReasonCode` comment said the browser reason codes come from
  `@vectoral-labs/browser`. They come from the CDN browser sensor's token.

## [0.2.0] — 2026-09-25

### Added

- `@vectoral-labs/browser`: standalone `<script>` build of the device fingerprint
  (`dist/vectoral-fingerprint.js`, also reachable as the `./standalone` export).
  Exposes `window.vectoralFp`, reads `data-site-key` off its own script tag, and
  produces the same salted value as the npm entry point. Posts nothing.
- Apache-2.0 license, CI, and package metadata required to publish.
- Release workflow using npm trusted publishing (OIDC). No `NPM_TOKEN` exists in
  the repository or its secrets; provenance attestations are generated
  automatically, tying each tarball to the commit and workflow that built it.

### Changed

- **Minimum Node is now 20.** It was declared as 18, but the test toolchain
  never ran there: vitest 4 pulls in rolldown, which imports `styleText` from
  `node:util` — added in Node 20.12 and absent from every 18.x. Node 18 reached
  end of life on 2025-04-30, so the floor moves rather than the toolchain.
- `@vectoral-labs/browser`: `signupSignals().client.webdriver` is now **optional**. It
  is present only when the browser actually reported `navigator.webdriver`;
  previously an unmeasured value was reported as a measured `false`.
- `@vectoral-labs/sdk`: `deadline_ms` now raises the HTTP timeout as a floor rather
  than replacing it, so it can no longer reduce a `timeoutMs` you configured.
- `@vectoral-labs/sdk`: an explicit `customerId` now wins over a `VECTORAL_API_KEY`
  found in the environment, instead of throwing "not both".

### Fixed

- `@vectoral-labs/sdk`: the request timeout was cleared once response headers
  arrived, so a server that stalled mid-body hung the call indefinitely.
- `@vectoral-labs/sdk`: scoring calls returned unvalidated 2xx bodies. A malformed
  response read as a clean verdict with `degraded` unset; it now degrades.
- `@vectoral-labs/sdk`: `postCall`, `identity.record`, and `labels.submit` accepted
  any 2xx JSON as an acknowledgement, silently dropping writes.
- `@vectoral-labs/sdk`: a throwing `onError` callback could reject a call that was
  supposed to fail open.
- `@vectoral-labs/sdk`: `prepare()` silently overwrote a caller-supplied
  `prompt_fingerprint`, and never warned when `prompt_text_to_fingerprint` was
  passed with fingerprinting unconfigured.

## [0.1.0] — 2026-09-15

Initial prototype. Unpublished.
