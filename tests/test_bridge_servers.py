#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Tests for the broker-server gate and account restore in public/bridge/bridge.py.

Runs without MT5, FastAPI or mt5linux installed (the heavy imports are stubbed
by test_bridge_freeze):

    python3 tests/test_bridge_servers.py

Covers:
  1. an unknown server returns the admin message BEFORE any shutdown,
     initialize or login, and the previous account stays logged in;
  2. a server that exists only in allowed_servers.txt is accepted, and login
     is attempted with the canonical spelling;
  3. a known server + wrong password returns the real MT5 error and restores
     the previous account;
  4. a known server + correct details switches to the new account as before;
  5. a failed login with no previous session restores the HOME account from
     MT5_HOME_LOGIN / MT5_HOME_PASSWORD / MT5_HOME_SERVER;
  6. GET /brokers/servers returns bases folder names + allowed_servers.txt,
     excludes Custom/Default/signals, creates the file when missing, re-reads
     it when it changes, and never calls login/shutdown/initialize.
"""
from __future__ import annotations

import ast
import os
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from test_bridge_freeze import BRIDGE_DIR, ROOT, _load

UNKNOWN_MESSAGE = "This broker server is not available on our trading server yet. Contact admin to add it."


def _fresh_bridge():
    mod = _load("bridge_servers_under_test", BRIDGE_DIR / "bridge.py")
    mod._MT5_IS_LINUX = False
    mod._dismiss_mt5_popup = lambda: None
    mod._heal_log = lambda *a, **kw: None
    mod.MT5_BRIDGE_LOG = Path(tempfile.gettempdir()) / "bridge-servers-test.log"
    mod._SESSION = {"key": None, "creds": None}
    mod._MT5_STATUS = {"ready": False, "account": None}
    mod._ALLOWED_SERVERS_CACHE = {"at": 0.0, "file_sig": None, "names": ()}
    return mod


class FakeMt5:
    """Small in-memory stand-in for the terminal behind _call_raw/_mt5_call_healed."""

    def __init__(self, accounts=None, logged_in=None):
        self.accounts = dict(accounts or {})
        self.logged_in = dict(logged_in) if logged_in else None
        self.calls = []
        self.last_error = (1, "Success")
        self.account_info_none = False

    def raw(self, name, *args, timeout=None, **kwargs):
        self.calls.append((name, dict(kwargs)))
        if name == "shutdown":
            self.logged_in = None
            return True
        if name == "initialize":
            return True
        if name == "login":
            login = kwargs.get("login")
            password = kwargs.get("password")
            server = kwargs.get("server")
            if self.accounts.get(login) == password:
                self.logged_in = {"login": login, "password": password, "server": server}
                self.last_error = (1, "Success")
                return True
            self.last_error = (4003, "Invalid account")
            return False
        if name == "account_info":
            if self.account_info_none or not self.logged_in:
                return None
            return types.SimpleNamespace(login=self.logged_in["login"])
        if name == "last_error":
            return self.last_error
        if name == "terminal_info":
            return None
        return None

    def healed(self, name, *args, timeout=None, creds=None, **kwargs):
        merged = dict(kwargs)
        if timeout is not None:
            merged["timeout"] = timeout
        return self.raw(name, *args, **merged)

    def login_calls(self):
        return [(kwargs.get("login"), kwargs.get("server")) for name, kwargs in self.calls if name == "login"]


def _wire(mod, fake, allowed):
    mod._allowed_servers = lambda: list(allowed)
    mod._call_raw = fake.raw
    mod._mt5_call_healed = fake.healed
    mod._last_error_safe = lambda: fake.last_error
    dismissed = []
    mod._dismiss_mt5_popup = lambda: dismissed.append(True)
    return dismissed


class UnknownServerTests(unittest.TestCase):
    def test_unknown_server_never_touches_mt5_and_keeps_previous_account(self):
        mod = _fresh_bridge()
        previous = {"login": 111, "password": "old", "server": "Exness-MT5Real9"}
        fake = FakeMt5(accounts={111: "old"}, logged_in=previous)
        mod._SESSION = {"key": "111|exness-mt5real9", "creds": previous}
        mod._MT5_STATUS = {"ready": True, "account": 111}
        dismissed = _wire(mod, fake, ["Exness-MT5Real9"])

        creds = types.SimpleNamespace(login=222, password="any", server="RazorMarkets-Live")
        account, error = mod._connect(creds)
        mod._disconnect()

        self.assertIsNone(account)
        self.assertEqual(error, UNKNOWN_MESSAGE)
        self.assertEqual(fake.calls, [])  # no shutdown, initialize or login
        self.assertEqual(dismissed, [])
        self.assertEqual(mod._SESSION["key"], "111|exness-mt5real9")
        self.assertEqual(mod._SESSION["creds"]["login"], 111)
        self.assertEqual(mod._MT5_STATUS["account"], 111)
        self.assertEqual(fake.logged_in, previous)


class ServerFromFileTests(unittest.TestCase):
    def test_server_only_in_allowed_servers_txt_is_accepted(self):
        mod = _fresh_bridge()
        with tempfile.TemporaryDirectory() as root:
            root_path = Path(root)
            bases = root_path / "bases"
            (bases / "Exness-MT5Real9").mkdir(parents=True)
            allowed_file = root_path / "allowed_servers.txt"
            allowed_file.write_text("# admin list\nFileOnly-Server\n", encoding="utf-8")
            mod._ALLOWED_SERVERS_FILE = allowed_file
            mod._server_bases_dirs = lambda: [bases]
            fake = FakeMt5(accounts={222: "right"})
            _wire(mod, fake, mod._allowed_servers())

            creds = types.SimpleNamespace(login=222, password="right", server="fileonly-server")
            account, error = mod._connect(creds)
            mod._disconnect()

        self.assertIsNone(error)
        self.assertIsNotNone(account)
        self.assertEqual(account.login, 222)
        # Login was attempted with the canonical spelling from the allowed list.
        self.assertIn((222, "FileOnly-Server"), fake.login_calls())


class FailedLoginRestoreTests(unittest.TestCase):
    def _switching_module(self, accounts, previous, allowed=("Exness-MT5Real9",)):
        mod = _fresh_bridge()
        fake = FakeMt5(accounts=accounts, logged_in=previous)
        if previous:
            mod._SESSION = {
                "key": f"{previous['login']}|{previous['server'].strip().lower()}",
                "creds": dict(previous),
            }
            mod._MT5_STATUS = {"ready": True, "account": previous["login"]}
        dismissed = _wire(mod, fake, list(allowed))
        return mod, fake, dismissed

    def test_known_server_wrong_password_returns_real_error_and_restores_previous(self):
        previous = {"login": 111, "password": "old", "server": "Exness-MT5Real9"}
        mod, fake, dismissed = self._switching_module(
            {111: "old", 222: "right"}, previous
        )

        creds = types.SimpleNamespace(login=222, password="wrong", server="Exness-MT5Real9")
        account, error = mod._connect(creds)
        mod._disconnect()

        self.assertIsNone(account)
        self.assertEqual(error, "Login to Exness-MT5Real9 failed: Invalid account (code 4003)")
        # The previous account is logged in again — never the failed one.
        self.assertEqual(fake.logged_in, previous)
        self.assertEqual(mod._SESSION["key"], "111|exness-mt5real9")
        self.assertEqual(mod._SESSION["creds"]["login"], 111)
        self.assertEqual(mod._MT5_STATUS["account"], 111)
        self.assertTrue(dismissed)  # the login/error dialog was closed
        self.assertGreaterEqual(fake.calls.count(("shutdown", {})), 1)

    def test_account_info_none_also_restores_previous_account(self):
        previous = {"login": 111, "password": "old", "server": "Exness-MT5Real9"}
        mod, fake, dismissed = self._switching_module(
            {111: "old", 222: "right"}, previous
        )
        fake.account_info_none = True

        creds = types.SimpleNamespace(login=222, password="right", server="Exness-MT5Real9")
        account, error = mod._connect(creds)
        mod._disconnect()

        self.assertIsNone(account)
        self.assertTrue(error.startswith("Login to Exness-MT5Real9 failed:"))
        self.assertEqual(fake.logged_in, previous)
        self.assertEqual(mod._SESSION["creds"]["login"], 111)
        self.assertTrue(dismissed)

    def test_known_server_correct_details_switches_as_before(self):
        previous = {"login": 111, "password": "old", "server": "Exness-MT5Real9"}
        mod, fake, _dismissed = self._switching_module(
            {111: "old", 333: "good"}, previous
        )

        creds = types.SimpleNamespace(login=333, password="good", server="exness-mt5real9")
        account, error = mod._connect(creds)
        mod._disconnect()

        self.assertIsNone(error)
        self.assertEqual(account.login, 333)
        self.assertEqual(fake.logged_in["login"], 333)
        self.assertEqual(fake.logged_in["server"], "Exness-MT5Real9")  # canonical spelling
        self.assertEqual(mod._SESSION["key"], "333|exness-mt5real9")
        self.assertEqual(mod._MT5_STATUS["account"], 333)
        self.assertIn((333, "Exness-MT5Real9"), fake.login_calls())

    def test_no_previous_session_restores_home_account_from_env(self):
        mod, fake, dismissed = self._switching_module({222: "right"}, previous=None)
        env = {
            "MT5_HOME_LOGIN": "900001",
            "MT5_HOME_PASSWORD": "home-secret-password",
            "MT5_HOME_SERVER": "Exness-MT5Real9",
        }
        fake.accounts[900001] = "home-secret-password"
        logs = []
        mod._heal_log = lambda line: logs.append(str(line))

        with mock.patch.dict(os.environ, env, clear=False):
            creds = types.SimpleNamespace(login=222, password="wrong", server="Exness-MT5Real9")
            account, error = mod._connect(creds)
            mod._disconnect()

        self.assertIsNone(account)
        self.assertEqual(error, "Login to Exness-MT5Real9 failed: Invalid account (code 4003)")
        self.assertEqual(fake.logged_in["login"], 900001)
        self.assertEqual(mod._SESSION["creds"]["login"], 900001)
        self.assertTrue(dismissed)
        # The HOME password is never logged or returned.
        self.assertNotIn("home-secret-password", error)
        self.assertNotIn("home-secret-password", " ".join(logs))


class WindowsInitializeTests(unittest.TestCase):
    """Native Windows: initialize() must not use the terminal's stale saved account."""

    def test_initialize_gets_request_credentials_and_auth_error_is_login_error(self):
        mod = _fresh_bridge()
        calls = []
        initializes = []

        def fake_call_raw(name, *args, **kwargs):
            calls.append(name)
            if name == "shutdown":
                return True
            if name == "last_error":
                return (1, "Success")
            return None

        def fake_healed(name, *args, **kwargs):
            calls.append(name)
            if name == "initialize":
                initializes.append(dict(kwargs))
                return True
            if name == "login":
                return True
            if name == "account_info":
                return types.SimpleNamespace(login=436162715)
            return None

        mod._allowed_servers = lambda: ["Exness-MT5Trial10"]
        mod._call_raw = fake_call_raw
        mod._mt5_call_healed = fake_healed
        mod._last_error_safe = lambda: (1, "Success")
        mod._dismiss_mt5_popup = lambda: None

        creds = types.SimpleNamespace(login=436162715, password="right", server="Exness-MT5Trial10")
        account, error = mod._connect(creds)
        mod._disconnect()

        self.assertIsNone(error)
        self.assertIsNotNone(account)
        self.assertEqual(initializes[0]["login"], 436162715)
        self.assertEqual(initializes[0]["password"], "right")
        self.assertEqual(initializes[0]["server"], "Exness-MT5Trial10")

    def test_stale_saved_account_restarts_terminal_once_then_logs_in(self):
        mod = _fresh_bridge()
        state = {"initialize_calls": 0, "shutdowns": 0, "logged_in": False}

        def fake_call_raw(name, *args, **kwargs):
            if name == "shutdown":
                state["shutdowns"] += 1
                return True
            if name == "account_info":
                return types.SimpleNamespace(login=436162715) if state["logged_in"] else None
            if name == "last_error":
                return (1, "Success") if state["logged_in"] else (-6, "Terminal: Authorization failed")
            return None

        def fake_healed(name, *args, **kwargs):
            if name == "initialize":
                state["initialize_calls"] += 1
                # First call attaches to a terminal stuck on a stale saved
                # account; after shutdown, initialize with credentials works.
                if state["initialize_calls"] == 1:
                    return False
                state["logged_in"] = kwargs.get("login") == 436162715
                return state["logged_in"]
            if name == "login":
                state["logged_in"] = True
                return True
            if name == "account_info":
                return types.SimpleNamespace(login=436162715) if state["logged_in"] else None
            return None

        errors = iter([(-6, "Terminal: Authorization failed"), (1, "Success")])
        mod._allowed_servers = lambda: ["Exness-MT5Trial10"]
        mod._call_raw = fake_call_raw
        mod._mt5_call_healed = fake_healed
        mod._last_error_safe = lambda: next(errors, (1, "Success"))
        mod._dismiss_mt5_popup = lambda: None

        creds = types.SimpleNamespace(login=436162715, password="right", server="Exness-MT5Trial10")
        account, error = mod._connect(creds)
        mod._disconnect()

        self.assertIsNone(error)
        self.assertIsNotNone(account)
        self.assertEqual(state["initialize_calls"], 2)
        self.assertEqual(state["shutdowns"], 1)

    def test_wrong_password_at_initialize_returns_login_error(self):
        mod = _fresh_bridge()
        mod._allowed_servers = lambda: ["Exness-MT5Trial10"]
        mod._call_raw = lambda name, *a, **kw: True if name == "shutdown" else (
            (-6, "Terminal: Authorization failed") if name == "last_error" else None
        )
        mod._mt5_call_healed = lambda name, *a, **kw: False if name == "initialize" else None
        mod._last_error_safe = lambda: (-6, "Terminal: Authorization failed")
        mod._dismiss_mt5_popup = lambda: None

        creds = types.SimpleNamespace(login=436162715, password="wrong", server="Exness-MT5Trial10")
        account, error = mod._connect(creds)
        mod._disconnect()

        self.assertIsNone(account)
        self.assertEqual(
            error, "Login to Exness-MT5Trial10 failed: Terminal: Authorization failed (code -6)"
        )


