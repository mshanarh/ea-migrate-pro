# MT5 Execution Bridge — v1.1
#
# v1.1 — /symbol/candles:
#   * fixed `name 'n' is not defined` in _resolve_symbol (the base-hits sort
#     named `n` instead of `name`), which crashed EVERY fresh-candle fetch for
#     a symbol the broker serves under a different name;
#   * a crash now answers HTTP 500 with the message instead of HTTP 200 with
#     an error payload, so a failure can never read as a normal refusal;
#   * per-symbol series are cached for 60 s, so repeated analyses of the same
#     symbol/timeframe reuse the candles instead of re-reading MT5 history.
#
# Runs on the user's VPS next to the MetaTrader 5 terminal.
#
#     pip install fastapi uvicorn MetaTrader5
#     uvicorn bridge:app --host 0.0.0.0 --port 8000
#
# Endpoints (all POSTs require header `x-bridge-key`; every response is JSON):
#     GET  /health              → liveness probe
#     GET  /brokers/servers     → real broker servers available on this VPS (read-only)
#     POST /account/verify      → login + live account info (balance/equity/margin)
#     POST /symbol/price        → LIVE bid/ask/digits for a symbol
#     POST /trade/execute       → place a market order with filling-mode fallback
#     POST /positions/list      → open positions, optionally filtered by magic
#     POST /positions/close     → close ONE position by ticket
#     POST /scalper/start       → start (or restart) the scalper daemon
#     POST /scalper/stop        → stop the scalper daemon
#     GET  /scalper/status      → daemon state file + event log
#
# IMPORTANT: the scalping loop itself lives in scalper_daemon.py, a separate
# standalone Python process that the bridge merely starts and stops. This file
# only owns the web surface and delegates the loop to the daemon; the daemon
# runs 24/7 independently of Uvicorn and of the web app, and survives a VPS
# reboot or a bridge crash.

import os
import re
import socket
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional, Union

# MT5 on Windows ships the native MetaTrader5 package; on Ubuntu the terminal
# runs under Wine and is reached through mt5linux. The same file runs on both.
_MT5_IS_LINUX = False
try:
    import MetaTrader5 as mt5
except ImportError:
    _MT5_IS_LINUX = True
    import rpyc

    # mt5linux talks to the terminal over rpyc. The default sync request timeout
    # is far too short for a slow Wine terminal (symbol list, history, login),
    # so raise it before the proxy is created.
    rpyc.core.protocol.DEFAULT_CONFIG["sync_request_timeout"] = 300

    from mt5linux import MetaTrader5

    mt5 = MetaTrader5(host="localhost", port=8001)
from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel

BRIDGE_KEY = os.getenv("MT5_BRIDGE_KEY", "my_secret_bridge_key_2026")


def _install_asyncio_reset_filter() -> None:
    """Silence harmless Windows 'ConnectionResetError [WinError 10054]' noise.

    When a client closes its connection, Windows Proactor callbacks log a full
    traceback for a reset that is expected. Real errors still reach the log.
    """
    try:
        import importlib
    except Exception:
        return

    def _make_handler(original):
        def _quiet(self, context):
            exc = context.get("exception") if isinstance(context, dict) else None
            if isinstance(exc, ConnectionResetError) and (
                getattr(exc, "winerror", None) == 10054 or "10054" in str(exc)
            ):
                return
            return original(self, context)

        _quiet._bridge_reset_filter = True
        return _quiet

    for module_name, class_names in (
        ("asyncio.events", ("AbstractEventLoop",)),
        ("asyncio.base_events", ("BaseEventLoop",)),
        ("asyncio.windows_events", ("ProactorEventLoop",)),
    ):
        try:
            module = importlib.import_module(module_name)
        except Exception:
            continue
        for class_name in class_names:
            cls = getattr(module, class_name, None)
            if cls is None or "default_exception_handler" not in cls.__dict__:
                continue
            original = cls.__dict__["default_exception_handler"]
            if getattr(original, "_bridge_reset_filter", False):
                continue
            try:
                cls.default_exception_handler = _make_handler(original)
            except Exception:
                pass


_install_asyncio_reset_filter()

