# Changelog

Both packages are versioned together. Dates are ISO-8601.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the project follows [Semantic Versioning](https://semver.org/) — with the usual
`0.x` caveat that minor bumps may break.

## [Unreleased]

### Added

- `@vectoral-labs/sdk`: unsalted prompt fingerprints. New exports
  `promptFingerprintBlock(text, opts?)`, which returns the ready-to-send
  `prompt_fingerprint` block (unsalted without a salt, salted with
  `{ salt, saltId }`, `undefined` under the 8-token floor), and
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
- `@vectoral-labs/browser`: standalone `<script>` build of the device fingerprint
  (`dist/vectoral-fingerprint.js`, also reachable as the `./standalone` export).
  Exposes `window.vectoralFp`, reads `data-site-key` off its own script tag, and
  produces the same salted value as the npm entry point. Posts nothing.
- Apache-2.0 license, CI, and package metadata required to publish.
- Release workflow using npm trusted publishing (OIDC). No `NPM_TOKEN` exists in
  the repository or its secrets; provenance attestations are generated
  automatically, tying each tarball to the commit and workflow that built it.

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
- `@vectoral-labs/sdk`: `ScoreResponse` now types `action`, `action_reason` and
  `policy_action`.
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
