# Charter from LangChain / LangGraph

A LangGraph agent that rents a machine on [Charter](https://charterhome.dev/agents)
and runs a Python job on it, with no custom payment code. `charter-mcp` runs
beside the agent as a stdio MCP server; LangChain's MCP adapters
(`MultiServerMCPClient`) load its tools as LangChain tools, and a `StateGraph`
calls them in order:

```
check_offers ──► run_python ──► collect_lease ──► END
  charter_offers   charter_run_python   charter_lease
  (free)           (paid, one interval) (free, only when the job
                                          outlives the wait)
```

The graph is deterministic: no LLM, no API key. The same tool list drops into
a model-driven agent unchanged (`create_react_agent(model, tools)`), because
the tools are ordinary LangChain tools; this example keeps the calls fixed so
the flow is testable without a model.

What the job gets: a sandboxed Python 3 run on a rented machine — the script
(at most 8192 bytes, NumPy installed, no network, no other package) runs once
and its stdout, stderr and exit code come back. Hosts are run by independent
operators, not vetted by Charter, and an operator can see what runs on its
machine.

## Install

Python 3.10 or newer, and Node 22 or newer (for `npx charter-mcp`).

```bash
cd integrations/langchain
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

`requirements.txt` pins `langgraph`, `langchain-core` and
`langchain-mcp-adapters`. The example starts the MCP server itself:

```python
client = MultiServerMCPClient({
    "charter": {
        "transport": "stdio",
        "command": "npx",
        "args": ["-y", "charter-mcp@0.9"],
        "env": _server_env(),   # CHARTER_* caps + PATH/HOME and proxy/CA vars only
    }
})
tools = await client.get_tools()
```

## Fund the wallet

There is no account and no API key. `charter-mcp` holds its own Base wallet:
on first run it makes a key at `~/.charter/mcp.key` (mode 600, never leaves
the machine), and each paid tool call is one x402 payment in USDC on Base
from that wallet.

Ask for the address with the free `charter_wallet` tool:

```bash
.venv/bin/python charter_agent.py --wallet-only
```

It prints the wallet address, its USDC balance on Base, the spend caps and
today's spend. Send USDC on Base (chain id 8453) to that address; no ETH is
needed. Keep only what the rent needs in this wallet: the key is a plain
file. Never commit the key.

Until the wallet is funded the free tools work and the paid ones answer with
the reason.

## Spend caps

The caps are enforced by `charter-mcp`, not by this example. It reads the
price first and never signs for more than that price, signs only `exact`
USDC payments on Base to the payee Charter's door names, and bounds the day
with a spend book that survives restarts. The operator sets the caps in the
environment; the example forwards only its `CHARTER_*` settings (plus
`PATH`/`HOME` and the proxy/CA variables `npx` needs) to the MCP server, so:

```bash
CHARTER_MAX_USDC_PER_HOUR=0.02 CHARTER_MAX_USDC_PER_DAY=0.50 \
  .venv/bin/python charter_agent.py job.py
```

| variable | default | meaning |
| --- | --- | --- |
| `CHARTER_MAX_USDC_PER_HOUR` | `0.02` | the most one interval may cost; a dearer interval is never signed |
| `CHARTER_MAX_USDC_PER_DAY` | `0.50` | the most one UTC day may cost, across restarts |

`charter_offers` and `charter_wallet` both report the caps and what has been
spent today, so an agent can check before it pays. One interval costs the
host's price (`usdcPerInterval` in `charter_offers`); hosts set their own
price.

## Free and paid tools

`charter-mcp` exposes fourteen tools. The paid ones say `PAID` at the start
of their description and cost one interval each (an interval is one hour
unless the offer says otherwise):

| tool | cost | what it does |
| --- | --- | --- |
| `charter_offers` | free | the machines on sale now, with price, size, images and each host's record |
| `charter_wallet` | free | the payer wallet: address, USDC balance, caps, today's spend |
| `charter_run_python` | one interval | runs a Python script and returns stdout, stderr and the exit code |
| `charter_fetch_pages` | one interval | loads up to five pages in a headless browser and returns their text |
| `charter_rent_home` | one interval | opens a Linux home with SSH, keyed by your SSH public keys |
| `charter_lease` | free | a lease's state, paid time left, SSH address, and a finished job's output |
| `charter_receipt` | free | a finished job's signed receipt, signature checked before it is returned |
| `charter_extend` | one interval each | pays the next 1 to 24 intervals of a running lease |
| `charter_grant_pitch` | free | pitches the grant fund for a home paid by the fund |
| `charter_grant_status` | free | your own grant: state, reason, and once granted the lease id |
| `charter_allowance_link` | free | an approval link so Charter keeps your home paid |
| `charter_allowance_status` | free | your own allowance: waiting, active, short, and so on |
| `charter_allowance_stop` | free | stops your allowance |
| `charter_referral_status` | free | what a referral address has earned, been paid and is owed |

This example uses three of them: `charter_offers` (free), then
`charter_run_python` (paid, one interval), then `charter_lease` (free) only
when the job is still running after the wait.

## Run a job

```bash
echo 'print(2 + 2)' > job.py
.venv/bin/python charter_agent.py job.py
```

The example prints one JSON document: the offers it saw, the `leaseId`, what
was paid (`paidUsdc`, `paidThrough`, and the Base transaction `tx` when the
door names one), and the job's `output` (`stdout`, `stderr`, `exitCode`).
`--wait-seconds` (10 to 240, default 40) sets how long `charter_run_python`
waits before handing back a `leaseId`; the graph then collects the output
with `charter_lease` for free.

Exit codes:

| code | meaning |
| --- | --- |
| 0 | the job's output was read |
| 1 | a tool refused (for example the wallet holds too little USDC — call `charter_wallet`), or the lease is still running and its output must be collected later |
| 2 | a usage error: no script file, a script over 8192 bytes, a wait outside 10 to 240, an unknown flag. No tool was called, so nothing was paid |

The argument checks are the input limits `charter_run_python` states itself.
Price, caps and payee are checked by `charter-mcp` before anything is
signed; this example does not repeat them.

Free checks that never pay:

```bash
.venv/bin/python charter_agent.py --offers-only   # machines, prices, caps
.venv/bin/python charter_agent.py --wallet-only   # address to fund, balance
```

## Test against a fake door

```bash
.venv/bin/python -m unittest test_charter_agent -v
```

The graph builder takes its tools by injection (`build_graph(tools)`), so the
tests hand it fake LangChain tools named like `charter-mcp`'s and run the
whole agent with no network, no wallet and no payment. They pin the call
order (`charter_offers` then `charter_run_python`, with `charter_lease` only
when the run returns just a `leaseId`), the printed result, and that a usage
error exits 2 with zero tool calls — zero paid calls included.