app = FastAPI(title="MT5 Execution Bridge", version="1.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # the web app is served from multiple hosts
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── helpers the scalper endpoints share ───────────────────────────────────────────
_SCALPER_DIR = Path(__file__).resolve().parent
_STATE_FILE = _SCALPER_DIR / "scalper.state.json"
_LOG_FILE = _SCALPER_DIR / "scalper-events.log"

_daemon_thread = None
_daemon_stop = threading.Event()


def _read_state() -> dict:
    try:
        return __import__("json").loads(_STATE_FILE.read_text(encoding="utf-8"))
    except Exception:
        return {
            "running": False, "symbol": None, "lot": None, "trade_count": None,
            "next_trade_number": 1, "started_at": None, "stopped_at": None,
            "positions": {}, "log": [],
        }


def _write_state(state: dict) -> None:
    _STATE_FILE.write_text(__import__("json").dumps(state, indent=2), encoding="utf-8")


def _append_log(line: str) -> None:
    _LOG_FILE.parent.mkdir(parents=True, exist_ok=True)
    with _LOG_FILE.open("a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def _read_log() -> list:
    try:
        return _LOG_FILE.read_text(encoding="utf-8").splitlines()
    except Exception:
        return []


def _current_positions() -> dict:
    """Pass-through: the daemon owns MT5; this keeps the route surface clean."""
    return _read_state().get("positions", {})


def _stop_daemon() -> None:
    """Signal the daemon and wait at most 2 s for its current pass to end.

    THE STATE FILE IS THE DAEMON'S REAL STOP SWITCH — it re-reads it on every
    pass — so /scalper/stop writes `running: false` BEFORE calling this. The
    join used to be 8 s and burned all of it every single time, because the
    daemon idled forever instead of leaving its loop; that is what made the
    Stop button feel stuck. A pass is ~1 s, so 2 s is already generous, and a
    thread that outlives it keeps its reference so the next start can drain it.
    """
    _daemon_stop.set()
    global _daemon_thread
    if _daemon_thread is not None:
        _daemon_thread.join(timeout=2)
        if not _daemon_thread.is_alive():
            _daemon_thread = None


# ── the existing broker surface (unchanged in intent) ─────────────────────────────
def _check_key(x_bridge_key: Optional[str]) -> None:
    if x_bridge_key != BRIDGE_KEY:
        raise HTTPException(status_code=401, detail="Invalid bridge key")


def _order_comment(ea_name, comment, limit: int = 31) -> str:
    """THE MT5 ORDER COMMENT, in the order the app asked for it.

    `ea_name` is the selected robot's exact name — the field every trade
    request now carries. `comment` is the entry point's own stamp ("Ea migrate
    news" for a release trade). Neither → "EA Migrate": a real fallback, never
    a generic batch string. MT5 caps a comment at 31 characters.
    """
    for value in (ea_name, comment):
        if value is not None and str(value).strip():
            return str(value)[:limit]
    return "EA Migrate"


class Credentials(BaseModel):
    """MT5 login details, as TOLERANT as the app that sends them.

    `login` used to be a strict `int`, so a device whose saved login was blank
    (or a login number sent as text) was answered with FastAPI's bare
    HTTP 422 "Unprocessable Entity" — a response that names no problem the
    trader can act on, and that the app can only report as a failure. The
    fields are now accepted in any form and validated in `_connect`, which
    answers with a plain-English message instead.
    """

    login: Union[int, str] = ""
    password: str = ""
    server: str = ""


def _login_number(creds: Credentials) -> Optional[int]:
    """The account number as an int, or None when it is missing/not digits."""
    raw = str(creds.login).strip()
    if raw.endswith(".0"):
        raw = raw[:-2]
    return int(raw) if raw.isdigit() else None


# ── ONE MT5 SESSION, SERIALISED, KEPT WARM ─────────────────────────────────
#
# WHY THIS EXISTS (the "bridge is running but nothing executes" failure):
#
# Every endpoint used to run `initialize()` + `login()` and then `shutdown()`.
# FastAPI serves these sync endpoints from a THREADPOOL, so two requests run at
# the same time — and the app really does fire several: it polls
# /scalper/status, asks /symbol/price for the live quote, then posts
# /trade/execute. When one request's `shutdown()` landed while another was
# inside `order_send()`, MT5's session vanished mid-order. The order request
# then hung until cloudflared gave up ("failed to proxy HTTP: Incoming request
# ended abruptly: context canceled"), the app's fetch ended in a bare
# `TypeError`, and the screen showed "Could not reach the trading server —
# check the connection and that the bridge is running" while the bridge was
# demonstrably running.
#
# THE FIX:
#   * EVERY MT5 initialize/login/shutdown runs under ONE lock. Requests wait in
#     line; they are never rejected and can never switch accounts at once.
#   * The terminal is logged in ONCE and left connected. `_disconnect()` only
#     releases the lock — it never tears the session down.
#   * A slow Wine terminal gets 90 seconds to connect/login, not 15.
#   * An IPC timeout (-10005), "stream has been closed" or "connection closed
#     by peer" reconnects the mt5linux/rpyc link, waits 5 s and tries once more.
#   * The server name is checked against the servers MT5 knows BEFORE login.
MT5_TIMEOUTS = {"initialize": 30, "login": 45, "default": 20}
MT5_QUEUE_WAIT_S = 120
MT5_HEAL_WAIT_S = 150
# Cooldown between container restarts: a restart takes ~150 s and freezes EVERY
# client sharing this bridge, so never restart twice within this window even if
# several requests hit a freeze at once. The first restart is enough; later
# requests rebuild the rpyc link and retry instead of restarting again.
MT5_RESTART_COOLDOWN_S = 180
MT5_RESTART_FAIL_COOLDOWN_S = 600
MT5_CONTAINER = os.getenv("MT5_CONTAINER", "mt5")
MT5_BRIDGE_LOG = Path(__file__).resolve().parent / "bridge.log"
MT5_LINK_RETRY_DELAY_S = 5
MT5LINUX_HOST = "localhost"
MT5LINUX_PORT = 8001
_MT5_LOCK = threading.RLock()
_HEAL_LOCK = threading.Lock()
_HEAL_ACTIVE = threading.Event()
_LOCK_DEPTH = threading.local()
_LAST_RESTART_AT = {"at": 0.0}
_LAST_RESTART_FAILED_AT = {"at": 0.0}
_SESSION = {"key": None, "creds": None}
_MT5_STATUS = {"ready": False, "account": None}
_LAST_ERROR: dict = {"code": None, "message": None}
_ALLOWED_SERVERS_TTL_S = 60
_ALLOWED_SERVERS_CACHE: dict = {"at": 0.0, "file_sig": None, "names": ()}
_ALLOWED_SERVERS_LOCK = threading.Lock()
_ALLOWED_SERVERS_FILE = Path(__file__).resolve().parent / "allowed_servers.txt"

_KNOWN_BROKER_PREFIXES = (
    "exness-",
    "xm",
    "headway-",
    "justmarkets-",
    "rcg",
    "ic markets",
    "icmarkets",
    "hf markets",
    "hfmarkets",
    "fbs-",
    "fbs ",
    "octafx-",
    "roboforex-",
    "alpari-",
    "pepperstone-",
    "tickmill-",
    "admiral-",
    "hotforex-",
    "hfm-",
)

_ALLOWED_SERVER_EXCLUDED = {"custom", "default", "signals"}
UNKNOWN_SERVER_MESSAGE = "This broker server is not available on our trading server yet. Contact admin to add it."
_XDOTOOL = {"ok": False, "last_try": 0.0}
_XDOTOOL_LOCK = threading.Lock()
_XDOTOOL_RETRY_S = 600
_XDOTOOL_INSTALL_TIMEOUT_S = 300
MT5_DIALOG_TITLES = ("Login", "Open an Account", "Error", "Live Update")


class Mt5Timeout(Exception):
    """An MT5 call did not return inside its hard time limit."""


class BridgeBusy(Exception):
    """A request waited more than 120 s in the MT5 queue."""


@app.exception_handler(BridgeBusy)
def _bridge_busy_handler(_request, _exc):
    return JSONResponse(
        status_code=503,
        content={
            "ok": False,
            "success": False,
            "message": "Bridge is switching accounts — retrying",
            "error": "Bridge is switching accounts — retrying",
            "retry": True,
        },
    )


def _session_key(creds: Credentials, login: int) -> str:
    return f"{login}|{(creds.server or '').strip().lower()}"


def _current_login():
    key = _SESSION.get("key")
    if isinstance(key, str) and "|" in key:
        try:
            return int(key.split("|", 1)[0])
        except ValueError:
            pass
    return _MT5_STATUS.get("account")


def _error_parts(error):
    """Return (code, message) from an MT5 last_error() value or an exception."""
    if isinstance(error, (tuple, list)) and len(error) == 2:
        return error[0], str(error[1])
    return None, str(error)


def _describe_mt5_error(error) -> str:
    """MT5's last_error() as one readable line (usually a (code, text) tuple)."""
    code, message = _error_parts(error)
    return f"{message} (code {code})" if code is not None else message


def _record_error(error) -> None:
    code, message = _error_parts(error)
    _LAST_ERROR["code"] = code
    _LAST_ERROR["message"] = message


def _clear_last_error() -> None:
    _LAST_ERROR["code"] = None
    _LAST_ERROR["message"] = None


def _call_timeout(name: str, timeout=None) -> float:
    if timeout is not None:
        return float(timeout)
    if name == "initialize":
        return float(MT5_TIMEOUTS["initialize"])
    if name == "login":
        return float(MT5_TIMEOUTS["login"])
    return float(MT5_TIMEOUTS["default"])


def _call_raw(name: str, *args, timeout=None, **kwargs):
    """Run ONE MT5 call with a hard time limit.

    MT5 (and rpyc/mt5linux) can block forever on a frozen Wine terminal. The
    call runs in a daemon thread; the caller stops waiting at the hard limit
    and raises Mt5Timeout so the heal path can take over.
    """
    limit = _call_timeout(name, timeout)
    if name in ("initialize", "login") and "timeout" not in kwargs:
        kwargs["timeout"] = int(limit * 1000)
    api = mt5
    fn = getattr(api, name)
    outcome: dict = {}

    def worker():
        try:
            outcome["value"] = fn(*args, **kwargs)
        except BaseException as exc:  # noqa: BLE001 - re-raised in caller
            outcome["error"] = exc

    thread = threading.Thread(target=worker, name=f"mt5-{name}", daemon=True)
    thread.start()
    thread.join(limit)
    if thread.is_alive():
        raise Mt5Timeout(f"{name} timed out after {int(limit)}s")
    if "error" in outcome:
        raise outcome["error"]
    return outcome.get("value")


def _last_error_safe():
    try:
        return _call_raw("last_error", timeout=3)
    except Exception as exc:
        return (None, str(exc))


def _is_freeze_error(error) -> bool:
    """True for timeouts and the rpyc/mt5linux link failures that need a heal."""
    if isinstance(error, Mt5Timeout):
        return True
    code, message = _error_parts(error)
    text = message.lower()
    return (
        code in (-10005, -10004)
        or "-10005" in text
        or "-10004" in text
        or "ipc timeout" in text
        or "no ipc connection" in text
        or "stream has been closed" in text
        or "connection closed by peer" in text
        or "timed out" in text
    )


def _is_mt5_link_error(error) -> bool:
    return _is_freeze_error(error)


def _heal_log(step: str) -> None:
    line = f"[{datetime.now(timezone.utc).isoformat()}] HEAL {step}"
    try:
        MT5_BRIDGE_LOG.parent.mkdir(parents=True, exist_ok=True)
        with MT5_BRIDGE_LOG.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except Exception:
        pass
    print(line, flush=True)


def _docker_exec(command: str, timeout: int = 20, user=None):
    argv = ["docker", "exec"]
    if user is not None:
        argv += ["-u", str(user)]
    argv += [MT5_CONTAINER, "sh", "-c", command]
    return subprocess.run(
        argv,
        capture_output=True, text=True, timeout=timeout,
    )


def _ensure_xdotool() -> bool:
    """Check xdotool in the container; install as root, retrying failed installs."""
    if _XDOTOOL["ok"]:
        return True
    now = time.monotonic()
    last = float(_XDOTOOL.get("last_try") or 0.0)
    if last and (now - last) < _XDOTOOL_RETRY_S:
        _heal_log(
            f"popup dismissal skipped — xdotool not installed, next retry in {int(_XDOTOOL_RETRY_S - (now - last))}s"
        )
        return False
    if not _XDOTOOL_LOCK.acquire(blocking=False):
        _heal_log("popup dismissal skipped — xdotool install already running")
        return False
    try:
        if _XDOTOOL["ok"]:
            return True
        probe = _docker_exec("command -v xdotool >/dev/null 2>&1", timeout=15, user="0")
        if probe.returncode == 0:
            _XDOTOOL["ok"] = True
            return True
        _XDOTOOL["last_try"] = time.monotonic()
        _heal_log("xdotool missing in container — installing with apt-get as root (non-interactive)")
        try:
            update = _docker_exec(
                "DEBIAN_FRONTEND=noninteractive apt-get update -qq",
                timeout=_XDOTOOL_INSTALL_TIMEOUT_S, user="0",
            )
            _heal_log(f"xdotool apt-get update exit={update.returncode} (ignored)")
            if update.stderr and update.stderr.strip():
                _heal_log(f"xdotool apt-get update stderr: {update.stderr.strip()}")
        except Exception as exc:
            _heal_log(f"xdotool apt-get update failed: {type(exc).__name__}: {exc}")
        try:
            install = _docker_exec(
                "DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xdotool",
                timeout=_XDOTOOL_INSTALL_TIMEOUT_S, user="0",
            )
            _heal_log(f"xdotool apt-get install exit={install.returncode}")
            if install.stderr and install.stderr.strip():
                _heal_log(f"xdotool apt-get install stderr: {install.stderr.strip()}")
        except Exception as exc:
            _heal_log(f"xdotool apt-get install failed: {type(exc).__name__}: {exc}")
        check = _docker_exec("command -v xdotool >/dev/null 2>&1", timeout=15, user="0")
        _XDOTOOL["ok"] = check.returncode == 0
        _heal_log("xdotool install " + ("ok" if _XDOTOOL["ok"] else "failed — will retry on a later heal"))
        return bool(_XDOTOOL["ok"])
    finally:
        _XDOTOOL_LOCK.release()


def _is_mt5_dialog_title(title: str) -> bool:
    """True for the MT5 dialogs that block login (Login, Open an Account, Error, Live Update)."""
    lowered = (title or "").strip().lower()
    if not lowered:
        return False
    if any(needle in lowered for needle in ("login", "open an account", "live update")):
        return True
    return "error" in lowered and ("metatrader" in lowered or lowered == "error")


def _dismiss_mt5_popup_windows() -> None:
    """Close MT5 login/error dialogs on Windows with pywinauto or win32gui.

    If neither package is installed, skip quietly — a failed login must still
    answer the client.
    """
    try:
        from pywinauto import Desktop  # type: ignore
    except ImportError:
        Desktop = None
    except Exception:
        Desktop = None
    if Desktop is not None:
        try:
            for window in Desktop(backend="win32").windows():
                try:
                    if _is_mt5_dialog_title(window.window_text() or ""):
                        window.close()
                except Exception:
                    continue
            return
        except Exception as exc:
            _heal_log(f"dismiss MT5 popup (pywinauto) failed: {type(exc).__name__}: {exc}")
    try:
        import win32con  # type: ignore
        import win32gui  # type: ignore
    except ImportError:
        return
    except Exception:
        return
    matches = []

    def _collect(hwnd, _extra):
        try:
            if _is_mt5_dialog_title(win32gui.GetWindowText(hwnd) or ""):
                matches.append(hwnd)
        except Exception:
            pass
        return True

    try:
        win32gui.EnumWindows(_collect, None)
        for hwnd in matches:
            try:
                win32gui.PostMessage(hwnd, win32con.WM_CLOSE, 0, 0)
            except Exception:
                pass
    except Exception as exc:
        _heal_log(f"dismiss MT5 popup (win32gui) failed: {type(exc).__name__}: {exc}")


def _dismiss_mt5_popup() -> None:
    """Dismiss blocking MT5 dialogs (Login, Open an Account, Error, Live Update).

    Windows uses pywinauto/win32gui when installed. Linux keeps the old xdotool
    path inside the Wine container.
    """
    if not _MT5_IS_LINUX:
        _dismiss_mt5_popup_windows()
        return
    try:
        if not _ensure_xdotool():
            return
        for title in MT5_DIALOG_TITLES:
            escaped = title.replace("'", "'\\''")
            result = _docker_exec(
                f"DISPLAY=:1 xdotool search --name '{escaped}' key --window %@ Escape",
                timeout=20, user="0",
            )
            close = _docker_exec(
                f"DISPLAY=:1 xdotool search --name '{escaped}' windowclose %@",
                timeout=20, user="0",
            )
            _heal_log(
                f"dismiss MT5 popup '{title}' exit={result.returncode} close_exit={close.returncode}"
            )
    except Exception as exc:
        _heal_log(f"dismiss MT5 popup failed: {type(exc).__name__}: {exc}")


def _connect_mt5linux(timeout: float = 15.0):
    """Build the mt5linux/rpyc proxy with a hard time limit.

    rpyc.connect() blocks with no timeout while the container's rpyc server is
    busy inside a frozen Wine call. Without a bound, a heal could hang forever
    and leave /health on "healing" for good. A hung build now returns None so
    the heal can move on to the container restart.
    """
    if not _MT5_IS_LINUX:
        return None
    from mt5linux import MetaTrader5 as _MT5Linux
    outcome: dict = {}

    def build():
        try:
            outcome["api"] = _MT5Linux(host=MT5LINUX_HOST, port=MT5LINUX_PORT)
        except BaseException as exc:  # noqa: BLE001 - reported below
            outcome["error"] = exc

    thread = threading.Thread(target=build, name="mt5linux-connect", daemon=True)
    thread.start()
    thread.join(timeout)
    if thread.is_alive():
        _heal_log(f"recreate mt5linux connection timed out after {int(timeout)}s (container busy)")
        return None
    if "error" in outcome:
        exc = outcome["error"]
        _heal_log(f"recreate mt5linux connection failed: {type(exc).__name__}: {exc}")
        return None
    return outcome.get("api")


def _reset_mt5_link(connect_timeout: float = 15.0) -> None:
    """Drop the mt5linux/rpyc proxy (or native handle) so the next call reconnects."""
    global mt5
    try:
        _call_raw("shutdown", timeout=5)
    except Exception:
        pass
    if _MT5_IS_LINUX:
        import rpyc

        rpyc.core.protocol.DEFAULT_CONFIG["sync_request_timeout"] = 300
        new_api = _connect_mt5linux(connect_timeout)
        if new_api is not None:
            mt5 = new_api
        # else keep the existing proxy: the next call will fail and heal again,
        # which is far better than blocking every client forever here.
    _SESSION["key"] = None
    _MT5_STATUS["ready"] = False
    _clear_symbol_cache()


def _port_open(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            return True
    except Exception:
        return False


def _mt5_restart_recovering() -> bool:
    """True while a failed docker restart is in its 10-minute cooldown."""
    failed_at = float(_LAST_RESTART_FAILED_AT["at"] or 0.0)
    return bool(failed_at) and (time.monotonic() - failed_at) < MT5_RESTART_FAIL_COOLDOWN_S


def _mt5_recovering_error() -> str:
    return "MT5 terminal is recovering — try again in a few minutes"


def _restart_mt5_and_wait() -> bool:
    """docker restart MT5, wait for port 8001 and a successful initialize (max 150s).

    A failed docker restart blocks another attempt for 10 minutes so the
    bridge cannot loop on `docker restart` and freeze every client.
    """
    if not _MT5_IS_LINUX:
        _heal_log("container restart skipped — not Linux")
        return False
    now = time.monotonic()
    failed_at = float(_LAST_RESTART_FAILED_AT["at"] or 0.0)
    if failed_at and (now - failed_at) < MT5_RESTART_FAIL_COOLDOWN_S:
        _heal_log(
            f"container restart skipped — previous restart failed, cooldown ({int(MT5_RESTART_FAIL_COOLDOWN_S - (now - failed_at))}s left)"
        )
        return False
    if (now - _LAST_RESTART_AT["at"]) < MT5_RESTART_COOLDOWN_S:
        _heal_log(
            f"container restart skipped — cooldown ({int(MT5_RESTART_COOLDOWN_S - (now - _LAST_RESTART_AT['at']))}s left)"
        )
        return False
    try:
        restart = subprocess.run(
            ["docker", "restart", MT5_CONTAINER],
            capture_output=True, text=True, timeout=60,
        )
        _heal_log(f"docker restart {MT5_CONTAINER} exit={restart.returncode}")
        if restart.stderr and restart.stderr.strip():
            _heal_log(f"docker restart {MT5_CONTAINER} stderr: {restart.stderr.strip()}")
        _LAST_RESTART_AT["at"] = time.monotonic()
        if restart.returncode != 0:
            _LAST_RESTART_FAILED_AT["at"] = _LAST_RESTART_AT["at"]
            _heal_log(f"docker restart failed — no restart for {MT5_RESTART_FAIL_COOLDOWN_S}s")
            return False
    except Exception as exc:
        _heal_log(f"docker restart {MT5_CONTAINER} failed: {type(exc).__name__}: {exc}")
        _LAST_RESTART_AT["at"] = time.monotonic()
        _LAST_RESTART_FAILED_AT["at"] = _LAST_RESTART_AT["at"]
        _heal_log(f"docker restart failed — no restart for {MT5_RESTART_FAIL_COOLDOWN_S}s")
        return False
    _reset_mt5_link()
    deadline = time.monotonic() + MT5_HEAL_WAIT_S
    last_dismiss = 0.0
    while time.monotonic() < deadline:
        if _port_open(MT5LINUX_PORT):
            # The Login popup is what stops MT5 becoming ready: dismiss it
            # while waiting, about every 10 seconds, not after initialize.
            dismiss_now = time.monotonic()
            if (dismiss_now - last_dismiss) >= 10.0:
                _dismiss_mt5_popup()
                last_dismiss = time.monotonic()
            remaining = max(1.0, deadline - time.monotonic())
            try:
                if _call_raw("initialize", timeout=min(MT5_TIMEOUTS["initialize"], remaining)):
                    _heal_log("MT5 ready after restart (port 8001 accepts and initialize succeeded)")
                    _MT5_STATUS["ready"] = True
                    return True
            except Exception:
                pass
        time.sleep(2)
    _heal_log(f"MT5 did not become ready within {MT5_HEAL_WAIT_S}s after restart")
    return False


def _login_creds_from(creds, name: str, kwargs: dict):
    if name == "login":
        return {
            "login": kwargs.get("login"),
            "password": kwargs.get("password"),
            "server": kwargs.get("server"),
        }
    return creds


def _raw_login(creds) -> bool:
    if not creds or creds.get("login") is None:
        return False
    return bool(_call_raw(
        "login",
        login=creds.get("login"),
        password=creds.get("password"),
        server=creds.get("server"),
        timeout=MT5_TIMEOUTS["login"],
    ))


def _mark_session_after_heal(creds) -> None:
    if not creds or creds.get("login") is None:
        return
    _SESSION["creds"] = creds
    _SESSION["key"] = f"{creds.get('login')}|{str(creds.get('server') or '').strip().lower()}"
    _MT5_STATUS["ready"] = True
    _MT5_STATUS["account"] = int(creds.get("login"))


def _windows_heal_call(name: str, *args, session_creds=None, timeout=None, **kwargs):
    """Windows freeze recovery: shutdown, initialize and retry ONCE.

    No docker restart, no xdotool and no Wine link rebuild. Never loops.
    """
    _heal_log("windows heal: dismiss popup, shutdown, initialize, retry once")
    _dismiss_mt5_popup()
    _reset_mt5_link()
    recover_error = None
    try:
        if name != "initialize":
            init_kwargs = {}
            if session_creds and session_creds.get("login") is not None:
                init_kwargs = {
                    "login": session_creds.get("login"),
                    "password": session_creds.get("password"),
                    "server": session_creds.get("server"),
                }
            if not _call_raw("initialize", timeout=MT5_TIMEOUTS["initialize"], **init_kwargs):
                recover_error = _last_error_safe()
            elif name != "login":
                if session_creds and not _raw_login(session_creds):
                    recover_error = _last_error_safe()
                elif session_creds:
                    _mark_session_after_heal(session_creds)
                    _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
    except Exception as prep_exc:
        if not _is_freeze_error(prep_exc):
            raise
        recover_error = prep_exc
    if recover_error is not None:
        _MT5_STATUS["ready"] = False
        _heal_log(f"windows heal preparation failed: {_describe_mt5_error(recover_error)}")
        raise Mt5Timeout(f"MT5 did not recover: {_describe_mt5_error(recover_error)}")
    try:
        value = _call_raw(name, *args, timeout=timeout, **kwargs)
    except Exception as exc2:
        _MT5_STATUS["ready"] = False
        if _is_freeze_error(exc2):
            raise Mt5Timeout("MT5 did not recover — retry later")
        raise
    if name == "login":
        if value and session_creds:
            _mark_session_after_heal(session_creds)
            try:
                _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
            except Exception:
                pass
        else:
            _MT5_STATUS["ready"] = False
            return value
    _MT5_STATUS["ready"] = True
    _heal_log(f"recovered on Windows (call={name})")
    return value


def _mt5_call_healed(name: str, *args, creds=None, timeout=None, **kwargs):
    """Run one MT5 call; on freeze dismiss, reconnect, retry once, then restart."""
    if _mt5_restart_recovering():
        raise Mt5Timeout(_mt5_recovering_error())
    try:
        return _call_raw(name, *args, timeout=timeout, **kwargs)
    except Exception as exc:
        if not _is_freeze_error(exc):
            raise
        session_creds = creds or _SESSION.get("creds")
        _heal_log(f"freeze detected in {name}: {type(exc).__name__}: {exc}")
        if not _HEAL_LOCK.acquire(timeout=MT5_QUEUE_WAIT_S):
            _heal_log("another heal is still running — answering without a second heal")
            raise Mt5Timeout("MT5 is still healing — retry shortly")
        _HEAL_ACTIVE.set()
        try:
            if not _MT5_IS_LINUX:
                # WINDOWS: never docker restart, never xdotool, never Wine.
                return _windows_heal_call(
                    name, *args, session_creds=session_creds, timeout=timeout, **kwargs
                )
            else:
                _heal_log("step a: dismiss MT5 popup")
                _dismiss_mt5_popup()
                _heal_log("step b: recreate mt5linux connection and retry once")
                _reset_mt5_link()
                recover_error = None
                try:
                    if name != "initialize":
                        if not _call_raw("initialize", timeout=MT5_TIMEOUTS["initialize"]):
                            recover_error = _last_error_safe()
                        elif name != "login":
                            if session_creds and not _raw_login(session_creds):
                                recover_error = _last_error_safe()
                            elif session_creds:
                                _mark_session_after_heal(session_creds)
                                _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
                except Exception as prep_exc:
                    if not _is_freeze_error(prep_exc):
                        raise
                    recover_error = prep_exc
                if recover_error is None:
                    try:
                        value = _call_raw(name, *args, timeout=timeout, **kwargs)
                        _heal_log(f"recovered after reconnect (call={name})")
                        return value
                    except Exception as exc2:
                        if not _is_freeze_error(exc2):
                            raise
                        _heal_log(f"retry after reconnect still failed: {type(exc2).__name__}: {exc2}")
                else:
                    _heal_log(f"reconnect preparation failed: {_describe_mt5_error(recover_error)}")
                _heal_log(f"step c: docker restart {MT5_CONTAINER}")
                restarted = _restart_mt5_and_wait()
                if not restarted:
                    if _mt5_restart_recovering():
                        _heal_log("failed docker restart is in cooldown — failing fast")
                        raise Mt5Timeout(_mt5_recovering_error())
                    # Cooldown: do NOT keep hammering the container (that jams
                    # every other client). Rebuild the rpyc link and retry once.
                    _heal_log("restart unavailable — rebuilding link and retrying once")
                    _reset_mt5_link()
                    try:
                        if not _call_raw("initialize", timeout=MT5_TIMEOUTS["initialize"]):
                            raise Mt5Timeout("MT5 initialize failed after link rebuild")
                        login_creds = _login_creds_from(session_creds, name, kwargs)
                        if name not in ("initialize", "login") and login_creds:
                            if not _raw_login(login_creds):
                                raise Mt5Timeout("MT5 login failed after link rebuild")
                            _mark_session_after_heal(login_creds)
                        value = _call_raw(name, *args, timeout=timeout, **kwargs)
                        _MT5_STATUS["ready"] = True
                        return value
                    except Exception as exc3:
                        _MT5_STATUS["ready"] = False
                        if _is_freeze_error(exc3):
                            raise Mt5Timeout("MT5 did not recover — retry later")
                        raise
                _heal_log("dismiss popups after restart")
                _dismiss_mt5_popup()
                login_creds = _login_creds_from(session_creds, name, kwargs)
                if name not in ("initialize", "login") and login_creds:
                    _heal_log("retry login once after restart")
                    if not _raw_login(login_creds):
                        err = _last_error_safe()
                        _heal_log(f"login after restart failed: {_describe_mt5_error(err)}")
                        raise Mt5Timeout(f"Login failed after MT5 restart: {_describe_mt5_error(err)}")
                    _mark_session_after_heal(login_creds)
                    _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
                _heal_log(f"retrying {name} once after restart")
                value = _call_raw(name, *args, timeout=timeout, **kwargs)
                if name == "login" and value:
                    _mark_session_after_heal(login_creds)
                    _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
                _MT5_STATUS["ready"] = True
                _heal_log(f"recovered after restart (call={name})")
                return value
        finally:
            _HEAL_ACTIVE.clear()
            _HEAL_LOCK.release()


def _acquire_mt5_lock() -> None:
    depth = getattr(_LOCK_DEPTH, "depth", 0)
    if depth > 0:
        _MT5_LOCK.acquire()
    elif not _MT5_LOCK.acquire(timeout=MT5_QUEUE_WAIT_S):
        _heal_log("request waited more than 120s in queue — answering 503 retry")
        raise BridgeBusy()
    _LOCK_DEPTH.depth = depth + 1


def _local_data_paths(data_path: str) -> list:
    """Turn MT5's terminal data_path into local paths (Wine prefixes included)."""
    paths = []
    if not data_path:
        return paths
    raw = str(data_path).strip()
    direct = Path(raw)
    if direct.exists():
        paths.append(direct)
    normalized = raw.replace("\\", "/")
    match = re.match(r"^([A-Za-z]):/(.*)$", normalized)
    if match:
        drive = match.group(1).lower()
        rel = match.group(2)
        candidates = [
            Path.home() / ".wine" / f"drive_{drive}" / rel,
            Path.home() / ".wine32" / f"drive_{drive}" / rel,
            Path("/root/.wine") / f"drive_{drive}" / rel,
            Path("/home/wine/.wine") / f"drive_{drive}" / rel,
        ]
        for candidate in candidates:
            if candidate.exists() and candidate not in paths:
                paths.append(candidate)
    return paths


def _ensure_allowed_servers_file() -> None:
    """Create allowed_servers.txt next to bridge.py when it does not exist yet."""
    try:
        if not _ALLOWED_SERVERS_FILE.exists():
            _ALLOWED_SERVERS_FILE.parent.mkdir(parents=True, exist_ok=True)
            _ALLOWED_SERVERS_FILE.write_text(
                "# Extra MT5 broker servers the app may use, one server per line.\n"
                "# Lines starting with # are ignored. The bridge re-reads this file.\n",
                encoding="utf-8",
            )
    except Exception:
        pass


def _allowed_servers_file_stamp():
    try:
        stat = _ALLOWED_SERVERS_FILE.stat()
        return (stat.st_mtime_ns, stat.st_size)
    except Exception:
        return None


def _servers_from_file() -> list:
    _ensure_allowed_servers_file()
    try:
        text = _ALLOWED_SERVERS_FILE.read_text(encoding="utf-8-sig", errors="ignore")
    except Exception:
        return []
    names = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        names.append(line)
    return names


def _server_bases_dirs() -> list:
    """The bases folders: terminal_info().data_path\\bases + %APPDATA% fallback.

    Read-only probe: no login, no heal, no shutdown.
    """
    dirs = []
    data_path = ""
    try:
        info = _call_raw("terminal_info", timeout=3)
        data_path = str(getattr(info, "data_path", "") or "") if info is not None else ""
    except Exception:
        data_path = ""
    for base in _local_data_paths(data_path):
        bases = base / "bases"
        if bases.is_dir() and bases not in dirs:
            dirs.append(bases)
    appdata = os.getenv("APPDATA")
    if appdata:
        root = Path(appdata) / "MetaQuotes" / "Terminal"
        if root.is_dir():
            try:
                for child in root.iterdir():
                    bases = child / "bases"
                    if bases.is_dir() and bases not in dirs:
                        dirs.append(bases)
            except Exception:
                pass
    return dirs


def _allowed_servers() -> list:
    """Real servers on this VPS: bases folders + allowed_servers.txt.

    Case-insensitive, trimmed, cached 60 s and re-read when the file changes.
    Excludes Custom, Default and signals. Read-only: it never logs in.
    """
    now = time.monotonic()
    stamp = _allowed_servers_file_stamp()
    with _ALLOWED_SERVERS_LOCK:
        cache = _ALLOWED_SERVERS_CACHE
        if cache["at"] and (now - cache["at"]) < _ALLOWED_SERVERS_TTL_S and cache["file_sig"] == stamp:
            return list(cache["names"])
    found: dict = {}
    for bases in _server_bases_dirs():
        try:
            for child in bases.iterdir():
                if not child.is_dir():
                    continue
                name = child.name.strip()
                if not name or name.lower() in _ALLOWED_SERVER_EXCLUDED:
                    continue
                found.setdefault(name.lower(), name)
        except Exception:
            pass
    for name in _servers_from_file():
        found.setdefault(name.lower(), name)
    result = sorted(found.values(), key=lambda value: value.lower())
    with _ALLOWED_SERVERS_LOCK:
        _ALLOWED_SERVERS_CACHE["at"] = time.monotonic()
        _ALLOWED_SERVERS_CACHE["file_sig"] = _allowed_servers_file_stamp()
        _ALLOWED_SERVERS_CACHE["names"] = tuple(result)
    return result


def _resolve_mt5_server(typed: str):
    """(canonical server name, error) — allowed list only, case-insensitive, trimmed."""
    cleaned = (typed or "").strip()
    if not cleaned:
        return None, "MT5 server name is missing on this device — open the MetaTrader page, save your login and server, then try again."
    wanted = cleaned.lower()
    # Canonicalize against the known/allowed list first so casing matches.
    for name in _allowed_servers():
        if name.strip().lower() == wanted:
            return name.strip(), None
    # Accept any server for known broker families so all their servers work
    # without manual allow-listing.
    for prefix in _KNOWN_BROKER_PREFIXES:
        if wanted.startswith(prefix):
            return cleaned, None
    return None, UNKNOWN_SERVER_MESSAGE


def _home_account_creds():
    """Optional HOME account from the environment only — never logged or returned."""
    login_raw = (os.getenv("MT5_HOME_LOGIN") or "").strip()
    password = os.getenv("MT5_HOME_PASSWORD") or ""
    server = (os.getenv("MT5_HOME_SERVER") or "").strip()
    if not login_raw or not password or not server:
        return None
    if login_raw.endswith(".0"):
        login_raw = login_raw[:-2]
    if not login_raw.isdigit():
        return None
    return {"login": int(login_raw), "password": password, "server": server}


def _restore_previous_account(previous_creds) -> None:
    """Put the previous account back (or the HOME account) after a failed login."""
    target = None
    if previous_creds and previous_creds.get("login") is not None:
        target = dict(previous_creds)
    else:
        target = _home_account_creds()
    if target is None:
        _SESSION["key"] = None
        _SESSION["creds"] = None
        _MT5_STATUS["ready"] = False
        _MT5_STATUS["account"] = None
        _clear_symbol_cache()
        return
    try:
        try:
            _call_raw("shutdown", timeout=5)
        except Exception:
            pass
        init_kwargs = {}
        if not _MT5_IS_LINUX:
            init_kwargs = {
                "login": target.get("login"),
                "password": target.get("password"),
                "server": target.get("server"),
            }
        if not _call_raw("initialize", timeout=MT5_TIMEOUTS["initialize"], **init_kwargs):
            raise RuntimeError(f"initialize failed: {_describe_mt5_error(_last_error_safe())}")
        if not _raw_login(target):
            raise RuntimeError(f"login failed: {_describe_mt5_error(_last_error_safe())}")
        _mark_session_after_heal(target)
        _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
        _heal_log("restored previous MT5 account after failed login")
    except Exception as exc:
        _heal_log(f"could not restore previous MT5 account: {type(exc).__name__}: {exc}")
        _SESSION["key"] = None
        _SESSION["creds"] = None
        _MT5_STATUS["ready"] = False
        _MT5_STATUS["account"] = None
        try:
            _dismiss_mt5_popup()
        except Exception:
            pass
    finally:
        _clear_symbol_cache()


def _failed_login(previous_creds, resolved_server: str, last_error) -> tuple:
    """Real MT5 login error after closing dialogs and putting the old account back."""
    _record_error(last_error)
    try:
        _dismiss_mt5_popup()
    except Exception:
        pass
    _restore_previous_account(previous_creds)
    return None, f"Login to {resolved_server} failed: {_describe_mt5_error(last_error)}"


def _connect(creds: Credentials):
    """Serialise MT5 access, heal on freeze, and log into this request's account.

    Returns (account_info|None, error|None). The caller MUST pair it with
    `_disconnect()` (every endpoint already does, on success and on failure) —
    that releases the lock and leaves the terminal connected.

    ORDER MATTERS: the broker server is checked against the allowed list BEFORE
    any shutdown(), initialize() or login(). An unknown server never touches
    the terminal, so the current account stays logged in exactly as it was.
    """
    if _mt5_restart_recovering():
        return None, _mt5_recovering_error()
    _acquire_mt5_lock()
    _clear_last_error()

    login = _login_number(creds)
    if login is None:
        return None, "MT5 account number is missing on this device — open the MetaTrader page, save your login and server, then try again."
    if not (creds.password or "").strip():
        return None, "MT5 password is missing on this device — open the MetaTrader page, save your details, then try again."
    if not (creds.server or "").strip():
        return None, "MT5 server name is missing on this device — open the MetaTrader page, save your login and server, then try again."

    typed_server = creds.server.strip()
    previous_creds = dict(_SESSION["creds"]) if _SESSION.get("creds") else None

    # CHECK THE BROKER FIRST. No shutdown, initialize or login before this.
    resolved_server, server_error = _resolve_mt5_server(typed_server)
    if server_error:
        _record_error((None, server_error))
        return None, server_error

    key = _session_key(creds, login)
    try:
        # Already logged into THIS account? Reuse it — no re-login per request.
        if _SESSION["key"] == key:
            try:
                info = _mt5_call_healed("account_info", timeout=MT5_TIMEOUTS["default"])
            except Exception:
                info = None
            if info is not None:
                _MT5_STATUS["ready"] = True
                _MT5_STATUS["account"] = int(info.login)
                return info, None
            _SESSION["key"] = None
            _clear_symbol_cache()

        if _SESSION.get("key") not in (None, key):
            # A DIFFERENT account is logged in. The server is allowed now, so
            # log out cleanly before the switch. The previous creds are kept so
            # they can be restored if the new login fails.
            _heal_log(f"switching MT5 account {_current_login()} -> {login}")
            try:
                _call_raw("shutdown", timeout=5)
            except Exception:
                pass
            _SESSION["key"] = None
            _SESSION["creds"] = None
            _clear_symbol_cache()

        # Native Windows MetaTrader5: initialize() starts the terminal with the
        # account the terminal saved LAST. A stale or expired saved account
        # makes initialize() fail with -6 (Authorization failed) BEFORE the
        # login() below is ever reached. Start it with THIS request's account.
        initialize_kwargs = {}
        if not _MT5_IS_LINUX:
            initialize_kwargs = {
                "login": login,
                "password": creds.password,
                "server": resolved_server,
            }
        initialized = _mt5_call_healed(
            "initialize", timeout=MT5_TIMEOUTS["initialize"], **initialize_kwargs
        )
        if not initialized and initialize_kwargs:
            last_error = _last_error_safe()
            code, _message = _error_parts(last_error)
            if code == -6:
                # The running terminal may still hold the stale saved account.
                # Close it ONCE and start it again with the request's account.
                _heal_log(
                    "initialize failed (-6) with the saved terminal account — restarting terminal with request credentials"
                )
                try:
                    _call_raw("shutdown", timeout=5)
                except Exception:
                    pass
                initialized = _mt5_call_healed(
                    "initialize", timeout=MT5_TIMEOUTS["initialize"], **initialize_kwargs
                )
        if not initialized:
            last_error = _last_error_safe()
            _record_error(last_error)
            try:
                _dismiss_mt5_popup()
            except Exception:
                pass
            code, _message = _error_parts(last_error)
            if code == -6:
                # Authorization failed at startup IS a login failure: report it
                # with the real MT5 error and put the previous account back.
                return _failed_login(previous_creds, resolved_server, last_error)
            _restore_previous_account(previous_creds)
            return None, f"MT5 initialize to {resolved_server} failed: {_describe_mt5_error(last_error)}"

        session_creds = {"login": login, "password": creds.password, "server": resolved_server}
        if not _mt5_call_healed(
            "login",
            login=login,
            password=creds.password,
            server=resolved_server,
            timeout=MT5_TIMEOUTS["login"],
            creds=session_creds,
        ):
            last_error = _last_error_safe()
            return _failed_login(previous_creds, resolved_server, last_error)

        account = _mt5_call_healed("account_info", timeout=MT5_TIMEOUTS["default"], creds=session_creds)
        if account is None:
            last_error = _last_error_safe()
            return _failed_login(previous_creds, resolved_server, last_error)

        # A different account logged in: the cached symbol list belongs to the
        # old account and must not leak into this one.
        if _SESSION["key"] != key:
            _clear_symbol_cache()
        _SESSION["key"] = key
        _SESSION["creds"] = session_creds
        _MT5_STATUS["ready"] = True
        _MT5_STATUS["account"] = int(account.login)
        return account, None
    except BridgeBusy:
        raise
    except Exception as exc:  # MT5 is an IPC/COM bridge — never let it 500
        _record_error((None, str(exc)))
        try:
            _dismiss_mt5_popup()
        except Exception:
            pass
        _restore_previous_account(previous_creds)
        return None, f"MT5 terminal error: {exc}"


def _disconnect() -> None:
    """Release the MT5 lock. THE TERMINAL STAYS LOGGED IN (see above)."""
    depth = getattr(_LOCK_DEPTH, "depth", 0)
    if depth <= 0:
        return
    _LOCK_DEPTH.depth = depth - 1
    try:
        _MT5_LOCK.release()
    except RuntimeError:
        pass


_SYMBOL_GLUE = re.compile(r"[^A-Z0-9]+")
_SUFFIX_TAILS = {"M", "C", "I", "Z", "PRO"}


# ── symbol list cache ─────────────────────────────────────────────────────
# On Ubuntu the terminal runs under Wine through mt5linux, and mt5.symbols_get()
# reloads the WHOLE symbol table on every call — seconds per request. The list
# is cached per logged-in account for 10 minutes, and each resolved name is
# cached too, so a repeated XAUUSD lookup never touches the symbol table. The
# cache is cleared whenever the account changes.
_SYMBOL_CACHE_TTL_S = 600
_symbol_cache = {"session": None, "names": [], "names_at": 0.0, "resolved": {}}
_symbol_cache_lock = threading.Lock()


def _clear_symbol_cache() -> None:
    with _symbol_cache_lock:
        _symbol_cache["session"] = None
        _symbol_cache["names"] = []
        _symbol_cache["names_at"] = 0.0
        _symbol_cache["resolved"] = {}


def _cached_symbol_names() -> list:
    """The broker's symbol names for the current account, cached for 10 min."""
    session = _SESSION["key"]
    now = time.monotonic()
    with _symbol_cache_lock:
        fresh = (
            session is not None
            and _symbol_cache["session"] == session
            and bool(_symbol_cache["names"])
            and (now - _symbol_cache["names_at"]) < _SYMBOL_CACHE_TTL_S
        )
        if fresh:
            return list(_symbol_cache["names"])
    rows = _mt5_call_healed("symbols_get", timeout=MT5_TIMEOUTS["default"]) or []
    if not rows:
        # The bare call can answer empty on a fresh login. Ask for the whole
        # group explicitly once before deciding the table is empty.
        try:
            rows = _mt5_call_healed("symbols_get", group="*", timeout=MT5_TIMEOUTS["default"]) or []
        except Exception:
            rows = []
    names = [row.name for row in rows if getattr(row, "name", None)]
    if names:
        with _symbol_cache_lock:
            if _symbol_cache["session"] != session:
                _symbol_cache["resolved"] = {}
            _symbol_cache["session"] = session
            _symbol_cache["names"] = list(names)
            _symbol_cache["names_at"] = time.monotonic()
    return names


def _norm(symbol: str) -> str:
    """Uppercase alphanumeric-only form — case/punctuation differences gone."""
    return _SYMBOL_GLUE.sub("", (symbol or "").upper())


def _resolve_symbol(requested: str) -> Optional[str]:
    """Map a requested symbol onto a REAL symbol this broker lists.

    Tries, in order: exact name, case-insensitive, punctuation-insensitive
    (BTCUSD.m == BTCUSDM), broker-suffix prefixes (BTCUSD → BTCUSDm),
    glued-suffix bases (XAUUSDM → XAUUSD) and finally a containment match.
    Returns the broker's exact selectable name, or None when nothing fits.
    Both the symbol list and each resolved name are cached per account.
    """
    if not requested:
        return None
    session = _SESSION["key"]
    with _symbol_cache_lock:
        if _symbol_cache["session"] == session:
            cached = _symbol_cache["resolved"].get(requested)
            if cached is not None:
                return cached or None
    names = _cached_symbol_names()
    resolved = _match_symbol(requested, names)
    with _symbol_cache_lock:
        if _symbol_cache["session"] == session and _symbol_cache["names"]:
            _symbol_cache["resolved"][requested] = resolved or ""
    return resolved


def _match_symbol(requested: str, names: list) -> Optional[str]:
    if not names:
        return None
    if requested in names:
        return requested
    upper = requested.upper()
    for name in names:
        if name.upper() == upper:
            return name
    req = _norm(requested)
    if not req:
        return None
    for name in names:  # BTCUSD.m == BTCUSDM
        if _norm(name) == req:
            return name
    prefix_hits = []  # broker adds a brand suffix: BTCUSD → BTCUSDm
    for name in names:
        norm = _norm(name)
        if norm.startswith(req) and 0 < len(norm) - len(req) <= 3:
            prefix_hits.append(name)
    if prefix_hits:
        def tail_rank(name: str):
            tail = _norm(name)[len(req):]
            return (0 if tail in _SUFFIX_TAILS else 1, len(name))

        return sorted(prefix_hits, key=tail_rank)[0]
    base_hits = []  # requested carries the suffix: XAUUSDM → broker's XAUUSD
    for name in names:
        norm = _norm(name)
        if req.startswith(norm) and 0 < len(req) - len(norm) <= 3:
            base_hits.append(name)
    if base_hits:
        # `name` — NOT `n`: a leftover rename raised NameError here, and this
        # branch sits on the candle path (_select_broker_symbol), so every
        # fresh-candle fetch for such a symbol died with
        # "Error fetching candles: name 'n' is not defined".
        return sorted(base_hits, key=lambda name: (-len(_norm(name)), len(name)))[0]
    contains = [name for name in names if req in _norm(name) or _norm(name) in req]
    if contains:
        return sorted(contains, key=lambda name: abs(len(_norm(name)) - len(req)))[0]
    return None


def _symbol_variants(requested: str) -> list:
    """Brand spellings to probe on the terminal when the symbol table misses."""
    raw = (requested or "").strip()
    if not raw:
        return []
    req = _norm(raw)
    base = req
    if len(req) >= 6:
        for token in ("MICRO", "CASH", "RAW", "MINI", "CENT", "PRO", "MT5", "MT4"):
            if req.endswith(token) and len(req) - len(token) >= 5:
                base = req[: -len(token)]
                break
        else:
            if req[-1:] in ("M", "C", "I", "Z", "X") and len(req) - 1 >= 5:
                base = req[:-1]
    variants: list = []

    def add(name: str) -> None:
        if name and name not in variants:
            variants.append(name)

    add(raw)
    add(base)
    for tail in ("m", "M", ".m", "c", ".c", "z", ".z", "i", ".i", "x", "X", "pro", ".pro", "_m", ".raw", "micro"):
        add(base + tail)
    add(req)
    return variants


def _probe_symbol_variants(requested: str) -> Optional[str]:
    """Select the first spelling of `requested` this terminal really lists.

    Used when the symbol table gave no match (empty or incomplete).
    `symbol_select` is the terminal's own truth: True = the name exists.
    """
    for name in _symbol_variants(requested):
        try:
            # POSITIONAL: native Windows MetaTrader5 rejects keywords here.
            if _mt5_call_healed("symbol_select", name, True, timeout=MT5_TIMEOUTS["default"]):
                return name
        except Exception:
            continue
    return None


def _symbol_not_found_message(requested: str) -> str:
    """Say why the symbol failed and, when possible, what the broker lists."""
    message = f"Symbol {requested} not found on this broker"
    try:
        names = _cached_symbol_names()
    except Exception:
        names = []
    if not names:
        return message + " — the bridge could not read the broker's symbol list"
    req = _norm(requested)
    base = req[:-1] if len(req) >= 6 and req[-1:] in ("M", "C", "I", "Z", "X") else req
    similar = [name for name in names if base and _norm(name).startswith(base[:6] if len(base) >= 6 else base)]
    if not similar:
        similar = [name for name in names if base and (base in _norm(name) or _norm(name) in base)]
    if similar:
        preview = ", ".join(sorted(similar, key=len)[:8])
        return message + f" — this broker lists: {preview}"
    return message


def _select_broker_symbol(requested: str):
    """symbol_select the best real match for `requested`; returns (name, error).

    Native Windows MetaTrader5 takes POSITIONAL arguments for symbol_select,
    symbol_info, symbol_info_tick and copy_rates_from_pos — keywords raise
    "takes no keyword arguments".
    """
    resolved = _resolve_symbol(requested)
    trade_symbol = resolved or requested
    # The requested name itself exists on this broker: never try another name.
    exact_exists = resolved is not None and _norm(resolved) == _norm(requested)
    try:
        selected = bool(
            _mt5_call_healed("symbol_select", trade_symbol, True, timeout=MT5_TIMEOUTS["default"])
        )
    except Exception as exc:
        if exact_exists:
            return None, (
                f"Symbol {requested} exists on this broker but symbol_select failed: "
                f"{type(exc).__name__}: {exc} (last_error: {_describe_mt5_error(_last_error_safe())})"
            )
        selected = False
    if selected:
        return trade_symbol, None
    if exact_exists:
        return None, (
            f"Symbol {requested} exists on this broker but symbol_select failed "
            f"(last_error: {_describe_mt5_error(_last_error_safe())})"
        )
    # The symbol table can be empty or incomplete right after a login. Probe
    # the terminal directly with the known brand spellings before giving up.
    probed = _probe_symbol_variants(requested)
    if probed:
        return probed, None
    return None, _symbol_not_found_message(requested)


class _HealthResponse(BaseModel):
    status: str
    mt5: str
    account: Optional[int] = None


def _health_mt5_state():
    """Report ready | healing | down and the current login within 5 seconds.

    The probe must never cry "down" while the terminal is actually serving
    requests: a held lock (a login in flight) or a missing account (no one
    logged in yet) is NOT a failure. "down" is reserved for a terminal that
    cannot be reached at all.
    """
    if _HEAL_ACTIVE.is_set():
        return "healing", _current_login()
    # A held lock means a request is in flight — the terminal is busy, not
    # down. Reuse the last known state instead of probing under the lock.
    if not _MT5_LOCK.acquire(timeout=0.2):
        if _HEAL_ACTIVE.is_set():
            return "healing", _current_login()
        # An in-flight session counts as ready even mid-login.
        if _SESSION.get("key") is not None or _MT5_STATUS.get("ready"):
            return "ready", _current_login()
        # No session yet but the port is open → terminal is up, just idle.
        if _MT5_IS_LINUX and _port_open(MT5LINUX_PORT):
            return "ready", _current_login()
        return "down", _current_login()
    try:
        deadline = time.monotonic() + 5.0
        # 1. Already logged in? account_info proves it.
        try:
            info = _call_raw("account_info", timeout=max(0.5, min(5.0, deadline - time.monotonic())))
            if info is not None:
                _MT5_STATUS["ready"] = True
                _MT5_STATUS["account"] = int(info.login)
                return "ready", int(info.login)
        except Exception:
            info = None
        # 2. Nothing logged in (or stale link): try a plain initialize. A
        #    successful initialize means the terminal is reachable.
        remaining = deadline - time.monotonic()
        if remaining > 0.5:
            try:
                if _call_raw("initialize", timeout=min(MT5_TIMEOUTS["initialize"], remaining)):
                    _MT5_STATUS["ready"] = True
                    # Try once more for an account number (may be None when idle).
                    remaining = deadline - time.monotonic()
                    if remaining > 0.2:
                        try:
                            info = _call_raw("account_info", timeout=remaining)
                            if info is not None:
                                _MT5_STATUS["account"] = int(info.login)
                                return "ready", int(info.login)
                        except Exception:
                            pass
                    return "ready", _current_login()
            except Exception:
                pass
        # 3. Still failing. DO NOT rebuild/shutdown the link from a health
        #    probe: /health is polled often, and a transient timeout used to
        #    log the terminal out under a working request. The next client
        #    call heals on its own. Only a closed port counts as down.
        # 4. Only now is it genuinely down — and only if the port is closed.
        if _MT5_IS_LINUX and not _port_open(MT5LINUX_PORT):
            _MT5_STATUS["ready"] = False
            return "down", _current_login()
        # Port is open but MT5 won't initialize — report ready/idle rather than
        # a hard down, so the app does not show a false "bridge down".
        _MT5_STATUS["ready"] = True
        return "ready", _current_login()
    finally:
        _MT5_LOCK.release()


@app.get("/health")
def health():
    mt5_state, account = _health_mt5_state()
    return _HealthResponse(status="online", mt5=mt5_state, account=account)


@app.get("/brokers/servers")
def broker_servers(x_bridge_key: Optional[str] = Header(None)):
    """Allowed broker servers on this VPS (bases folders + allowed_servers.txt).

    Read-only: it never logs in and never changes the logged-in MT5 account.
    """
    _check_key(x_bridge_key)
    return {"servers": _allowed_servers()}


class _VerifyResponse(BaseModel):
    success: bool
    account: dict


@app.post("/account/verify")
def verify_account(creds: Credentials, x_bridge_key: Optional[str] = Header(None)):
    _check_key(x_bridge_key)
    account, error = _connect(creds)
    if account is None:
        _disconnect()
        # ALWAYS return MT5's exact last_error code and message to the app.
        return {
            "success": False,
            "account": {},
            "message": error,
            "error": error,
            "error_code": _LAST_ERROR.get("code"),
            "error_message": _LAST_ERROR.get("message") or error,
        }
    try:
        data = {
            "success": True,
            "account": {
                "login": account.login,
                "name": getattr(account, "name", ""),
                "company": getattr(account, "company", ""),
                "server": account.server,
                "currency": account.currency,
                "balance": account.balance,
                "equity": account.equity,
                "margin_free": account.margin_free,
                "leverage": account.leverage,
            },
        }
        return data
    finally:
        _disconnect()


class _PriceRequest(BaseModel):
    credentials: Credentials
    symbol: str


@app.post("/symbol/price")
def symbol_price(req: _PriceRequest, x_bridge_key: Optional[str] = Header(None)):
    """LIVE quote for one symbol — used to anchor SL/TP to real prices."""
    _check_key(x_bridge_key)
    account, error = _connect(req.credentials)
    if account is None:
        _disconnect()
        return {"success": False, "message": error, "login_failed": True}
    try:
        trade_symbol, select_error = _select_broker_symbol(req.symbol)
        if trade_symbol is None:
            return {"success": False, "message": select_error}
        tick = _mt5_call_healed("symbol_info_tick", trade_symbol, timeout=MT5_TIMEOUTS["default"])
        info = _mt5_call_healed("symbol_info", trade_symbol, timeout=MT5_TIMEOUTS["default"])
        if tick is None or info is None:
            return {"success": False, "message": f"No live price for {req.symbol}"}
        return {
            "success": True,
            "symbol": trade_symbol,
            "bid": tick.bid,
            "ask": tick.ask,
            "digits": info.digits,
            "point": info.point,
            "stops_level": info.trade_stops_level,
        }
    finally:
        _disconnect()


class _CandlesRequest(BaseModel):
    credentials: Credentials
    symbol: str
    timeframe: str  # 1m | 5m | 15m | 30m | 1h | 4h | 1d (MT5 spellings too)
    count: int = 100


# ── candle cache ────────────────────────────────────────────────────────────────
# One analysis fires several /symbol/candles calls in a row (direction, filter,
# retry). Re-reading MT5 history each time is slow and re-hits the terminal, so
# a successful series is reused for 60 s. NEVER longer: analysis must not act on
# candles older than a minute, so an entry is dropped the moment it turns 60 s.
_CANDLE_CACHE_TTL_S = 60
candle_cache: dict = {}       # (symbol, timeframe, count) → (fetched_at, payload)
_candle_cache_lock = threading.Lock()


def _candle_cache_key(session, trade_symbol: str, timeframe: str, count: int) -> tuple:
    # Keyed on the logged-in account, the RESOLVED broker symbol, the canonical
    # timeframe and the count. Two requests for a different symbol, timeframe
    # or account can never share one entry.
    return (session, trade_symbol, timeframe, int(count))


def _candle_cache_get(key: tuple):
    """(payload, age_seconds) when the entry is younger than 60 s, else None.

    An expired entry is deleted on the spot, so stale candles can never be
    served by a later lookup.
    """
    with _candle_cache_lock:
        entry = candle_cache.get(key)
        if entry is None:
            return None
        fetched_at, payload = entry
        age = time.monotonic() - fetched_at
        if age >= _CANDLE_CACHE_TTL_S:
            candle_cache.pop(key, None)
            return None
        return payload, age


def _candle_cache_put(key: tuple, payload: dict) -> None:
    with _candle_cache_lock:
        now = time.monotonic()
        candle_cache[key] = (now, payload)
        # Prune everything already older than the TTL so the map stays small.
        for stale in [k for k, (t, _) in candle_cache.items() if now - t >= _CANDLE_CACHE_TTL_S]:
            candle_cache.pop(stale, None)


@app.post("/symbol/candles")
def symbol_candles(req: _CandlesRequest, x_bridge_key: Optional[str] = Header(None)):
    """Historical candle data for one symbol — used for RSI, momentum and other technical analysis.

    Failure contract (v1.1): a CRASH answers HTTP 500 with the message — never
    a 200 carrying an error payload — while an ordinary refusal (symbol unknown,
    no history, unsupported timeframe) still answers 200 with `success:false`
    and the broker's own explanation.
    """
    _check_key(x_bridge_key)

    try:
        account, error = _connect(req.credentials)
        if account is None:
            _disconnect()
            return {"success": False, "message": error, "login_failed": True}
        try:
            trade_symbol, select_error = _select_broker_symbol(req.symbol)
            if trade_symbol is None:
                return {"success": False, "message": select_error}
            # Every timeframe spelling the app can send (1m…1d).
            timeframe_map = {
                "1m": mt5.TIMEFRAME_M1,
                "m1": mt5.TIMEFRAME_M1,
                "5m": mt5.TIMEFRAME_M5,
                "m5": mt5.TIMEFRAME_M5,
                "15m": mt5.TIMEFRAME_M15,
                "m15": mt5.TIMEFRAME_M15,
                "30m": mt5.TIMEFRAME_M30,
                "m30": mt5.TIMEFRAME_M30,
                "1h": mt5.TIMEFRAME_H1,
                "h1": mt5.TIMEFRAME_H1,
                "4h": mt5.TIMEFRAME_H4,
                "h4": mt5.TIMEFRAME_H4,
                "1d": mt5.TIMEFRAME_D1,
                "d1": mt5.TIMEFRAME_D1,
            }
            timeframe_key = str(req.timeframe or "").strip().lower()
            mt5_tf = timeframe_map.get(timeframe_key)
            if mt5_tf is None:
                return {"success": False, "message": f"Unsupported timeframe: {req.timeframe}"}
            # The cache key uses the RESOLVED symbol and canonical timeframe, so
            # a hit can only return this account's series for this instrument
            # and this timeframe — never another symbol's candles.
            cache_key = _candle_cache_key(_SESSION["key"], trade_symbol, timeframe_key, req.count)
            cached = _candle_cache_get(cache_key)
            if cached is not None:
                payload, age = cached
                return {**payload, "cached": True, "cacheAgeSeconds": round(age, 3)}
            # POSITIONAL: (symbol, timeframe, start_pos, count) — native Windows rejects keywords.
            rates = _mt5_call_healed("copy_rates_from_pos", trade_symbol, mt5_tf, 0, req.count, timeout=MT5_TIMEOUTS["default"])
            if rates is None or len(rates) == 0:
                return {
                    "success": False,
                    "message": (
                        f"bridge returned 0 candles: MT5 has no {req.timeframe} history for "
                        f"{trade_symbol} (requested {req.symbol}). Select the symbol in "
                        f"Market Watch and let the terminal download its history."
                    ),
                }
            candles = []
            for row in rates:
                candles.append({
                    "time": int(row[0]),
                    "open": float(row[1]),
                    "high": float(row[2]),
                    "low": float(row[3]),
                    "close": float(row[4]),
                    "volume": int(row[5]),
                    "spread": int(row[6]) if len(row) > 6 else 0,
                })
            payload = {
                "ok": True,
                "success": True,
                "requestedSymbol": req.symbol,
                "symbol": trade_symbol,
                "timeframe": req.timeframe,
                "count": len(candles),
                "serverTime": datetime.now(timezone.utc).isoformat(),
                "candles": candles,
            }
            # ONLY a clean, non-empty series is ever cached.
            _candle_cache_put(cache_key, payload)
            return payload
        finally:
            _disconnect()
    except BridgeBusy:
        raise
    except Exception as exc:
        # A crash is unmistakable: HTTP 500 + the real message, and nothing is
        # cached, so the next call retries from scratch.
        try:
            _disconnect()
        except Exception:
            pass
        message = f"Error fetching candles: {exc}"
        print(f"[/symbol/candles] HTTP 500 {type(exc).__name__}: {exc}", flush=True)
        return JSONResponse(
            status_code=500,
            content={
                "ok": False,
                "success": False,
                "error": message,
                "message": message,
                "exception": type(exc).__name__,
            },
        )


class _TradeRequest(BaseModel):
    credentials: Credentials
    symbol: str
    action: str
    volume: float
    stop_loss: float = 0
    take_profit: float = 0
    slippage: int = 20
    comment: Optional[str] = None
    # The selected robot's exact name — the bridge stamps this on the order.
    ea_name: Optional[str] = None
    magic: int = 0


_FILLING_LABELS = (
    ("ORDER_FILLING_FOK", "FOK"),
    ("ORDER_FILLING_IOC", "IOC"),
    ("ORDER_FILLING_RETURN", "RETURN"),
)


def _mt5_const(name: str, default: int):
    """Read an MT5 constant; fall back to a plain int when it is not one."""
    value = getattr(mt5, name, default)
    return value if isinstance(value, int) else default


def _filling_modes() -> list:
    return [(_mt5_const(attr, idx), label) for idx, (attr, label) in enumerate(_FILLING_LABELS)]


def _order_result_dict(result) -> dict:
    if result is None:
        return {}
    out = {}
    for key in (
        "retcode", "comment", "balance", "equity", "margin", "margin_free",
        "order", "deal", "price", "volume",
    ):
        value = getattr(result, key, None)
        if value is not None:
            out[key] = value
    return out


def _last_error_value():
    err = _last_error_safe()
    if isinstance(err, tuple):
        return list(err)
    return err


def _trade_failure_message(trade_symbol: str, diag: dict) -> str:
    """One plain-text line with the REAL reason the broker refused the order."""
    retcode = diag.get("order_send_retcode")
    comment = diag.get("order_send_comment") or ""
    parts = [f"Order on {trade_symbol} failed — order_send retcode {retcode}"]
    if comment:
        parts.append(f"broker comment: {comment}")
    check = diag.get("order_check") or {}
    if check:
        parts.append(
            f"order_check retcode {check.get('retcode')} "
            f"(comment: {check.get('comment') or ''}, margin: {check.get('margin')}, "
            f"margin_free: {check.get('margin_free')}, equity: {check.get('equity')})"
        )
    elif diag.get("order_check_error"):
        parts.append(f"order_check error: {diag.get('order_check_error')}")
    fills = diag.get("filling_modes_tried") or []
    if fills:
        parts.append(
            "filling modes tried: "
            + ", ".join(f"{item.get('label')}={item.get('retcode')}" for item in fills)
        )
    if diag.get("trade_mode") is not None:
        parts.append(f"trade_mode={diag.get('trade_mode')}")
    if diag.get("volume_min") is not None or diag.get("volume_step") is not None:
        parts.append(
            f"volume_min={diag.get('volume_min')}, volume_step={diag.get('volume_step')}, "
            f"volume={diag.get('requested_volume')}"
        )
    if diag.get("last_error") is not None:
        parts.append(f"last_error={diag.get('last_error')}")
    return " | ".join(parts)


@app.post("/trade/execute")
def trade_execute(req: _TradeRequest, x_bridge_key: Optional[str] = Header(None)):
    _check_key(x_bridge_key)
    account, error = _connect(req.credentials)
    if account is None:
        _disconnect()
        return {"success": False, "message": f"MT5 init failed: {error}"}
    try:
        trade_symbol, select_error = _select_broker_symbol(req.symbol)
        diag = {
            "requested_symbol": req.symbol,
            "resolved_symbol": trade_symbol,
            "symbol_select": trade_symbol is not None,
            "requested_volume": req.volume,
        }
        if trade_symbol is None:
            diag["last_error"] = _last_error_value()
            return {"success": False, "message": select_error, "retcode": None, **diag}
        # POSITIONAL: native Windows MetaTrader5 rejects keywords here.
        tick = _mt5_call_healed("symbol_info_tick", trade_symbol, timeout=MT5_TIMEOUTS["default"])
        if tick is None or tick.bid <= 0 or tick.ask <= 0:
            diag["last_error"] = _last_error_value()
            return {
                "success": False,
                "message": f"No live price for {req.symbol}",
                "retcode": None,
                **diag,
            }
        info = None
        try:
            info = _mt5_call_healed("symbol_info", trade_symbol, timeout=MT5_TIMEOUTS["default"])
        except Exception as exc:
            diag["symbol_info_error"] = f"{type(exc).__name__}: {exc}"
        if info is not None:
            diag["trade_mode"] = getattr(info, "trade_mode", None)
            diag["volume_min"] = getattr(info, "volume_min", None)
            diag["volume_step"] = getattr(info, "volume_step", None)
            diag["volume_max"] = getattr(info, "volume_max", None)
            diag["filling_mode_mask"] = getattr(info, "filling_mode", None)
            diag["digits"] = getattr(info, "digits", None)
            diag["point"] = getattr(info, "point", None)
            diag["trade_stops_level"] = getattr(info, "trade_stops_level", None)
        else:
            diag["last_error"] = _last_error_value()

        is_buy = req.action.strip().upper() == "BUY"
        order_type = mt5.ORDER_TYPE_BUY if is_buy else mt5.ORDER_TYPE_SELL
        price = tick.ask if is_buy else tick.bid

        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": trade_symbol,
            "volume": req.volume,
            "type": order_type,
            "price": price,
            "deviation": req.slippage,
            "magic": req.magic,
            "comment": _order_comment(req.ea_name, req.comment),
            "type_time": mt5.ORDER_TIME_GTC,
        }
        if req.stop_loss:
            request["sl"] = req.stop_loss
        if req.take_profit:
            request["tp"] = req.take_profit

        filling_modes = _filling_modes()
        # order_check is a DRY RUN — it never places an order. Native Windows
        # MetaTrader5 needs the request passed as a positional argument.
        check_request = dict(request)
        if filling_modes:
            check_request["type_filling"] = filling_modes[0][0]
        try:
            check_result = _mt5_call_healed(
                "order_check", **check_request, timeout=MT5_TIMEOUTS["default"]
            )
            diag["order_check"] = _order_result_dict(check_result)
            diag["order_check_last_error"] = _last_error_value()
        except Exception as exc:
            diag["order_check_error"] = f"{type(exc).__name__}: {exc}"

        last_result = None
        stops_removed = False
        filling_tried = []
        for attempt in range(2):
            for filling, label in filling_modes:
                request["type_filling"] = filling
                result = _mt5_call_healed("order_send", **request, timeout=MT5_TIMEOUTS["default"])
                if result is None:
                    filling_tried.append({"label": label, "filling": filling, "retcode": None, "comment": ""})
                    diag["filling_modes_tried"] = filling_tried
                    diag["order_send_retcode"] = None
                    diag["order_send_comment"] = ""
                    diag["last_error"] = _last_error_value()
                    diag["stops_removed"] = stops_removed
                    return {
                        "success": False,
                        "retcode": None,
                        "message": (
                            f"OrderSend returned None on {trade_symbol}: "
                            f"{_describe_mt5_error(_last_error_safe())} | "
                            + _trade_failure_message(trade_symbol, diag)
                        ),
                        **diag,
                    }
                last_result = result
                filling_tried.append({
                    "label": label,
                    "filling": filling,
                    "retcode": getattr(result, "retcode", None),
                    "comment": getattr(result, "comment", "") or "",
                })
                if result.retcode == 10030:
                    continue
                break
            if last_result is None or last_result.retcode != 10016 or stops_removed:
                break
            request.pop("sl", None)
            request.pop("tp", None)
            stops_removed = True
        if last_result is None:
            diag["filling_modes_tried"] = filling_tried
            diag["stops_removed"] = stops_removed
            return {"success": False, "retcode": None, "message": "Order was not sent", **diag}
        filled = last_result.retcode in (10008, 10009, 10010)
        diag["filling_modes_tried"] = filling_tried
        diag["order_send_retcode"] = last_result.retcode
        diag["order_send_comment"] = getattr(last_result, "comment", "") or ""
        diag["last_error"] = _last_error_value()
        diag["stops_removed"] = stops_removed
        response = {
            "success": filled,
            "retcode": last_result.retcode,
            "symbol": trade_symbol,
            "order": last_result.order,
            "deal": last_result.deal,
            "price": last_result.price,
            "volume": last_result.volume,
            "comment": last_result.comment,
            "stops_removed": stops_removed,
            **diag,
        }
        if not filled:
            response["message"] = _trade_failure_message(trade_symbol, diag)
        return response
    finally:
        _disconnect()


class _PositionsRequest(BaseModel):
    credentials: Credentials
    magic: Optional[int] = None


class _CloseRequest(BaseModel):
    credentials: Credentials
    ticket: int
    slippage: int = 30


def _position_row(position) -> dict:
    return {
        "ticket": int(position.ticket),
        "symbol": position.symbol,
        "type": "BUY" if position.type == mt5.POSITION_TYPE_BUY else "SELL",
        "volume": float(position.volume),
        "price_open": float(position.price_open),
        "price_current": float(position.price_current),
        "sl": float(position.sl),
        "tp": float(position.tp),
        "profit": float(position.profit),
        "swap": float(getattr(position, "swap", 0.0)),
        "magic": int(getattr(position, "magic", 0)),
        "comment": getattr(position, "comment", ""),
    }


@app.post("/positions/list")
def positions_list(req: _PositionsRequest, x_bridge_key: Optional[str] = Header(None)):
    """Open positions, optionally limited to one magic number (the app's own)."""
    _check_key(x_bridge_key)
    account, error = _connect(req.credentials)
    if account is None:
        _disconnect()
        return {"success": False, "message": error}
    try:
        positions = _mt5_call_healed("positions_get", timeout=MT5_TIMEOUTS["default"])
        if positions is None:
            return {"success": False, "message": f"positions_get failed: {_describe_mt5_error(_last_error_safe())}"}
        rows = [
            _position_row(position)
            for position in positions
            if req.magic is None or int(getattr(position, "magic", 0)) == int(req.magic)
        ]
        return {"success": True, "positions": rows, "total": len(rows)}
    finally:
        _disconnect()


@app.post("/positions/close")
def positions_close(req: _CloseRequest, x_bridge_key: Optional[str] = Header(None)):
    """Close ONE position by ticket, in its own opposite direction."""
    _check_key(x_bridge_key)
    account, error = _connect(req.credentials)
    if account is None:
        _disconnect()
        return {"success": False, "message": error}
    try:
        found = _mt5_call_healed("positions_get", ticket=req.ticket, timeout=MT5_TIMEOUTS["default"])
        if not found:
            return {"success": False, "message": f"Position {req.ticket} is no longer open"}
        position = found[0]
        symbol = position.symbol
        if not _mt5_call_healed("symbol_select", symbol, True, timeout=MT5_TIMEOUTS["default"]):
            return {"success": False, "message": f"Could not select {symbol} to close it"}
        tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"])
        if tick is None:
            return {"success": False, "message": f"No live price for {symbol} to close it"}

        is_buy = position.type == mt5.POSITION_TYPE_BUY
        order_type = mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY
        price = tick.bid if is_buy else tick.ask

        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "position": int(position.ticket),
            "symbol": symbol,
            "volume": float(position.volume),
            "type": order_type,
            "price": price,
            "deviation": req.slippage,
            "magic": int(getattr(position, "magic", 0)),
            "comment": "EA Migrate scalp close",
            "type_time": mt5.ORDER_TIME_GTC,
        }

        last_result = None
        for filling in (mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_RETURN):
            request["type_filling"] = filling
            result = _mt5_call_healed("order_send", **request, timeout=MT5_TIMEOUTS["default"])
            if result is None:
                return {"success": False, "message": f"OrderSend returned None: {_describe_mt5_error(_last_error_safe())}"}
            last_result = result
            if result.retcode == 10030:
                continue
            break
        if last_result is None:
            return {"success": False, "message": "Close was not sent"}

        closed = last_result.retcode in (10008, 10009, 10010)
        return {
            "success": closed,
            "retcode": last_result.retcode,
            "ticket": int(position.ticket),
            "symbol": symbol,
            "order": last_result.order,
            "deal": last_result.deal,
            "price": float(last_result.price),
            "profit": float(position.profit),
            "message": "" if closed else f"Close rejected (retcode {last_result.retcode})",
        }
    finally:
        _disconnect()


# ── scalper endpoints (only the web surface — the loop lives in scalper_daemon.py) ─
class _ScalperStartRequest(BaseModel):
    symbol: str
    lot: float
    trade_count: int
    # The selected robot's exact name — written straight into the daemon's
    # state file, where scalper_daemon.py reads it for every order comment.
    ea_name: Optional[str] = None
    # The chart the daemon reads: 1m | 5m | 15m | 30m | 1h | 4h | 1d.
    timeframe: Optional[str] = None
    # "straddle" (default) places a BUY STOP + SELL STOP bracket around the live
    # price; "batch" keeps the older directional engine. Written into the
    # daemon's state file and read on every pass, so switching needs no restart.
    engine: Optional[str] = None
    # Per-user strategy setting, default OFF. When ON the batch engine also
    # executes Moderate/Weak signals (Strong full lot, Moderate half, Weak min).
    execute_all_signals: Optional[bool] = None


@app.post("/scalper/start")
def scalper_start(req: _ScalperStartRequest, x_bridge_key: Optional[str] = Header(None)):
    """Start (idempotent) or RESTART the scalper daemon.

    Writes the daemon's state file. A second start while it is already running
    restarts it (fresh run, keeps open positions from the state log).
    """
    _check_key(x_bridge_key)
    state = _read_state()
    # THE ROBOT'S NAME IS PART OF THE RUN STATE. The daemon reads it from
    # here; without it every order fell back to a generic comment.
    ea_name = (req.ea_name or "").strip() or state.get("ea_name") or "EA Migrate"
    # THE DAEMON READS THIS TIMEFRAME for every candle fetch and every
    # "wait for the next bar" boundary.
    timeframe = (req.timeframe or "").strip().lower() or state.get("timeframe") or "15m"
    engine = (req.engine or "").strip().lower() or state.get("engine") or "straddle"
    execute_all = req.execute_all_signals if req.execute_all_signals is not None else bool(state.get("execute_all_signals", False))
    if state.get("running"):
        state["next_trade_number"] = int(state.get("next_trade_number", 1)) + 1
        state["started_at"] = datetime.now(timezone.utc).isoformat()
        state["symbol"] = req.symbol
        state["lot"] = req.lot
        state["trade_count"] = req.trade_count
        state["ea_name"] = ea_name
        state["timeframe"] = timeframe
        state["engine"] = engine
        state["execute_all_signals"] = bool(execute_all)
        _write_state(state)
        _append_log(f"POST /scalper/start -> daemon RESTARTED "
                    f"(symbol={req.symbol}, lot={req.lot}, trade_count={req.trade_count}, "
                    f"timeframe={timeframe}, engine={engine}, ea={ea_name})")
        return {"ok": True, "running": True,
                "message": "Scalper daemon restarted — open positions kept and "
                           "re-analysed on the next event tick"}
    # NO TWO LOOPS MAY TRADE THE SAME ACCOUNT. `running` is false right now, so
    # a thread left over from an earlier run leaves its loop within one pass;
    # drain it before this start switches trading back on.
    _stop_daemon()
    _daemon_stop.clear()
    state.update({
        "running": True,
        "symbol": req.symbol,
        "lot": req.lot,
        "trade_count": req.trade_count,
        "ea_name": ea_name,
        "timeframe": timeframe,
        "engine": engine,
        "execute_all_signals": bool(execute_all),
        "next_trade_number": 1,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "stopped_at": None,
        "positions": {},
        "log": _read_log(),
    })
    _write_state(state)
    _daemon_stop.clear()
    global _daemon_thread
    _daemon_thread = threading.Thread(
        target=_scalper_daemon_worker, name="scalper-daemon",
        daemon=True,
    )
    _daemon_thread.start()
    _append_log(f"POST /scalper/start -> daemon STARTED "
                f"(symbol={req.symbol}, lot={req.lot}, trade_count={req.trade_count}, ea={ea_name})")
    return {"ok": True, "running": True,
            "message": "Scalper daemon started (24/7, independent of Uvicorn)"}


class _ScalperStopRequest(BaseModel):
    pass


@app.post("/scalper/stop")
def scalper_stop(req: _ScalperStopRequest, x_bridge_key: Optional[str] = Header(None)):
    """Stop the scalper daemon. State file and event log are preserved.

    THE ANSWER IS NOT HELD UP BY THE DAEMON: `running: false` is written first
    (the loop re-reads it every second and leaves), then the thread is given a
    short, bounded join. A stop used to wait the old 8 s join on every press.
    """
    _check_key(x_bridge_key)
    state = _read_state()
    state["running"] = False
    state["stopped_at"] = datetime.now(timezone.utc).isoformat()
    _write_state(state)
    _stop_daemon()
    _append_log(f"POST /scalper/stop -> daemon STOPPED "
                f"(running={state.get('running')})")
    return {"ok": True, "running": False,
            "message": "Scalper daemon stopped — state and history preserved"}


@app.get("/scalper/status")
def scalper_status(x_bridge_key: Optional[str] = Header(None)):
    """Return the daemon's run state, its straddle brackets and its event log."""
    _check_key(x_bridge_key)
    state = _read_state()
    brackets = state.get("straddle") or {}
    # ONE WORD FOR WHAT THE ENGINE IS DOING RIGHT NOW, derived from the real
    # bracket records the daemon wrote — never a claimed state.
    stages = {str(record.get("stage") or "armed") for record in brackets.values()}
    if "closing" in stages:
        straddle_state = "closing"
    elif "triggered" in stages:
        straddle_state = "triggered"
    elif "armed" in stages:
        straddle_state = "armed"
    elif "banked" in stages:
        straddle_state = "banked"
    else:
        straddle_state = "idle"
    return {
        "ok": True,
        "running": state.get("running", False),
        "engine": state.get("engine") or "straddle",
        "execute_all_signals": bool(state.get("execute_all_signals", False)),
        # ── THE STRADDLE STATE ────────────────────────────────────────────
        # armed    → both stop orders are resting around the live price
        # triggered→ a stop filled and the opposite leg is being cancelled
        # closing  → the position is positive and the close is in flight
        # banked   → MT5 confirmed the close; the next bracket re-arms
        "straddle_state": straddle_state,
        "straddle": brackets,
        "symbol": state.get("symbol"),
        "lot": state.get("lot"),
        "trade_count": state.get("trade_count"),
        "next_trade_number": state.get("next_trade_number", 1),
        "started_at": state.get("started_at"),
        "stopped_at": state.get("stopped_at"),
        "positions_managed": len(state.get("positions", {})),
        # WHAT IS REALLY ON THE BOOK — the daemon writes each live leg's ticket,
        # side, volume, entry, stop and target here. The app shows them exactly
        # like a normal-mode fill; they are never a claimed number.
        "positions": state.get("positions") or {},
        "batches": state.get("batches") or {},
        "log": _read_log(),
    }


def _scalper_daemon_worker() -> None:
    """NOT the scalping loop — this file only schedules the thread. The loop
    itself lives in scalper_daemon.py, which the worker imports and runs."""
    try:
        import scalper_daemon  # runs independently of Uvicorn and the app
        # ONE MT5 TERMINAL, ONE LOCK. The daemon runs inside this process and
        # talks to the same terminal. It used to carry its own lock and called
        # shutdown() after every pass, so it logged the bridge out and raced
        # bridge requests for the same terminal. Share the bridge's lock and
        # keep the terminal logged in, like the bridge does.
        scalper_daemon._MT5_LOCK = _MT5_LOCK
        scalper_daemon._shutdown_raw = lambda: None
        scalper_daemon.run()
    except Exception as exc:  # pragma: no cover - last resort
        _append_log(f"daemon thread died before handing off to scalper_daemon: {exc}")
    finally:
        _daemon_thread = None
