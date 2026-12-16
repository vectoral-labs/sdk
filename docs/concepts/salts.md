# Salts

A fingerprint is a one-way digest of something identifying — a browser's
configuration, a prompt's wording. The salt decides **who can compare two
fingerprints**. That is the only thing it does, and getting it wrong is either a
privacy leak or a detector that cannot detect.

There are three tiers, and the SDK uses a different one in each place.

| Tier | Salt | Who can compare | Used for |
| --- | --- | --- | --- |
| Scoped | publishable site key (`pk_live_…`) | you, and Vectoral on your behalf | device fingerprints, in the browser |
| Unsalted (default) | none | every customer who sends the unsalted block | prompt fingerprints, on your server |
| Confidential (optional) | secret salt you generate | you only | prompt fingerprints, on your server |

## Why the browser gets a publishable salt

`@vectoral-labs/browser` salts the device fingerprint with your **site key**, which is
public — it ships in your page source.

That is not an oversight. A secret shipped to the browser is not a secret; it is
a secret you have published and now believe in. Salting with the site key is
honest about what it buys, which is **scoping, not secrecy**: the same physical
device produces a different fingerprint for every Vectoral customer, so a
fingerprint leaked from your logs cannot be joined against another tenant's
users. It does not stop someone who has your site key from computing the
fingerprint of a device they control — and nothing shipped to the browser could.

The practical consequence: a device fingerprint is a **correlation key, not
evidence**. It tells you two signups came from the same browser. It does not
prove either was fraudulent, and it can be forged by anyone willing to run your
page in a modified browser. That is the right level of trust for it either way —
see [fingerprinting](fingerprinting.md).

```js
// The salt is the site key. No secret is involved and none is needed.
const { fingerprint } = await deviceFingerprint({ siteKey: "pk_live_abc" });
```

## Prompt fingerprints: unsalted by default, salted if you want it

The SDK sends the unsalted prompt fingerprint unless you give it a salt. Every
hash is seeded with the same fixed value, the block's `salt_id` is
`vectoral:unsalted-v1`, and `simhash_global` equals `simhash`. Because nothing
secret goes in, the same prompt gives the same fingerprint for every customer
who sends this block. That is how Vectoral can see one script running against
several victims.

The cost is that anyone who can guess a prompt can compute its fingerprint and
confirm the guess. Prompts are user-written text, and the space of plausible
ones is small, so a fingerprint of "write a cover letter for a marketing role"
is easy to check. For many products that is fine. If it is not, add a salt.

A salt is optional. With a secret salt only you hold, nobody without it can
confirm a prompt against the fingerprint, and your values stop being comparable
with other customers'. Vectoral never generates, sees or stores your
salt. You make it and keep it, and you choose the `saltId`, a name for the era
the salt belongs to:

```ts
// Default: no fingerprint config and no VECTORAL_FINGERPRINT_SALT* variables.
const vectoral = new Vectoral();

// Optional upgrade, option 1: set VECTORAL_FINGERPRINT_SALT and
// VECTORAL_FINGERPRINT_SALT_ID in the environment. The client reads them, so
// this same `new Vectoral()` now sends the salted block.

// Option 2: pass them in code.
const salted = new Vectoral({
  fingerprint: {
    salt: mySecretFromYourVault, // 128+ bits, secret
    saltId: "acme-2026-09",      // your name for this salt's era
  },
});
```

The client reads those two variables whenever they are set, so a deploy that
exports them is salted even if the code passes no `fingerprint` option. Writing
`salt: process.env.X` yourself is only needed for a variable with another name.
Each value you pass is resolved on its own: an `undefined` `salt` or `saltId`
falls back to `VECTORAL_FINGERPRINT_SALT` or `VECTORAL_FINGERPRINT_SALT_ID`
first, and only if that is also unset does the client treat the setup as failed
and turn fingerprinting off. An empty string does not fall back; it is a failed
setup straight away. So `{ salt: undefined, saltId: "local-era" }` uses the
environment salt under the ID `local-era`.

