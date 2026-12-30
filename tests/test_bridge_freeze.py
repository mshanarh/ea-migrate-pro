#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Tests for the MT5 freeze fixes in public/bridge/bridge.py and
public/bridge/scalper_daemon.py.

Runs without MT5, Docker, FastAPI or mt5linux installed (stubs them):

    python3 tests/test_bridge_freeze.py

Covers:
  1. a failed xdotool install is retried, at most once every 10 minutes;
  2. the install still succeeds when apt-get update returns an error, and
     docker exec runs as root (-u 0);
  3. popup dismissal runs while waiting for MT5 to become ready after restart;
  4. a failed docker restart blocks restarts for 10 minutes and requests fail
     fast with the recovering message;
  5. an unknown broker server is tried once, then returns the exact message.
"""
from __future__ import annotations

import importlib.util
import io
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
BRIDGE_DIR = ROOT / "public" / "bridge"

RECOVERING_MSG = "MT5 terminal is recovering — try again in a few minutes"


def _install_stubs():
    """Stub the heavy imports so both modules can be imported anywhere."""

    class DummyMT5:
        TIMEFRAME_M1 = 1
        TIMEFRAME_M5 = 5
        TIMEFRAME_M15 = 15
        TIMEFRAME_M30 = 30
        TIMEFRAME_H1 = 60
        TIMEFRAME_H4 = 240
        TIMEFRAME_D1 = 1440

        def __init__(self, *a, **kw):
            pass

        def __getattr__(self, name):
            return lambda *a, **kw: None

    class BaseModel:
        pass

    class FastAPI:
        def __init__(self, *a, **kw):
            pass

        def get(self, *a, **kw):
            return lambda fn: fn

        def post(self, *a, **kw):
            return lambda fn: fn

        def exception_handler(self, *a, **kw):
            return lambda fn: fn

        def add_middleware(self, *a, **kw):
            return None

    def Header(default=None, **kw):
        return default

    class HTTPException(Exception):
        def __init__(self, status_code=500, detail=""):
            super().__init__(detail)
            self.status_code = status_code
            self.detail = detail

    class JSONResponse:
        def __init__(self, *a, **kw):
            pass

    rpyc = types.ModuleType("rpyc")
    rpyc.core = types.ModuleType("rpyc.core")
    rpyc.core.protocol = types.ModuleType("rpyc.core.protocol")
    rpyc.core.protocol.DEFAULT_CONFIG = {}

    mt5linux = types.ModuleType("mt5linux")
    mt5linux.MetaTrader5 = DummyMT5

    fastapi = types.ModuleType("fastapi")
    fastapi.FastAPI = FastAPI
    fastapi.Header = Header
    fastapi.HTTPException = HTTPException

    cors = types.ModuleType("fastapi.middleware.cors")
    cors.CORSMiddleware = object

    middleware = types.ModuleType("fastapi.middleware")
    middleware.cors = cors

    responses = types.ModuleType("fastapi.responses")
    responses.JSONResponse = JSONResponse

    pydantic = types.ModuleType("pydantic")
    pydantic.BaseModel = BaseModel

    sys.modules.update(
        {
            "rpyc": rpyc,
            "rpyc.core": rpyc.core,
            "rpyc.core.protocol": rpyc.core.protocol,
            "mt5linux": mt5linux,
            "fastapi": fastapi,
            "fastapi.middleware": middleware,
            "fastapi.middleware.cors": cors,
            "fastapi.responses": responses,
            "pydantic": pydantic,
        }
    )


_install_stubs()


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class FakeTime:
    def __init__(self, start: float = 1000.0):
        self.now = start

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class FakeExec:
    def __init__(self, returncode=0, stderr="", stdout=""):
        self.returncode = returncode
        self.stderr = stderr
        self.stdout = stdout


def _fresh(module, mod_name: str):
    """Reload a module and silence its log files."""
    mod = _load(mod_name, BRIDGE_DIR / f"{mod_name}.py")
    tmp = tempfile.NamedTemporaryFile(delete=False)
    tmp.close()
    mod.MT5_BRIDGE_LOG = Path(tmp.name)
    if hasattr(mod, "_log"):
        mod._log = lambda *a, **kw: None
    mod._MT5_IS_LINUX = True
    mod._XDOTOOL = {"ok": False, "last_try": 0.0}
    mod._XDOTOOL_LOCK = __import__("threading").Lock()
    mod._LAST_RESTART_AT = {"at": 0.0}
    mod._LAST_RESTART_FAILED_AT = {"at": 0.0}
    return mod


class PopupDismissTests:
    module_name = ""

    def setUp(self):
        self.mod = _fresh(None, self.module_name)
        self.clock = FakeTime()
        self.mod.time = self.clock
        self.calls = []
        self.xdotool_installed = False
        self.install_fails = False

    def _fake_exec(self, command, timeout=20, user=None):
        self.calls.append((command, timeout, user))
        if command.startswith("command -v xdotool"):
            return FakeExec(0 if self.xdotool_installed else 1)
        if "apt-get update" in command:
            # Broken WineHQ GPG key: update always exits with an error.
            return FakeExec(100, stderr="W: GPG error: WineHQ source")
        if "apt-get install" in command:
            if self.install_fails:
                return FakeExec(100, stderr="E: Unable to locate package xdotool")
            self.xdotool_installed = True
            return FakeExec(0, stderr="")
        return FakeExec(0)

    def test_failed_install_is_retried_after_cooldown(self):
        self.mod._docker_exec = self._fake_exec
        self.install_fails = True
        self.mod._dismiss_mt5_popup()
        installs = [c for c in self.calls if "apt-get install" in c[0]]
        self.assertEqual(len(installs), 1)
        self.assertFalse(self.mod._XDOTOOL["ok"])
        self.assertTrue(self.mod._mt5_restart_recovering() is False)

        # Inside the 10-minute window: no new install attempt.
        self.clock.now += 300
        self.mod._dismiss_mt5_popup()
        installs = [c for c in self.calls if "apt-get install" in c[0]]
        self.assertEqual(len(installs), 1)

        # After 10 minutes the install is retried and succeeds.
        self.install_fails = False
        self.clock.now += 301
        self.mod._dismiss_mt5_popup()
        installs = [c for c in self.calls if "apt-get install" in c[0]]
        self.assertEqual(len(installs), 2)
        self.assertTrue(self.mod._XDOTOOL["ok"])

    def test_install_succeeds_even_when_apt_update_errors(self):
        self.mod._docker_exec = self._fake_exec
        self.install_fails = False
        self.mod._dismiss_mt5_popup()
        commands = [c[0] for c in self.calls]
        update_idx = next(i for i, c in enumerate(commands) if "apt-get update" in c)
        install_idx = next(i for i, c in enumerate(commands) if "apt-get install" in c)
        self.assertLess(update_idx, install_idx)
        self.assertNotIn("&&", commands[update_idx])
        self.assertTrue(self.mod._XDOTOOL["ok"])
        # Root exec for the check and install.
        for command, _timeout, user in self.calls:
            self.assertEqual(user, "0", command)
        install_call = self.calls[install_idx]
        self.assertEqual(install_call[1], 300)

    def test_all_blocking_dialogs_are_dismissed(self):
        self.mod._docker_exec = self._fake_exec
        self.mod._dismiss_mt5_popup()
        commands = " ".join(c[0] for c in self.calls)
        for title in ("Login", "Open an Account", "Error", "Live Update"):
            self.assertIn(title, commands)
        # Escape first, then close the window.
        self.assertIn("key --window %@ Escape", commands)
        self.assertIn("windowclose %@", commands)


class BridgePopupTests(PopupDismissTests, unittest.TestCase):
    module_name = "bridge"


class DaemonPopupTests(PopupDismissTests, unittest.TestCase):
    module_name = "scalper_daemon"


class BridgeRestartTests(unittest.TestCase):
    def setUp(self):
        self.mod = _fresh(None, "bridge")
        self.clock = FakeTime()
        self.mod.time = self.clock
        self.mod._reset_mt5_link = lambda *a, **kw: None
        self.mod._heal_log = lambda *a, **kw: None

    def test_dismissal_runs_while_waiting_for_restart(self):
        mod = self.mod
        self.mod.subprocess = types.SimpleNamespace(
            run=lambda argv, **kw: FakeExec(0),
            PIPE=-1,
        )
        mod._port_open = lambda port: True
        dismiss_times = []

        def fake_dismiss():
            dismiss_times.append(self.clock.now)
            mod._dismissed_count = getattr(mod, "_dismissed_count", 0) + 1

        mod._dismiss_mt5_popup = fake_dismiss
        mod._dismissed_count = 0
        # initialize fails until two popup dismissals happened.
        def fake_call_raw(name, *args, **kwargs):
            if name == "initialize":
                return mod._dismissed_count >= 2
            return None

        mod._call_raw = fake_call_raw
        ok = mod._restart_mt5_and_wait()
        self.assertTrue(ok)
        self.assertGreaterEqual(len(dismiss_times), 2)
        self.assertGreaterEqual(dismiss_times[1] - dismiss_times[0], 10.0)

    def test_failed_restart_blocks_restarts_and_fails_fast(self):
        mod = self.mod
        restart_calls = []

        def fake_run(argv, **kw):
            if argv[:2] == ["docker", "restart"]:
                restart_calls.append(argv)
                return FakeExec(1, stderr="Error response from daemon")
            return FakeExec(0)

        mod.subprocess = types.SimpleNamespace(run=fake_run, PIPE=-1)
        mod._dismiss_mt5_popup = lambda: None
        mod._port_open = lambda port: True
        mod._call_raw = lambda *a, **kw: None
        self.assertFalse(mod._restart_mt5_and_wait())
        self.assertEqual(len(restart_calls), 1)
        self.assertTrue(mod._mt5_restart_recovering())

        # Inside the 10-minute window: no second docker restart.
        self.clock.now += 300
        self.assertFalse(mod._restart_mt5_and_wait())
        self.assertEqual(len(restart_calls), 1)

        # Requests fail fast with the exact recovering message.
        creds = types.SimpleNamespace(login=123, password="pw", server="Srv")
        account, error = mod._connect(creds)
        self.assertIsNone(account)
        self.assertEqual(error, RECOVERING_MSG)
        with self.assertRaises(mod.Mt5Timeout) as ctx:
            mod._mt5_call_healed("initialize")
        self.assertEqual(str(ctx.exception), RECOVERING_MSG)

        # After 10 minutes a restart is attempted again.
        self.clock.now += 301
        self.assertFalse(mod._mt5_restart_recovering())
        mod._restart_mt5_and_wait()
        self.assertEqual(len(restart_calls), 2)


class DaemonRestartTests(unittest.TestCase):
    def setUp(self):
        self.mod = _fresh(None, "scalper_daemon")
        self.clock = FakeTime()
        self.mod.time = self.clock
        self.mod._reset_mt5_link = lambda *a, **kw: None
        self.mod._heal_log = lambda *a, **kw: None

    def test_failed_restart_blocks_restart_and_fails_fast(self):
        mod = self.mod
        calls = []

        def fake_run(argv, **kw):
            if argv[:2] == ["docker", "restart"]:
                calls.append(argv)
                return FakeExec(1, stderr="daemon error")
            return FakeExec(0)

        mod.subprocess = types.SimpleNamespace(run=fake_run, PIPE=-1)
        self.assertFalse(mod._restart_mt5_and_wait())
        self.assertEqual(len(calls), 1)
        self.assertTrue(mod._mt5_restart_recovering())
        account, error = mod._connect({"login": 1, "password": "x", "server": "S"})
        self.assertIsNone(account)
        self.assertEqual(error, RECOVERING_MSG)
        self.clock.now += 599
        self.assertFalse(mod._restart_mt5_and_wait())
        self.assertEqual(len(calls), 1)
        self.clock.now += 2
        self.assertFalse(mod._mt5_restart_recovering())


class UnknownServerTests(unittest.TestCase):
    def setUp(self):
        self.mod = _fresh(None, "bridge")
        self.mod._allowed_servers = lambda: ["Known-Server"]
        self.mod._SESSION = {
            "key": "111|known-server",
            "creds": {"login": 111, "password": "old", "server": "Known-Server"},
        }
        self.mod._MT5_STATUS = {"ready": True, "account": 111}
        self.dismissed = []
        self.mod._dismiss_mt5_popup = lambda: self.dismissed.append(True)
        self.calls = []

        def fake_raw(name, *args, **kwargs):
            self.calls.append(name)
            if name in ("initialize", "login", "account_info"):
                return True
            return None

        def fake_healed(name, *args, **kwargs):
            self.calls.append(name)
            if name == "initialize":
                return True
            if name == "login":
                return False
            return None

        self.mod._call_raw = fake_raw
        self.mod._mt5_call_healed = fake_healed
        self.mod._last_error_safe = lambda: (4001, "Server not found")

    def test_unknown_server_is_rejected_before_touching_mt5(self):
        creds = types.SimpleNamespace(login=123456, password="pw", server="New Broker-Server")
        account, error = self.mod._connect(creds)
        self.mod._disconnect()
        self.assertIsNone(account)
        self.assertEqual(error, self.mod.UNKNOWN_SERVER_MESSAGE)
        self.assertEqual(
            error,
            "This broker server is not available on our trading server yet. Contact admin to add it.",
        )
        # NO shutdown, initialize or login was attempted.
        self.assertNotIn("shutdown", self.calls)
        self.assertNotIn("initialize", self.calls)
        self.assertNotIn("login", self.calls)
        # The previous account stayed logged in exactly as it was.
        self.assertEqual(self.mod._SESSION["key"], "111|known-server")
        self.assertEqual(self.mod._SESSION["creds"]["login"], 111)
        self.assertEqual(self.mod._MT5_STATUS["account"], 111)

    def test_known_server_still_gets_normal_login_error(self):
        creds = types.SimpleNamespace(login=123456, password="pw", server="Known-Server")
        account, error = self.mod._connect(creds)
        self.mod._disconnect()
        self.assertIsNone(account)
        self.assertTrue(error.startswith("Login to Known-Server failed:"))
        self.assertEqual(len(self.dismissed), 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
