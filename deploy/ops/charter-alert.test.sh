#!/bin/bash
# A check of charter-alert.sh's FAIL_AFTER on a scratch state dir: no channel is set, so nothing
# is sent; what would be sent shows in alerts.log ("DOWN", "RECOVERED"). Run it beside
# charter-alert.sh: bash charter-alert.test.sh
set -u
here="$(cd "$(dirname "$0")" && pwd)"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
a() { CHARTER_OPS_ENV=/nonexistent CHARTER_OPS_STATE="$T" bash "$here/charter-alert.sh" "$@"; }
check() { # check <label> <count of DOWN lines wanted> <count of RECOVERED lines wanted>
  local d r; d=$(grep -c ' DOWN ' "$T/alerts.log" 2>/dev/null); r=$(grep -c ' RECOVERED ' "$T/alerts.log" 2>/dev/null)
  if [ "${d:-0}" = "$2" ] && [ "${r:-0}" = "$3" ]; then echo "  pass: $1"; else echo "  FAIL: $1 (DOWN ${d:-0}, RECOVERED ${r:-0})"; fails=$((fails + 1)); fi
}
FAIL_AFTER=2 a k fail T one;  check "one fail of two: no alert" 0 0
FAIL_AFTER=2 a k ok T fine;   check "an ok in between clears the count, with no recovery" 0 0
FAIL_AFTER=2 a k fail T one;  check "a fresh first fail: still no alert" 0 0
FAIL_AFTER=2 a k fail T two;  check "second fail in a row: alert" 1 0
FAIL_AFTER=2 a k fail T three; check "a later fail is silent" 1 0
FAIL_AFTER=2 a k ok T fine;   check "ok after the alert: recovery" 1 1
a j fail T now;               check "FAIL_AFTER unset: the first fail alerts" 2 1

# --- Delivery failure: a failed send must not stamp the alert as delivered. ---
# A fake ntfy endpoint on localhost: it answers 500 while the request count is
# at or below the number in $T/ntfy.fail_n (rewritable between calls), 200 after.
# The script's own curl is used, so this exercises the real send path.
echo 0 > "$T/ntfy.count"; echo 0 > "$T/ntfy.fail_n"
port=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')
NTFY_COUNT="$T/ntfy.count" NTFY_FAIL_N="$T/ntfy.fail_n" python3 - "$port" <<'PY' &
import http.server, os, sys
count_file = os.environ["NTFY_COUNT"]; fail_file = os.environ["NTFY_FAIL_N"]
class H(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(open(count_file).read().strip() or 0) + 1
        open(count_file, "w").write(str(n))
        fail_n = int(open(fail_file).read().strip() or 0)
        self.send_response(500 if n <= fail_n else 200)
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *a): pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
NTFY_PID=$!
trap 'kill $NTFY_PID 2>/dev/null; rm -rf "$T"' EXIT
url="http://127.0.0.1:$port/topic"
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null && break || sleep 0.25; done
n() { # n <key> <state|alerted|since> — content of a state file, or "missing"
  if [ "$2" = state ]; then f="$T/$1.state"; else f="$T/$1.state.$2"; fi
  if [ -f "$f" ]; then cat "$f"; else echo missing; fi
}
sent_ntfy() { grep -c 'sent ntfy' "$T/alerts.log" 2>/dev/null; }
check_stamp() { # check_stamp <label> <key> <want: present|missing>
  if [ "$3" = present ] && [ -f "$T/$2.state.alerted" ]; then echo "  pass: $1";
  elif [ "$3" = missing ] && [ ! -f "$T/$2.state.alerted" ]; then echo "  pass: $1";
  else echo "  FAIL: $1 (.alerted is $(n "$2" alerted))"; fails=$((fails + 1)); fi
}
check_state() { # check_state <label> <key> <want>
  if [ "$(n "$2" state)" = "$3" ]; then echo "  pass: $1";
  else echo "  FAIL: $1 (state is $(n "$2" state), want $3)"; fails=$((fails + 1)); fi
}

# No channel configured: the .alerted stamp is still written (log-only behaviour).
check_stamp "no channel: first fail still stamps .alerted" j present

# First fail while the channel fails: no stamp, so the next check retries.
echo 1 > "$T/ntfy.fail_n"
NTFY_URL="$url" a m fail T down; check_stamp "failed first send leaves .alerted unset" m missing
check_state "state is still fail after a failed send" m fail
NTFY_URL="$url" a m fail T down; check_stamp "retry after the channel recovers stamps .alerted" m present
[ "$(sent_ntfy)" = 1 ] && echo "  pass: exactly one ntfy delivery so far" || { echo "  FAIL: ntfy deliveries: $(sent_ntfy)"; fails=$((fails + 1)); }

# Re-alert: a failed re-alert must not refresh .alerted, the next check retries.
REALERT_MINUTES=0 NTFY_URL="$url" a m fail T down; first_alerted=$(n m alerted)
echo $(( $(cat "$T/ntfy.count") + 1 )) > "$T/ntfy.fail_n" # fail exactly the next request
REALERT_MINUTES=0 NTFY_URL="$url" a m fail T down
if [ "$(n m alerted)" = "$first_alerted" ]; then echo "  pass: failed re-alert leaves .alerted stale";
else echo "  FAIL: failed re-alert refreshed .alerted"; fails=$((fails + 1)); fi
sleep 2 # .alerted holds whole seconds; the retry must land in a later second
REALERT_MINUTES=0 NTFY_URL="$url" a m fail T down
if [ "$(n m alerted)" != "$first_alerted" ]; then echo "  pass: retry after the channel recovers refreshes .alerted";
else echo "  FAIL: .alerted never refreshed on retry"; fails=$((fails + 1)); fi

# Recovery: a failed recovery send must not flip the state to ok.
echo $(( $(cat "$T/ntfy.count") + 1 )) > "$T/ntfy.fail_n" # fail exactly the next request
NTFY_URL="$url" a m ok T fine; check_state "failed recovery send keeps state fail" m fail
[ "$(grep -c ' RECOVERED ' "$T/alerts.log")" = 1 ] && echo "  pass: no RECOVERED logged for the failed recovery" || { echo "  FAIL: RECOVERED logged without delivery"; fails=$((fails + 1)); }
NTFY_URL="$url" a m ok T fine; check_state "retry after the channel recovers flips state to ok" m ok
[ "$(grep -c ' RECOVERED ' "$T/alerts.log")" = 2 ] && echo "  pass: recovery logged once it is delivered" || { echo "  FAIL: RECOVERED count $(grep -c ' RECOVERED ' "$T/alerts.log")"; fails=$((fails + 1)); }

echo
if [ "$fails" = 0 ]; then echo "ok"; else echo "FAILED: $fails"; exit 1; fi