class BrokersServersEndpointTests(unittest.TestCase):
    def _setup_dirs(self, root_path: Path):
        term = root_path / "terminal"
        bases = term / "bases"
        for name in ("Exness-MT5Real9", "Custom", "Default", "signals", "RazorMarkets-Live"):
            (bases / name).mkdir(parents=True)
        appdata = root_path / "appdata"
        (appdata / "MetaQuotes" / "Terminal" / "ABC123" / "bases" / "JustMarkets-Demo").mkdir(parents=True)
        allowed_file = root_path / "allowed_servers.txt"
        allowed_file.write_text(
            "# admin list\nNewBroker-Demo\n  exness-mt5real9  \n",
            encoding="utf-8",
        )
        return term, appdata, allowed_file

    def test_brokers_servers_lists_real_servers_and_never_logs_in(self):
        mod = _fresh_bridge()
        calls = []

        def fake_terminal_info(name, *args, **kwargs):
            calls.append(name)
            return types.SimpleNamespace(data_path=str(term))

        with tempfile.TemporaryDirectory() as root:
            term, appdata, allowed_file = self._setup_dirs(Path(root))
            mod._ALLOWED_SERVERS_FILE = allowed_file
            mod._call_raw = fake_terminal_info
            mod._mt5_call_healed = lambda name, *a, **kw: calls.append(name)
            with mock.patch.dict(os.environ, {"APPDATA": str(appdata)}, clear=False):
                result = mod.broker_servers(mod.BRIDGE_KEY)
            expected = ["Exness-MT5Real9", "JustMarkets-Demo", "NewBroker-Demo", "RazorMarkets-Live"]
            self.assertEqual(result, {"servers": expected})
            self.assertNotIn("Custom", result["servers"])
            self.assertNotIn("Default", result["servers"])
            self.assertNotIn("signals", result["servers"])
            self.assertNotIn("login", calls)
            self.assertNotIn("shutdown", calls)
            self.assertNotIn("initialize", calls)

            # The file is re-read as soon as it changes (no 60 s wait).
            with open(allowed_file, "a", encoding="utf-8") as fh:
                fh.write("LateBroker-Server\n")
            with mock.patch.dict(os.environ, {"APPDATA": str(appdata)}, clear=False):
                updated = mod.broker_servers(mod.BRIDGE_KEY)
            self.assertIn("LateBroker-Server", updated["servers"])

    def test_allowed_servers_file_is_created_when_missing(self):
        mod = _fresh_bridge()
        with tempfile.TemporaryDirectory() as root:
            root_path = Path(root)
            bases = root_path / "bases"
            (bases / "Exness-MT5Real9").mkdir(parents=True)
            missing = root_path / "new" / "allowed_servers.txt"
            mod._ALLOWED_SERVERS_FILE = missing
            mod._server_bases_dirs = lambda: [bases]
            with mock.patch.dict(os.environ, {"APPDATA": str(root_path / "no-appdata")}, clear=False):
                servers = mod._allowed_servers()
            self.assertTrue(missing.exists())
            self.assertTrue(missing.read_text(encoding="utf-8").startswith("#"))
            self.assertEqual(servers, ["Exness-MT5Real9"])


