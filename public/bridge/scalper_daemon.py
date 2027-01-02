# -*- coding: utf-8 -*-
"""
scalper_daemon.py — the BATCH scalp cycle.

A standalone Python process that runs 24/7 on the VPS next to the MetaTrader 5
terminal. It is completely independent of Uvicorn and of the web app:

    # start it on its own line in install-scalper.bat:
    python scalper_daemon.py

Every parameter comes from the state file (scalper.state.json) that the
bridge's /scalper/start, /scalper/stop and /scalper/status endpoints manage, so
the double-click script never edits this file — the bridge writes it.

THE CYCLE (one batch per symbol, independently, forever)
-------------------------------------------------------
1. CYCLE START — analyse fresh broker candles (the last 8 COMPLETED bars of the
   configured timeframe — 1m, 5m, 15m, 30m, 1h, 4h or 1d — nothing hardcoded)
   to read the direction against the EMA trend, then open the WHOLE BATCH at once:
   that symbol's configured Number of Trades positions at its configured lot
   size, all in the analysed direction. BTCUSDm set to 4 trades × 0.01 opens
   4 × 0.01; XAUUSDm set to 10 × 0.01 opens 10 × 0.01.
2. HOLD THE BATCH — individual positions are NOT closed when they turn
   positive. A batch rides through the negative legs while the others are up
   (the reference demo sat on -2.12 and -1.82 next to +1.71 and +1.42 and the
   batch stayed open). There is no TP-wait, no spread-recovery wait and no
   countdown anywhere in this file.
   The stop sits just past the extreme of the completed window, exactly the
   rule the app's auto-trader uses.
3. CLOSE THE BATCH — live MT5 positions are polled every 1–2 seconds. The
   moment the batch's COMBINED floating profit across its open positions is
   greater than zero, EVERY position in that batch is closed; each close is
   confirmed by MT5 (retcode 10008/10009/10010) and a failed close is retried
   on the next pass. The combined result is banked, then the daemon
   immediately re-analyses fresh candles and opens the next batch for that
   symbol. Repeat until stopped.
4. AFTER A FAILED OPEN OR A CLOSED BATCH — the symbol retries after 30
   seconds. The first START analyses and opens immediately; it never waits for
   a candle close.
5. SAFETY — hard blocks only: fresh candle data, executable levels, the 20 %
   free-margin buffer, and the per-symbol trade-count cap (a cycle can never
   exceed the configured Number of Trades). Nothing is ever reported as filled
   that MT5 did not confirm, and both the ANALYSED and the EXECUTED direction
   of every batch are written to the log.

Settings source
---------------
Per symbol, taken from the Allowed Quotes settings the app/bridge wrote into
the state file. Accepted shapes:

    "symbols": [{"symbol": "BTCUSDm", "lot": 0.01, "trade_count": 4},
                {"symbol": "XAUUSDm", "lot": 0.01, "trade_count": 10}]

    "pairs": {"BTCUSDm": {"lot": 0.01, "trade_count": 4}, ...}
    "symbol_settings" / "symbols_detail":   (same two shapes)

A per-symbol entry may carry "enabled": false to be skipped (only enabled
symbols cycle). Whichever source was used is named in the startup log, so the
Applied settings are never a guess.

Those keys only exist once something writes them, and /scalper/start still
sends one flat trio. So the daemon also reads an optional per-symbol file next
to it — scalper.symbols.json — which needs no bridge change at all:

    {"BTCUSDm": {"lot": 0.01, "trade_count": 4},
     "XAUUSDm": {"lot": 0.01, "trade_count": 10}}

Precedence: a per-symbol block in the state file, then scalper.symbols.json,
then the flat symbol/lot/trade_count trio for every listed symbol.

Shared safety rules (unchanged)
-------------------------------
- Only positions carrying this daemon's MAGIC number are ever touched.
- Directional consistency: the side sent == the side analysed (checked).
- All statuses are real broker results; no invented profits or false closes.

State file (scalper.state.json) — written by the bridge, updated by the daemon:
{
  "running": bool,
  "symbol"/"symbols"/"pairs": the per-symbol settings (see above),
  "lot": 0.01,                     # fallback lot when no per-symbol block
  "trade_count": 4,                # fallback trades when no per-symbol block
  "next_trade_number": 1,          # per-session batch numbering
  "started_at"/"stopped_at": ISO8601,
  "timeframe": "15m",             # 1m | 5m | 15m | 30m | 1h | 4h | 1d
  "wait_until": {"BTCUSDm": epoch},# 30-second retry after a failed open / close
  "batches": {"BTCUSDm": {...}},   # the live batch per symbol
  "positions": {ticket: {...}}     # metadata for the status view
}
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

# MT5 python package — shipped with the terminal on Windows. On Ubuntu the
# terminal runs under Wine and is reached through mt5linux, so the same daemon
# runs on both platforms.
_MT5_IS_LINUX = False
try:
    import MetaTrader5 as mt5
except ImportError:
    _MT5_IS_LINUX = True
    import rpyc

    # mt5linux talks to the terminal over rpyc. The default sync request timeout
    # is far too short for a slow Wine terminal, so raise it before the proxy is
    # created.
    rpyc.core.protocol.DEFAULT_CONFIG["sync_request_timeout"] = 300

    from mt5linux import MetaTrader5

    mt5 = MetaTrader5(host="localhost", port=8001)

# ── configuration the double-click script never edits ─────────────────────────
STATE_FILE = Path(os.getenv("SCALPER_STATE_FILE", Path(__file__).resolve().parent / "scalper.state.json"))
# Optional per-symbol settings file the operator (or the app) can drop next to
# the daemon: {"BTCUSDm": {"lot": 0.01, "trade_count": 4}, ...}. It is read
# BEFORE the flat symbol/lot/trade_count fields, so per-symbol counts always
# win. The bridge does not have to know about it.
SYMBOLS_FILE = Path(os.getenv("SCALPER_SYMBOLS_FILE", Path(__file__).resolve().parent / "scalper.symbols.json"))
EVENT_LOG = Path(os.getenv("SCALPER_EVENT_LOG", Path(__file__).resolve().parent / "scalper-events.log"))
MAGIC = 98765                        # only this EA's orders are ever touched

# ── THE STRADDLE BREAKOUT ENGINE ─────────────────────────────────────────────
# No side is predicted any more. A tight BIDIRECTIONAL bracket is placed around
# the live price — BUY STOP above the ask, SELL STOP below the bid — and the
# market picks the direction. The first stop to trigger becomes the position,
# the opposite stop is cancelled at once, and the position is banked as soon as
# its floating profit turns positive.
STRADDLE_ENGINE = "straddle"         # default engine; "batch" keeps the old loop
STRADDLE_MIN_OFFSET_POINTS = 15      # the bracket's floor: 15 points
STRADDLE_STALE_SECONDS = 45          # an untriggered bracket is re-anchored
STRADDLE_PROFIT_TARGET = 0.0         # bank the moment floating profit is > 0
STRADDLE_POLL_SECONDS = 0.5          # trigger / profit monitoring cadence
STRADDLE_PENDING_RETRY = 3           # filling-mode attempts per pending order

# ── TIMEFRAMES ──────────────────────────────────────────────────────────────
# The app writes its selected chart into the state file. Every candle fetch,
# the staleness window and the "wait for the next bar" boundary follow it, so a
# 1m run really reads 1m bars and a 1h run really waits an hour between cycles.
TIMEFRAMES = {
    "1m": (mt5.TIMEFRAME_M1, 60),
    "m1": (mt5.TIMEFRAME_M1, 60),
    "5m": (mt5.TIMEFRAME_M5, 5 * 60),
    "m5": (mt5.TIMEFRAME_M5, 5 * 60),
    "15m": (mt5.TIMEFRAME_M15, 15 * 60),
    "m15": (mt5.TIMEFRAME_M15, 15 * 60),
    "30m": (mt5.TIMEFRAME_M30, 30 * 60),
    "m30": (mt5.TIMEFRAME_M30, 30 * 60),
    "1h": (mt5.TIMEFRAME_H1, 60 * 60),
    "h1": (mt5.TIMEFRAME_H1, 60 * 60),
    "4h": (mt5.TIMEFRAME_H4, 4 * 60 * 60),
    "h4": (mt5.TIMEFRAME_H4, 4 * 60 * 60),
    "1d": (mt5.TIMEFRAME_D1, 24 * 60 * 60),
    "d1": (mt5.TIMEFRAME_D1, 24 * 60 * 60),
}
DEFAULT_TIMEFRAME = "15m"
LAST_BARS = 8                        # the direction lens: 8 completed bars
# EMA20/EMA50 need a longer series than the 8-bar lens, so the fetch carries
# this many completed bars and the lens slices its own window from the end.
# The fetch is long enough to measure EMA20/EMA50, so a 15m read covers ~2 days
# of bars.
TREND_BARS = 220
EMA_FAST = 20
EMA_SLOW = 50
EMA_MACRO = 200
# The direction and the stop are read EXACTLY like the app's auto-trader
# (src/lib/auto-trade.ts): the net move of the last closes decides the side, the
# live quote only breaks a flat tie, and the stop sits just past the extreme of
# the completed window. The EMA trend veto has been removed from both so the
# signal the trader was shown is the signal that gets sent.
DIRECTION_LOOKBACK = 5               # closes compared: newest vs 5 bars earlier
STOP_PAD_RATIO = 0.0005              # pad beyond the window extreme, as a ratio
MIN_MARGIN_BUFFER = 0.20             # 20 % of equity must stay free before a new order
MIN_TP1_R = 1.5                       # TP1 is at least 1.5x the SL distance
ENGINE_RSI_BUY = (45.0, 72.0)
ENGINE_RSI_SELL = (28.0, 55.0)
ENGINE_MAX_EMA20_ATR = 1.5
ENGINE_MIN_RESISTANCE_ATR = 0.5
ENGINE_SL_BUFFER_ATR = 0.25
POLL_SECONDS = 1.0                   # between daemon passes: every 1–2 seconds
# A failed open or a closed batch retries after this many seconds — never a
# wait for the next completed candle.
RETRY_AFTER_FAILURE_SECONDS = 30
# THE CLOSE SWEEP's own cadence — every pass re-queries MT5 and closes whatever
# is still open, then waits this long. There is no early exit: the sweep runs
# until the symbol has ZERO positions.
SWEEP_PAUSE_SECONDS = 1.0
# How many times a close is re-read from MT5 before it counts as UNCONFIRMED.
# A retcode alone is not proof: the position must be gone from the book.
CLOSE_CONFIRM_TRIES = 3
CLOSE_CONFIRM_PAUSE = 0.4
# The newest COMPLETED bar must be the current one: catch a dead or behind feed
# without pretending a bar that legitimately closed moments ago is stale.
# Measured against the ACTIVE timeframe's own length plus a minute.
CANDLE_LAG_SLACK_SECONDS = 60
# A sanity ceiling on the configured Number of Trades. It is NOT a strategy
# setting: it exists so a typo in the settings cannot fire a thousand orders.
TRADE_COUNT_CEILING = 200
DAEMON_VERSION = "3.2"  # 3.2 = the straddle breakout engine (default)

_log_lines: list[str] = []


def _log(line: str) -> None:
    """Every daemon line lands in scalper-events.log — that IS the app's feed."""
    _log_lines.append(line)
    try:
        EVENT_LOG.parent.mkdir(parents=True, exist_ok=True)
        with EVENT_LOG.open("a", encoding="utf-8") as fh:
            fh.write(f"{datetime.now(timezone.utc).isoformat()} | {line}\n")
    except Exception:
        pass


def _time_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _read_state() -> dict:
    try:
        data = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        # The bridge's /scalper/start writes ea_name; keep it always readable
        # so the comment logic below never has to special-case a missing key.
        if "ea_name" not in data:
            data["ea_name"] = "EA Migrate"
        return data
    except Exception:
        return {
            "running": False, "symbol": "BTCUSDm", "lot": 0.01, "trade_count": 1,
            "next_trade_number": 1, "started_at": None, "stopped_at": None,
            "positions": {}, "batches": {}, "wait_until": {}, "log": [],
            "ea_name": "EA Migrate",
        }


def _write_state(state: dict) -> None:
    try:
        STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    except Exception as exc:        _log(f"state write failed: {exc}")


def _ea_name(state: dict) -> str:
    """The bot/EA name the bridge was started with, else "EA Migrate".

    NEVER a batch string: the trader's own robot name is what belongs on the
    order, and when there is no name at all the plain brand tag is the honest
    fallback.
    """
    name = str(state.get("ea_name", "") or "").strip()
    return name or "EA Migrate"


