#!/usr/bin/env python3
"""A local, payment-free stand-in for charter-mcp used by the tests.

It speaks MCP over stdio and returns JSON text in the same shape as the
three Charter tools used by the example.  It never opens a network
connection and never touches a wallet.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from mcp.server import MCPServer

LEASE_ID = "0123456789abcdef0123456789abcdef"
SCENARIO = os.environ.get("FAKE_CHARTER_SCENARIO", "immediate_ssh")
CALL_LOG = os.environ.get("FAKE_CHARTER_CALL_LOG")

server = MCPServer("fake-charter")
lease_calls = 0


def record(name: str, arguments: dict[str, Any]) -> None:
    if not CALL_LOG:
        return
    with Path(CALL_LOG).open("a", encoding="utf-8") as log:
        log.write(json.dumps({"name": name, "arguments": arguments}) + "\n")


def lease_payload(
    *, with_ssh: bool, ssh_how: str = "Plain SSH: ssh -p 22000 tenant@192.0.2.10"
) -> dict[str, Any]:
    lease: dict[str, Any] = {
        "leaseId": LEASE_ID,
        "state": "running",
        "paidIntervals": 1,
        "paidThrough": "2026-12-06T15:00:00Z",
        "minutesLeft": 55,
        "outputParts": 0,
    }
    if with_ssh:
        lease["ssh"] = {
            "host": "192.0.2.10",
            "port": 22000,
            "user": "tenant",
            "how": ssh_how,
        }
    return {"lease": lease}


@server.tool(name="charter_rent_home")
def charter_rent_home(sshKeys: list[str]) -> str:
    record("charter_rent_home", {"sshKeys": sshKeys})
    if SCENARIO == "rent_error":
        raise RuntimeError("the rent was refused: busy. Nothing was charged.")
    return json.dumps(
        {
            "leaseId": LEASE_ID,
            "offerId": "fake-offer",
            "paidUsdc": "0.01",
            "paidThrough": "2026-12-06T15:00:00Z",
            "next": "Read the lease until it shows ssh.",
        }
    )


@server.tool(name="charter_lease")
def charter_lease(leaseId: str) -> str:
    global lease_calls
    lease_calls += 1
    record("charter_lease", {"leaseId": leaseId})
    if SCENARIO == "never_ssh":
        return json.dumps(lease_payload(with_ssh=False))
    if SCENARIO == "invalid_ssh":
        return json.dumps(
            lease_payload(
                with_ssh=True,
                ssh_how="The host sent an address that is not a valid ssh login.",
            )
        )
    if SCENARIO == "ssh_after_2":
        return json.dumps(lease_payload(with_ssh=lease_calls >= 3))
    return json.dumps(lease_payload(with_ssh=True))


@server.tool(name="charter_extend")
def charter_extend(leaseId: str, hours: int) -> str:
    record("charter_extend", {"leaseId": leaseId, "hours": hours})
    return json.dumps(
        {
            "leaseId": leaseId,
            "hoursPaid": hours,
            "paidUsdc": "0.01",
            "paidThrough": "2026-12-06T16:00:00Z",
            "txs": ["0xfake"],
        }
    )


if __name__ == "__main__":
    server.run("stdio")
