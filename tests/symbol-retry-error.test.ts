import { describe, it, expect } from "vitest";
import { chooseSymbolRetryError, isSymbolNotFoundMessage } from "../src/lib/bridge-client";

const notFound = (symbol: string) =>
  `Couldn't match that symbol on your broker under any known name — bridge said: Symbol ${symbol} not found on this broker (POST https://bridge/trade/execute)`;
const realOrderError =
  "The broker rejected the order — check the lot size and try again. · MT5 code 10014 (POST https://bridge/trade/execute)";

describe("symbol retry error choice", () => {
  it("classifies only real not-found messages as symbol-not-found", () => {
    expect(isSymbolNotFoundMessage(notFound("BTCUSD.z"))).toBe(true);
    expect(isSymbolNotFoundMessage("Symbol BTCUSDm not found on this broker")).toBe(true);
    expect(isSymbolNotFoundMessage(realOrderError)).toBe(false);
    expect(
      isSymbolNotFoundMessage(
        "The broker rejected the request as invalid — often a wrong/renamed symbol or bad price. Check the exact symbol name in your MT5 app.",
      ),
    ).toBe(false);
    expect(isSymbolNotFoundMessage("Invalid stops — the SL/TP sit inside the broker's minimum stop distance.")).toBe(false);
    expect(isSymbolNotFoundMessage("Not enough free margin — lower the lot size or the number of trades.")).toBe(false);
  });

  it("keeps the exact symbol's real error over fallback not-found errors", () => {
    const exact = new Error("Not enough free margin · MT5 code 10019");
    const fallback = new Error(notFound("BTCUSD.z"));
    expect(
      chooseSymbolRetryError(
        { raw: exact.message, error: exact },
        [{ raw: fallback.message, error: fallback }],
      ),
    ).toBe(exact);
  });

  it("keeps a fallback symbol's real error when the exact name was not found", () => {
    const exact = new Error(notFound("BTCUSD"));
    const real = new Error(realOrderError);
    const other = new Error(notFound("BTCUSD.z"));
    expect(
      chooseSymbolRetryError(
        { raw: exact.message, error: exact },
        [
          { raw: real.message, error: real },
          { raw: other.message, error: other },
        ],
      ),
    ).toBe(real);
  });

  it("shows not-found only when every name was really not found", () => {
    const exact = new Error(notFound("BTCUSD"));
    const last = new Error(notFound("BTCUSD.z"));
    expect(
      chooseSymbolRetryError(
        { raw: exact.message, error: exact },
        [{ raw: last.message, error: last }],
      ),
    ).toBe(last);
    expect(chooseSymbolRetryError({ raw: exact.message, error: exact }, [])).toBe(exact);
  });
});