def _trade_comment(state: dict, direction: str) -> str:
    """MT5's comment: the robot's own name, with the direction appended when
    the name is a real bot name (31 chars is MT5's hard limit).

    With no name configured the comment is exactly "EA Migrate" — the side is
    never bolted onto a fallback tag.
    """
    name = _ea_name(state)
    side = (direction or "").strip()
    if name != "EA Migrate" and side:
        return f"{name} {side}"[:31]
    return name[:31]


# ── settings: the per-symbol plan ────────────────────────────────────────────

def _as_float(value, fallback: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return fallback
    return parsed if parsed > 0 else fallback


def _as_int(value, fallback: int) -> int:
    try:
        parsed = int(float(value))
    except (TypeError, ValueError):
        return fallback
    return parsed if parsed > 0 else fallback


def _entry_plan(entry: dict, default_lot: float, default_trades: int) -> dict | None:
    """Normalise ONE per-symbol settings entry. None when it is not usable."""
    symbol = str(
        entry.get("symbol") or entry.get("s") or entry.get("name") or ""
    ).strip()
    if not symbol:
        return None
    enabled = entry.get("enabled", entry.get("active", True))
    lot = _as_float(
        entry.get("lot", entry.get("lots", entry.get("lot_size", entry.get("volume")))),
        default_lot,
    )
    trades = _as_int(
        entry.get("trade_count", entry.get("trades", entry.get("max_trades", entry.get("count")))),
        default_trades,
    )
    return {"symbol": symbol, "lots": lot, "trades": trades, "enabled": bool(enabled)}


def _symbols_file_settings() -> object:
    """The optional per-symbol settings file, or None when absent/unreadable."""
    try:
        if SYMBOLS_FILE.exists():
            return json.loads(SYMBOLS_FILE.read_text(encoding="utf-8"))
    except Exception as exc:
        _log(f"{SYMBOLS_FILE.name} ignored — not valid JSON: {exc}")
    return None


def _symbol_plans(state: dict) -> tuple[list[dict], str]:
    """(the per-symbol plan, where it came from).

    The plan is [{symbol, lots, trades}] for the ENABLED symbols. Per-symbol
    settings win wherever they are found — inside the state file first, then in
    scalper.symbols.json — and the flat trio the bridge writes today is only
    the fallback for every symbol in its list.
    """
    default_lot = _as_float(state.get("lot"), 0.01)
    default_trades = min(_as_int(state.get("trade_count"), 1), TRADE_COUNT_CEILING)

    plans: list[dict] = []
    source = "the flat symbol/lot/trade_count fields"
    raw = None
    for key in ("symbols", "pairs", "symbol_settings", "symbols_detail"):
        if state.get(key):
            raw = state[key]
            source = f"the state file's \"{key}\" block"
            break
    if raw is None:
        file_settings = _symbols_file_settings()
        if file_settings:
            raw = file_settings
            source = SYMBOLS_FILE.name

    if isinstance(raw, dict):
        # {"BTCUSDm": {"lot": 0.01, "trade_count": 4}, ...}
        for symbol, value in raw.items():
            if isinstance(value, dict):
                plan = _entry_plan({**value, "symbol": symbol}, default_lot, default_trades)
            else:
                # {"BTCUSDm": 0.01} — the value is the lot size
                plan = _entry_plan({"symbol": symbol, "lot": value}, default_lot, default_trades)
            if plan:
                plans.append(plan)
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict):
                plan = _entry_plan(item, default_lot, default_trades)
            else:
                plan = _entry_plan({"symbol": str(item)}, default_lot, default_trades)
            if plan:
                plans.append(plan)

    if not plans:
        # FLAT FALLBACK — one lot/trade count for every symbol in the list.
        symbols_raw = state.get("symbol", state.get("symbols"))
        if isinstance(symbols_raw, str):
            symbols = [s.strip() for s in symbols_raw.split(",")]
        elif isinstance(symbols_raw, list):
            symbols = [str(s).strip() for s in symbols_raw]
        else:
            symbols = []
        for symbol in symbols:
            if symbol:
                plans.append({"symbol": symbol, "lots": default_lot,
                              "trades": default_trades, "enabled": True})
        if plans:
            source = f"{source} (no per-symbol settings found)"

    # Dedupe (first wins) and apply the ceiling + the enabled flag.
    seen: set[str] = set()
    resolved: list[dict] = []
    for plan in plans:
        key = plan["symbol"].upper()
        if key in seen:
            continue
        seen.add(key)
        if not plan["enabled"]:
            continue
        trades = min(plan["trades"], TRADE_COUNT_CEILING)
        if trades != plan["trades"]:
            _log(f"SETTINGS {plan['symbol']}: trade count {plan['trades']} capped at "
                 f"{TRADE_COUNT_CEILING} (the safety ceiling, not a strategy value)")
        resolved.append({"symbol": plan["symbol"], "lots": plan["lots"], "trades": trades})
    return resolved, source


# ── MT5 connection (broker-agnostic) ─────────────────────────────────────────
#
# EVERY initialize/login/shutdown runs under ONE lock so the daemon can never
# switch accounts while a request is in flight. A slow Wine terminal gets 90 s
# to connect/login. An mt5linux/rpyc link error (-10005, stream closed, peer
# closed) reconnects and retries once after 5 s.
MT5_TIMEOUTS = {"initialize": 30, "login": 45, "default": 20}
MT5_QUEUE_WAIT_S = 120
MT5_HEAL_WAIT_S = 150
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
_SESSION = {"creds": None}
_XDOTOOL = {"ok": False, "last_try": 0.0}
_XDOTOOL_LOCK = threading.Lock()
_XDOTOOL_RETRY_S = 600
_XDOTOOL_INSTALL_TIMEOUT_S = 300
MT5_DIALOG_TITLES = ("Login", "Open an Account", "Error", "Live Update")


class Mt5Timeout(Exception):
    """An MT5 call did not return inside its hard time limit."""


def _error_parts(error):
    if isinstance(error, (tuple, list)) and len(error) == 2:
        return error[0], str(error[1])
    return None, str(error)


def _describe_mt5_error(error) -> str:
    code, message = _error_parts(error)
    return f"{message} (code {code})" if code is not None else message


def _call_timeout(name: str, timeout=None) -> float:
    if timeout is not None:
        return float(timeout)
    if name == "initialize":
        return float(MT5_TIMEOUTS["initialize"])
    if name == "login":
        return float(MT5_TIMEOUTS["login"])
    return float(MT5_TIMEOUTS["default"])


def _call_raw(name: str, *args, timeout=None, **kwargs):
    limit = _call_timeout(name, timeout)
    if name in ("initialize", "login") and "timeout" not in kwargs:
        kwargs["timeout"] = int(limit * 1000)
    api = mt5
    fn = getattr(api, name)
    outcome: dict = {}

    def worker():
        try:
            outcome["value"] = fn(*args, **kwargs)
        except BaseException as exc:  # noqa: BLE001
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
    try:
        _log(step)
    except Exception:
        pass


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


def _dismiss_mt5_popup() -> None:
    """Dismiss blocking Wine MT5 dialogs (Login, Open an Account, Error, Live Update)."""
    if not _MT5_IS_LINUX:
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


def _reset_mt5_link() -> None:
    global mt5
    try:
        _call_raw("shutdown", timeout=5)
    except Exception:
        pass
    if _MT5_IS_LINUX:
        import rpyc

        rpyc.core.protocol.DEFAULT_CONFIG["sync_request_timeout"] = 300
        from mt5linux import MetaTrader5 as _MT5Linux

        try:
            mt5 = _MT5Linux(host=MT5LINUX_HOST, port=MT5LINUX_PORT)
        except Exception as exc:
            _heal_log(f"recreate mt5linux connection failed: {type(exc).__name__}: {exc}")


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
    """docker restart MT5, wait for ready; dismiss popups while waiting.

    A failed docker restart blocks another attempt for 10 minutes so the
    daemon cannot loop on `docker restart` and freeze every client.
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


def _mt5_call_healed(name: str, *args, creds=None, timeout=None, **kwargs):
    if _mt5_restart_recovering():
        raise Mt5Timeout(_mt5_recovering_error())
    try:
        return _call_raw(name, *args, timeout=timeout, **kwargs)
    except Exception as exc:
        if not _is_freeze_error(exc):
            raise
        session_creds = creds or _SESSION.get("creds")
        _heal_log(f"freeze detected in {name}: {type(exc).__name__}: {exc}")
        with _HEAL_LOCK:
            _HEAL_ACTIVE.set()
            try:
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
                            if session_creds and session_creds.get("login") is not None:
                                if not _raw_login(session_creds):
                                    recover_error = _last_error_safe()
                            elif session_creds:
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
                if not _restart_mt5_and_wait():
                    if _mt5_restart_recovering():
                        raise Mt5Timeout(_mt5_recovering_error())
                    raise Mt5Timeout("MT5 did not recover after container restart")
                _heal_log("dismiss popups after restart")
                _dismiss_mt5_popup()
                login_creds = _login_creds_from(session_creds, name, kwargs)
                if name not in ("initialize", "login") and login_creds and login_creds.get("login") is not None:
                    _heal_log("retry login once after restart")
                    if not _raw_login(login_creds):
                        err = _last_error_safe()
                        _heal_log(f"login after restart failed: {_describe_mt5_error(err)}")
                        raise Mt5Timeout(f"Login failed after MT5 restart: {_describe_mt5_error(err)}")
                    _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
                _heal_log(f"retrying {name} once after restart")
                value = _call_raw(name, *args, timeout=timeout, **kwargs)
                if name == "login" and value:
                    _call_raw("account_info", timeout=MT5_TIMEOUTS["default"])
                _heal_log(f"recovered after restart (call={name})")
                return value
            finally:
                _HEAL_ACTIVE.clear()


def _release_lock() -> None:
    depth = getattr(_LOCK_DEPTH, "depth", 0)
    if depth <= 0:
        return
    _LOCK_DEPTH.depth = depth - 1
    try:
        _MT5_LOCK.release()
    except RuntimeError:
        pass


def _acquire_lock() -> None:
    depth = getattr(_LOCK_DEPTH, "depth", 0)
    if depth > 0:
        _MT5_LOCK.acquire()
    elif not _MT5_LOCK.acquire(timeout=MT5_QUEUE_WAIT_S):
        _heal_log("daemon waited more than 120s for MT5 queue — retrying")
        raise RuntimeError("Bridge is switching accounts — retrying")
    _LOCK_DEPTH.depth = depth + 1


def _build_creds() -> dict:
    login = os.getenv("MT5_LOGIN")
    password = os.getenv("MT5_PASSWORD")
    server = os.getenv("MT5_SERVER")
    if login is not None and password is not None and server is not None:
        creds = {"login": int(login), "password": password, "server": server, "account": None}
        _SESSION["creds"] = creds
        return creds
    _acquire_lock()
    try:
        if not _mt5_call_healed("initialize", timeout=MT5_TIMEOUTS["initialize"]):
            error = _last_error_safe()
            _log(f"DAEMON STARTED v{DAEMON_VERSION}: MT5 initialize failed: {_describe_mt5_error(error)}")
            return {"login": None, "password": None, "server": None, "account": None}
        account = _mt5_call_healed("account_info", timeout=MT5_TIMEOUTS["default"])
        if account is None:
            _log(f"DAEMON STARTED v{DAEMON_VERSION}: MT5 account info is None after initialize")
        creds = {"login": None, "password": None, "server": None, "account": account}
        _SESSION["creds"] = creds
        return creds
    finally:
        _release_lock()


def _connect(creds):
    """Serialise MT5 access, heal on freeze, and log into this request's account."""
    if _mt5_restart_recovering():
        return None, _mt5_recovering_error()
    _acquire_lock()
    _SESSION["creds"] = creds
    login = creds.get("login")
    try:
        if not _mt5_call_healed("initialize", timeout=MT5_TIMEOUTS["initialize"], creds=creds):
            last_error = _last_error_safe()
            _shutdown_raw()
            _release_lock()
            return None, last_error
        if login is None:
            account = _mt5_call_healed("account_info", timeout=MT5_TIMEOUTS["default"], creds=creds)
            if account is None:
                last_error = _last_error_safe()
                _shutdown_raw()
                _release_lock()
                return None, last_error or "account_info() returned None after re-initialize"
            return account, None
        if not _mt5_call_healed(
            "login",
            login=login,
            password=creds.get("password"),
            server=creds.get("server"),
            timeout=MT5_TIMEOUTS["login"],
            creds=creds,
        ):
            last_error = _last_error_safe()
            _log(f"MT5 login failed: {_describe_mt5_error(last_error)}")
            threading.Thread(target=_dismiss_mt5_popup, name="dismiss-login-popup", daemon=True).start()
            _shutdown_raw()
            _release_lock()
            return None, last_error
        account = _mt5_call_healed("account_info", timeout=MT5_TIMEOUTS["default"], creds=creds)
        if account is None:
            last_error = _last_error_safe()
            _shutdown_raw()
            _release_lock()
            return None, last_error or "account_info() returned None after login"
        return account, None
    except Exception as exc:
        last_error = _last_error_safe()
        code, message = _error_parts(last_error)
        if code is None or not message or message == "Success":
            last_error = (None, str(exc))
        _shutdown_raw()
        _release_lock()
        return None, last_error


