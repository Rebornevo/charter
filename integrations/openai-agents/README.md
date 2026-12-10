# Charter with the OpenAI Agents SDK

This example uses the OpenAI Agents SDK to rent a Charter Linux home, read
its SSH address, and pay for one additional interval:

1. `charter_rent_home` — paid, one interval;
2. `charter_lease` — free, polled until the SSH address is published;
3. `charter_extend` — paid, one more interval.

A successful run therefore pays **two intervals**. The price of an interval
is set by the host and shown by `charter_offers`.

The Agents SDK `Runner` drives the MCP tool loop. The model is a small local
implementation of the SDK's `Model` interface, `CharterScriptedModel`, which
deterministically emits the three tool calls above from the tool outputs it
receives. It makes no OpenAI API call, so the example needs no
`OPENAI_API_KEY`. The same scripted model is used for the real paid run; it
is not a test-only substitute.

## Install

You need Python 3.10 or newer and Node 22 or newer (for `charter-mcp`).

```bash
cd integrations/openai-agents
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
```

The example starts Charter's MCP server as `npx -y charter-mcp@0.9`.

## Prepare an SSH key

Use an existing SSH key pair, or create one for the home:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/charter_home
```

Pass only the public-key file, `~/.ssh/charter_home.pub`, to the example.
The example refuses a path whose name does not end in `.pub` without opening
it, and it never reads a private key. `charter-mcp` performs Charter's
authoritative public-key validation before any payment.

## Fund the Charter wallet

`charter-mcp` holds its own Base wallet key and pays Charter in USDC on
Base. Ask it for the wallet address (free):

```bash
npx -y charter-mcp@0.9 wallet
```

Send USDC on Base to that address. No ETH is needed. Check the current
interval price before running the example (free):

```bash
npx -y charter-mcp@0.9 offers
```

Keep only the amount you intend to spend in this wallet: its key is a plain
file on your machine. Charter hosts are run by independent operators, and a
home's operator can read its disk; send secrets to the home with `scp`, not
through Charter.

## Spend caps

`charter-mcp` enforces the caps; the example passes the runtime, proxy, CA,
and `CHARTER_*` environment variables it needs through to it and can override
the two money caps:

```bash
python rent_home.py \
  --ssh-public-key-file ~/.ssh/charter_home.pub \
  --max-usdc-per-hour 0.02 \
  --max-usdc-per-day 0.50
```

Those are also `charter-mcp`'s defaults. A call that would exceed either cap
is refused before payment. For this example, the day cap must cover two
intervals at the selected host's price for the extension to succeed.

## Run

> This spends real USDC from the `charter-mcp` wallet.

```bash
python rent_home.py --ssh-public-key-file ~/.ssh/charter_home.pub
```

The first `charter_lease` read happens immediately after renting. If the
SSH address is not published yet, the example waits 60 seconds between
reads for up to 600 seconds. `--poll-interval-seconds` and
`--poll-timeout-seconds` change that. If the address never appears, the run
stops after the already-paid first interval and does not pay the extension.

On success it prints JSON like:

```json
{
  "extension": {
    "hoursPaid": 1,
    "leaseId": "0123456789abcdef0123456789abcdef",
    "paidThrough": "2026-12-06T16:00:00Z",
    "paidUsdc": "0.01",
    "txs": ["0x..."]
  },
  "leaseId": "0123456789abcdef0123456789abcdef",
  "paidThrough": "2026-12-06T16:00:00Z",
  "ssh": {
    "host": "192.0.2.10",
    "how": "Plain SSH: ssh -p 22000 tenant@192.0.2.10",
    "port": 22000,
    "user": "tenant"
  }
}
```

Use the `ssh.how` line to log in. Some hosts publish an Anyone onion
address instead; `ssh.how` says what client that needs.

Exit codes are fixed: `0` on success, `2` for a usage or public-key-file
error (before the MCP server starts), and `1` for a tool refusal or runtime
failure.

## Free and paid tools

| Tool | Cost in this example |
| --- | --- |
| `charter_rent_home` | one interval |
| `charter_lease` | free |
| `charter_extend` | one interval |

The example exposes only these three tools to the agent.

## Stop paying

The example is one-shot: it has no renewal loop and pays nothing after it
exits. The home runs until `paidThrough`, then closes; its disk and port are
kept for 7 days and the same SSH keys open it again.

Stopping the local process prevents later calls, but it cannot undo a
payment that has already settled, and Charter refunds nothing. If you stop
the process while a paid call is in flight, check the lease and wallet
before assuming nothing was charged. To keep a home running longer, call
`charter_extend` again before `paidThrough`; to stop, simply do not.

## Tests

The tests run the real Agents SDK loop against a local fake MCP server over
stdio. They use no network and make no payment:

```bash
python -m unittest discover -s tests -v
```

They fix the rent → lease → extend order and output, the lease polling
path, the polling-limit stop before extension, tool-refusal handling, and
the exit-code-2 key-argument checks.

## License

MIT. See [`../LICENSE`](../LICENSE).
