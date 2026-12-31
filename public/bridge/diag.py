#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Read-only MT5 diagnostic for the Windows VPS.

    py diag.py                          # checks BTCUSDm
    py diag.py BTCUSDm EURUSDm XAUUSDm  # checks several symbols

Prints account, terminal, symbol and order_check details. It NEVER places an
order: only order_check (a dry run) is called, never order_send.

Native Windows MetaTrader5 call styles used here:
  * symbol_select, symbol_info, symbol_info_tick, copy_rates_from_pos:
    POSITIONAL arguments (keywords raise "takes no keyword arguments").
  * order_check, order_send: request=request (a positional arg gives -2).
"""
from __future__ import annotations

import sys

DEFAULT_SYMBOLS = ["BTCUSDm"]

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


def _show_check(mt5, tag, request):
    """Run one order_check (dry run) and print the answer."""
    try:
        # order_check is a dry run. It NEVER places an order.
        # Native Windows needs request=request (positional gives code -2).
        result = mt5.order_check(request=request)
    except Exception as exc:
        print(f"order_check[{tag}]: ERROR {type(exc).__name__}: {exc} last_error={mt5.last_error()}")
        return None
    if result is None:
        print(f"order_check[{tag}]: None last_error={mt5.last_error()}")
        return None
    print(
        f"order_check[{tag}]: retcode={getattr(result, 'retcode', None)} "
        f"comment={getattr(result, 'comment', '')!r} "
        f"margin={getattr(result, 'margin', None)} "
        f"margin_free={getattr(result, 'margin_free', None)} "
        f"last_error={mt5.last_error()}"
    )
    return result


def _check_symbol(mt5, symbol):
    # POSITIONAL arguments — native Windows MetaTrader5 rejects keywords.
    selected = mt5.symbol_select(symbol, True)
    print(f"symbol_select({symbol}, True): {selected} last_error={mt5.last_error()}")

    info = mt5.symbol_info(symbol)
    if info is None:
        print(f"symbol_info({symbol}): None last_error={mt5.last_error()}")
        return
    trade_mode = getattr(info, "trade_mode", None)
    exemode = getattr(info, "trade_exemode", None)
    mask = getattr(info, "filling_mode", None)
    print(
        f"symbol_info: trade_mode={trade_mode} ({TRADE_MODES.get(trade_mode, '?')}) "
        f"trade_exemode={exemode} ({EXEC_MODES.get(exemode, '?')}) "
        f"volume_min={getattr(info, 'volume_min', None)} "
        f"volume_step={getattr(info, 'volume_step', None)} "
        f"volume_max={getattr(info, 'volume_max', None)} "
        f"filling_mode_mask={mask} "
        f"digits={getattr(info, 'digits', None)} "
        f"point={getattr(info, 'point', None)} "
        f"stops_level={getattr(info, 'trade_stops_level', None)}"
    )

    tick = mt5.symbol_info_tick(symbol)
    if tick is None:
        print(f"symbol_info_tick({symbol}): None last_error={mt5.last_error()}")
        return
    print(f"tick: bid={tick.bid} ask={tick.ask}")

    volume = getattr(info, "volume_min", None) or 0.01
    price = tick.ask
    try:
        # POSITIONAL arguments (native Windows package).
        calc = mt5.order_calc_margin(mt5.ORDER_TYPE_BUY, symbol, volume, price)
        print(f"order_calc_margin({symbol}, {volume}, {price}): {calc} last_error={mt5.last_error()}")
    except Exception as exc:
        print(f"order_calc_margin: ERROR {type(exc).__name__}: {exc} last_error={mt5.last_error()}")

    # MARKET execution: RETURN is not allowed. FOK/IOC depend on the mask.
    # mask bits: FOK = 1, IOC = 2.
    modes = _filling_modes(mt5)
    if exemode == 2:
        allowed = []
        for filling, label in modes:
            if label == "FOK" and not (mask & 1):
                continue
            if label == "IOC" and not (mask & 2):
                continue
            if label == "RETURN":
                continue
            allowed.append((filling, label))
        if allowed:
            modes = allowed

    base = {
        "action": mt5.TRADE_ACTION_DEAL,
        "symbol": symbol,
        "volume": volume,
        "type": mt5.ORDER_TYPE_BUY,
    }
    for filling, label in modes:
        variants = [
            ("full", {
                **base,
                "price": price,
                "deviation": 20,
                "magic": 0,
                "comment": "diag check only",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": filling,
            }),
            ("no_price", {
                **base,
                "deviation": 20,
                "magic": 0,
                "comment": "diag check only",
                "type_time": mt5.ORDER_TIME_GTC,
                "type_filling": filling,
            }),
            ("bare", {
                **base,
                "type_filling": filling,
            }),
            ("bare_no_fill", {
                **base,
                "price": price,
            }),
        ]
        for variant, request in variants:
            _show_check(mt5, f"{symbol}/{label}/{variant}", request)


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    symbols = [name.strip() for name in argv if name.strip()] or list(DEFAULT_SYMBOLS)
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
                f"currency={getattr(account, 'currency', None)} "
                f"trade_mode={getattr(account, 'trade_mode', None)} "
                f"margin_mode={getattr(account, 'margin_mode', None)}"
            )

        terminal = mt5.terminal_info()
        if terminal is None:
            print(f"terminal_info: None last_error={mt5.last_error()}")
        else:
            print(
                f"terminal: trade_allowed={getattr(terminal, 'trade_allowed', None)} "
                f"tradeapi_disabled={getattr(terminal, 'tradeapi_disabled', None)} "
                f"connected={getattr(terminal, 'connected', None)} "
                f"dlls_allowed={getattr(terminal, 'dlls_allowed', None)} "
                f"build={getattr(terminal, 'build', None)} "
                f"company={getattr(terminal, 'company', None)}"
            )

        for symbol in symbols:
            print(f"--- symbol: {symbol}")
            _check_symbol(mt5, symbol)

        print("no order was sent (order_check only)")
        return 0
    finally:
        try:
            mt5.shutdown()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