def _shutdown_raw() -> None:
    try:
        _call_raw("shutdown", timeout=5)
    except Exception:
        pass


def _disconnect() -> None:
    """Shut the terminal connection down and release the one MT5 lock."""
    try:
        _shutdown_raw()
    finally:
        _release_lock()


# ── candles + direction ──────────────────────────────────────────────────────

def _timeframe(state: dict) -> tuple[str, int, int]:
    """(name, MT5 constant, seconds) for the state file's configured timeframe.

    Unset or unknown → 15m, so an older state file keeps working unchanged.
    """
    requested = str(state.get("timeframe") or "").strip().lower()
    mt5_tf, seconds = TIMEFRAMES.get(requested, (mt5.TIMEFRAME_M15, 15 * 60))
    name = requested if requested in TIMEFRAMES else DEFAULT_TIMEFRAME
    if name.startswith("m") and name != "m1" and name != "m5":
        name = name[1:] + "m"          # "m15" → "15m" for the log lines
    return name, mt5_tf, seconds


def _completed_candles(creds, symbol: str, timeframe_name: str, mt5_tf, tf_seconds: int) -> list[dict] | None:
    """COMPLETED bars on the active timeframe, OLDEST → NEWEST.

    The broker's ordering is ASSERTED rather than assumed (the same lesson the
    app's candle helper learned): the rows are sorted by time, then the newest
    entry — the still-forming bar — is dropped. Returns None — a hard block —
    when the data is missing or the feed is behind.

    The series is deliberately longer than the 8-bar direction lens: the trend
    guard needs EMA20/EMA50, which an 8-bar window cannot produce.
    """
    account, error = _connect(creds)
    if account is None:
        _log(f"BLOCK {symbol}: candle fetch failed — {error}")
        return None
    try:
        if not _mt5_call_healed("symbol_select", symbol, True, timeout=MT5_TIMEOUTS["default"]):
            _log(f"BLOCK {symbol}: symbol not selectable in Market Watch")
            return None
        rates = _mt5_call_healed("copy_rates_from_pos", symbol, mt5_tf, 0, max(TREND_BARS, LAST_BARS) + 1, timeout=MT5_TIMEOUTS["default"])
        if rates is None or len(rates) < 3:
            _log(f"BLOCK {symbol}: no {timeframe_name} candles returned")
            return None
        ascending = sorted(
            (
                {"time": int(row[0]), "open": float(row[1]), "high": float(row[2]),
                 "low": float(row[3]), "close": float(row[4]), "volume": int(row[5])}
                for row in rates
            ),
            key=lambda bar: bar["time"],
        )
        bars = ascending[:-1]            # drop the forming bar (newest)
        if len(bars) < LAST_BARS:
            _log(f"BLOCK {symbol}: only {len(bars)} completed {timeframe_name} candles "
                 f"(need {LAST_BARS})")
            return None
        max_lag = tf_seconds + CANDLE_LAG_SLACK_SECONDS
        lag = time.time() - (bars[-1]["time"] + tf_seconds)
        if lag > max_lag:
            _log(f"BLOCK {symbol}: the newest completed {timeframe_name} candle closed {lag:.0f}s "
                 f"ago (> {max_lag}s) — the feed is behind")
            return None
        return bars
    finally:
        _disconnect()


def _ema(closes: list[float], period: int) -> float | None:
    """EMA of a close series, or None when the series is shorter than the period."""
    if len(closes) < period:
        return None
    k = 2 / (period + 1)
    value = closes[0]
    for close in closes[1:]:
        value = close * k + value * (1 - k)
    return value


def _trend_read(bars: list[dict], price: float) -> dict:
    """EMA 20/50/200 read on the completed series — THE structural trend.

    The net move of five closes says what happened in the last few hours; the
    EMA stack says what the market IS. Selling a rally because the last five
    closes ticked down is exactly the failure this read exists to stop:

      UPTREND   — price above EMA50 AND EMA20 above EMA50 (or EMA50 above
                  EMA200 when the long series is available);
      DOWNTREND — price below EMA50 AND EMA20 below EMA50 (or EMA50 below
                  EMA200).

    `trend` is None when the series is too short to measure EMA50 or when
    price straddles it — an unconfirmed market never vetoes a side.
    """
    closes = [bar["close"] for bar in bars]
    ema20 = _ema(closes, EMA_FAST)
    ema50 = _ema(closes, EMA_SLOW)
    ema200 = _ema(closes, EMA_MACRO)
    read = {"trend": None, "bias": None, "ema20": ema20, "ema50": ema50,
            "ema200": ema200, "exhaustion": False, "note": ""}
    if ema50 is None:
        read["note"] = (f"EMA50 not measurable — {len(closes)} completed closes, "
                        f"needs {EMA_SLOW}")
        return read

    stack_up = ema20 is not None and ema20 > ema50
    stack_down = ema20 is not None and ema20 < ema50
    macro_up = ema200 is not None and ema50 > ema200
    macro_down = ema200 is not None and ema50 < ema200
    uptrend = price > ema50 and (stack_up or macro_up)
    downtrend = price < ema50 and (stack_down or macro_down)
    trend = "UP" if uptrend and not downtrend else "DOWN" if downtrend and not uptrend else None
    read["trend"] = trend
    read["bias"] = "BUY" if trend == "UP" else "SELL" if trend == "DOWN" else None

    parts = [f"price {price:.5f} {'above' if price > ema50 else 'below'} EMA50 {ema50:.5f}"]
    if ema20 is not None:
        parts.append(f"EMA20 {ema20:.5f} {'above' if ema20 > ema50 else 'below'} EMA50")
    if ema200 is not None:
        parts.append(f"EMA50 {'above' if ema50 > ema200 else 'below'} EMA200 {ema200:.5f}")
    if trend is None:
        parts.append("trend unconfirmed")
    else:
        parts.append(f"confirmed {trend}TREND — {'BUY' if trend == 'UP' else 'SELL'} only")
    read["note"] = ", ".join(parts)
    return read


# ── THE SHARED DECISION ENGINE (mirror of src/lib/decision-engine.ts) ───────
# Strict rules. BUY only when ALL are true:
#   higher timeframe EMA50 > EMA200 and price above EMA50; entry timeframe makes
#   higher highs and higher lows; RSI 45–72; last closed candle bullish; price
#   not within 0.5 ATR of swing resistance; price within 1.5 ATR of EMA20.
# SELL is the exact mirror (EMA50 < EMA200, price below EMA50, lower highs and
# lower lows, RSI 28–55, last candle bearish, not within 0.5 ATR of support,
# within 1.5 ATR of EMA20). Anything else is NO TRADE with the reasons.
# SL sits beyond the last swing low/high plus 0.25 ATR. TP1 is at least 1.5x SL.

def _ema_series(values: list[float], period: int) -> list[float | None]:
    out: list[float | None] = [None] * len(values)
    if len(values) < period:
        return out
    seed = sum(values[:period]) / period
    out[period - 1] = seed
    prev = seed
    k = 2.0 / (period + 1)
    for i in range(period, len(values)):
        prev = values[i] * k + prev * (1 - k)
        out[i] = prev
    return out


def _last_ema(values: list[float], period: int) -> float | None:
    series = _ema_series(values, period)
    return series[-1] if series else None


def _rsi14(closes: list[float], period: int = 14) -> float | None:
    if len(closes) < period + 1:
        return None
    gain = 0.0
    loss = 0.0
    for i in range(1, period + 1):
        change = closes[i] - closes[i - 1]
        if change >= 0:
            gain += change
        else:
            loss -= change
    avg_gain = gain / period
    avg_loss = loss / period
    for i in range(period + 1, len(closes)):
        change = closes[i] - closes[i - 1]
        avg_gain = (avg_gain * (period - 1) + max(change, 0.0)) / period
        avg_loss = (avg_loss * (period - 1) + max(-change, 0.0)) / period
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100.0 - 100.0 / (1.0 + rs)


def _atr14(bars: list[dict], period: int = 14) -> float | None:
    if len(bars) < period + 1:
        return None
    ranges: list[float] = []
    for i in range(1, len(bars)):
        cur = bars[i]
        prev = bars[i - 1]
        ranges.append(max(cur["high"] - cur["low"],
                          abs(cur["high"] - prev["close"]),
                          abs(cur["low"] - prev["close"])))
    if len(ranges) < period:
        return None
    value = sum(ranges[:period]) / period
    for r in ranges[period:]:
        value = (value * (period - 1) + r) / period
    return value


def _swings(bars: list[dict], wing: int = 2) -> list[dict]:
    out: list[dict] = []
    for i in range(wing, len(bars) - wing):
        bar = bars[i]
        is_high = True
        is_low = True
        for j in range(i - wing, i + wing + 1):
            if j == i:
                continue
            other = bars[j]
            if other["high"] >= bar["high"]:
                is_high = False
            if other["low"] <= bar["low"]:
                is_low = False
        if is_high:
            out.append({"index": i, "price": bar["high"], "kind": "high"})
        if is_low:
            out.append({"index": i, "price": bar["low"], "kind": "low"})
    return out


def _structure(bars: list[dict]) -> tuple[str, str]:
    window = bars[-20:]
    half = len(window) // 2
    if half < 2:
        return "neutral", "Not enough completed candles to read market structure."
    first = window[:half]
    second = window[-half:]
    hh = max(b["high"] for b in second) > max(b["high"] for b in first)
    hl = min(b["low"] for b in second) > min(b["low"] for b in first)
    lh = max(b["high"] for b in second) < max(b["high"] for b in first)
    ll = min(b["low"] for b in second) < min(b["low"] for b in first)
    if hh and hl:
        return "bullish", f"The last {len(window)} bars make higher highs and higher lows."
    if lh and ll:
        return "bearish", f"The last {len(window)} bars make lower highs and lower lows."
    return "neutral", f"The last {len(window)} bars make no clean higher-high/higher-low or lower-high/lower-low sequence."


def _higher_trend(bars: list[dict], label: str) -> tuple[str | None, str]:
    name = f"Higher timeframe {label}" if label else "Higher timeframe"
    if not bars:
        return None, f"{name} candles are unavailable."
    closes = [b["close"] for b in bars]
    close = closes[-1]
    ema50 = _last_ema(closes, 50)
    ema200 = _last_ema(closes, 200)
    if ema50 is None or ema200 is None:
        return None, f"{name} does not have enough completed candles for EMA 50/200 ({len(bars)})."
    if ema50 > ema200 and close > ema50:
        return "BUY", f"{name} is bullish: EMA 50 > EMA 200 and price is above EMA 50."
    if ema50 < ema200 and close < ema50:
        return "SELL", f"{name} is bearish: EMA 50 < EMA 200 and price is below EMA 50."
    return None, f"{name} is not trending: EMA 50/200 and price do not agree."


ENGINE_MODERATE_MIN_PASSED = 4


def _strength_label(strength: str) -> str:
    return "Strong" if strength == "STRONG" else "Moderate" if strength == "MODERATE" else "Weak"


def _short_wait_reason(side: str, failed_names: list[str], rsi: float | None, base_ok: bool) -> str:
    if not base_ok:
        return "Blocked: broker data is incomplete"
    if not failed_names:
        return "Blocked: weighted score conflict"
    name = failed_names[0]
    if "Higher timeframe" in name:
        reason = "higher timeframe trend"
    elif "higher highs" in name or "lower highs" in name:
        reason = "market structure"
    elif "RSI" in name:
        if rsi is None:
            reason = "RSI unavailable"
        elif side == "BUY":
            reason = "RSI too high" if rsi > ENGINE_RSI_BUY[1] else "RSI too low"
        else:
            reason = "RSI too high" if rsi > ENGINE_RSI_SELL[1] else "RSI too low"
    elif "Last closed candle" in name:
        reason = "last closed candle not confirmed"
    elif "resistance" in name:
        reason = "near resistance"
    elif "support" in name:
        reason = "near support"
    elif "chasing" in name or "EMA20" in name:
        reason = "price too far from EMA20"
    else:
        reason = name.lower()
    return f"Blocked: {reason}"


