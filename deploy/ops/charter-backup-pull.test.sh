#!/bin/bash
# Test for charter-backup-pull.sh's tarball check against synthetic tarballs,
# with the ssh stream stubbed (CHARTER_BACKUP_SSH): the check must accept a
# tarball of the files the door still writes and reject one that only carries
# the retired TOON-era channels.json.
#   bash deploy/ops/charter-backup-pull.test.sh      (needs bash 4+, tar)
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/backups" "$T/bin" "$T/good/data" "$T/bare/data" "$T/stale/data"
fails=0

# Synthetic tarballs: good has the ledger the door writes; bare has neither
# file; stale has only the TOON-era channels.json.
echo '{"leases":[]}' > "$T/good/data/door-ledger.json"
echo '{"hosts":[]}' > "$T/good/data/hosts.json"
(cd "$T/good" && tar -czf "$T/good.tgz" data)
echo '{"hosts":[]}' > "$T/bare/data/hosts.json"
(cd "$T/bare" && tar -czf "$T/bare.tgz" data)
echo '{"chan1":{"signedCeiling":1}}' > "$T/stale/data/channels.json"
(cd "$T/stale" && tar -czf "$T/stale.tgz" data)

# Stub ssh: cats whatever tarball the test points it at, ignoring its args.
cat > "$T/bin/ssh-stub" <<'SH'
#!/bin/bash
cat "$STUB_TARBALL"
SH
chmod +x "$T/bin/ssh-stub"

run() { STUB_TARBALL="$1" CHARTER_BACKUP_DIR="$T/backups" CHARTER_BACKUP_SSH="$T/bin/ssh-stub" CHARTER_BOX=dummy CHARTER_BACKUP_KEY=/nonexistent "$here/charter-backup-pull.sh"; }
kept() { ls "$T/backups"/door-data-*.tgz 2>/dev/null | wc -l | tr -d ' '; }

# 1. Tarball with data/door-ledger.json (no channels.json): exit 0, kept.
out=$(run "$T/good.tgz"); rc=$?
[ "$rc" = 0 ] && echo "PASS exit 0 on tarball with door-ledger.json" || { echo "FAIL exit $rc on tarball with door-ledger.json"; echo "$out"; fails=1; }
[ "$(kept)" = 1 ] && echo "PASS tarball kept" || { echo "FAIL tarball not kept"; fails=1; }
grep -q '^.* ok .*door-data-.*\.tgz' "$T/backups/pull.log" && echo "PASS pull.log ok line" || { echo "FAIL pull.log ok line missing"; fails=1; }

# 2. Tarball with neither file: exit 1, FAIL names door-ledger.json, nothing kept.
before=$(kept)
out=$(run "$T/bare.tgz"); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on tarball without the ledger" || { echo "FAIL exit $rc on tarball without the ledger"; echo "$out"; fails=1; }
grep -q 'FAIL: tarball unreadable or missing data/door-ledger.json' "$T/backups/pull.log" && echo "PASS FAIL names door-ledger.json" || { echo "FAIL message does not name door-ledger.json"; fails=1; }
[ "$(kept)" = "$before" ] && echo "PASS nothing kept on failure" || { echo "FAIL tarball kept on failure"; fails=1; }

# 3. Tarball with only the TOON-era channels.json: exit 1 — the anchor moved,
# it is not merely loosened.
out=$(run "$T/stale.tgz"); rc=$?
[ "$rc" = 1 ] && echo "PASS exit 1 on channels.json-only tarball" || { echo "FAIL exit $rc on channels.json-only tarball"; echo "$out"; fails=1; }
[ "$(kept)" = "$before" ] && echo "PASS channels.json-only tarball not kept" || { echo "FAIL channels.json-only tarball kept"; fails=1; }

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED"; exit 1; fi
