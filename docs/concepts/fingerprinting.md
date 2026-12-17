# Fingerprinting

Two unrelated things share the name. Keeping them apart matters, because they
run in different places, carry different trust, and use different salts.

| | Device fingerprint | Prompt fingerprint |
| --- | --- | --- |
| Identifies | a browser | a piece of text |
| Runs in | the browser (`@vectoral-labs/browser`) | your server (`@vectoral-labs/sdk`) |
| Salt | publishable site key | none by default; optional private salt |
| Answers | "have I seen this device before?" | "have I seen this prompt before?" |
| Trust | soft — attacker-controlled | strong — computed by you |

## Device fingerprints

```js
import { deviceFingerprint } from "@vectoral-labs/browser";
const { fingerprint, strong, coverage } = await deviceFingerprint({
  siteKey: "pk_live_abc",
});
// fingerprint -> "fp_9c1e4a7b…"
```

No bundler? The same function ships as a standalone `<script>` tag — see the
[browser SDK reference](../typescript/browser-sdk.md#standalone-build--no-bundler).

Send it to your backend, which forwards it as `device_fingerprint`. It is the
optional field on a registration that lets Vectoral associate signups from the
same device. Send a stable device ID when you have one.

Vectoral never interprets the value, only compares it — so any stable
client-side identifier you already compute works just as well. It only needs to
be consistent with itself. Do not send anything that identifies a person.

### Stability is the design constraint

An identifier that churns is worse than none: it resets for every legitimate
user while costing an attacker nothing. So the components are chosen for
stability as much as for entropy, and three obvious ones are deliberately
excluded:

- **the full user-agent string and browser version** — changes on every browser
  update, which would reset every honest user's fingerprint roughly monthly.
  Brand *names* are included; versions are stripped.
- **window size and `devicePixelRatio`** — change with zoom and window dragging.
- **`navigator.plugins` contents** — empty on modern browsers; no signal left.

What remains: platform, brand names, language, timezone, screen geometry,
hardware concurrency, device memory, touch points, WebGL vendor/renderer, and a
canvas rendering.

### What the result tells you beyond the value

- `strong: false` means SubtleCrypto was unavailable (an insecure context) and a
  non-cryptographic fallback hash was used. The value is still stable and still
  comparable — it is just cheap to reverse, so do not treat it as a privacy
  boundary. If you see this in production, you are serving over `http://`.
- `coverage: { present, total }` counts how many components resolved. A very low
  count is itself a signal: it means a hardened or headless browser. Log it.

### Trust

The fingerprint is computed on the abuser's machine. It can be forged, replayed,
or stripped. Treat it as a **correlation key, not evidence** — it says two
signups came from the same browser, not that either was fraudulent. See
[salts](salts.md) for why no amount of client-side secrecy would change this.

## Prompt fingerprints

A digest of prompt text, computed on your server. Vectoral compares fingerprints
to find similar prompts across accounts, and the prompt text itself never leaves
your process. Fingerprint the user-authored messages of the request in order,
leaving out system and assistant turns.

```ts
// Fingerprinting is on by default: with no salt configured the SDK sends the
// unsalted block.
const vectoral = new Vectoral({ apiKey: process.env.VECTORAL_API_KEY });

await vectoral.inference.score({
  account_id: "user_1",
  request: { prompt_text_to_fingerprint: userPrompt },  // never sent
});
```

`prompt_text_to_fingerprint` is a local-only input. The SDK strips it from the
outgoing body **unconditionally**, including when fingerprinting is switched
off, so a config change can never start leaking prompts. It is also entirely separate
from `prompt_text`, which is the Deep Mode field.

### What is computed

| Component | What it catches |
| --- | --- |
| `exact_hash` | the same normalized text, with digits kept as written, so prompts that differ only in a number get different `exact_hash` values |
| `simhash` | prompts with similar wording |
| `minhash` + `band_keys` | efficient near-duplicate lookup at scale |
| `conversation_key` | turns of the same conversation, so a multi-turn chat is not read as the same prompt repeated. Your `session_id` when you send one, otherwise a hash of the first user message you pass to `promptFingerprintBlock`, otherwise none |
| `simhash_global` | in the unsalted block, the same value as `simhash` |

By default the block is unsalted: every hash uses the same fixed seed and
`salt_id` is `vectoral:unsalted-v1`, so values match across the customers who
send it. A secret salt of your own is optional: kept secret, it makes a guessed
prompt harder to check against your salted fields. See [salts](salts.md). To
keep the turns of one chat together, send the same `session_id` on every turn.
With `promptFingerprintBlock`, pass the same `conversationKey` every turn or the
chat's first user message as `firstUserMessage`; the helper hashes it with your
salt when salted and with the global seed when unsalted. A `conversationKey` you
pass is sent as is, so keep it opaque.

Very short text produces **no fingerprint at all**. There is not enough
material for a stable digest, and a noisy one is worse than a missing one.

The floor is 8 whitespace-separated words. Chinese and Japanese are written
without spaces, so text containing Chinese, Japanese or Korean characters that
has fewer than 8 words is measured by character instead: about 12 Chinese or
Korean characters, or 24 Japanese kana, count as the same 8 words, and the two
can be mixed with each other and with spaced words. The characters that count
are the letters of the Han, Hiragana, Katakana and Hangul scripts as of Unicode
16.0. Iteration and length marks such as 々 and ー are not among them, and a
Hangul jamo on its own counts half as much as a syllable. Anything else attached
to those characters without a space (a Latin word, digits, punctuation) does not
count toward the floor.

Under 8 words, a text gets a fingerprint only if all of it fits the 32 KiB input
cap, both as words and with every character split out. That is about 8,000
unspaced Chinese characters; a longer one gets no fingerprint.

### Cross-language correctness

The TypeScript implementation is a port of the normative Go one. The port is
verified against golden vectors generated by Go, vendored at
`typescript/packages/sdk/src/fingerprint/testdata/fingerprint-test-vectors.json`
(unsalted and salted cases), and every vector must reproduce bit-exactly.
Implementers in other languages can use the same file and the recipe at
<https://docs.vectoral.com/integration/prompt-fingerprints>.

**On a mismatch, fix the TypeScript side.** Never regenerate the vectors from
TypeScript — they are the contract, and a fingerprint that disagrees across
languages is a fingerprint that matches nothing. Compare your output with the
published vectors and investigate any mismatch.

**One difference is temporary.** The Go implementation does not yet have the
character-based fallback for Chinese, Japanese and Korean described above, so
text under 8 words that this SDK now fingerprints is `too_short` there. The
golden vectors cover only the path both share. The fallback is pinned by this
SDK's own tests until the normative implementation adopts the same rule and the
vectors are re-synced.