class SymbolResolutionTests(unittest.TestCase):
    """A broker's own spelling of a symbol must be found, and a miss must say
    what the broker actually lists."""

    def _mod(self, listed):
        mod = _fresh_bridge()
        mod._clear_symbol_cache()
        mod._SESSION["key"] = "436162715|exness-mt5trial10"
        mod._candle_cache_put = lambda *a, **kw: None

        def fake_healed(name, *args, **kwargs):
            if name == "symbols_get":
                return [types.SimpleNamespace(name=n) for n in listed]
            if name == "symbol_select":
                # POSITIONAL: symbol_select(name, True)
                return bool(args) and args[0] in listed
            return None

        mod._mt5_call_healed = fake_healed
        return mod

    def test_branded_symbol_resolves_to_broker_name(self):
        mod = self._mod(["BTCUSDm", "XAUUSDm", "EURUSDm"])
        name, error = mod._select_broker_symbol("BTCUSD")
        self.assertIsNone(error)
        self.assertEqual(name, "BTCUSDm")

    def test_branded_spelling_probes_the_broker_when_table_misses(self):
        mod = self._mod(["BTCUSDm", "XAUUSDm"])
        name, error = mod._select_broker_symbol("BTCUSD.z")
        self.assertIsNone(error)
        self.assertEqual(name, "BTCUSDm")

    def test_empty_symbol_table_still_probes_the_terminal(self):
        mod = self._mod([])
        mod._mt5_call_healed = lambda name, *a, **kw: (
            True if name == "symbol_select" and a and a[0] == "BTCUSD" else
            ([] if name == "symbols_get" else None)
        )
        name, error = mod._select_broker_symbol("BTCUSD")
        self.assertIsNone(error)
        self.assertEqual(name, "BTCUSD")

    def test_missing_crypto_lists_what_the_broker_has(self):
        mod = self._mod(["BTCUSDm", "XAUUSDm", "EURUSDm"])
        name, error = mod._select_broker_symbol("ETHUSD")
        self.assertIsNone(name)
        self.assertIn("Symbol ETHUSD not found on this broker", error)
        mod2 = self._mod(["EURUSDm"])
        name2, error2 = mod2._select_broker_symbol("BTCUSD")
        self.assertIsNone(name2)
        self.assertEqual(error2, "Symbol BTCUSD not found on this broker")

    def test_empty_table_error_says_the_list_could_not_be_read(self):
        mod = self._mod([])
        mod._mt5_call_healed = lambda name, *a, **kw: [] if name == "symbols_get" else False
        name, error = mod._select_broker_symbol("BTCUSD")
        self.assertIsNone(name)
        self.assertIn("could not read the broker's symbol list", error)


