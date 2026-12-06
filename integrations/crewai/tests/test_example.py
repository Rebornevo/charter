"""Fake-door tests for the CrewAI example: no MCP server, no network, no payment.

The fake tool stands in for `charter_fetch_pages` in the real tool's result
shape, so these tests pin the fetch call, the excerpt summary, and the exit
codes (2 = usage error before any call, 1 = tool refusal).
"""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import example


def refusing_tools(record):
    """A fake provider whose tool refuses, the way charter-mcp reports it."""
    from crewai.tools import BaseTool
    from pydantic import BaseModel, Field

    class FetchArgs(BaseModel):
        urls: list[str] = Field(..., description="one to five http or https URLs")
        waitSeconds: int | None = Field(default=None)

    class RefusingTool(BaseTool):
        name: str = example.FETCH_TOOL
        description: str = "PAID (fake). Refuses every call."
        args_schema: type[BaseModel] = FetchArgs

        def _run(self, urls, waitSeconds=None):
            record["calls"] = record.get("calls", 0) + 1
            record["result"] = "Error: one interval costs 0.03 USDC, over this server's cap of 0.02. Nothing was paid."
            return record["result"]

    return [RefusingTool()], (lambda: None)


def test_fake_fetch_call_and_summary(capsys):
    code = example.main(["--fake", "https://example.com"], tool_provider=example.fake_tools)
    assert code == 0
    out = capsys.readouterr().out
    assert out.strip() == (
        "Lease " + "0" * 32 + ":\n"
        "- https://example.com: Fake page text for https://example.com. "
        "Charter rents compute by the hour, paid in USDC on Base. "
        "This canned sentence is the whole page."
    )


def test_fake_fetch_records_one_call_with_the_urls():
    record = {}
    tools, _ = example.fake_tools(record)
    example.run_crew(["https://a.example", "https://b.example"], tools, record)
    assert record["calls"] == 1
    assert record["call_args"] == [
        {"urls": ["https://a.example", "https://b.example"], "waitSeconds": 240}
    ]
    assert example.summarize(record["result"]).splitlines() == [
        "Lease " + "0" * 32 + ":",
        "- https://a.example: Fake page text for https://a.example. Charter rents compute by the hour, paid in USDC on Base. This canned sentence is the whole page.",
        "- https://b.example: Fake page text for https://b.example. Charter rents compute by the hour, paid in USDC on Base. This canned sentence is the whole page.",
    ]


@pytest.mark.parametrize(
    "argv",
    [
        [],
        ["https://a.example"] * 6,
        ["ftp://example.com"],
        ["example.com"],
        ["https://"],
        ["https://exa mple.com"],
    ],
)
def test_usage_errors_exit_2_and_never_call_the_tool(argv, capsys):
    provider_calls = []

    def provider(record):
        provider_calls.append(record)
        return example.fake_tools(record)

    code = example.main(["--fake", *argv], tool_provider=provider)
    assert code == 2
    # The provider (and with it any tool) is never reached: zero paid calls.
    assert provider_calls == []
    assert "usage error" in capsys.readouterr().err


def test_tool_refusal_exits_1(capsys):
    code = example.main(["https://example.com"], tool_provider=refusing_tools)
    assert code == 1
    assert "over this server's cap" in capsys.readouterr().err


def test_validate_urls_accepts_one_to_five_http_urls():
    assert example.validate_urls(["http://a.example", "HTTPS://b.example/x"]) == [
        "http://a.example",
        "HTTPS://b.example/x",
    ]


def test_summarize_still_running_result_names_the_lease():
    result = json.dumps(
        {
            "lease": {"leaseId": "a" * 32, "state": "running"},
            "next": "Still running. Call charter_lease with this leaseId to collect the output; it costs nothing and the hour is already paid.",
        }
    )
    assert example.summarize(result) == (
        "Lease " + "a" * 32 + ": Still running. Call charter_lease with this leaseId "
        "to collect the output; it costs nothing and the hour is already paid."
    )


def test_server_env_forwards_only_charter_and_runtime_vars(monkeypatch):
    monkeypatch.setenv("CHARTER_MAX_USDC_PER_DAY", "5")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "not-forwarded")
    env = example._server_env()
    assert env["CHARTER_MAX_USDC_PER_DAY"] == "5"
    assert "AWS_SECRET_ACCESS_KEY" not in env
    assert all(
        key.startswith("CHARTER_") or key in example._FORWARDED_ENV_VARS
        for key in env
    )
