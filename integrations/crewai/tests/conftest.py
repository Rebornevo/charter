"""Fake-door test setup: keep CrewAI telemetry off so tests use no network."""

import os

os.environ.setdefault("CREWAI_DISABLE_TELEMETRY", "true")
os.environ.setdefault("OTEL_SDK_DISABLED", "true")