_HIGHER_TF_NAME = {"1m": "5m", "5m": "15m", "15m": "30m", "30m": "1h",
                   "1h": "4h", "4h": "1d", "1d": "1d"}
_TF_KEY = {"1m": "m1", "5m": "m5", "15m": "m15", "30m": "m30",
           "1h": "1h", "4h": "4h", "1d": "1d"}


def _mt5_timeframe(name: str):
    key = _TF_KEY.get(name, "m15")
    return TIMEFRAMES.get(key, TIMEFRAMES.get("m15", (mt5.TIMEFRAME_M15, 15 * 60)))


def _decide_trade(bars: list[dict], htf_bars: list[dict], htf_label: str,
                  bid: float, ask: float, force_levels: bool = True) -> dict:
    """The shared rules — returns {side, entry, sl, tp1, tp2, reasons, ...}.

    Every displayed BUY/SELL side gets swing-based SL/TP when the broker data
    allows it, so every signal can execute."""
    price = (bid + ask) / 2.0 if bid > 0 and ask > 0 else (bars[-1]["close"] if bars else 0.0)
    closes = [b["close"] for b in bars]
    ema20 = _last_ema(closes, 20)
    ema50 = _last_ema(closes, 50)
    ema200 = _last_ema(closes, 200)
    rsi = _rsi14(closes, 14)
    atr = _atr14(bars, 14)
    structure, structure_detail = _structure(bars)
    htf_side, htf_detail = _higher_trend(htf_bars, htf_label)
    last = bars[-1] if bars else None
    last_bull = bool(last and last["close"] > last["open"])
    last_bear = bool(last and last["close"] < last["open"])
    swings = _swings(bars)[-80:]
    highs_above = [s["price"] for s in swings if s["kind"] == "high" and s["price"] > price]
    lows_below = [s["price"] for s in swings if s["kind"] == "low" and s["price"] < price]
    resistance = min(highs_above) if highs_above else None
    support = max(lows_below) if lows_below else None
    swing_low = next((s["price"] for s in reversed(swings) if s["kind"] == "low"), None)
    swing_high = next((s["price"] for s in reversed(swings) if s["kind"] == "high"), None)

    fails: list[str] = []
    if len(bars) < 60:
        fails.append(f"only {len(bars)} completed candles — at least 60 needed.")
    if rsi is None:
        fails.append("RSI(14) is unavailable.")
    if atr is None or atr <= 0:
        fails.append("ATR(14) is unavailable or zero.")
    if price <= 0:
        fails.append("the live price is missing or invalid.")

    base_ok = not fails
    atr_ok = atr is not None and atr > 0
    ext = abs(price - ema20) / atr if (atr_ok and ema20 is not None) else None
    not_chasing = ext is not None and ext <= ENGINE_MAX_EMA20_ATR
    not_near_res = atr_ok and (resistance is None or (resistance - price) > ENGINE_MIN_RESISTANCE_ATR * atr)
    not_near_sup = atr_ok and (support is None or (price - support) > ENGINE_MIN_RESISTANCE_ATR * atr)
    buy_checks = [
        ("Higher timeframe bullish", htf_side == "BUY", htf_detail),
        ("Higher highs and higher lows", structure == "bullish", structure_detail),
        ("RSI between 45 and 72", rsi is not None and ENGINE_RSI_BUY[0] <= rsi <= ENGINE_RSI_BUY[1], f"RSI(14) is {rsi:.1f}." if rsi is not None else "RSI(14) is unavailable."),
        ("Last closed candle bullish", last_bull, "The last closed candle is not bullish."),
        ("Not within 0.5 ATR of resistance", not_near_res, "Price is within 0.5 ATR of resistance." if not not_near_res else "Resistance is far enough."),
        ("Not chasing (within 1.5 ATR of EMA20)", not_chasing, f"Price is {ext:.2f} ATR from EMA20." if ext is not None else "EMA20/ATR unavailable."),
    ]
    sell_checks = [
        ("Higher timeframe bearish", htf_side == "SELL", htf_detail),
        ("Lower highs and lower lows", structure == "bearish", structure_detail),
        ("RSI between 28 and 55", rsi is not None and ENGINE_RSI_SELL[0] <= rsi <= ENGINE_RSI_SELL[1], f"RSI(14) is {rsi:.1f}." if rsi is not None else "RSI(14) is unavailable."),
        ("Last closed candle bearish", last_bear, "The last closed candle is not bearish."),
        ("Not within 0.5 ATR of support", not_near_sup, "Price is within 0.5 ATR of support." if not not_near_sup else "Support is far enough."),
        ("Not chasing (within 1.5 ATR of EMA20)", not_chasing, f"Price is {ext:.2f} ATR from EMA20." if ext is not None else "EMA20/ATR unavailable."),
    ]

    side = None
    if base_ok:
        buy_ok = all(ok for _, ok, _ in buy_checks)
        sell_ok = all(ok for _, ok, _ in sell_checks)
        if buy_ok and not sell_ok:
            side = "BUY"
        elif sell_ok and not buy_ok:
            side = "SELL"

    buy_passed = sum(1 for _, ok, _ in buy_checks if ok)
    sell_passed = sum(1 for _, ok, _ in sell_checks if ok)
    if buy_passed > sell_passed:
        signal_side = "BUY"
    elif sell_passed > buy_passed:
        signal_side = "SELL"
    elif htf_side == "SELL":
        signal_side = "SELL"
    elif htf_side == "BUY":
        signal_side = "BUY"
    elif last_bear and not last_bull:
        signal_side = "SELL"
    else:
        signal_side = "BUY"

    selected = buy_checks if signal_side == "BUY" else sell_checks
    rules_total = len(selected)
    rules_passed = sum(1 for _, ok, _ in selected if ok)
    confidence_percent = round((rules_passed / rules_total) * 100) if rules_total else 0
    strong = base_ok and side == signal_side and rules_passed == rules_total
    strength = "STRONG" if strong else "MODERATE" if rules_passed >= ENGINE_MODERATE_MIN_PASSED else "WEAK"
    failed_names = [name for name, ok, _ in selected if not ok]
    short_reason = None if strong else _short_wait_reason(signal_side, failed_names, rsi, base_ok)

    if side is None:
        if not fails:
            for name, ok, detail in selected:
                if not ok:
                    fails.append(f"{name}: {detail}")
            if not fails:
                fails.append("Blocked: weighted score conflict")

    result = {
        "side": side, "price": price, "atr": atr, "rsi": rsi,
        "signal_side": signal_side, "strength": strength,
        "confidence_percent": confidence_percent,
        "rules_passed": rules_passed, "rules_total": rules_total,
        "short_reason": short_reason, "executable": False,
        "entry": None, "sl": None, "tp1": None, "tp2": None,
        "reasons": fails,
    }
    if side is None and not (base_ok and atr_ok):
        if result["short_reason"] is None:
            result["short_reason"] = "Blocked: broker data is incomplete"
        return result

    level_side = side if side is not None else signal_side
    sign = 1.0 if level_side == "BUY" else -1.0
    entry = ask if level_side == "BUY" else bid
    buffer = ENGINE_SL_BUFFER_ATR * atr
    last_ten = bars[-10:]
    if level_side == "BUY":
        stop_base = swing_low if swing_low is not None else min(b["low"] for b in last_ten)
        sl = stop_base - buffer
        if not (sl < entry):
            sl = entry - max(atr * 1.5, 10 ** -3)
    else:
        stop_base = swing_high if swing_high is not None else max(b["high"] for b in last_ten)
        sl = stop_base + buffer
        if not (sl > entry):
            sl = entry + max(atr * 1.5, 10 ** -3)
    risk = abs(entry - sl)
    if risk <= 0:
        result["side"] = None
        result["executable"] = False
        result["strength"] = "MODERATE" if strength == "STRONG" else strength
        result["short_reason"] = "Blocked: invalid SL distance"
        result["reasons"] = ["SL distance is zero — signal blocked."]
        return result
    result["entry"] = entry
    result["sl"] = sl
    result["tp1"] = entry + sign * risk * MIN_TP1_R
    result["tp2"] = entry + sign * risk * 2.5
    result["level_side"] = level_side
    result["executable"] = True
    result["short_reason"] = None
    if side is None:
        result["reasons"] = [
            f"{level_side} {_strength_label(strength)} — "
            f"swing SL {sl:.5f}, TP1 {result['tp1']:.5f} (1.5R) from broker candles."
        ]
    else:
        result["reasons"] = [
            f"{level_side} confirmed: higher timeframe {htf_label} {level_side}, structure {structure}, "
            f"RSI {rsi:.1f}, last candle {'bullish' if level_side == 'BUY' else 'bearish'}, "
            f"not within 0.5 ATR of {'resistance' if level_side == 'BUY' else 'support'}, "
            f"{abs(price - ema20) / atr:.2f} ATR from EMA20."
        ]
    return result


def _direction(bars: list[dict], price: float, context: list[dict] | None = None) -> tuple[str | None, str]:
    """Backwards-compatible wrapper around the shared engine (no default side)."""
    if len(bars) < 2:
        return None, "not enough completed candles"
    decision = _decide_trade(context or bars, [], "", price, price)
    if decision["side"] is None:
        return None, " ".join(decision["reasons"])
    return decision["side"], " ".join(decision["reasons"])

def _sl_for(creds, symbol: str, bars: list[dict], side: str) -> float | None:
    """The stop for the whole batch, or None when the level is not executable.

    Same rule as the app's auto-trader: just past the extreme of the completed
    window, padded by STOP_PAD_RATIO of the window height, and never inside the
    broker's minimum stop distance.
    """
    high = max(bar["high"] for bar in bars)
    low = min(bar["low"] for bar in bars)
    height = high - low
    if not (height > 0):
        _log(f"BLOCK {symbol}: the completed window forms no usable stop range")
        return None
    pad = height * STOP_PAD_RATIO
    account, error = _connect(creds)
    if account is None:
        _log(f"BLOCK {symbol}: no price for the stop level — {error}")
        return None
    try:
        info = _mt5_call_healed("symbol_info", symbol, timeout=MT5_TIMEOUTS["default"])
        tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"])
        if info is None or tick is None or tick.bid <= 0 or tick.ask <= 0:
            _log(f"BLOCK {symbol}: live price missing — the stop cannot be placed")
            return None
        point = float(info.point or 0)
        min_distance = float(getattr(info, "trade_stops_level", 0) or 0) * point * 1.2
        price = tick.ask if side == "BUY" else tick.bid
        raw = low - pad if side == "BUY" else high + pad
        distance = abs(price - raw)
        if distance < min_distance:
            raw = price - min_distance if side == "BUY" else price + min_distance
        sl = raw
        if sl <= 0:
            _log(f"BLOCK {symbol}: computed stop {sl} is not a usable price")
            return None
        return sl
    finally:
        _disconnect()


# ── live positions (the source of truth) ─────────────────────────────────────

def _live_magic_positions(creds) -> list[dict]:
    """Every open MT5 position this daemon owns (filtered by MAGIC).

    LIVE positions are the source of truth for what is open; the state file is
    metadata only.
    """
    account, error = _connect(creds)
    if account is None:
        _log(f"position list failed: {error}")
        return []
    try:
        positions = _mt5_call_healed("positions_get", timeout=MT5_TIMEOUTS["default"])
        if positions is None:
            return []
        live = []
        for pos in positions:
            if int(getattr(pos, "magic", 0)) != MAGIC:
                continue
            live.append({
                "ticket": int(pos.ticket),
                "symbol": pos.symbol,
                "type": "BUY" if pos.type == mt5.POSITION_TYPE_BUY else "SELL",
                "volume": float(pos.volume),
                "price_open": float(pos.price_open),
                "price_current": float(pos.price_current),
                "sl": float(pos.sl), "tp": float(pos.tp),
                "profit": float(pos.profit), "open": True,
            })
        return live
    finally:
        _disconnect()


def _group_by_symbol(positions: list[dict]) -> dict[str, list[dict]]:
    grouped: dict[str, list[dict]] = {}
    for pos in positions:
        grouped.setdefault(pos["symbol"], []).append(pos)
    return grouped


# ── orders ───────────────────────────────────────────────────────────────────

