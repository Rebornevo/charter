#!/usr/bin/env python3
"""Charter + CrewAI: one agent fetches pages with `charter_fetch_pages` and
summarizes them.

The Charter tools come from the `charter-mcp` MCP server (stdio), attached to
a CrewAI agent through `crewai-tools`' `MCPServerAdapter`. All Charter rules
— pricing, the spend caps, payment signing — stay inside `charter-mcp`; this
example only checks the shape of its own arguments (one to five http/https
URLs, the input constraint in the tool's own description) before any tool
call, so a usage mistake never reaches a paid call.

No LLM API key is needed: a scripted `BaseLLM` drives the agent
deterministically. Its first reply asks for the `charter_fetch_pages` tool
call, and once the tool result is back it answers with an excerpt of that
result text. The printed summary is always that deterministic excerpt, never
text the model made up. Swap `ScriptedLLM` for a real `crewai.LLM` if you
want a model-written summary instead (see README.md).

Exit codes: 0 = fetched and summarized, 2 = usage error (nothing was
called, nothing paid), 1 = the Charter tool refused or failed.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from typing import Any
from urllib.parse import urlparse

# The MCP server this example attaches. Pinned to the 0.9 line so the tool
# names and arguments below match the server that runs.
CHARTER_MCP_PACKAGE = "charter-mcp@0.9"
FETCH_TOOL = "charter_fetch_pages"

_HTTP_URL = re.compile(r"^https?://", re.IGNORECASE)


class UsageError(Exception):
    """The command line does not match the tool's input constraints."""


def validate_urls(urls: list[str]) -> list[str]:
    """Check the `charter_fetch_pages` input shape before any tool call.

    Mirrors the tool's own schema (one to five http or https URLs). This is
    argument-shape checking only; price, caps and payment stay in
    `charter-mcp`.
    """
    if not 1 <= len(urls) <= 5:
        raise UsageError("give one to five URLs; nothing was called or paid")
    for url in urls:
        if not isinstance(url, str) or not _HTTP_URL.match(url) or any(c.isspace() for c in url):
            raise UsageError(f"not an http or https URL: {url!r}; nothing was called or paid")
        parsed = urlparse(url)
        try:
            _ = parsed.port
        except ValueError:
            raise UsageError(f"not an http or https URL: {url!r}; nothing was called or paid") from None
        if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
            raise UsageError(f"not an http or https URL: {url!r}; nothing was called or paid")
    return urls


def _excerpt(text: str, limit: int = 280) -> str:
    """One deterministic excerpt: whitespace collapsed, cut at `limit`."""
    flat = " ".join(str(text).split())
    if len(flat) <= limit:
        return flat
    return flat[:limit].rstrip() + "…"


def is_tool_error(result_text: str) -> bool:
    """`charter-mcp` reports a refused call as text starting with `Error:`."""
    return str(result_text).lstrip().startswith("Error:")


def summarize(result_text: str) -> str:
    """Summarize a `charter_fetch_pages` result by excerpting its text.

    Deterministic and extractive only: every word comes from the tool
    result. A fetch result is JSON with `output.pages[].text` when the job
    finished inside the wait; while it is still running the result carries
    the lease id and a `next` note instead.
    """
    try:
        data = json.loads(result_text)
    except (ValueError, TypeError):
        return _excerpt(result_text, limit=500)
    if not isinstance(data, dict):
        return _excerpt(result_text, limit=500)
    pages = (data.get("output") or {}).get("pages")
    if isinstance(pages, list) and pages:
        lines = []
        rented = data.get("rented") or {}
        lease_id = rented.get("leaseId") or (data.get("lease") or {}).get("leaseId")
        if lease_id:
            header = f"Lease {lease_id}"
            if rented.get("tx"):
                header += f" (paid {rented.get('paidUsdc', '?')} USDC, tx {rented['tx']})"
            lines.append(header + ":")
        for page in pages:
            url = page.get("url", "?")
            if page.get("error"):
                lines.append(f"- {url}: (page error: {page['error']})")
            else:
                lines.append(f"- {url}: {_excerpt(page.get('text', ''))}")
        return "\n".join(lines)
    lease = data.get("lease") or {}
    lease_id = lease.get("leaseId") or (data.get("rented") or {}).get("leaseId", "?")
    note = data.get("next") or "the fetch job returned no page text"
    return f"Lease {lease_id}: {_excerpt(note, limit=500)}"


