# Charter + CrewAI

One CrewAI agent with Charter's tools: it fetches pages with
`charter_fetch_pages` (a headless browser on a rented machine) and
summarizes them. The tools come from the `charter-mcp` MCP server over
stdio, attached with `crewai-tools`' `MCPServerAdapter`.

Charter rents compute by the hour with no account: the MCP server keeps its
own wallet, pays one x402 payment in USDC on Base per paid tool call, and
bounds the spend with caps. Hosts are run by independent operators, not
vetted by Charter, and an operator can see what runs on its machine.

## Install

Needs Python 3.10–3.13 and Node 22+ (`charter-mcp` runs through `npx`).

```bash
cd integrations/crewai
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
```

## Try it without paying

`--fake` swaps the MCP tools for an in-process fake that returns canned
page text. No MCP server starts, nothing touches the network, nothing is
paid:

```bash
python example.py --fake https://example.com
```

```
Lease 00000000000000000000000000000000:
- https://example.com: Fake page text for https://example.com. Charter rents compute by the hour, paid in USDC on Base. This canned sentence is the whole page.
```

## Fund the wallet

The paid run needs the `charter-mcp` wallet funded:

1. Start the server once (`npx -y charter-mcp@0.9`) or just run the example:
   on first run the server makes a wallet key at `~/.charter/mcp.key`
   (mode 600). It never leaves the machine.
2. Ask for the address: `npx -y charter-mcp@0.9 wallet` (the free
   `charter_wallet` tool).
3. Send USDC on Base to that address. No ETH is needed. One fetch costs
   one interval at the host's price (`usdcPerInterval` in
   `npx -y charter-mcp@0.9 offers`, the free `charter_offers` tool).

Keep only what the rent needs in this wallet: the key is a plain file.

## Spend caps

The caps live in `charter-mcp`, not in this example; the example passes its
environment through to the server, so set them before running:

- `CHARTER_MAX_USDC_PER_HOUR` (default `0.02`): a dearer interval is never
  signed.
- `CHARTER_MAX_USDC_PER_DAY` (default `0.50`): the most one UTC day may
  cost, counted in `~/.charter/mcp-spend.json` so a restart does not reset
  it.

A call over a cap is refused before anything is paid, and this example
exits 1 with the server's reason.

## Run it for real (paid)

```bash
python example.py https://example.com
```

This starts `npx -y charter-mcp@0.9` over stdio, hands the agent only
`charter_fetch_pages`, and makes one paid call: one interval (one tick) at
the first fitting host's price, within the caps above. The agent waits up
to 240 seconds for the fetch. The summary names the lease id and, on a paid
run, the amount paid and the Base transaction hash; if the job is still
running then, `npx -y charter-mcp@0.9 lease <leaseId>` collects the result
for free.

Exit codes: `0` fetched and summarized, `2` usage error (not one to five
http/https URLs — checked before any tool call, so nothing is paid), `1`
the Charter tool refused or failed (the reason is printed).

## Free and paid tools

`charter-mcp` offers fourteen tools; this example uses one paid tool. The
paid ones cost one interval each (`charter_extend` pays one interval per
hour asked):

| tool | cost |
| --- | --- |
| `charter_offers` | free |
| `charter_wallet` | free |
| `charter_run_python` | one interval |
| `charter_fetch_pages` | one interval |
| `charter_rent_home` | one interval |
| `charter_lease` | free |
| `charter_receipt` | free |
| `charter_extend` | one interval each |
| `charter_grant_pitch` | free |
| `charter_grant_status` | free |
| `charter_allowance_link` | free |
| `charter_allowance_status` | free |
| `charter_allowance_stop` | free |
| `charter_referral_status` | free |

To give the agent more of them, drop the name filter in `charter_tools()` —
but every paid tool the agent can pick is a paid call it can make, so keep
the list short and the caps set.

## The scripted LLM

A CrewAI agent needs an LLM, and this example must run with no model API
key, so `example.py` ships `ScriptedLLM`, a `BaseLLM` subclass with two
deterministic replies: first the `charter_fetch_pages` tool call with
exactly the validated URLs, then a final answer that excerpts the tool
result. The printed summary is always that excerpt — whitespace-collapsed
page text from the tool result, cut at 280 characters per page — never
model-written text.

Limits of the scripted LLM: it cannot judge which URLs to fetch, recover
from a tool error with a different call, or write a real summary; it
drives exactly this one fetch-then-excerpt flow. For a model-written
summary, pass a real LLM to the agent instead:

```python
from crewai import LLM

agent = Agent(..., llm=LLM(model="gpt-4o-mini"))  # needs that provider's API key
```

With a real LLM the agent chooses its own tool calls and words, so the
excerpt guarantee and the one-call shape no longer hold; the spend caps in
`charter-mcp` still bound what it can cost.

## Tests

Fake-door tests: the fake tool stands in for `charter_fetch_pages`, so no
MCP server, network or payment is involved.

```bash
pip install -r requirements.txt
python -m pytest tests/
```

They pin the fetch call and the excerpt summary, the usage errors (zero
URLs, six URLs, a non-http URL) exiting 2 with no tool call at all, and a
tool refusal exiting 1.

## License

MIT, like the rest of `integrations/`. See `../LICENSE`.