def _open_position(creds, symbol: str, side: str, lot: float, sl: float,
                   tp: float, analysed_side: str | None = None):
    """Send ONE market order with a REAL stop loss and take profit.

    DIRECTION SAFETY: the order side must equal the analysed side. Both values
    are logged and a mismatch blocks the order before it is sent."""
    if analysed_side is not None:
        _log(f"[DIRECTION SAFETY] {symbol}: analysed={analysed_side} order={side}")
        if side != analysed_side:
            _log(f"[DIRECTION SAFETY] BLOCKED {symbol}: analysed {analysed_side} != order {side}")
            return None
    if not sl or not tp or sl <= 0 or tp <= 0:
        _log(f"open {side} {symbol} {lot}: BLOCKED — every order needs a real SL and TP (sl={sl}, tp={tp})")
        return None
    if side == "BUY" and not (sl < tp):
        _log(f"open {side} {symbol} {lot}: BLOCKED — BUY SL {sl} must be below TP {tp}")
        return None
    if side == "SELL" and not (tp < sl):
        _log(f"open {side} {symbol} {lot}: BLOCKED — SELL TP {tp} must be below SL {sl}")
        return None
    account, error = _connect(creds)
    if account is None:
        _log(f"open {side} {symbol} {lot}: MT5 init failed: {error}")
        return None
    try:
        info = _mt5_call_healed("symbol_info", symbol, timeout=MT5_TIMEOUTS["default"])
        if info is None or not _mt5_call_healed("symbol_select", symbol, True, timeout=MT5_TIMEOUTS["default"]):
            _log(f"open {side} {symbol} {lot}: symbol not available")
            return None
        tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"])
        if tick is None or tick.bid <= 0 or tick.ask <= 0:
            _log(f"open {side} {symbol} {lot}: no live price")
            return None
        price = tick.ask if side == "BUY" else tick.bid
        order_type = mt5.ORDER_TYPE_BUY if side == "BUY" else mt5.ORDER_TYPE_SELL
        # The comment carries the bot's own name (state written by
        # /scalper/start), never a hard-coded tag.
        comment = _trade_comment(_read_state(), side)
        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "symbol": symbol,
            "volume": lot,
            "type": order_type,
            "price": price,
            "sl": sl,
            "tp": tp,
            "deviation": 20,
            "magic": MAGIC,
            "comment": comment,
            "type_time": mt5.ORDER_TIME_GTC,
        }
        # Filling modes differ per broker: FOK → IOC → RETURN, and 10030
        # ("unsupported filling mode") is retried with the next one.
        result = None
        for filling in (mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_RETURN):
            request["type_filling"] = filling
            result = _mt5_call_healed("order_send", **request, timeout=MT5_TIMEOUTS["default"])
            if result is None:
                _log(f"open {side} {symbol} {lot}: order_send returned None "
                     f"({_describe_mt5_error(_last_error_safe())})")
                return None
            if result.retcode == 10030:
                continue
            break
        if result is None:
            return None
        filled = result.retcode in (10008, 10009, 10010)
        if not filled:
            _log(f"open {side} {symbol} {lot}: MT5 refused (retcode {result.retcode})")
        return {
            "retcode": result.retcode,
            "order": int(getattr(result, "order", 0) or 0),
            "deal": int(getattr(result, "deal", 0) or 0),
            "price": float(result.price),
            "filled": filled,
        }
    finally:
        _disconnect()


def _realized_profit(ticket: int, fallback: float) -> float:
    """The position's REALIZED result from MT5 history after the close.

    The floating profit read just before the close is an approximation that
    ignores the closing spread, swap and commission. The out-deal in history is
    the broker's own number, so it is used whenever MT5 returns it; the
    floating reading is only the fallback when history is not available yet.
    """
    try:
        deals = _mt5_call_healed("history_deals_get", position=ticket, timeout=MT5_TIMEOUTS["default"])
    except Exception:
        deals = None
    if not deals:
        return fallback
    out = [deal for deal in deals if int(getattr(deal, "entry", 0)) == 1]  # DEAL_ENTRY_OUT
    if not out:
        return fallback
    return sum(float(getattr(deal, "profit", 0.0)) + float(getattr(deal, "swap", 0.0))
               + float(getattr(deal, "commission", 0.0)) for deal in out)


# ── hard blocks ──────────────────────────────────────────────────────────────
#
# NOTE (v3.1): the old single-ticket `_close_ticket` is DELETED, not wrapped.
# There is exactly one close implementation in this file —
# `_close_ticket_confirmed`, driven by `_sweep_close_symbol`. Two close paths
# is how a leg could be "closed" by one and still be open to the other.

# ── STRADDLE BREAKOUT — pending orders, no prediction ────────────────────────

def _pending_orders(creds, symbol: str) -> list[dict] | None:
    """Every PENDING order this daemon owns on the symbol, or None when the
    book cannot be read (callers never guess)."""
    account, error = _connect(creds)
    if account is None:
        _log(f"pending list failed: {error}")
        return None
    try:
        orders = _mt5_call_healed("orders_get", symbol=symbol, timeout=MT5_TIMEOUTS["default"])
        if orders is None:
            return []
        out = []
        for order in orders:
            if int(getattr(order, "magic", 0)) != MAGIC:
                continue
            kind = "BUY_STOP" if order.type == mt5.ORDER_TYPE_BUY_STOP else (
                "SELL_STOP" if order.type == mt5.ORDER_TYPE_SELL_STOP else "OTHER")
            if kind == "OTHER":
                continue
            out.append({
                "ticket": int(order.ticket),
                "symbol": order.symbol,
                "kind": kind,
                "volume": float(order.volume_current),
                "price": float(order.price_open),
            })
        return out
    finally:
        _disconnect()


def _place_stop(creds, symbol: str, kind: str, lot: float, price: float, comment: str,
                sl: float = 0.0, tp: float = 0.0) -> dict | None:
    """Place ONE resting stop order at `price` with a real SL and TP."""
    if not sl or not tp or sl <= 0 or tp <= 0:
        _log(f"[STRADDLE] {kind} {symbol}: BLOCKED — every order needs a real SL and TP (sl={sl}, tp={tp})")
        return None
    account, error = _connect(creds)
    if account is None:
        _log(f"[STRADDLE] {kind} {symbol}: MT5 init failed: {error}")
        return None
    try:
        if not _mt5_call_healed("symbol_select", symbol, True, timeout=MT5_TIMEOUTS["default"]):
            _log(f"[STRADDLE] {kind} {symbol}: symbol not available")
            return None
        order_type = mt5.ORDER_TYPE_BUY_STOP if kind == "BUY_STOP" else mt5.ORDER_TYPE_SELL_STOP
        request = {
            "action": mt5.TRADE_ACTION_PENDING,
            "symbol": symbol,
            "volume": lot,
            "type": order_type,
            "price": float(price),
            "sl": float(sl),
            "tp": float(tp),
            "deviation": 20,
            "magic": MAGIC,
            "comment": comment,
            "type_time": mt5.ORDER_TIME_GTC,
            # Resting orders are RETURN-only on most brokers; 10030 means the
            # broker disagreed, and the loop retries rather than giving up.
            "type_filling": mt5.ORDER_FILLING_RETURN,
        }
        result = None
        for _ in range(STRADDLE_PENDING_RETRY):
            result = _mt5_call_healed("order_send", **request, timeout=MT5_TIMEOUTS["default"])
            if result is None:
                _log(f"[STRADDLE] {kind} {symbol} @ {price:.5f}: order_send returned None "
                     f"({_describe_mt5_error(_last_error_safe())})")
                return None
            if result.retcode != 10030:
                break
        if result is None:
            return None
        if result.retcode not in (10008, 10009, 10010):
            _log(f"[STRADDLE] {kind} {symbol} @ {price:.5f}: MT5 refused "
                 f"(retcode {result.retcode})")
            return None
        return {"ticket": int(getattr(result, "order", 0) or 0),
                "kind": kind, "price": float(price)}
    finally:
        _disconnect()


def _remove_pending(creds, ticket: int) -> bool:
    """TRADE_ACTION_REMOVE on a resting stop."""
    account, error = _connect(creds)
    if account is None:
        _log(f"[STRADDLE] remove {ticket}: MT5 init failed: {error}")
        return False
    try:
        result = _mt5_call_healed("order_send", action=mt5.TRADE_ACTION_REMOVE, order=int(ticket), timeout=MT5_TIMEOUTS["default"])
        if result is None:
            _log(f"[STRADDLE] remove {ticket}: order_send returned None ({_describe_mt5_error(_last_error_safe())})")
            return False
        return result.retcode in (10008, 10009, 10010)
    finally:
        _disconnect()


def _straddle_offset(info, tick) -> float:
    """THE BRACKET OFFSET — the widest of three real constraints:

        offset = max(spread, stops_level × point, 15 × point)

    The spread keeps both stops outside the current market, the broker's own
    stops level keeps them legal, and 15 points is the floor that makes the
    bracket a breakout and not a coin flip."""
    point = float(getattr(info, "point", 0) or 0) or 0.00001
    spread = max(float(tick.ask) - float(tick.bid), 0.0)
    stops_level = float(getattr(info, "trade_stops_level", 0) or 0) * point
    return max(spread, stops_level, STRADDLE_MIN_OFFSET_POINTS * point)


def _open_straddle(creds, symbol: str, plan: dict, state: dict) -> dict | None:
    """Anchor BOTH stops around the live price and return the bracket record.

    BUY STOP  at Ask + offset
    SELL STOP at Bid − offset

    Same volume, same magic, the robot's own name as the comment. One leg
    filling cancels the other, so a cycle can never be long and short at once.
    """
    account, error = _connect(creds)
    if account is None:
        _log(f"[STRADDLE] {symbol}: MT5 init failed: {error}")
        return None
    try:
        info = _mt5_call_healed("symbol_info", symbol, timeout=MT5_TIMEOUTS["default"])
        tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"])
    finally:
        _disconnect()
    if info is None or tick is None or tick.bid <= 0 or tick.ask <= 0:
        _log(f"[STRADDLE] {symbol}: no live Bid/Ask — no bracket placed")
        return None

    digits = int(getattr(info, "digits", 2) or 2)
    offset = _straddle_offset(info, tick)
    buy_price = round(float(tick.ask) + offset, digits)
    sell_price = round(float(tick.bid) - offset, digits)
    lot = float(plan["lots"])
    comment = _trade_comment(state, "")

    # REAL SL AND TP on both bracket legs, sized from the same ATR the shared
    # engine uses (at least the bracket offset). No order leaves with 0 SL/TP.
    timeframe_name, mt5_tf, tf_seconds = _timeframe(state)
    context = _completed_candles(creds, symbol, timeframe_name, mt5_tf, tf_seconds)
    atr = _atr14(context, 14) if context else None
    if atr is None or atr <= 0:
        _log(f"[STRADDLE] {symbol}: BLOCKED — no ATR to price a real SL/TP")
        return None
    stop_dist = max(atr * 1.5, offset)
    buy_sl = round(buy_price - stop_dist, digits)
    buy_tp = round(buy_price + stop_dist * 1.5, digits)
    sell_sl = round(sell_price + stop_dist, digits)
    sell_tp = round(sell_price - stop_dist * 1.5, digits)

    # RISK GUARD BEFORE THE BRACKET — real SL/TP on both legs and free margin
    # at least 20% of equity.
    allowed, why = _batch_risk_guard(creds, symbol, "BUY", lot, buy_price, buy_sl, buy_tp, 2)
    if not allowed:
        _log(f"[STRADDLE] {symbol}: BLOCKED — risk guard: {why}")
        return None

    buy = _place_stop(creds, symbol, "BUY_STOP", lot, buy_price, comment, sl=buy_sl, tp=buy_tp)
    sell = _place_stop(creds, symbol, "SELL_STOP", lot, sell_price, comment, sl=sell_sl, tp=sell_tp)
    if buy is None or sell is None:
        # NEVER LEAVE HALF A BRACKET RESTING: a lone stop is a one-way bet.
        for leg in (buy, sell):
            if leg is not None:
                _remove_pending(creds, leg["ticket"])
        _log(f"[STRADDLE] {symbol}: bracket incomplete (buy placed={buy is not None}, "
             f"sell placed={sell is not None}) — both legs withdrawn")
        return None

    point = float(getattr(info, "point", 0) or 0) or 0.00001
    _log(f"[STRADDLE] Placed BUY_STOP @ {buy_price:.{digits}f} and "
         f"SELL_STOP @ {sell_price:.{digits}f} ({symbol}, {lot} lots, "
         f"offset {offset / point:.0f} points)")
    return {
        "symbol": symbol,
        "stage": "armed",
        "opened_at": time.time(),
        "buy_ticket": buy["ticket"],
        "sell_ticket": sell["ticket"],
        "buy_price": buy_price,
        "sell_price": sell_price,
        "lot": lot,
    }