def build_scripted_llm(urls: list[str], record: dict[str, Any]):
    """A `BaseLLM` that drives the agent without any model API key.

    First call: ask for the `charter_fetch_pages` tool call with exactly the
    validated URLs. Later calls (the tool result is in `record`): answer
    with the excerpt summary of that result. It uses CrewAI's text (ReAct)
    tool path, so `supports_function_calling` is False.
    """
    from crewai.llms.base_llm import BaseLLM

    class ScriptedLLM(BaseLLM):
        def __init__(self) -> None:
            super().__init__(model="scripted-charter-fetch")
            object.__setattr__(self, "_urls", urls)
            object.__setattr__(self, "_record", record)

        def call(self, messages, tools=None, callbacks=None, available_functions=None,
                 from_task=None, from_agent=None, response_model=None, **kwargs) -> str:
            result = self._record.get("result")
            if result is None:
                action_input = json.dumps({"urls": self._urls, "waitSeconds": 240})
                return (
                    "Thought: I will fetch the pages with charter_fetch_pages.\n"
                    f"Action: {FETCH_TOOL}\n"
                    f"Action Input: {action_input}"
                )
            return (
                "Thought: I have the fetched page text; I will summarize it by excerpt.\n"
                f"Final Answer: {summarize(result)}"
            )

        def supports_function_calling(self) -> bool:
            return False

        def get_context_window_size(self) -> int:
            return 128_000

    return ScriptedLLM()


def recording_tool(inner: Any, record: dict[str, Any]):
    """Wrap a Charter tool so the run keeps its raw result and call count.

    The wrapper delegates unchanged; it only records, so the exit code and
    the summary can be decided from what the tool actually returned.
    """
    from crewai.tools import BaseTool
    from pydantic import BaseModel

    class RecordingTool(BaseTool):
        name: str = inner.name
        description: str = inner.description
        args_schema: type[BaseModel] = inner.args_schema

        def _run(self, **kwargs: Any) -> Any:
            record["calls"] = record.get("calls", 0) + 1
            record.setdefault("call_args", []).append(kwargs)
            result = inner._run(**kwargs) if hasattr(inner, "_run") else inner.run(**kwargs)
            record["result"] = result if isinstance(result, str) else json.dumps(result)
            return result

    return RecordingTool()


def run_crew(urls: list[str], tools: list[Any], record: dict[str, Any]) -> str:
    """Run the one-agent crew: fetch the URLs, then summarize by excerpt."""
    from crewai import Agent, Crew, Process, Task

    agent = Agent(
        role="Page researcher",
        goal="Fetch the given pages with charter_fetch_pages and summarize what they say",
        backstory="You rent a headless browser on Charter to read pages, then report excerpts of the fetched text.",
        tools=tools,
        llm=build_scripted_llm(urls, record),
        allow_delegation=False,
        verbose=False,
    )
    task = Task(
        description=(
            "Fetch these pages with the charter_fetch_pages tool: "
            + ", ".join(urls)
            + ". Then summarize the fetched text."
        ),
        expected_output="An excerpt summary of each fetched page's text.",
        agent=agent,
    )
    crew = Crew(agents=[agent], tasks=[task], process=Process.sequential, verbose=False)
    return str(crew.kickoff())


# Only these variables, plus every CHARTER_* setting, reach the charter-mcp
# subprocess; the rest of the operator's environment stays in this process.
_FORWARDED_ENV_VARS = frozenset(
    {
        "PATH",
        "HOME",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "http_proxy",
        "https_proxy",
        "NO_PROXY",
        "no_proxy",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    }
)


