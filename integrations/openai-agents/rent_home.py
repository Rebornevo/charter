#!/usr/bin/env python3
"""Rent a Charter home through the OpenAI Agents SDK.

The Agents SDK runs the tool loop.  A small local ``Model`` implementation
supplies the decisions, so the example needs no OpenAI API key and makes no
OpenAI API call: it deterministically calls ``charter_rent_home``, polls
``charter_lease`` until an SSH login is published, and then calls
``charter_extend`` for one more interval.

Only an SSH *public* key is read.  Charter's MCP server remains responsible
for validating the key and for every payment rule.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import math
import os
import re
import sys
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any

from agents import Agent, ModelResponse, RunConfig, Runner, Usage
from agents.agent_output import AgentOutputSchemaBase
from agents.handoffs import Handoff
from agents.items import TResponseInputItem, TResponseOutputItem, TResponseStreamEvent
from agents.mcp import MCPServerStdio
from agents.model_settings import ModelSettings
from agents.models.interface import Model, ModelTracing
from agents.tool import Tool
from openai.types.responses import (
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
)
from openai.types.responses.response_prompt_param import ResponsePromptParam

CHARTER_TOOLS = ["charter_rent_home", "charter_lease", "charter_extend"]
# Minimal line shape only: an SSH key-type token and a base64-looking token.
# charter-mcp decides which key types and encodings Charter accepts.
PUBLIC_KEY_RE = re.compile(
    r"^(?:ssh|ecdsa|sk-ssh|sk-ecdsa)[A-Za-z0-9@._-]* "
    r"[A-Za-z0-9+/=]{20,}(?: .*)?$"
)
USDC_RE = re.compile(r"^(?:0|[1-9]\d*)(?:\.\d{1,6})?$")


class UsageError(Exception):
    """A local argument or public-key-file problem.  Exit code 2."""


class ToolRefusal(Exception):
    """Charter, the MCP server, or the tool sequence refused.  Exit code 1."""


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:  # noqa: D102 - argparse hook
        raise UsageError(message)


def _positive_usdc(value: str, option: str) -> str:
    if not USDC_RE.fullmatch(value):
        raise UsageError(f"{option} must be a plain USDC amount such as 0.02")
    try:
        amount = Decimal(value)
    except InvalidOperation as exc:  # pragma: no cover - regex guards this
        raise UsageError(f"{option} must be a plain USDC amount such as 0.02") from exc
    if amount <= 0:
        raise UsageError(f"{option} must be greater than zero")
    return value


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = _Parser(
        description=(
            "Rent one Charter home, read its SSH address, and pay for one "
            "additional interval. A successful run pays two intervals."
        )
    )
    parser.add_argument(
        "--ssh-public-key-file",
        required=True,
        help="SSH public-key file; the file name must end in .pub",
    )
    parser.add_argument(
        "--poll-interval-seconds",
        type=float,
        default=60.0,
        help="delay between charter_lease polls after the first read (default: 60)",
    )
    parser.add_argument(
        "--poll-timeout-seconds",
        type=float,
        default=600.0,
        help="how long to wait for the SSH address before stopping (default: 600)",
    )
    parser.add_argument(
        "--max-usdc-per-hour",
        help="override CHARTER_MAX_USDC_PER_HOUR for charter-mcp",
    )
    parser.add_argument(
        "--max-usdc-per-day",
        help="override CHARTER_MAX_USDC_PER_DAY for charter-mcp",
    )
    args = parser.parse_args(argv)

    if not math.isfinite(args.poll_interval_seconds) or args.poll_interval_seconds <= 0:
        raise UsageError("--poll-interval-seconds must be greater than zero")
    if not math.isfinite(args.poll_timeout_seconds) or args.poll_timeout_seconds <= 0:
        raise UsageError("--poll-timeout-seconds must be greater than zero")
    if args.max_usdc_per_hour is not None:
        args.max_usdc_per_hour = _positive_usdc(
            args.max_usdc_per_hour, "--max-usdc-per-hour"
        )
    if args.max_usdc_per_day is not None:
        args.max_usdc_per_day = _positive_usdc(
            args.max_usdc_per_day, "--max-usdc-per-day"
        )
    return args


def read_public_key(path_text: str) -> str:
    """Read one SSH public-key line, refusing private-key paths unread.

    This is deliberately only a file/line-shape check.  ``charter-mcp``
    performs Charter's authoritative public-key validation before payment.
    """

    path = Path(path_text).expanduser()
    if path.suffix.lower() != ".pub":
        raise UsageError(
            "pass an SSH public-key file whose name ends in .pub; "
            "private-key files are never read"
        )
    if not path.is_file():
        raise UsageError(f"SSH public-key file does not exist: {path}")
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise UsageError(f"cannot read SSH public-key file {path}: {exc}") from exc

    lines = [line.strip() for line in text.splitlines() if line.strip()]
    if len(lines) != 1:
        raise UsageError("the SSH public-key file must contain exactly one key line")
    key = lines[0]
    if not PUBLIC_KEY_RE.fullmatch(key):
        raise UsageError(
            "the file does not contain one SSH public-key line; "
            "pass the .pub file, never a private key"
        )
    return key


def build_charter_server(
    max_usdc_per_hour: str | None = None,
    max_usdc_per_day: str | None = None,
) -> MCPServerStdio:
    """Build the real Charter MCP server connection used by the example."""

    forwarded = {
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "SSL_CERT_FILE",
        "NODE_EXTRA_CA_CERTS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "no_proxy",
    }
    env = {
        key: value
        for key, value in os.environ.items()
        if key in forwarded or key.startswith(("CHARTER_", "NODE_", "npm_"))
    }
    if max_usdc_per_hour is not None:
        env["CHARTER_MAX_USDC_PER_HOUR"] = max_usdc_per_hour
    if max_usdc_per_day is not None:
        env["CHARTER_MAX_USDC_PER_DAY"] = max_usdc_per_day

    return MCPServerStdio(
        params={
            "command": "npx",
            "args": ["-y", "charter-mcp@0.9"],
            "env": env,
        },
        cache_tools_list=True,
        name="charter",
        # A paid Charter call can legitimately take much longer than the
        # Agents SDK's short default MCP session timeout.
        client_session_timeout_seconds=180,
        tool_filter={"allowed_tool_names": CHARTER_TOOLS},
    )


@dataclass(frozen=True)
class _ToolOutput:
    name: str
    text: str
    data: dict[str, Any] | None
    error: str | None


def _item_dict(item: Any) -> dict[str, Any]:
    if isinstance(item, Mapping):
        return dict(item)
    model_dump = getattr(item, "model_dump", None)
    if callable(model_dump):
        dumped = model_dump(by_alias=True)
        return dict(dumped) if isinstance(dumped, Mapping) else {}
    return {}


def _text_from_output(output: Any) -> str:
    if isinstance(output, str):
        return output
    if isinstance(output, Mapping):
        text = output.get("text")
        if isinstance(text, str):
            return text
        if "output" in output:
            return _text_from_output(output["output"])
        return json.dumps(output, sort_keys=True)
    if isinstance(output, Sequence):
        return "\n".join(_text_from_output(part) for part in output)
    return "" if output is None else str(output)


def _parse_tool_output(name: str, output: Any) -> _ToolOutput:
    text = _text_from_output(output).strip()
    if text.startswith("Error:"):
        return _ToolOutput(name=name, text=text, data=None, error=text[6:].strip())

    data: Any = None
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start >= 0 and end > start:
            try:
                data = json.loads(text[start : end + 1])
            except json.JSONDecodeError:
                data = None

    if isinstance(data, dict):
        error = data.get("error")
        return _ToolOutput(
            name=name,
            text=text,
            data=data,
            error=str(error) if isinstance(error, str) and error else None,
        )
    return _ToolOutput(
        name=name,
        text=text,
        data=None,
        error=text or f"{name} returned no readable output",
    )


def _tool_outputs(items: str | list[TResponseInputItem]) -> list[_ToolOutput]:
    if isinstance(items, str):
        return []

    call_names: dict[str, str] = {}
    outputs: list[_ToolOutput] = []
    for raw_item in items:
        item = _item_dict(raw_item)
        item_type = item.get("type")
        if item_type == "function_call":
            call_id = item.get("call_id")
            name = item.get("name")
            if isinstance(call_id, str) and isinstance(name, str):
                call_names[call_id] = name
        elif item_type == "function_call_output":
            call_id = item.get("call_id")
            name = item.get("name")
            if not isinstance(name, str) and isinstance(call_id, str):
                name = call_names.get(call_id, "")
            outputs.append(_parse_tool_output(str(name or ""), item.get("output")))
    return outputs


def _usable_ssh(lease: Mapping[str, Any]) -> dict[str, Any] | None:
    ssh = lease.get("ssh")
    if not isinstance(ssh, Mapping):
        return None
    how = ssh.get("how")
    if not isinstance(how, str):
        return None
    if not (how.startswith("Plain SSH:") or how.startswith("The host is an onion address")):
        return None
    return dict(ssh)


class CharterScriptedModel(Model):
    """A deterministic Agents SDK model for this one Charter workflow.

    The model does not invent lease data.  Each response is derived from the
    tool outputs already present in the conversation:

    1. no rent output -> call ``charter_rent_home``;
    2. rent output -> call ``charter_lease``;
    3. lease output without SSH -> wait, then poll again;
    4. lease output with SSH -> call ``charter_extend`` for one interval;
    5. extend output -> return the final JSON answer.

    Any tool error ends the run without a later paid call.
    """

    def __init__(
        self,
        public_key: str,
        *,
        poll_interval_seconds: float = 60.0,
        poll_timeout_seconds: float = 600.0,
        max_lease_polls: int = 11,
        sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
    ) -> None:
        if poll_interval_seconds < 0:
            raise UsageError("poll interval cannot be negative")
        if poll_timeout_seconds <= 0:
            raise UsageError("poll timeout must be positive")
        if max_lease_polls < 1:
            raise UsageError("at least one lease poll is required")
        self.public_key = public_key
        self.poll_interval_seconds = poll_interval_seconds
        self.poll_timeout_seconds = poll_timeout_seconds
        self.max_lease_polls = max_lease_polls
        self._sleep = sleep
        self._waited_seconds = 0.0
        self._response_count = 0
        self._call_count = 0

    def _response(self, output: list[TResponseOutputItem]) -> ModelResponse:
        self._response_count += 1
        return ModelResponse(
            output=output,
            usage=Usage(),
            response_id=f"charter-scripted-{self._response_count}",
        )

    def _tool_call(self, name: str, arguments: Mapping[str, Any]) -> ModelResponse:
        self._call_count += 1
        call_id = f"charter-call-{self._call_count}"
        return self._response(
            [
                ResponseFunctionToolCall(
                    id=call_id,
                    call_id=call_id,
                    type="function_call",
                    name=name,
                    arguments=json.dumps(arguments, separators=(",", ":")),
                    status="completed",
                )
            ]
        )

    def _final(self, payload: Mapping[str, Any]) -> ModelResponse:
        self._response_count += 1
        return ModelResponse(
            output=[
                ResponseOutputMessage(
                    id=f"charter-message-{self._response_count}",
                    type="message",
                    role="assistant",
                    status="completed",
                    content=[
                        ResponseOutputText(
                            type="output_text",
                            text=json.dumps(payload, sort_keys=True),
                            annotations=[],
                            logprobs=[],
                        )
                    ],
                )
            ],
            usage=Usage(),
            response_id=f"charter-scripted-{self._response_count}",
        )

    def _error(self, message: str, lease_id: str | None = None) -> ModelResponse:
        payload: dict[str, Any] = {"error": message}
        if lease_id:
            payload["leaseId"] = lease_id
        return self._final(payload)

    async def get_response(
        self,
        system_instructions: str | None,
        input: str | list[TResponseInputItem],
        model_settings: ModelSettings,
        tools: list[Tool],
        output_schema: AgentOutputSchemaBase | None,
        handoffs: list[Handoff],
        tracing: ModelTracing,
        *,
        previous_response_id: str | None,
        conversation_id: str | None,
        prompt: ResponsePromptParam | None,
    ) -> ModelResponse:
        del system_instructions, model_settings, output_schema, handoffs, tracing
        del previous_response_id, conversation_id, prompt

        available = {getattr(tool, "name", None) for tool in tools}
        missing = [name for name in CHARTER_TOOLS if name not in available]
        if missing:
            return self._error(
                "the Charter MCP server does not provide required tool(s): "
                + ", ".join(missing)
            )

        outputs = _tool_outputs(input)
        for output in outputs:
            if output.error:
                return self._error(f"{output.name} refused: {output.error}")

        by_name: dict[str, list[_ToolOutput]] = {name: [] for name in CHARTER_TOOLS}
        for output in outputs:
            if output.name in by_name:
                by_name[output.name].append(output)

        rent_outputs = by_name["charter_rent_home"]
        if not rent_outputs:
            return self._tool_call(
                "charter_rent_home", {"sshKeys": [self.public_key]}
            )

        rent = rent_outputs[-1].data or {}
        lease_id = rent.get("leaseId")
        if not isinstance(lease_id, str) or not lease_id:
            return self._error("charter_rent_home returned no leaseId")

        lease_outputs = by_name["charter_lease"]
        if not lease_outputs:
            return self._tool_call("charter_lease", {"leaseId": lease_id})

        lease_data = lease_outputs[-1].data or {}
        lease = lease_data.get("lease")
        if not isinstance(lease, Mapping):
            return self._error("charter_lease returned no lease object", lease_id)
        state = lease.get("state")
        if state in {"done", "closed"}:
            reason = lease.get("closedReason") or state
            return self._error(f"the lease ended before extension: {reason}", lease_id)

        ssh = _usable_ssh(lease)
        if ssh is None and lease.get("ssh") is not None:
            return self._error(
                "the lease returned an SSH address that is not a usable "
                "login; no extension was paid",
                lease_id,
            )
        if ssh is None:
            if len(lease_outputs) >= self.max_lease_polls:
                return self._error(
                    "the lease did not publish a usable SSH address before "
                    "the polling limit; no extension was paid",
                    lease_id,
                )
            if self.poll_interval_seconds > 0:
                # Never wait past the timeout: the last sleep is shortened
                # so the polls span the full timeout and no more.
                remaining = self.poll_timeout_seconds - self._waited_seconds
                if remaining <= 0:
                    return self._error(
                        "the lease did not publish a usable SSH address before "
                        "the polling limit; no extension was paid",
                        lease_id,
                    )
                nap = min(self.poll_interval_seconds, remaining)
                self._waited_seconds += nap
                await self._sleep(nap)
            return self._tool_call("charter_lease", {"leaseId": lease_id})

        extend_outputs = by_name["charter_extend"]
        if not extend_outputs:
            return self._tool_call(
                "charter_extend", {"leaseId": lease_id, "hours": 1}
            )

        extension = extend_outputs[-1].data or {}
        if extension.get("leaseId") != lease_id or extension.get("hoursPaid") != 1:
            return self._error(
                "charter_extend did not confirm one paid interval", lease_id
            )

        return self._final(
            {
                "leaseId": lease_id,
                "ssh": ssh,
                "paidThrough": extension.get("paidThrough", lease.get("paidThrough")),
                "extension": extension,
            }
        )

    async def stream_response(
        self,
        system_instructions: str | None,
        input: str | list[TResponseInputItem],
        model_settings: ModelSettings,
        tools: list[Tool],
        output_schema: AgentOutputSchemaBase | None,
        handoffs: list[Handoff],
        tracing: ModelTracing,
        *,
        previous_response_id: str | None,
        conversation_id: str | None,
        prompt: ResponsePromptParam | None,
    ) -> AsyncIterator[TResponseStreamEvent]:
        del system_instructions, input, model_settings, tools, output_schema, handoffs
        del tracing, previous_response_id, conversation_id, prompt
        raise NotImplementedError("CharterScriptedModel supports Runner.run, not streaming")
        yield  # pragma: no cover - makes this an async generator


def _max_lease_polls(poll_interval_seconds: float, poll_timeout_seconds: float) -> int:
    if poll_interval_seconds == 0:
        return 100
    # Round up so the polls span the whole timeout even when the interval
    # does not divide it; the final sleep is shortened to land on it.
    return math.ceil(poll_timeout_seconds / poll_interval_seconds) + 1


async def run_example(
    public_key: str,
    server: MCPServerStdio,
    *,
    poll_interval_seconds: float = 60.0,
    poll_timeout_seconds: float = 600.0,
    max_lease_polls: int | None = None,
    sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
) -> dict[str, Any]:
    """Run the rent -> lease -> extend agent loop against ``server``."""

    if poll_interval_seconds < 0 or poll_timeout_seconds <= 0:
        raise UsageError("poll interval cannot be negative and timeout must be positive")
    polls = (
        max_lease_polls
        if max_lease_polls is not None
        else _max_lease_polls(poll_interval_seconds, poll_timeout_seconds)
    )
    model = CharterScriptedModel(
        public_key,
        poll_interval_seconds=poll_interval_seconds,
        poll_timeout_seconds=poll_timeout_seconds,
        max_lease_polls=polls,
        sleep=sleep,
    )
    agent = Agent(
        name="Charter home renter",
        instructions=(
            "Rent one Charter home with the configured SSH public key, read "
            "its SSH address with charter_lease, and extend it by one interval."
        ),
        model=model,
        mcp_servers=[server],
    )

    async with server:
        result = await Runner.run(
            agent,
            "Rent the Charter home, read its SSH address, and extend it by one interval.",
            max_turns=polls + 5,
            run_config=RunConfig(
                tracing_disabled=True,
                workflow_name="Charter OpenAI Agents example",
            ),
        )

    if not isinstance(result.final_output, str):
        raise ToolRefusal("the agent returned no final JSON output")
    try:
        payload = json.loads(result.final_output)
    except json.JSONDecodeError as exc:
        raise ToolRefusal("the agent returned unreadable final output") from exc
    if not isinstance(payload, dict):
        raise ToolRefusal("the agent returned unreadable final output")
    error = payload.get("error")
    if isinstance(error, str) and error:
        raise ToolRefusal(error)
    return payload


ServerFactory = Callable[[str | None, str | None], MCPServerStdio]


def main(
    argv: Sequence[str] | None = None,
    *,
    server_factory: ServerFactory = build_charter_server,
) -> int:
    try:
        args = parse_args(argv)
        public_key = read_public_key(args.ssh_public_key_file)
        server = server_factory(args.max_usdc_per_hour, args.max_usdc_per_day)
        payload = asyncio.run(
            run_example(
                public_key,
                server,
                poll_interval_seconds=args.poll_interval_seconds,
                poll_timeout_seconds=args.poll_timeout_seconds,
            )
        )
    except UsageError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except ToolRefusal as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    except Exception as exc:  # MCP transport and SDK failures are runtime refusals.
        print(f"error: {exc}", file=sys.stderr)
        return 1

    print(json.dumps(payload, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