class NativeMt5Stub:
    """Native Windows MetaTrader5 call styles.

    Symbol calls accept POSITIONAL arguments only (keywords raise "takes no
    keyword arguments"); order_send/order_check need request=request (a
    positional arg raises "Unnamed arguments not allowed (code -2)").
    """

    TIMEFRAME_M1 = 1
    TIMEFRAME_M5 = 5
    TIMEFRAME_M15 = 15
    TIMEFRAME_M30 = 30
    TIMEFRAME_H1 = 60
    TIMEFRAME_H4 = 240
    TIMEFRAME_D1 = 1440
    ORDER_TYPE_BUY = 0
    ORDER_TYPE_SELL = 1
    TRADE_ACTION_DEAL = 1
    ORDER_TIME_GTC = 0
    ORDER_FILLING_FOK = 0
    ORDER_FILLING_IOC = 1
    ORDER_FILLING_RETURN = 2
    POSITION_TYPE_BUY = 0
    POSITION_TYPE_SELL = 1
    TRADE_ACTION_REMOVE = 8

    def __init__(self, listed=None, order_retcode=10019, order_comment="No money", select_result=True):
        self.listed = list(listed or ["BTCUSDm", "XAUUSDm", "EURUSDm"])
        self.order_retcode = order_retcode
        self.order_comment = order_comment
        self.select_result = select_result
        self.calls = []
        self._last_error = (1, "Success")

    def last_error(self):
        return self._last_error

    def symbols_get(self, *args, **kwargs):
        if kwargs:
            raise TypeError("symbols_get() takes no keyword arguments")
        self.calls.append(("symbols_get", args, {}))
        return [types.SimpleNamespace(name=n) for n in self.listed]

    def symbol_select(self, *args, **kwargs):
        if kwargs:
            raise TypeError("symbol_select() takes no keyword arguments")
        self.calls.append(("symbol_select", args, {}))
        if not self.select_result:
            return False
        return bool(args) and args[0] in self.listed

    def symbol_info(self, *args, **kwargs):
        if kwargs:
            raise TypeError("symbol_info() takes no keyword arguments")
        self.calls.append(("symbol_info", args, {}))
        if not args or args[0] not in self.listed:
            return None
        return types.SimpleNamespace(
            trade_mode=4,
            volume_min=0.01,
            volume_step=0.01,
            volume_max=100.0,
            filling_mode=0,
            digits=2,
            point=0.01,
            trade_stops_level=0,
        )

    def symbol_info_tick(self, *args, **kwargs):
        if kwargs:
            raise TypeError("symbol_info_tick() takes no keyword arguments")
        self.calls.append(("symbol_info_tick", args, {}))
        return types.SimpleNamespace(bid=100000.0, ask=100001.0)

    def copy_rates_from_pos(self, *args, **kwargs):
        if kwargs:
            raise TypeError("copy_rates_from_pos() takes no keyword arguments")
        self.calls.append(("copy_rates_from_pos", args, {}))
        return []

    def order_check(self, *args, **kwargs):
        if args:
            raise TypeError("Unnamed arguments not allowed (code -2)")
        if "request" not in kwargs:
            raise TypeError("request is required")
        self.calls.append(("order_check", (), kwargs))
        return types.SimpleNamespace(
            retcode=0, comment="Done", balance=1000.0, equity=1000.0,
            margin=100.0, margin_free=900.0,
        )

    def order_send(self, *args, **kwargs):
        if args:
            raise TypeError("Unnamed arguments not allowed (code -2)")
        if "request" not in kwargs:
            raise TypeError("request is required")
        self.calls.append(("order_send", (), kwargs))
        self._last_error = (self.order_retcode, self.order_comment)
        return types.SimpleNamespace(
            retcode=self.order_retcode,
            comment=self.order_comment,
            order=0,
            deal=0,
            price=100001.0,
            volume=0.01,
            balance=1000.0,
            equity=1000.0,
        )