def _server_env() -> dict[str, str]:
    """The charter-mcp subprocess environment: PATH/HOME and the proxy/CA
    settings npx needs, plus every CHARTER_* setting (the spend caps among
    them). Unrelated shell variables are not forwarded."""
    return {
        key: value
        for key, value in os.environ.items()
        if key.startswith("CHARTER_") or key in _FORWARDED_ENV_VARS
    }


def charter_tools(record: dict[str, Any]):
    """Attach `charter-mcp` over stdio and return (tools, close) for the crew.

    Only `charter_fetch_pages` is handed to the agent: it is the one paid
    tool this example uses, and a short tool list keeps the agent from
    picking a different paid tool. The subprocess env forwards only
    PATH/HOME, the proxy/CA settings npx needs, and CHARTER_* settings.
    """
    from crewai_tools import MCPServerAdapter
    from mcp import StdioServerParameters

    params = StdioServerParameters(
        command="npx",
        args=["-y", CHARTER_MCP_PACKAGE],
        env=_server_env(),
    )
    adapter = MCPServerAdapter(params)
    tools = [recording_tool(t, record) for t in adapter.tools if t.name == FETCH_TOOL]
    if not tools:
        adapter.stop()
        raise RuntimeError(f"{FETCH_TOOL} not offered by {CHARTER_MCP_PACKAGE}")
    return tools, adapter.stop


def fake_tools(record: dict[str, Any]):
    """An in-process stand-in for `charter_fetch_pages`: no MCP, no network.

    Returns a result in the real tool's shape so `--fake` runs and the tests
    exercise the same summary path as a paid run.
    """
    from crewai.tools import BaseTool
    from pydantic import BaseModel, Field

    class FetchArgs(BaseModel):
        urls: list[str] = Field(..., description="one to five http or https URLs")
        waitSeconds: int | None = Field(default=None, description="how long to wait for the job")

    class FakeFetchTool(BaseTool):
        name: str = FETCH_TOOL
        description: str = (
            "PAID (fake). Loads up to five http or https pages and returns each page's text. "
            "This fake returns canned text and pays nothing."
        )
        args_schema: type[BaseModel] = FetchArgs

        def _run(self, urls: list[str], waitSeconds: int | None = None) -> str:
            record["calls"] = record.get("calls", 0) + 1
            record.setdefault("call_args", []).append({"urls": urls, "waitSeconds": waitSeconds})
            result = json.dumps(
                {
                    "lease": {"leaseId": "0" * 32, "state": "done", "paidIntervals": 1},
                    "output": {
                        "pages": [
                            {
                                "url": url,
                                "text": (
                                    f"Fake page text for {url}. "
                                    "Charter rents compute by the hour, paid in USDC on Base. "
                                    "This canned sentence is the whole page."
                                ),
                                "screenshot": "none",
                            }
                            for url in urls
                        ]
                    },
                }
            )
            record["result"] = result
            return result

    return [FakeFetchTool()], (lambda: None)


def main(argv: list[str] | None = None, tool_provider=None) -> int:
    parser = argparse.ArgumentParser(
        description="Fetch pages with Charter's charter_fetch_pages tool and summarize them (CrewAI)."
    )
    parser.add_argument("urls", nargs="*", help="one to five http or https URLs")
    parser.add_argument(
        "--fake",
        action="store_true",
        help="use the in-process fake tool instead of charter-mcp (no network, no payment)",
    )
    args = parser.parse_args(argv)

    try:
        urls = validate_urls(args.urls)
    except UsageError as e:
        print(f"usage error: {e}", file=sys.stderr)
        return 2

    record: dict[str, Any] = {}
    provider = tool_provider or (fake_tools if args.fake else charter_tools)
    close = lambda: None
    try:
        tools, close = provider(record)
        run_crew(urls, tools, record)
    except Exception as e:  # tool refusal, MCP failure, crew failure: exit 1
        print(f"error: {e}", file=sys.stderr)
        return 1
    finally:
        close()

    result = record.get("result")
    if result is None:
        print("error: the agent never called charter_fetch_pages", file=sys.stderr)
        return 1
    if is_tool_error(result):
        print(result.strip(), file=sys.stderr)
        return 1
    print(summarize(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