Prompt text never leaves your process. The SDK normalizes and hashes it
in-process and sends only the digest. `request.prompt_text_to_fingerprint` is
stripped from the outgoing body unconditionally, in either mode and with
fingerprinting switched off.

Generate a salt once, with `generateSalt()`, and store it in your secret
manager:

```ts
import { generateSalt, suggestSaltId } from "@vectoral-labs/sdk";
console.log(generateSalt(), suggestSaltId()); // -> 64 hex chars, "s_2026_09"
```

**Do not call `generateSalt()` at process start.** A salt minted per deploy makes
every previously stored fingerprint incomparable, which silently turns the
feature off while leaving it looking enabled.

## What `saltId` is for

`saltId` is a name you choose for the era a salt belongs to. It travels with
every fingerprint so the server never compares values across a
rotation — two digests of the same prompt under different salts are unrelated
numbers, and comparing them would produce noise, not matches.

You do not need to rotate on a schedule. Rotate when the salt is exposed, or
when your own policy says to. The cost of rotation is real: fingerprints under
the old salt cannot be matched against ones under the new, so detection quality
dips until enough new traffic accumulates. A convention like `s_2026_09` makes
that visible in logs; any stable string works.

## `shareGlobal`: a salted client that still shares one field

```ts
fingerprint: { shareGlobal: true, salt, saltId }
```

With a salt configured, `shareGlobal` additionally sends the unsalted global
SimHash in `simhash_global`, so a salted client can still be matched across
customers on that one field. The rest of the block stays salted.

What you give up is the confidentiality argument above for that field: anyone
who can guess a prompt can confirm it against `simhash_global`. A salted block
never sends `simhash_global` equal to its own `simhash`; if you want the fully
unsalted block, drop the salt instead.

`shareGlobal` together with `enabled: false` throws at construction. It
contradicts itself, and ignoring it silently would hide the mistake.

## Validation, and why it warns instead of throwing

Leaving the `fingerprint` option out entirely is a valid configuration: you get
the unsalted block. Once you signal that you want a salt (`enabled: true`, a
`salt` or `saltId` key, or either environment variable set), the SDK checks it
and refuses a missing or empty `salt` or `saltId`, a `saltId` starting with
`vectoral:` (reserved), a salt shorter than 32 characters, or a well-known
placeholder (`changeme`, `test`, …). In every case it **disables fingerprinting
with a warning rather than throwing**. It does not fall back to unsalted,
because someone who asked for a salt wanted the confidentiality that comes with
it. That includes `salt: process.env.MY_SALT` in a deploy where that variable is
unset and `VECTORAL_FINGERPRINT_SALT` is unset too: fingerprinting is off and a
warning says why. If the standard variable is set, an `undefined` value falls
back to it and the salted block is sent. To send the unsalted block, remove the
`fingerprint` config and unset both standard variables.

`promptFingerprintBlock(text, { salt, saltId })` follows the same rule with one
difference: it throws instead of warning, and it accepts both values being
`undefined` as "unsalted". It does not check salt length.

That asymmetry is deliberate. Fingerprinting is an enhancement; a score request
without one is merely less informed. A constructor that throws in production
because a salt was rotated badly is an outage. So misconfiguration costs you a
feature and a log line, never traffic.

Check `vectoral.fingerprintingActive` if you want to assert the feature is on.
It is `true` by default and turns `false` after `fingerprint: { enabled: false }`
or a rejected salt:

```ts
if (!vectoral.fingerprintingActive) {
  logger.error("prompt fingerprinting is off");
}
```

## Quick reference

- Browser code gets the **site key** and nothing else. If you are about to put a
  secret in a bundle, stop.
- The default prompt fingerprint is unsalted. A salt is optional; if you use
  one it lives in your secret manager, is read from the environment, and is
  never logged.
- Changing a salt is a data event, not a config tweak. Pair it with a new
  `saltId`.
- `shareGlobal` is a disclosure decision. Make it once, deliberately.
- Other languages: follow the recipe at
  <https://docs.vectoral.com/integration/prompt-fingerprints>.
