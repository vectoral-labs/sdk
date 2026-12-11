# Changelog

Both packages are versioned together. Dates are ISO-8601.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
the project follows [Semantic Versioning](https://semver.org/) — with the usual
`0.x` caveat that minor bumps may break.

## [Unreleased]

### Added

- `@vectoral-labs/sdk`: `registrations.score()` now returns the Action Policy
  fields it used to drop: `action`, `action_reason`, `policy_action`,
  `step_up_fails` and `screening`, and the server's `degraded` array as
  `degraded_reasons`. The SDK's own boolean `degraded` is unchanged. Without
  these a signup flow could not enforce the Action Policy through the SDK.
  `action` is an open set and an unrecognised value means allow; the fail-open
  default now carries `action: "allow"` and `screening: { status: "unavailable" }`.
- `@vectoral-labs/sdk`: `inference.score()` types `action`, `action_reason`,
  `policy_action` and the `account` flag object (`flag_level`, `flag_reasons`,
  `flag_id`, `flag_since`, `flag_set_by`). The values were already passed
  through at runtime but were untyped. The fail-open default now carries
  `action: "allow"`.
- `@vectoral-labs/sdk`: exported types `RegistrationAction`, `ScoreAction`,
  `ActionReason`, `RegistrationScreening`, `ScreeningMatch`, `ScreeningStatus`,
  `DegradedFact`, `AccountFlagState`, `AccountFlagLevel` and `AccountFlagSetBy`.
  All are open sets (`| (string & {})`).
- `@vectoral-labs/browser`: standalone `<script>` build of the device fingerprint
  (`dist/vectoral-fingerprint.js`, also reachable as the `./standalone` export).
  Exposes `window.vectoralFp`, reads `data-site-key` off its own script tag, and
  produces the same salted value as the npm entry point. Posts nothing.
- Apache-2.0 license, CI, and package metadata required to publish.
- Release workflow using npm trusted publishing (OIDC). No `NPM_TOKEN` exists in
  the repository or its secrets; provenance attestations are generated
  automatically, tying each tarball to the commit and workflow that built it.

### Changed

- Docs and examples now enforce on `action` (unknown means allow) rather than on
  `tier`, and keep the `tier` form for orgs without an Action Policy.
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
