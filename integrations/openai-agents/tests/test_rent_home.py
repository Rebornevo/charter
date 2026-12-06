from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from agents.mcp import MCPServerStdio

EXAMPLE_DIR = Path(__file__).resolve().parents[1]
FAKE_SERVER = Path(__file__).with_name("fake_charter_mcp.py")
sys.path.insert(0, str(EXAMPLE_DIR))

import rent_home  # noqa: E402

PUBLIC_KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleOnly test@example"


class CharterOpenAIAgentsExampleTests(unittest.IsolatedAsyncioTestCase):
    def fake_server(self, directory: Path, scenario: str) -> tuple[MCPServerStdio, Path]:
        call_log = directory / "calls.jsonl"
        server = MCPServerStdio(
            params={
                "command": sys.executable,
                "args": [str(FAKE_SERVER)],
                "env": {
                    "FAKE_CHARTER_CALL_LOG": str(call_log),
                    "FAKE_CHARTER_SCENARIO": scenario,
                },
            },
            cache_tools_list=True,
            name="fake-charter",
            client_session_timeout_seconds=10,
            tool_filter={"allowed_tool_names": rent_home.CHARTER_TOOLS},
        )
        return server, call_log

    @staticmethod
    def calls(call_log: Path) -> list[dict[str, object]]:
        if not call_log.exists():
            return []
        return [json.loads(line) for line in call_log.read_text().splitlines()]

    async def test_rent_lease_extend_order_and_output(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            server, call_log = self.fake_server(Path(tmp), "immediate_ssh")
            result = await rent_home.run_example(
                PUBLIC_KEY,
                server,
                poll_interval_seconds=0,
                max_lease_polls=3,
            )

            self.assertEqual(result["leaseId"], "0123456789abcdef0123456789abcdef")
            self.assertEqual(
                result["ssh"]["how"], "Plain SSH: ssh -p 22000 tenant@192.0.2.10"
            )
            self.assertEqual(result["extension"]["hoursPaid"], 1)
            self.assertEqual(result["paidThrough"], "2026-12-06T16:00:00Z")

            calls = self.calls(call_log)
            self.assertEqual(
                [call["name"] for call in calls],
                ["charter_rent_home", "charter_lease", "charter_extend"],
            )
            self.assertEqual(calls[0]["arguments"], {"sshKeys": [PUBLIC_KEY]})
            self.assertEqual(
                calls[2]["arguments"],
                {"leaseId": "0123456789abcdef0123456789abcdef", "hours": 1},
            )

    async def test_lease_polling_waits_for_ssh_address(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            server, call_log = self.fake_server(Path(tmp), "ssh_after_2")
            result = await rent_home.run_example(
                PUBLIC_KEY,
                server,
                poll_interval_seconds=0,
                max_lease_polls=5,
            )

            self.assertEqual(result["ssh"]["port"], 22000)
            self.assertEqual(
                [call["name"] for call in self.calls(call_log)],
                [
                    "charter_rent_home",
                    "charter_lease",
                    "charter_lease",
                    "charter_lease",
                    "charter_extend",
                ],
            )

    async def test_lease_polling_limit_stops_before_extend(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            server, call_log = self.fake_server(Path(tmp), "never_ssh")
            with self.assertRaisesRegex(rent_home.ToolRefusal, "no extension was paid"):
                await rent_home.run_example(
                    PUBLIC_KEY,
                    server,
                    poll_interval_seconds=0,
                    max_lease_polls=2,
                )

            self.assertEqual(
                [call["name"] for call in self.calls(call_log)],
                ["charter_rent_home", "charter_lease", "charter_lease"],
            )

    async def test_polling_waits_the_full_timeout(self) -> None:
        sleeps: list[float] = []

        async def record_sleep(seconds: float) -> None:
            sleeps.append(seconds)

        with tempfile.TemporaryDirectory() as tmp:
            server, call_log = self.fake_server(Path(tmp), "never_ssh")
            with self.assertRaisesRegex(rent_home.ToolRefusal, "no extension was paid"):
                await rent_home.run_example(
                    PUBLIC_KEY,
                    server,
                    poll_interval_seconds=400,
                    poll_timeout_seconds=600,
                    sleep=record_sleep,
                )

            self.assertEqual(sleeps, [400, 200])
            self.assertEqual(
                [call["name"] for call in self.calls(call_log)],
                ["charter_rent_home", "charter_lease", "charter_lease", "charter_lease"],
            )

    def test_max_lease_polls_rounds_up(self) -> None:
        self.assertEqual(rent_home._max_lease_polls(400, 600), 3)
        self.assertEqual(rent_home._max_lease_polls(700, 600), 2)
        self.assertEqual(rent_home._max_lease_polls(60, 600), 11)
        self.assertEqual(rent_home._max_lease_polls(0, 600), 100)

    async def test_unusable_ssh_address_stops_before_extend(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            server, call_log = self.fake_server(Path(tmp), "invalid_ssh")
            with self.assertRaisesRegex(rent_home.ToolRefusal, "not a usable login"):
                await rent_home.run_example(
                    PUBLIC_KEY,
                    server,
                    poll_interval_seconds=0,
                    max_lease_polls=5,
                )

            self.assertEqual(
                [call["name"] for call in self.calls(call_log)],
                ["charter_rent_home", "charter_lease"],
            )

    async def test_tool_refusal_stops_before_later_paid_calls(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            server, call_log = self.fake_server(Path(tmp), "rent_error")
            with self.assertRaisesRegex(rent_home.ToolRefusal, "charter_rent_home refused"):
                await rent_home.run_example(
                    PUBLIC_KEY,
                    server,
                    poll_interval_seconds=0,
                    max_lease_polls=3,
                )

            self.assertEqual(
                [call["name"] for call in self.calls(call_log)], ["charter_rent_home"]
            )

    def test_bad_key_arguments_exit_2_without_starting_mcp(self) -> None:
        factory_calls: list[tuple[str | None, str | None]] = []

        def factory(hour: str | None, day: str | None) -> MCPServerStdio:
            factory_calls.append((hour, day))
            raise AssertionError("MCP must not start for a usage error")

        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            missing = directory / "missing.pub"
            self.assertEqual(
                rent_home.main(
                    ["--ssh-public-key-file", str(missing)], server_factory=factory
                ),
                2,
            )

            private_key = directory / "id_ed25519"
            private_key.write_text("-----BEGIN OPENSSH PRIVATE KEY-----\n")
            self.assertEqual(
                rent_home.main(
                    ["--ssh-public-key-file", str(private_key)], server_factory=factory
                ),
                2,
            )

            malformed = directory / "id_ed25519.pub"
            malformed.write_text("not a public key\n")
            self.assertEqual(
                rent_home.main(
                    ["--ssh-public-key-file", str(malformed)], server_factory=factory
                ),
                2,
            )

        self.assertEqual(factory_calls, [])

    def test_default_server_uses_pinned_charter_mcp_and_caps(self) -> None:
        with unittest.mock.patch.dict(
            os.environ,
            {
                "PATH": "/usr/bin",
                "HOME": "/home/tester",
                "HTTPS_PROXY": "http://proxy.example:8080",
                "UNRELATED_SECRET": "must-not-forward",
            },
            clear=True,
        ):
            server = rent_home.build_charter_server("0.03", "0.06")
        self.assertEqual(server.params.command, "npx")
        self.assertEqual(server.params.args, ["-y", "charter-mcp@0.9"])
        self.assertEqual(server.params.env["CHARTER_MAX_USDC_PER_HOUR"], "0.03")
        self.assertEqual(server.params.env["CHARTER_MAX_USDC_PER_DAY"], "0.06")
        self.assertEqual(server.params.env["PATH"], "/usr/bin")
        self.assertEqual(server.params.env["HOME"], "/home/tester")
        self.assertEqual(server.params.env["HTTPS_PROXY"], "http://proxy.example:8080")
        self.assertNotIn("UNRELATED_SECRET", server.params.env)


if __name__ == "__main__":
    unittest.main()
