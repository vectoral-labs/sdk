# TypeScript quickstart

Two packages. Which one you need depends on where the code runs.

```bash
npm install @vectoral-labs/sdk       # your server
npm install @vectoral-labs/browser   # your signup/app pages
```

> **`0.x`, and the API surface may still move.** Both packages publish to
> `latest`, so a plain install works — but pin an exact version if you need
> stability across releases. See [Status](../../README.md#status).

## Server, in three lines

```ts
import { Vectoral } from "@vectoral-labs/sdk";

const vectoral = new Vectoral({ apiKey: process.env.VECTORAL_API_KEY });

const verdict = await vectoral.registrations.score({ email, ip: req.ip });
```

`apiKey` falls back to `VECTORAL_API_KEY` and `baseUrl` to `VECTORAL_BASE_URL`,
so a typical app passes neither. `baseUrl` is **your deployment's endpoint** — the
hosted `https://api.vectoral.cloud` unless you self-host or serve a custom domain;
your Vectoral dashboard shows it.

## Configuration

```ts
const vectoral = new Vectoral({
  apiKey: process.env.VECTORAL_API_KEY,   // or VECTORAL_API_KEY
  baseUrl: process.env.VECTORAL_BASE_URL, // your deployment's endpoint
  timeoutMs: 5000,
  retries: 2,                             // only for calls with an event_id
  failOpen: true,                         // scoring calls degrade, never throw
  onError: (err, context) => logger.warn({ err, context }, "vectoral degraded"),
  // No fingerprint option: calls that pass prompt_text_to_fingerprint send the
  // unsalted block. To use a salt, set VECTORAL_FINGERPRINT_SALT and
  // VECTORAL_FINGERPRINT_SALT_ID (read automatically) or pass
  // fingerprint: { salt, saltId }. See docs/concepts/salts.md.
});
```

Self-hosted deployments running in header auth mode pass `customerId` instead of
`apiKey`. Passing both throws.

### Environment variables

| Variable | Used for |
| --- | --- |
| `VECTORAL_API_KEY` | Secret API key (`vg_live_…`) |
| `VECTORAL_BASE_URL` | Your deployment's API base URL; defaults to the hosted `https://api.vectoral.cloud` |
| `VECTORAL_FINGERPRINT_SALT` | Optional secret salt. Leave both salt variables unset for the unsalted default; set both to use a salt. An incomplete pair turns automatic fingerprinting off with a warning |
| `VECTORAL_FINGERPRINT_SALT_ID` | Your name for that salt's era, e.g. `acme-2026-09`; required with the salt |

## Browser, in three lines

```js
import { signupSignals, trackForm } from "@vectoral-labs/browser";

const tracker = trackForm(document.querySelector("#signup"));
// at submit:
const signals = await signupSignals({ siteKey: "pk_live_abc", form: tracker });
```

POST `signals` to **your own** endpoint, never to Vectoral. Your backend spreads
it into the score call, where the IP it observed is added.

## Runtime support

- **`@vectoral-labs/sdk`** — Node 20+, Deno, Bun, and edge runtimes. Needs a global
  `fetch`, or pass one via the `fetch` option. ESM and CJS builds ship.
- **`@vectoral-labs/browser`** — any modern browser. No dependencies, no Node
  builtins, side-effect free. `deviceFingerprint()` prefers SubtleCrypto and
  falls back on insecure origins.

## Where to go next

- [Server SDK reference](server-sdk.md)
- [Browser SDK reference](browser-sdk.md)
- [Recipe: signup flow](recipes/signup-flow.md) — browser through to label
- [Recipe: inference flow](recipes/inference-flow.md)
- [Salts](../concepts/salts.md): choosing a salt, or switching fingerprinting off