def _close_straddle_position(creds, position: dict) -> bool:
    """Bank the triggered position and require a real broker confirmation
    (retcode 10008/10009/10010 plus a vanished ticket)."""
    symbol = position["symbol"]
    ticket = int(position["ticket"])
    closed = _close_ticket_confirmed(creds, ticket, symbol)
    if closed is None:
        _log(f"[STRADDLE] close {ticket} {symbol}: MT5 did not confirm")
        return False
    profit = float(closed.get("profit", position.get("profit", 0.0)) or 0.0)
    _log(f"[CLOSED PROFIT] +${profit:.2f} ({symbol}, ticket {ticket}, "
         f"retcode {closed.get('retcode')})")
    return True


def _manage_straddle(creds, symbol: str, bracket: dict, plan: dict | None) -> bool:
    """One monitoring pass. True while the bracket is still this symbol's cycle.

      • position open  → cancel the opposite stop, bank at +$0.10;
      • both pending   → re-anchor once the bracket goes stale;
      • neither        → the cycle is over (banked, or stopped out).
    """
    positions = _live_symbol_positions(creds, symbol)
    pending = _pending_orders(creds, symbol)
    if positions is None or pending is None:
        return True  # unreadable book: never act on a guess

    if positions:
        # OUR legs carry MAGIC; a position the app or the trader opened by hand
        # is still managed to a close when it is the only thing on the symbol.
        ours = [pos for pos in positions if int(pos.get("magic", 0)) == MAGIC] or positions
        if pending:
            bracket["stage"] = "triggered"
            for order in pending:
                _remove_pending(creds, int(order["ticket"]))
                _log(f"[TRIGGERED] {symbol}: {order['kind']} @ {order['price']:.5f} "
                     f"cancelled — the opposite leg is live")
        position = max(ours, key=lambda pos: float(pos["profit"]) + float(pos.get("swap", 0.0)))
        floating = float(position["profit"]) + float(position.get("swap", 0.0))
        # PROFIT BANK — a strictly positive floating result (profit + swap).
        if floating > STRADDLE_PROFIT_TARGET:
            bracket["stage"] = "closing"
            if _close_straddle_position(creds, position):
                bracket["stage"] = "banked"
                return False
        return True

    if pending:
        bracket["stage"] = "armed"
        age = time.time() - float(bracket.get("opened_at") or 0)
        if age >= STRADDLE_STALE_SECONDS:
            for order in pending:
                _remove_pending(creds, int(order["ticket"]))
            _log(f"[STRADDLE] {symbol}: bracket stale after {age:.0f}s — both legs "
                 f"cancelled, re-anchoring on the live price")
            if plan is not None:
                fresh = _open_straddle(creds, symbol, plan, _read_state())
                if fresh is not None:
                    bracket.update(fresh)
        return True

    return False


def _hard_block(creds, symbol: str, open_on_symbol: int, plan_trades: int) -> tuple[bool, str]:
    """(blocked, reason). A block stops a NEW batch from opening and never
    stops the management of a batch that is already open."""
    account, error = _connect(creds)
    if account is None:
        return True, f"MT5 not reachable ({error})"
    try:
        info = _mt5_call_healed("symbol_info", symbol, timeout=MT5_TIMEOUTS["default"])
        if info is None or not _mt5_call_healed("symbol_select", symbol, True, timeout=MT5_TIMEOUTS["default"]):
            return True, f"symbol not available: {symbol}"
        tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"])
        if tick is None or tick.bid <= 0 or tick.ask <= 0:
            return True, f"live price missing/invalid for {symbol}"
        equity = float(account.equity or 0)
        margin_free = float(account.margin_free or 0)
        if equity > 0 and margin_free < MIN_MARGIN_BUFFER * equity:
            return True, "Blocked: not enough free margin"
        return False, ""
    finally:
        _disconnect()


def _can_open_one_more(creds, lots: float) -> tuple[bool, str]:
    """The 20 % free-margin floor re-checked before EVERY order of the batch."""
    account, error = _connect(creds)
    if account is None:
        return False, f"Blocked: MT5 not reachable ({error})"
    try:
        equity = float(account.equity or 0)
        margin_free = float(account.margin_free or 0)
        if equity > 0 and margin_free < MIN_MARGIN_BUFFER * equity:
            return False, "Blocked: not enough free margin"
        return True, ""
    finally:
        _disconnect()


# ── the batch ────────────────────────────────────────────────────────────────

def _session_batch_number(state: dict) -> int:
    return _as_int(state.get("next_trade_number"), 1)


def _retry_at() -> float:
    """Retry time after a failed open or a closed batch — 30 seconds later."""
    return time.time() + RETRY_AFTER_FAILURE_SECONDS


def _batch_risk_guard(creds, symbol: str, side: str, lots: float, entry: float,
                      sl: float, tp: float, orders: int) -> tuple[bool, str]:
    """RISK GUARD BEFORE EVERY ORDER (mirror of src/lib/risk-guard.ts):
      • every order needs a real SL and TP on the correct side (TP >= 1.5x risk);
      • free margin must stay >= 20% of equity."""
    if not sl or not tp or sl <= 0 or tp <= 0 or not entry or entry <= 0:
        return False, f"Blocked: every order needs a real SL and TP (entry={entry}, sl={sl}, tp={tp})"
    if side == "BUY" and not (sl < entry < tp):
        return False, f"Blocked: BUY needs SL {sl} below entry {entry} and TP {tp} above it"
    if side == "SELL" and not (tp < entry < sl):
        return False, f"Blocked: SELL needs SL {sl} above entry {entry} and TP {tp} below it"
    account, error = _connect(creds)
    if account is None:
        return False, f"Blocked: MT5 not reachable ({error})"
    try:
        balance = float(getattr(account, "balance", 0.0) or 0.0)
        equity = float(getattr(account, "equity", 0.0) or 0.0)
        margin_free = float(getattr(account, "margin_free", 0.0) or 0.0)
        info = _mt5_call_healed("symbol_info", symbol, timeout=MT5_TIMEOUTS["default"])
        contract = float(getattr(info, "trade_contract_size", 0.0) or 0.0) if info is not None else 0.0
        if contract <= 0:
            contract = 1.0
        if abs(tp - entry) + 1e-9 < abs(entry - sl) * MIN_TP1_R:
            return False, "Blocked: take profit must be at least 1.5x the stop loss distance"
        if balance <= 0 or equity <= 0:
            return False, "Blocked: account balance/equity unavailable — risk guard cannot verify"
        order_type = mt5.ORDER_TYPE_BUY if side == "BUY" else mt5.ORDER_TYPE_SELL
        margin_per_order = _mt5_call_healed("order_calc_margin", order_type, symbol, lots, entry,
                                            timeout=MT5_TIMEOUTS["default"])
        margin_needed = float(margin_per_order or 0.0) * orders
        after = margin_free - margin_needed
        floor = equity * MIN_MARGIN_BUFFER
        if margin_free < floor or after < floor:
            return False, "Blocked: not enough free margin"
        return True, ""
    finally:
        _disconnect()


def _mid_price(creds, symbol: str) -> tuple[float, float] | None:
    account, error = _connect(creds)
    if account is None:
        return None
    try:
        tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"])
        if tick is None or tick.bid <= 0 or tick.ask <= 0:
            return None
        return float(tick.bid), float(tick.ask)
    finally:
        _disconnect()


