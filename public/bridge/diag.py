#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Read-only MT5 diagnostic for the Windows VPS.

    py diag.py           # checks BTCUSDm
    py diag.py XAUUSDm   # checks another symbol

Prints account, terminal, symbol and order_check details. It NEVER places an
order: only order_check (a dry run) is called, never order_send.

Native Windows MetaTrader5 call styles used here:
  * symbol_select, symbol_info, symbol_info_tick, copy_rates_from_pos:
    POSITIONAL arguments (keywords raise "takes no keyword arguments").
  * order_check, order_send: request=request (a positional arg gives -2).
"""
from __future__ import annotations

import sys

DEFAULT_SYMBOL = "BTCUSDm"

TRADE_MODES = {
    0: "DISABLED",
    1: "LONGONLY",
    2: "SHORTONLY",
    3: "CLOSEONLY",
    4: "FULL",
}

EXEC_MODES = {
    0: "REQUEST",
    1: "INSTANT",
    2: "MARKET",
    3: "EXCHANGE",
}


def _load_mt5():
    try:
        import MetaTrader5 as mt5
        return mt5
    except ImportError:
        # Linux/mt5linux fallback (same pattern as bridge.py).
        import rpyc
        rpyc.core.protocol.DEFAULT_CONFIG["sync_request_timeout"] = 300
        from mt5linux import MetaTrader5
        return MetaTrader5(host="localhost", port=8001)


def _filling_modes(mt5):
    out = []
    for attr, label in (
        ("ORDER_FILLING_FOK", "FOK"),
        ("ORDER_FILLING_IOC", "IOC"),
        ("ORDER_FILLING_RETURN", "RETURN"),
    ):
        value = getattr(mt5, attr, None)
        if isinstance(value, int):
            out.append((value, label))
    return out


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    symbol = (argv[0] if argv else DEFAULT_SYMBOL).strip() or DEFAULT_SYMBOL
    print(f"symbol: {symbol}")
    mt5 = _load_mt5()
    try:
        if not mt5.initialize():
            print(f"initialize: FAILED last_error={mt5.last_error()}")
            return 1
        print("initialize: OK")

        account = mt5.account_info()
        if account is None:
            print(f"account_info: None last_error={mt5.last_error()}")
        else:
            print(
                f"account: login={getattr(account, 'login', None)} "
                f"server={getattr(account, 'server', None)} "
                f"trade_allowed={getattr(account, 'trade_allowed', None)} "
                f"trade_expert={getattr(account, 'trade_expert', None)} "
                f"balance={getattr(account, 'balance', None)} "
                f"equity={getattr(account, 'equity', None)} "
                f"margin_free={getattr(account, 'margin_free', None)} "
                f"leverage={getattr(account, 'leverage', None)} "
                f"currency={getattr(account, 'currency', None)}"
            )

        terminal = mt5.terminal_info()
        if terminal is None:
            print(f"terminal_info: None last_error={mt5.last_error()}")
        else:
            print(
                f"terminal: trade_allowed={getattr(terminal, 'trade_allowed', None)} "
                f"connected={getattr(terminal, 'connected', None)} "
                f"company={getattr(terminal, 'company', None)}"
            )

        # POSITIONAL arguments — native Windows MetaTrader5 rejects keywords.
        selected = mt5.symbol_select(symbol, True)
        print(f"symbol_select({symbol}, True): {selected} last_error={mt5.last_error()}")

        info = mt5.symbol_info(symbol)
        if info is None:
            print(f"symbol_info({symbol}): None last_error={mt5.last_error()}")
        else:
            trade_mode = getattr(info, "trade_mode", None)
            exemode = getattr(info, "trade_exemode", None)
            print(
                f"symbol_info: trade_mode={trade_mode} ({TRADE_MODES.get(trade_mode, '?')}) "
                f"trade_exemode={exemode} ({EXEC_MODES.get(exemode, '?')}) "
                f"volume_min={getattr(info, 'volume_min', None)} "
                f"volume_step={getattr(info, 'volume_step', None)} "
                f"volume_max={getattr(info, 'volume_max', None)} "
                f"filling_mode_mask={getattr(info, 'filling_mode', None)} "
                f"digits={getattr(info, 'digits', None)} "
                f"point={getattr(info, 'point', None)} "
                f"stops_level={getattr(info, 'trade_stops_level', None)}"
            )

        tick = mt5.symbol_info_tick(symbol)
        if tick is None:
            print(f"symbol_info_tick({symbol}): None last_error={mt5.last_error()}")
            return 1
        print(f"tick: bid={tick.bid} ask={tick.ask}")

        volume = getattr(info, "volume_min", None) if info is not None else None
        if not volume or volume <= 0:
            volume = 0.01
        modes = _filling_modes(mt5)
        for filling, label in modes:
            # Try 3 request shapes for each filling mode: full, without price
            # (Market Execution style), and minimal. order_check never sends.
            variants = [
                ("full", {
                    "action": mt5.TRADE_ACTION_DEAL,
                    "symbol": symbol,
                    "volume": volume,
                    "type": mt5.ORDER_TYPE_BUY,
                    "price": tick.ask,
                    "deviation": 20,
                    "magic": 0,
                    "comment": "diag check only",
                    "type_time": mt5.ORDER_TIME_GTC,
                    "type_filling": filling,
                }),
                ("no_price", {
                    "action": mt5.TRADE_ACTION_DEAL,
                    "symbol": symbol,
                    "volume": volume,
                    "type": mt5.ORDER_TYPE_BUY,
                    "deviation": 20,
                    "magic": 0,
                    "comment": "diag check only",
                    "type_time": mt5.ORDER_TIME_GTC,
                    "type_filling": filling,
                }),
                ("minimal", {
                    "action": mt5.TRADE_ACTION_DEAL,
                    "symbol": symbol,
                    "volume": volume,
                    "type": mt5.ORDER_TYPE_BUY,
                    "price": tick.ask,
                    "type_filling": filling,
                }),
            ]
            for variant, request in variants:
                try:
                    # order_check is a dry run. It NEVER places an order.
                    # Native Windows needs request=request (positional gives code -2).
                    result = mt5.order_check(request=request)
                except Exception as exc:
                    print(
                        f"order_check[{label}/{variant}]: ERROR {type(exc).__name__}: {exc} "
                        f"last_error={mt5.last_error()}"
                    )
                    continue
                if result is None:
                    print(f"order_check[{label}/{variant}]: None last_error={mt5.last_error()}")
                    continue
                print(
                    f"order_check[{label}/{variant}]: retcode={getattr(result, 'retcode', None)} "
                    f"comment={getattr(result, 'comment', '')!r} "
                    f"margin={getattr(result, 'margin', None)} "
                    f"margin_free={getattr(result, 'margin_free', None)} "
                    f"last_error={mt5.last_error()}"
                )
        print("no order was sent (order_check only)")
        return 0
    finally:
        try:
            mt5.shutdown()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
