#!/bin/bash
# A check of charter-backup-stream.sh on scratch homes: the tar carries the door's data,
# the fund's state and stops, and the allowance biller's state, stops and resolutions,
# and never a secrets/ file. Run it beside charter-backup-stream.sh:
#   bash charter-backup-stream.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
mkdir -p "$T/charter-door/data" "$T/charter-door/secrets" \
  "$T/charter-fund/data" "$T/charter-fund/secrets" \
  "$T/charter-allow/data" "$T/charter-allow/secrets"
echo '{}' > "$T/charter-door/data/door-ledger.json"
echo '{}' > "$T/charter-fund/data/state.json"
echo '{}' > "$T/charter-fund/data/stops.json"
echo '{}' > "$T/charter-allow/data/state.json"
echo '{"stopped":[]}' > "$T/charter-allow/data/stops.json"
echo '{}' > "$T/charter-allow/data/resolutions.json"
echo key > "$T/charter-door/secrets/door-payer.key"
echo key > "$T/charter-fund/secrets/fund-key"
echo key > "$T/charter-allow/secrets/allow-key"

stream() { # stream <allow home>: the tar's member list
  CHARTER_DOOR_HOME="$T/charter-door" CHARTER_FUND_HOME="$T/charter-fund" CHARTER_ALLOW_HOME="$1" \
    bash "$here/charter-backup-stream.sh" | tar -tzf -
}
check() { # check <label> <member list> <member> <yes|no>
  if printf '%s\n' "$2" | grep -qx "$3"; then got=yes; else got=no; fi
  if [ "$got" = "$4" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (wanted $4, got $got)"; fails=$((fails + 1)); fi
}

list="$(stream "$T/charter-allow")"
check "the door's data is in the tar" "$list" "data/door-ledger.json" yes
check "the fund's state is in the tar" "$list" "charter-fund/data/state.json" yes
check "the fund's stops are in the tar" "$list" "charter-fund/data/stops.json" yes
check "the biller's state is in the tar" "$list" "charter-allow/data/state.json" yes
check "the biller's stops are in the tar" "$list" "charter-allow/data/stops.json" yes
check "the biller's resolutions are in the tar" "$list" "charter-allow/data/resolutions.json" yes
check "no door secret is in the tar" "$list" "secrets/door-payer.key" no
check "no fund secret is in the tar" "$list" "charter-fund/secrets/fund-key" no
check "no biller secret is in the tar" "$list" "charter-allow/secrets/allow-key" no

# A box with no biller yet: the stream still sends the door and fund files.
list="$(stream "$T/no-allow-home")"
check "no biller home: the door's data is still in the tar" "$list" "data/door-ledger.json" yes
check "no biller home: no biller state is in the tar" "$list" "charter-allow/data/state.json" no
echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