def _lot_for_strength(selected_lots: float, strength: str, info) -> float:
    """Lot by strength.

    Strong = full selected lot; Moderate = half (never below broker minimum);
    Weak = minimum broker lot. Rounded DOWN to the broker's lot step.
    """
    min_lot = float(getattr(info, "volume_min", 0.01) or 0.01) if info is not None else 0.01
    step = float(getattr(info, "volume_step", min_lot) or min_lot) if info is not None else min_lot
    if step <= 0:
        step = min_lot
    max_lot = float(getattr(info, "volume_max", selected_lots) or selected_lots) if info is not None else selected_lots
    max_lot = max(max_lot, min_lot)
    selected = selected_lots if selected_lots and selected_lots > 0 else min_lot
    if strength == "STRONG":
        return selected
    if strength == "WEAK":
        return min_lot
    target = max(min_lot, min(max_lot, selected / 2.0))
    steps = int((target - min_lot) // step + 1e-9)
    return round(max(min_lot, min(max_lot, min_lot + steps * step)), 8)


def _open_batch(creds, symbol: str, plan: dict, state: dict) -> dict | None:
    """ANALYSE FRESH CANDLES → OPEN THE WHOLE BATCH AT ONCE.

    Returns the batch record when at least one order was confirmed, else None
    (the reason is already in the log).
    """
    timeframe_name, mt5_tf, tf_seconds = _timeframe(state)
    context = _completed_candles(creds, symbol, timeframe_name, mt5_tf, tf_seconds)
    if context is None:
        _log(f"BATCH SKIPPED — {symbol}: no usable fresh {timeframe_name} candle data")
        return None
    bars = context[-LAST_BARS:]

    account, error = _connect(creds)
    tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"]) if account is not None else None
    symbol_info = _mt5_call_healed("symbol_info", symbol, timeout=MT5_TIMEOUTS["default"]) if account is not None else None
    _disconnect()
    if tick is None or tick.bid <= 0 or tick.ask <= 0:
        _log(f"BATCH SKIPPED — {symbol}: no live price ({error or 'quote empty'})")
        return None
    price = (tick.ask + tick.bid) / 2

    # THE SHARED DECISION ENGINE — same rules as Scanner, START and scalp-loop.
    htf_name = _HIGHER_TF_NAME.get(timeframe_name, timeframe_name)
    if htf_name != timeframe_name:
        htf_tf, htf_seconds = _mt5_timeframe(htf_name)
        htf_context = _completed_candles(creds, symbol, htf_name, htf_tf, htf_seconds) or []
    else:
        htf_context = context
    # Execute all signals is permanent: the saved state value is ignored.
    decision = _decide_trade(context, htf_context, htf_name, float(tick.bid), float(tick.ask))
    side = decision["side"]
    reasons = " ".join(decision["reasons"])
    display_side = decision.get("signal_side") or side or "BUY"
    display_strength = decision.get("strength") or "WEAK"
    # EVERY DISPLAYED BUY/SELL EXECUTES — swing SL/TP above, lot by strength.
    exec_side = side or decision.get("level_side") or decision.get("signal_side")
    executable = bool(
        exec_side in ("BUY", "SELL")
        and decision.get("entry") is not None
        and decision.get("sl") is not None
        and decision.get("tp1") is not None
    )
    side = exec_side
    wait_text = f"{display_side} {_strength_label(display_strength)} — swing SL/TP from broker candles."
    if not executable:
        blocked = (decision.get("short_reason") or "broker data is incomplete").replace(
            "Waiting for confirmation: ", "")
        if not blocked.startswith("Blocked:"):
            blocked = f"Blocked: {blocked}"
        _log(f"BATCH SKIPPED — {symbol}: {blocked} — {reasons}")
        return None
    _log(f"ANALYSED {symbol}: shared engine → {display_side} {_strength_label(display_strength)} — {reasons}")

    sl = decision["sl"]
    tp = decision["tp1"]
    if sl is None or tp is None:
        _log(f"BATCH SKIPPED — {symbol}: Blocked: the shared engine returned no stop/target")
        return None

    # ROUND TO THE SYMBOL'S DIGITS AND RESPECT THE BROKER MINIMUM STOP
    # DISTANCE. TP stays on the correct side of the live entry (above for BUY,
    # below for SELL) and at least 1.5x the risk.
    digits = int(getattr(symbol_info, "digits", 5) or 5)
    point = float(getattr(symbol_info, "point", 10 ** -digits) or 10 ** -digits)
    stops_points = float(getattr(symbol_info, "trade_stops_level", 0) or 0)
    min_distance = max(
        stops_points * point * 1.5,
        abs(float(tick.ask) - float(tick.bid)) * 3,
        point * 25,
    )
    bid_now, ask_now = float(tick.bid), float(tick.ask)
    if side == "BUY":
        sl = round(min(float(sl), bid_now - min_distance), digits)
        risk = max(ask_now - sl, point)
        tp = round(max(float(tp), ask_now + max(risk * MIN_TP1_R, min_distance)), digits)
        if not (sl < tp and tp > ask_now):
            sl = round(ask_now - max(risk, min_distance), digits)
            tp = round(ask_now + max(abs(ask_now - sl) * MIN_TP1_R, min_distance), digits)
    else:
        sl = round(max(float(sl), ask_now + min_distance), digits)
        risk = max(sl - bid_now, point)
        tp = round(min(float(tp), bid_now - max(risk * MIN_TP1_R, min_distance)), digits)
        if not (tp < sl and tp < bid_now):
            sl = round(bid_now + max(risk, min_distance), digits)
            tp = round(bid_now - max(abs(sl - bid_now) * MIN_TP1_R, min_distance), digits)
    if sl <= 0 or tp <= 0:
        _log(f"BATCH SKIPPED — {symbol}: Blocked: invalid SL/TP after rounding")
        return None

    lots = _lot_for_strength(float(plan["lots"]), display_strength, symbol_info)
    # The user's trade count is always used; strength changes only the lot size.
    trades = int(plan["trades"])
    batch_no = _session_batch_number(state)
    wanted = max(1, trades)

    opened: list[dict] = []
    failure: str | None = None
    for index in range(wanted):
        tick_now = _mid_price(creds, symbol)
        if tick_now is None:
            failure = failure or "live price missing before the order"
            break
        bid_now, ask_now = tick_now
        entry_now = ask_now if side == "BUY" else bid_now
        # RISK GUARD BEFORE EVERY ORDER — one order at a time so a batch can
        # open the trades that fit and stop only when free margin runs short.
        allowed, why = _batch_risk_guard(creds, symbol, side, lots, entry_now, sl, tp, 1)
        if not allowed:
            blocked_reason = why if why.startswith("Blocked:") else f"Blocked: {why}"
            failure = failure or blocked_reason
            _log(f"BATCH {batch_no} {symbol}: ORDER BLOCKED — {blocked_reason}")
            break
        allowed_more, why_more = _can_open_one_more(creds, lots)
        if not allowed_more:
            failure = failure or why_more
            _log(f"BATCH {batch_no} {symbol}: stopped after {index} of {wanted} — {why_more}")
            break
        fill = _open_position(creds, symbol, side, lots, sl, tp, analysed_side=display_side)
        if fill is None or not fill.get("filled"):
            failure = failure or f"MT5 did not confirm order {index + 1}"
            break
        opened.append(fill)

    if not opened:
        _log(f"BATCH {batch_no} NOT OPENED — {symbol}: Opened 0 of {wanted} — "
             f"{failure or 'no order was confirmed'}")
        return None

    entries = ", ".join(f"{fill['price']:.5f}" for fill in opened)
    batch = {
        "cycle": batch_no,
        "symbol": symbol,
        "side": side,
        "lots": lots,
        "trades": trades,
        "opened": len(opened),
        "tickets": [fill["order"] or fill["deal"] for fill in opened],
        "entries": [fill["price"] for fill in opened],
        "sl": sl,
        "tp": tp,
        "analysed_side": side,
        "opened_at": _time_now(),
        "closing": False,
        "banked": 0.0,
        "closed_legs": 0,
        "stop_window": [round(min(bar["low"] for bar in bars), 5),
                        round(max(bar["high"] for bar in bars), 5)],
    }
    # PER-SESSION NUMBERING: the number is spent only here, on a real batch.
    state["next_trade_number"] = batch_no + 1

    result_text = f"Opened {len(opened)} of {wanted}"
    if len(opened) < wanted:
        result_text += f" — {failure or 'MT5 did not confirm the remaining orders'}"
    batch["result"] = result_text
    _log(f"BATCH {batch_no} {result_text} — EXECUTED {side} {symbol} · {len(opened)} × {lots} "
         f"lots · entries {entries} · SL {sl:.5f} · analysed direction {side}")
    return batch


def _live_symbol_positions(creds, symbol: str) -> list[dict] | None:
    """EVERY open position on this symbol, straight from MT5 — or None when the
    book could not be read.

    THIS IS THE CLOSE PATH'S ONLY SOURCE OF TRUTH, and it is deliberately NOT
    magic-filtered. A batch's legs can be opened by the app's own Execute (magic
    0), by an older build, or by hand; filtering on MAGIC here is what let the
    daemon see ONE leg of an eight-leg batch, "close the batch" and open a new
    one while seven stayed open.

    `None` (not `[]`) on an unreadable book is what keeps the sweep honest: an
    empty list means MT5 said the symbol is empty, so the cycle may advance; a
    failed read must retry instead of being mistaken for a clean symbol.
    """
    account, error = _connect(creds)
    if account is None:
        _log(f"symbol positions failed ({symbol}): {error}")
        return None
    try:
        try:
            positions = _mt5_call_healed("positions_get", symbol=symbol, timeout=MT5_TIMEOUTS["default"])
        except Exception as exc:
            _log(f"symbol positions failed ({symbol}): {exc!r}")
            return None
        if positions is None:
            return None
        live = []
        for pos in positions:
            live.append({
                "ticket": int(pos.ticket),
                "symbol": pos.symbol,
                "type": "BUY" if pos.type == mt5.POSITION_TYPE_BUY else "SELL",
                "volume": float(pos.volume),
                "price_open": float(pos.price_open),
                "price_current": float(pos.price_current),
                "sl": float(pos.sl), "tp": float(pos.tp),
                "profit": float(pos.profit),
                "swap": float(getattr(pos, "swap", 0.0) or 0.0),
                "magic": int(getattr(pos, "magic", 0)),
                "open": True,
            })
        return live
    finally:
        _disconnect()


def _close_ticket_confirmed(creds, ticket: int, symbol: str) -> dict | None:
    """Close ONE ticket and CONFIRM it is gone from MT5.

    Returns `{"ticket", "profit", "retcode"}` only when MT5 accepted the close
    AND the position no longer exists in the book. Returns None otherwise — the
    sweep then re-queries and retries, so an unconfirmed close can never be
    counted as a closed leg.
    """
    account, error = _connect(creds)
    if account is None:
        _log(f"SWEEP close ticket {ticket}: MT5 init failed: {error}")
        return None
    try:
        found = _mt5_call_healed("positions_get", ticket=ticket, timeout=MT5_TIMEOUTS["default"])
        if not found:
            # Already gone (SL, TP, a manual close or the previous pass) — the
            # caller's fresh re-query sees the truth; there is nothing to close.
            _log(f"SWEEP close ticket {ticket} {symbol}: already closed in MT5")
            return None
        position = found[0]
        if not _mt5_call_healed("symbol_select", symbol, True, timeout=MT5_TIMEOUTS["default"]):
            _log(f"SWEEP close ticket {ticket} {symbol}: symbol not available")
            return None
        tick = _mt5_call_healed("symbol_info_tick", symbol, timeout=MT5_TIMEOUTS["default"])
        if tick is None:
            _log(f"SWEEP close ticket {ticket} {symbol}: no live price")
            return None
        is_buy = position.type == mt5.POSITION_TYPE_BUY
        order_type = mt5.ORDER_TYPE_SELL if is_buy else mt5.ORDER_TYPE_BUY
        price = tick.bid if is_buy else tick.ask
        profit = float(position.profit)
        request = {
            "action": mt5.TRADE_ACTION_DEAL,
            "position": int(position.ticket),
            "symbol": symbol,
            # The POSITION's own volume, read on this pass — never a snapshot's.
            "volume": float(position.volume),
            "type": order_type,
            "price": price,
            "deviation": 30,
            "magic": int(getattr(position, "magic", 0)),
            "comment": _trade_comment(_read_state(), ""),
            "type_time": mt5.ORDER_TIME_GTC,
        }
        result = None
        for filling in (mt5.ORDER_FILLING_FOK, mt5.ORDER_FILLING_IOC, mt5.ORDER_FILLING_RETURN):
            request["type_filling"] = filling
            result = _mt5_call_healed("order_send", **request, timeout=MT5_TIMEOUTS["default"])
            if result is None:
                _log(f"SWEEP close ticket {ticket} {symbol}: order_send returned None "
                     f"({_describe_mt5_error(_last_error_safe())})")
                return None
            if result.retcode == 10030:
                continue
            break
        if result is None:
            return None
        if result.retcode not in (10008, 10009, 10010):
            _log(f"SWEEP close ticket {ticket} {symbol}: MT5 refused (retcode "
                 f"{result.retcode}) — retrying next pass")
            return None
        # THE RETCODE IS NOT THE PROOF — the empty slot in the book is.
        for attempt in range(CLOSE_CONFIRM_TRIES):
            still = _mt5_call_healed("positions_get", ticket=ticket, timeout=MT5_TIMEOUTS["default"])
            if not still:
                return {"ticket": ticket, "profit": _realized_profit(ticket, profit),
                        "retcode": result.retcode}
            if attempt + 1 < CLOSE_CONFIRM_TRIES:
                time.sleep(CLOSE_CONFIRM_PAUSE)
        _log(f"SWEEP close ticket {ticket} {symbol}: MT5 accepted retcode "
             f"{result.retcode} but the position is still in the book — NOT confirmed")
        return None
    finally:
        _disconnect()


def _sweep_close_symbol(creds, symbol: str, batch: dict) -> bool:
    """THE CLOSE PATH. Close EVERY position of this symbol, then say it is clean.

    Structure, deliberately spelled out (no helper in between, no early return):

        while True:
            positions = fresh mt5.positions_get(symbol=<symbol>)   # every pass
            if not positions: break
            for p in positions:
                close p.ticket · confirm · record
            sleep 1s

    The previous version walked ONE snapshot list and then advanced the cycle if
    each call in that list reported success. A leg that MT5 did not close (a
    requote, a different magic, a volume mismatch) dropped out of the picture on
    the next pass, so the batch was declared closed while seven positions were
    still open and a new batch was opened on top of them. Here the symbol itself
    is the exit condition: only ZERO open positions ends the loop, and only then
    does the caller advance the cycle.

    Returns True when the symbol is empty. Never returns early — a close that
    fails keeps the loop running, one second at a time, until it succeeds.
    """
    batch["closing"] = True
    cycle = batch.get("cycle")
    opening_combined = None
    passes = 0
    _log(f"SWEEP START — cycle {cycle} {symbol}: closing EVERY open position; "
         f"the cycle cannot advance until this symbol is empty")

    while True:
        passes += 1
        positions = _live_symbol_positions(creds, symbol)   # FRESH every pass
        if positions is None:
            _log(f"SWEEP pass {passes} — {symbol}: the position book could not be "
                 f"read · retrying (the cycle stays here)")
            time.sleep(SWEEP_PAUSE_SECONDS)
            continue
        if not positions:
            _log(f"SYMBOL CLEAN — 0 positions remain · {symbol} · cycle {cycle} · "
                 f"{passes} pass(es)")
            break

        combined = sum(pos["profit"] for pos in positions)
        if opening_combined is None:
            opening_combined = combined
        _log(f"SWEEP pass {passes} — {symbol}: {len(positions)} position(s) still "
             f"open · combined {combined:+.2f} · tickets "
             f"{', '.join(str(pos['ticket']) for pos in positions)}")

        for pos in positions:
            result = _close_ticket_confirmed(creds, pos["ticket"], symbol)
            if result is None:
                _log(f"SWEEP close NOT CONFIRMED — ticket {pos['ticket']} {symbol} "
                     f"({pos['type']} {pos['volume']}) · retrying next pass")
                continue
            batch["banked"] = float(batch.get("banked") or 0.0) + result["profit"]
            batch["closed_legs"] = int(batch.get("closed_legs") or 0) + 1
            _log(f"SWEEP close CONFIRMED — ticket {pos['ticket']} {symbol} "
                 f"({pos['type']} {pos['volume']}) · realized {result['profit']:+.2f} · "
                 f"leg {batch['closed_legs']} banked")

        if passes % 30 == 0:
            still = _live_symbol_positions(creds, symbol)
            still_state = "unreadable" if still is None else str(len(still))
            _log(f"SWEEP still working — {symbol}: {still_state} position(s) left after "
                 f"{passes} passes · {int(batch.get('closed_legs') or 0)} leg(s) confirmed "
                 f"so far · the cycle cannot advance")
        time.sleep(SWEEP_PAUSE_SECONDS)

    judge = _live_symbol_positions(creds, symbol)
    book_state = "unreadable" if judge is None else f"{len(judge)} position(s)"
    banked = float(batch.get("banked") or 0.0)
    legs = int(batch.get("closed_legs") or 0)
    _log(f"BATCH {cycle} CLOSED — {batch['side']} {symbol} · {legs} positions "
         f"MT5-CONFIRMED · combined result {'+' if banked >= 0 else '-'}${abs(banked):.2f} "
         f"(floating at trigger: {'+' if (opening_combined or 0) >= 0 else '-'}"
         f"${abs(opening_combined or 0):.2f}) · book now {book_state}")
    return True


def _settle_state(state: dict, batches: dict[str, dict], waiting: dict[str, float],
                  live: list[dict], straddles: dict[str, dict] | None = None) -> None:
    """Write the metadata the status view reads. Never a claimed fill."""
    # THE STRADDLE STATE, AS THE APP SEES IT — armed / triggered / closing /
    # banked, per symbol, with the real bracket prices the daemon placed.
    if straddles is not None:
        state["straddle"] = {
            symbol: {key: value for key, value in bracket.items()}
            for symbol, bracket in straddles.items()
        }
    state["batches"] = {
        symbol: {key: value for key, value in batch.items()}
        for symbol, batch in batches.items()
    }
    state["wait_until"] = {symbol: until for symbol, until in waiting.items() if until}
    state["positions"] = {
        str(pos["ticket"]): {
            "symbol": pos["symbol"], "type": pos["type"], "volume": pos["volume"],
            "price_open": pos["price_open"], "price_current": pos["price_current"],
            "sl": pos["sl"], "tp": pos["tp"], "profit": pos["profit"], "open": True,
            "batch": (batches.get(pos["symbol"], {}) or {}).get("cycle"),
        }
        for pos in live
    }
    state["last_tick"] = _time_now()
    state["daemon_version"] = DAEMON_VERSION
    _write_state(state)


def _adopt_batch(symbol: str, positions: list[dict], state: dict) -> dict:
    """A batch that survived a restart: the open positions ARE the batch."""
    saved = (state.get("batches") or {}).get(symbol) or {}
    batch = {
        "cycle": _as_int(saved.get("cycle"), _session_batch_number(state)),
        "symbol": symbol,
        "side": positions[0]["type"],
        "lots": float(positions[0]["volume"]),
        "trades": _as_int(saved.get("trades"), len(positions)),
        "opened": len(positions),
        "tickets": [pos["ticket"] for pos in positions],
        "entries": [pos["price_open"] for pos in positions],
        "sl": float(positions[0]["sl"]),
        "opened_at": saved.get("opened_at") or _time_now(),
        "closing": False,
        "banked": float(saved.get("banked") or 0.0),
        "closed_legs": int(saved.get("closed_legs") or 0),
        "result": saved.get("result"),
        "resumed": True,
    }
    _log(f"BATCH {batch['cycle']} {symbol} RESUMED — {len(positions)} open magic "
         f"position(s) {batch['side']} {batch['lots']} lots, "
         f"combined floating ${sum(p['profit'] for p in positions):+.2f}")
    return batch


def run() -> None:
    """Entry point: load settings, resume any live batch, then cycle forever."""
    state = _read_state()
    creds = _build_creds()
    if creds.get("login") is not None:
        _log(f"DAEMON STARTED v{DAEMON_VERSION} (login {creds['login']}, "
             f"server {creds['server']})")
    else:
        account = creds.get("account")
        where = f"account {account.login} @ {account.server}" if account else "no account read"
        _log(f"DAEMON STARTED v{DAEMON_VERSION} (no MT5_LOGIN/MT5_PASSWORD/MT5_SERVER set — "
             f"attached to the running MT5 terminal, {where})")

    plans, source = _symbol_plans(state)
    if plans:
        _log(f"SETTINGS from {source}: " + " · ".join(
            f"{plan['symbol']} {plan['trades']} × {plan['lots']}" for plan in plans))
    else:
        _log("SETTINGS: no enabled symbol in the state file — waiting for /scalper/start")
    tf_name, _, tf_seconds = _timeframe(state)
    _log(f"TIMEFRAME: {tf_name} — candles and the staleness window follow "
         f"{tf_seconds}s bars; failed opens and closed batches retry in "
         f"{RETRY_AFTER_FAILURE_SECONDS}s")

    state["started_at"] = _time_now()
    state["daemon_version"] = DAEMON_VERSION
    _write_state(state)
    _log(f"ENGINE: {(state.get('engine') or STRADDLE_ENGINE).upper()} — v{DAEMON_VERSION}. "
         f"Straddle places BUY_STOP above the ask and SELL_STOP below the bid, "
         f"cancels the loser on a trigger and banks at +${STRADDLE_PROFIT_TARGET:.2f}; "
         f"a bracket untriggered after {STRADDLE_STALE_SECONDS}s is re-anchored")

    batches: dict[str, dict] = {}
    # ── THE STRADDLE BRACKETS — one record per symbol's current cycle ──────
    straddles: dict[str, dict] = {}
    # A fresh START always analyses and opens immediately: no saved candle
    # wait is restored. During this run a failed open / closed batch waits 30s.
    waiting: dict[str, float] = {}
    # Resume: whatever is open right now belongs to this daemon.
    for symbol, positions in _group_by_symbol(_live_magic_positions(creds)).items():
        batches[symbol] = _adopt_batch(symbol, positions, state)

    stopped_notice = False
    while True:
        try:
            step_state = _read_state()
            if not step_state.get("running"):
                if not stopped_notice:
                    _log(f"DAEMON v{DAEMON_VERSION} stopped — waiting for /scalper/start")
                    stopped_notice = True
                # LEAVE THE LOOP when the bridge wrote the state file. An idle
                # thread that never ended is why /scalper/stop used to wait for
                # its join timeout on every press; ending here lets the stop
                # land in about one pass, and the next start spawns a fresh
                # thread. A daemon started by hand with no state file keeps the
                # old idle wait instead of exiting.
                if STATE_FILE.exists():
                    return
                time.sleep(5)
                continue
            stopped_notice = False

            plans, _source = _symbol_plans(step_state)
            plan_by_symbol = {plan["symbol"]: plan for plan in plans}
            live = _live_magic_positions(creds)
            grouped = _group_by_symbol(live)

            # A symbol with live positions outside the current plan is still
            # OURS: it is managed to a close, it just cannot open a new batch.
            # `batches` is part of the list as well: a batch whose legs carry a
            # foreign magic is invisible to the magic-filtered snapshot, and it
            # must still be swept.
            symbols = list(dict.fromkeys([
                *plan_by_symbol.keys(), *grouped.keys(), *batches.keys(),
            ]))

            # WHAT THE STATUS VIEW SHOWS — the symbol-wide truth for every symbol
            # this pass touched, so a leg with a foreign magic is visible in the
            # app instead of being filtered out of its own batch.
            shown: list[dict] = []
            for symbol in symbols:
                batch = batches.get(symbol)
                plan = plan_by_symbol.get(symbol)

                # ── THE SYMBOL'S OWN BOOK, FRESH — the close path's truth. ──
                # Not the magic-filtered snapshot above: a batch's legs can
                # carry another magic (the app's own Execute uses 0), and those
                # are exactly the legs that used to be invisible to the close
                # path while they showed in the trader's profit.
                positions = _live_symbol_positions(creds, symbol)
                if positions is None:
                    _log(f"{symbol}: position book unreadable this pass — not judging "
                         f"the batch and NOT opening anything")
                    continue
                shown.extend(positions)

                # ── THE STRADDLE ENGINE ────────────────────────────────────
                # No side is predicted: a BUY STOP and a SELL STOP bracket the
                # live price, the market picks the direction, the loser is
                # cancelled and the winner is banked at +$0.10. The batch
                # engine below is only reached when the state file asks for it.
                engine = str(step_state.get("engine") or STRADDLE_ENGINE).lower()
                if engine == STRADDLE_ENGINE:
                    bracket = straddles.get(symbol)
                    if bracket is not None:
                        if not _manage_straddle(creds, symbol, bracket, plan):
                            straddles.pop(symbol, None)
                            _log(f"[STRADDLE] {symbol}: cycle complete — next bracket "
                                 f"on the following pass")
                        continue
                    if positions or plan is None:
                        continue
                    resting = _pending_orders(creds, symbol)
                    if resting is None:
                        continue
                    if resting:
                        # Orders from an earlier run: adopt rather than stack.
                        straddles[symbol] = {
                            "symbol": symbol, "opened_at": time.time(),
                            "buy_ticket": 0, "sell_ticket": 0,
                            "buy_price": 0.0, "sell_price": 0.0,
                            "lot": float(plan["lots"]),
                        }
                        _log(f"[STRADDLE] {symbol}: adopted {len(resting)} resting "
                             f"order(s) from an earlier run")
                        continue
                    blocked, reason = _hard_block(creds, symbol, 0, int(plan["trades"]))
                    if blocked:
                        _log(f"[STRADDLE] held — {symbol}: {reason}")
                        continue
                    placed = _open_straddle(creds, symbol, plan, step_state)
                    if placed is not None:
                        straddles[symbol] = placed
                    continue

                # ── nothing known about these positions yet (restart) ──────
                if batch is None and positions:
                    batch = _adopt_batch(symbol, positions, step_state)
                    batches[symbol] = batch

                # ── 1) MANAGE AN OPEN BATCH ────────────────────────────────
                if batch is not None:
                    if not positions:
                        # every leg is gone: stop loss, or a close we did not
                        # make. Either way the cycle is over and retries in 30s.
                        waiting[symbol] = _retry_at()
                        batches.pop(symbol, None)
                        _log(f"BATCH {batch['cycle']} {symbol} GONE — every position was "
                             f"closed by the broker (stop loss or manual). Retrying in "
                             f"{RETRY_AFTER_FAILURE_SECONDS}s")
                        continue

                    combined = sum(pos["profit"] for pos in positions)
                    # A close that already started MUST finish, whatever the
                    # market does to the combined figure mid-flight.
                    if batch["closing"] or combined > 0:
                        # ── THE SWEEP: returns only when the symbol is EMPTY ──
                        _sweep_close_symbol(creds, symbol, batch)
                        batches.pop(symbol, None)

                        # NOTHING OPENS UNTIL THE BOOK ITSELF SAYS ZERO.
                        left = _live_symbol_positions(creds, symbol)
                        if not left:
                            # ── 3) IMMEDIATE NEXT CYCLE ───────────────
                            if plan is None:
                                _log(f"BATCH {batch['cycle']} CLOSED — no reopen: {symbol} "
                                     f"is not in the enabled settings any more")
                                continue
                            blocked, reason = _hard_block(
                                creds, symbol, 0, int(plan["trades"]))
                            if blocked:
                                _log(f"REOPEN SKIPPED — {symbol}: {reason} · no batch opened")
                                continue
                            nxt = _open_batch(creds, symbol, plan, step_state)
                            if nxt is not None:
                                batches[symbol] = nxt
                            else:
                                waiting[symbol] = _retry_at()
                                _log(f"REOPEN RETRY — {symbol}: no batch opened — retrying in "
                                     f"{RETRY_AFTER_FAILURE_SECONDS}s")
                        else:
                            left_state = ("unreadable book" if left is None
                                          else f"{len(left)} position(s) still open")
                            _log(f"REOPEN HELD — {symbol}: {left_state} after the sweep "
                                 f"· no new batch")
                        continue

                    # HOLD — the batch rides through negative legs. Nothing to
                    # do here on purpose: no per-position close, no TP wait, no
                    # countdown.
                    continue

                # ── 2) NO BATCH: start one when the settings allow it ──────
                if plan is None:
                    continue
                # A symbol with ANY open position is mid-cycle: never stack a
                # fresh batch on top of it, whatever the batch book believes.
                if positions:
                    _log(f"BATCH NOT OPENED — {symbol}: {len(positions)} position(s) already "
                         f"open · the symbol must be clean first")
                    continue
                until = waiting.get(symbol, 0.0)
                if until and time.time() < until:
                    continue
                if until:
                    waiting.pop(symbol, None)

                blocked, reason = _hard_block(creds, symbol, 0, int(plan["trades"]))
                if blocked:
                    _log(f"BATCH SKIPPED — {symbol}: {reason}")
                    continue

                batch = _open_batch(creds, symbol, plan, step_state)
                if batch is not None:
                    batches[symbol] = batch
                else:
                    waiting[symbol] = _retry_at()
                    _log(f"OPEN RETRY — {symbol}: no batch opened — retrying in "
                         f"{RETRY_AFTER_FAILURE_SECONDS}s")

            _settle_state(step_state, batches, waiting, shown or live, straddles)
        except Exception as exc:  # a thrown pass must never kill a 24/7 loop
            _log(f"LOOP ERROR (v{DAEMON_VERSION}): {exc!r}")
            time.sleep(POLL_SECONDS)

        # The straddle monitors triggers and profit: a slower pass would let a
        # triggered leg run past its target before the opposite stop is pulled.
        time.sleep(STRADDLE_POLL_SECONDS)


if __name__ == "__main__":
    run()
