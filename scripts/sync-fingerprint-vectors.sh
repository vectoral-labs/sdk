#!/usr/bin/env bash
# MAINTAINERS ONLY. It needs an export directory of the public fingerprint
# fixtures, prepared from the normative Go implementation. If you are reading
# this as a user of the SDK: you cannot run it and you do not need to. The
# fixtures are committed here, so the test suite is self-contained.
#
# What it is for: the Go implementation of the fingerprint is NORMATIVE, and
# every port must reproduce its vectors bit-exactly. They are vendored into
# this repo so its tests stand alone; this re-vendors them when the normative
# side changes.
#
# The export directory must contain exactly these files, already free of any
# non-public path or name:
#   fingerprint-test-vectors.json   unsalted and salted vectors
#   test_vectors.json               the original salted golden vectors
#   minhash_constants.json          the MinHash permutation constants
#
# On a test failure after syncing, fix the SDK. Never regenerate the vectors
# from an SDK. A fingerprint that disagrees across languages matches nothing.
#
#   ./scripts/sync-fingerprint-vectors.sh <export-dir>

set -euo pipefail

SRC="${1:-}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/typescript/packages/sdk/src/fingerprint"

if [ -z "$SRC" ] || [ ! -f "$SRC/fingerprint-test-vectors.json" ]; then
  echo "usage: $0 <export-dir>   (maintainers only)" >&2
  exit 1
fi

for f in fingerprint-test-vectors.json test_vectors.json minhash_constants.json; do
  [ -f "$SRC/$f" ] || { echo "error: $SRC/$f is missing" >&2; exit 1; }
done

# This repo is public: refuse fixtures that name a path outside it.
if grep -q 'internal[/]' "$SRC"/*.json; then
  echo "error: the export mentions a private path; fix it upstream" >&2
  exit 1
fi

cp "$SRC/fingerprint-test-vectors.json" "$DEST/testdata/fingerprint-test-vectors.json"
cp "$SRC/test_vectors.json" "$DEST/testdata/test_vectors.json"
cp "$SRC/minhash_constants.json" "$DEST/testdata/canonical_minhash_constants.json"
# The constants are imported by similarity.ts at runtime, and the copy under
# testdata/ is what the parity test compares against. Keep both in step.
cp "$SRC/minhash_constants.json" "$DEST/minhash_constants.json"

echo "synced from $SRC"
echo "now run: (cd typescript && npx vitest run packages/sdk/src/fingerprint)"
