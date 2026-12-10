#!/bin/bash
# Test for charter-headroom.sh against scratch data dirs: no channel files exist
# any more (the door stopped writing channels.json / channels.peers.json when the
# open-hosts change retired the Solana channel), so the script must never mention
# headroom — it only reports the door's unpaid daily spend.
#   bash deploy/ops/charter-headroom.test.sh      (needs bash 4+, jq)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/data" "$T/state"
today="$(date -u +%Y-%m-%d)"
fails=0

run() { CHARTER_OPS_ENV=/nonexistent CHARTER_DOOR_DATA="$T/data" CHARTER_OPS_STATE="$T/state" "$here/charter-headroom.sh" "$@"; }
expect() { if grep -q "$1" <<<"$2"; then echo "PASS $1"; else echo "FAIL missing: $1"; echo "$2"; fails=1; fi; }
expect_absent() { if grep -q "$1" <<<"$2"; then echo "FAIL unexpected: $1"; echo "$2"; fails=1; else echo "PASS absent: $1"; fi; }

# 1. No channel files at all, small unpaid spend: exit 0, unpaid ok, no headroom.
echo "{\"day\":\"$today\",\"micro\":1000}" > "$T/data/door-ledger.json.unpaid"
out=$(run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 without channel files" || { echo "FAIL exit $rc without channel files"; echo "$out"; fails=1; }
expect '^ok: unpaid door spend today 1000 micro-USDC' "$out"
expect_absent 'headroom' "$out"

# 2. Unpaid spend past the cap: exit 1, unpaid FAIL, still no headroom.
echo "{\"day\":\"$today\",\"micro\":450000}" > "$T/data/door-ledger.json.unpaid"
out=$(run); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on unpaid past cap" || { echo "FAIL exit $rc on unpaid past cap"; echo "$out"; fails=1; }
expect '^FAIL: unpaid door spend today 450000 micro-USDC' "$out"
expect_absent 'headroom' "$out"

# 2b. Same, with --alert: the unpaid alert is still wired.
out=$(run --alert); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on unpaid past cap with --alert" || { echo "FAIL exit $rc with --alert"; echo "$out"; fails=1; }
[ "$(cat "$T/state/unpaid.state" 2>/dev/null)" = fail ] && echo "PASS unpaid alert state is fail" || { echo "FAIL unpaid alert state not fail"; fails=1; }

# 3. Stale TOON-era channel files left in the data dir: still no headroom line —
# the half is gone, not merely skipped when the files are missing.
echo '{"chan1":{"channelId":"chan1","depositTotal":2000000}}' > "$T/data/channels.peers.json"
echo '{"chan1":{"signedCeiling":100000}}' > "$T/data/channels.json"
echo "{\"day\":\"$today\",\"micro\":1000}" > "$T/data/door-ledger.json.unpaid"
out=$(run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 with stale channel files" || { echo "FAIL exit $rc with stale channel files"; echo "$out"; fails=1; }
expect_absent 'headroom' "$out"
expect_absent 'channels' "$out"

# 4. No unpaid file at all: exit 0, unpaid 0.
rm -f "$T/data/door-ledger.json.unpaid"
out=$(run); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 without unpaid file" || { echo "FAIL exit $rc without unpaid file"; echo "$out"; fails=1; }
expect '^ok: unpaid door spend today 0 micro-USDC' "$out"

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