def _trade_request(symbol="BTCUSDm"):
    return types.SimpleNamespace(
        credentials=types.SimpleNamespace(login=1, password="x", server="Exness-MT5Trial10"),
        symbol=symbol,
        action="BUY",
        volume=0.01,
        stop_loss=99000.0,
        take_profit=101000.0,
        slippage=20,
        comment="EA",
        ea_name="EA",
        magic=0,
    )


class NativeCallStyleTests(unittest.TestCase):
    """Windows native MetaTrader5 call styles, full trade diagnostics, and the
    rule that an existing symbol is never swapped for another name."""

    def _mod_with_native(self, listed=None, **stub_kwargs):
        mod = _fresh_bridge()
        mod._clear_symbol_cache()
        mod._SESSION["key"] = "436162715|exness-mt5trial10"
        mod._SESSION["creds"] = {"login": 1, "password": "x", "server": "Exness-MT5Trial10"}
        stub = NativeMt5Stub(listed=listed, **stub_kwargs)
        mod.mt5 = stub
        mod._connect = lambda creds: (types.SimpleNamespace(login=1), None)
        mod._disconnect = lambda: None
        return mod, stub

    def test_trade_execute_uses_native_call_styles_and_returns_full_reason(self):
        mod, stub = self._mod_with_native()
        out = mod.trade_execute(_trade_request(), mod.BRIDGE_KEY)

        self.assertFalse(out["success"])
        self.assertEqual(out["retcode"], 10019)
        self.assertEqual(out["symbol"], "BTCUSDm")
        self.assertEqual(out["requested_symbol"], "BTCUSDm")
        self.assertEqual(out["resolved_symbol"], "BTCUSDm")
        self.assertTrue(out["symbol_select"])
        self.assertEqual(out["trade_mode"], 4)
        self.assertEqual(out["volume_min"], 0.01)
        self.assertEqual(out["volume_step"], 0.01)
        self.assertEqual(out["order_send_retcode"], 10019)
        self.assertEqual(out["order_send_comment"], "No money")
        self.assertTrue(out["filling_modes_tried"])
        self.assertEqual(out["filling_modes_tried"][0]["retcode"], 10019)
        self.assertEqual(out["order_check"]["retcode"], 0)
        self.assertIn("last_error", out)
        self.assertIn("BTCUSDm", out["message"])
        self.assertIn("10019", out["message"])

        # The existing requested symbol alone was selected — no fallback names.
        selected = [call[1][0] for call in stub.calls if call[0] == "symbol_select"]
        self.assertEqual(selected, ["BTCUSDm"])
        # order_check / order_send used request=request; symbol calls positional.
        self.assertTrue(any(call[0] == "order_check" for call in stub.calls))
        self.assertTrue(any(call[0] == "order_send" for call in stub.calls))
        for name, args, kwargs in stub.calls:
            if name in ("order_check", "order_send"):
                self.assertEqual(args, (), name)
                self.assertIn("request", kwargs, name)
            elif name in ("symbol_select", "symbol_info", "symbol_info_tick", "copy_rates_from_pos"):
                self.assertEqual(kwargs, {}, name)

    def test_existing_symbol_that_fails_select_is_not_swapped_for_another_name(self):
        mod, stub = self._mod_with_native(select_result=False)
        name, error = mod._select_broker_symbol("BTCUSDm")
        self.assertIsNone(name)
        self.assertIn("exists on this broker but symbol_select failed", error)
        selected = [call[1][0] for call in stub.calls if call[0] == "symbol_select"]
        self.assertEqual(selected, ["BTCUSDm"])

    def test_price_and_candles_use_positional_symbol_calls(self):
        mod, stub = self._mod_with_native()
        price_req = types.SimpleNamespace(
            credentials=types.SimpleNamespace(login=1, password="x", server="Exness-MT5Trial10"),
            symbol="BTCUSDm",
        )
        price = mod.symbol_price(price_req, mod.BRIDGE_KEY)
        self.assertTrue(price["success"])
        self.assertEqual(price["symbol"], "BTCUSDm")
        candles_req = types.SimpleNamespace(
            credentials=price_req.credentials, symbol="BTCUSDm", timeframe="1m", count=10,
        )
        candles = mod.symbol_candles(candles_req, mod.BRIDGE_KEY)
        self.assertFalse(candles["success"])
        for name, args, kwargs in stub.calls:
            if name in ("symbol_info", "symbol_info_tick", "copy_rates_from_pos"):
                self.assertEqual(kwargs, {}, name)
        copies = [call[1] for call in stub.calls if call[0] == "copy_rates_from_pos"]
        self.assertEqual(copies, [("BTCUSDm", stub.TIMEFRAME_M1, 0, 10)])

    def test_all_bridge_files_use_native_call_styles(self):
        positional_only = {"symbol_select", "symbol_info", "symbol_info_tick", "copy_rates_from_pos"}
        allowed_kwargs = {"timeout", "creds"}
        for rel in ("public/bridge/bridge.py", "public/bridge/scalper_daemon.py", "bridge/bridge.py"):
            tree = ast.parse((ROOT / rel).read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if not isinstance(node, ast.Call):
                    continue
                # direct mt5.<fn>(...) calls
                if isinstance(node.func, ast.Attribute) and node.func.attr in ("order_send", "order_check"):
                    self.assertEqual(node.args, [], f"{rel}: {node.func.attr} must use request=request")
                    self.assertTrue(any(kw.arg == "request" for kw in node.keywords), rel)
                if isinstance(node.func, ast.Attribute) and node.func.attr in positional_only:
                    self.assertEqual(node.keywords, [], f"{rel}: {node.func.attr} must use positional args")
                # _mt5_call_healed("<fn>", ...) calls
                if isinstance(node.func, ast.Name) and node.func.id == "_mt5_call_healed":
                    if node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                        fn = node.args[0].value
                        extra_kwargs = {kw.arg for kw in node.keywords}
                        if fn == "order_send":
                            self.assertEqual(len(node.args), 1, f"{rel}: order_send must use request=request")
                            self.assertIn("request", extra_kwargs, rel)
                        if fn == "order_check":
                            self.assertEqual(len(node.args), 1, f"{rel}: order_check must use request=request")
                            self.assertIn("request", extra_kwargs, rel)
                        if fn in positional_only:
                            self.assertTrue(
                                extra_kwargs <= allowed_kwargs,
                                f"{rel}: {fn} must use positional args, got kwargs {extra_kwargs}",
                            )

    def test_diag_never_sends_an_order(self):
        source = (BRIDGE_DIR / "diag.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        order_checks = []
        called = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                called.append(node.func.attr)
                if node.func.attr == "order_check":
                    self.assertEqual(node.args, [], "order_check must use request=request")
                    order_checks.append(node)
        self.assertIn("order_check", called)
        self.assertNotIn("order_send", called)
        self.assertTrue(order_checks)
        for node in order_checks:
            self.assertTrue(any(kw.arg == "request" for kw in node.keywords))


if __name__ == "__main__":
    unittest.main(verbosity=2)
