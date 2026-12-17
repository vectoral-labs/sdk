# Salts

A fingerprint is a one-way digest of something identifying — a browser's
configuration, a prompt's wording. The salt decides **who can compute a
matching fingerprint from text**. That is the only thing it does. Vectoral
compares fingerprints made with the same salt, so a private salt keeps someone
who guesses a prompt from simply recomputing your salted hashes.

There are three tiers, and the SDK uses a different one in each place.

| Tier | Salt | Who can compute a matching fingerprint from text | Used for |
| --- | --- | --- | --- |
| Scoped | publishable site key (`pk_live_…`) | anyone who has your site key | device fingerprints, in the browser |
| Unsalted (default) | none | anyone | prompt fingerprints, on your server |
| Private (optional) | secret salt you generate | someone with your salt | prompt fingerprints, on your server |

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
secret goes in, the same prompt gives the same unsalted hashes for every
customer, and anyone can reproduce them. Vectoral scopes prompt comparisons to
your organisation.

The cost is that anyone who can guess a prompt can compute its fingerprint and
confirm the guess. Prompts are user-written text, and the space of plausible
ones is small, so a fingerprint of "write a cover letter for a marketing role"
is easy to check. For many products that is fine. If it is not, add a salt.

A salt is optional. Keep it secret and a guessed prompt is harder to check
against your salted fields; your salted values also stop matching other
customers' hashes. Vectoral never generates, sees or stores your salt. You make
it and keep it, and you choose the `saltId`, a name for the era the salt belongs
to:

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
console.log(generateSalt(), suggestSaltId()); // -> 64 hex chars, "s_2026_09_3fa1"
```

**Do not call `generateSalt()` at process start.** A salt minted per deploy makes
every previously stored fingerprint incomparable, which silently turns the
feature off while leaving it looking enabled.

## What `saltId` is for

`saltId` is a name you choose for the era a salt belongs to. It travels with
every fingerprint. Vectoral groups your fingerprints by salt ID, so use a fresh
ID whenever you rotate the salt: two digests of the same prompt under different
salts are unrelated numbers, and the server only sees the label, not whether the
secret behind it changed.

You do not need to rotate on a schedule. Rotate when the salt is exposed, or
when your own policy says to. The cost of rotation is real: fingerprints under
the old salt cannot be matched against ones under the new, so detection quality
dips until enough new traffic accumulates. Pick an ID you have not used before,
and store it next to the salt. It must not be empty or start with `vectoral:`,
and the server may reject other IDs it has reserved for your account.
`suggestSaltId()` gives the month plus a random suffix, such as
`s_2026_09_3fa1`. Each call draws a fresh suffix, but the suffix is only four hex
digits, so a repeat is possible: save the value it printed and check it is not an
ID you have already used.

## `shareGlobal`: a salted client that still shares one field

```ts
fingerprint: { shareGlobal: true, salt, saltId }
```

With a salt configured, `shareGlobal` additionally sends the unsalted global
SimHash in `simhash_global`. The rest of the block stays salted.

What you give up is the protection above for that field: anyone with a guessed
prompt can compute the same unsalted SimHash and compare it with
`simhash_global`. A salted block
never sends `simhash_global` equal to its own `simhash`; if you want the fully
unsalted block, drop the salt instead.

`shareGlobal` together with `enabled: false` throws at construction. It
contradicts itself, and ignoring it silently would hide the mistake.

## Validation, and why it warns instead of throwing

With no fingerprint options, unset both salt variables for the unsalted default.
Set both to use a salt. An incomplete or invalid pair disables automatic
fingerprinting with a warning. Specifically, once you signal that you want a
salt (`enabled: true`, a `salt` or `saltId` key, or either environment variable
set), the SDK refuses a missing or empty `salt` or `saltId`, a `saltId` starting
with the lowercase prefix `vectoral:` (reserved), a salt shorter than 32
characters, or a well-known placeholder (`changeme`, `test`, …). In every case
it **disables fingerprinting with a warning rather than throwing**. It does not
fall back to unsalted, because someone who asked for a salt asked for the
protection that comes with it. That includes `salt: process.env.MY_SALT` when
that variable and `VECTORAL_FINGERPRINT_SALT` are both unset. If the standard
variable is set, an `undefined` value falls back to it and the salted block is
sent. To send the unsalted block, remove the `fingerprint` config and unset both
standard variables.

`promptFingerprintBlock(text, { salt, saltId })` reads only its arguments. Two
`undefined` values select unsalted mode. It throws for a missing partner, an
empty string or a reserved prefix. Unlike the client, it accepts short and
placeholder salts. For salted-only operation, check both values before calling
it, for example `if (!salt || !saltId) return undefined;`, so that losing both
secrets cannot silently produce an unsalted block.

That asymmetry is deliberate. Fingerprinting is an enhancement; a score request
without one is merely less informed. A constructor that throws in production
because a salt was rotated badly is an outage. If a salt is invalid, the client
logs a warning by default and continues scoring without automatic fingerprints.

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
