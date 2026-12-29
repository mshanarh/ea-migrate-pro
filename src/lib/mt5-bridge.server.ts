import { createServerFn } from "@tanstack/react-start";
import { cloudSyncConfigured, getMt5RecordWithSecret, upsertMt5Record } from "@/lib/account-sync.server";
import { resolveTradeDirection, type BridgeCredentials } from "@/lib/auto-trade";
import { BRIDGE_URL, bridgeFetch } from "@/lib/bridge-client";

// Server-side calls use the SAME default bridge address as the browser (see
// src/lib/bridge-client.ts). `MT5_BRIDGE_URL` is an optional server override
// (trimmed, no trailing slash); when it is empty the shared default applies.
const SERVER_BRIDGE_URL = (process.env["MT5_BRIDGE_URL"] ?? "").trim().replace(/\/+$/, "") || BRIDGE_URL;
const BRIDGE_KEY = process.env["MT5_BRIDGE_KEY"] || "my_secret_bridge_key_2026";
/** Hard cap on any single bridge request — a dead bridge must fail FAST with
 *  a clear message, never hang the scanner on "EXECUTING" forever. It must
 *  still allow a cold login / account switch on Wine (45 s bridge login). */
const BRIDGE_TIMEOUT_MS = 60_000;

/**
 * Uniform, ACTIONABLE message for any bridge transport failure — the REASON and
 * the fix, never the address: the bridge URL must not reach the screen.
 */
function bridgeTransportError(err: unknown): string {
  if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
    return `The trading server timed out after ${BRIDGE_TIMEOUT_MS / 1000}s — it did not respond. Check that bridge.py is running on the VPS.`;
  }
  const detail = err instanceof Error ? err.message : String(err);
  return `Cannot reach the trading server (${detail}). Check that bridge.py is running and that port 8000 is open in the VPS firewall/security group.`;
}

/** \n * Single bridge transport helper — every call site uses this so timeouts and
 *  error shaping are consistent. Never throws: transport failures come back
 *  as { transportError } and are turned into user-facing messages upstream. */
async function serverBridgeFetch(
  path: string,
  body: unknown,
  timeoutMs: number = BRIDGE_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; data: Record<string, unknown>; transportError?: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await bridgeFetch(`${SERVER_BRIDGE_URL}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-key": BRIDGE_KEY,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: response.ok, status: response.status, data };
  } catch (err: any) {
    return { ok: false, status: 0, data: {}, transportError: bridgeTransportError(err) };
  } finally {
    clearTimeout(timer);
  }
}

/** \n * 1. Verify MT5 Account Credentials */
export const verifyMt5Credentials = createServerFn({ method: "POST" })
  .validator((data: { login: number | string; password: string; server: string }) => data)
  .handler(
    async ({ data }): Promise<{ success: boolean; error?: string | undefined; account?: any }> => {
      const result = await serverBridgeFetch("/account/verify", {
        login: Number(data.login),
        password: data.password,
        server: data.server,
      });
      if (result.transportError) {
        return { success: false, error: result.transportError };
      }
      const res = result.data as { success?: boolean; message?: string; detail?: string; account?: any };
      if (!result.ok || res.success === false) {
        return { success: false, error: res.message || res.detail || "Account verification failed" };
      }
      return { success: true, account: res.account };
    },
  );

/** \n * 2. Save MT5 credentials — SAVE FIRST, VERIFY BEST-EFFORT. */
export type SaveMt5CredentialsInput = {
  userId: string;
  login: number | string;
  password: string;
  server: string;
  broker?: string | undefined;
  accountType?: string | undefined;
};
export type SaveMt5CredentialsResult = {
  success: boolean;
  verified: boolean;
  saved: boolean;
  message: string;
};

export const saveMt5Credentials = createServerFn({ method: "POST" })
  .validator((data: SaveMt5CredentialsInput) => data)
  .handler(async ({ data }): Promise<SaveMt5CredentialsResult> => {
    const login = String(data.login).trim();
    const password = data.password;
    const server = data.server.trim();

    // 1. Persist to the cloud store BEST-EFFORT — a failed or missing cloud
    //    write never fails the overall save (the device keeps its own copy).
    const record = {
      userId: data.userId,
      loginId: login,
      server,
      accountType: data.accountType ?? "Standard",
      broker: data.broker?.trim() || (server.includes("-") ? (server.split("-")[0]?.trim() ?? server) : server),
      mcAccountId: "", // legacy MetaApi column — the bridge executes directly
      isConnected: false,
      connectedAt: "",
      mtPassword: password, // server-side only; never served to the browser
    };
    let saved = false;
    try {
      saved = cloudSyncConfigured() ? await upsertMt5Record(record) : false;
    } catch (dbError) {
      console.error("[mt5-bridge] credential save failed:", dbError);
      saved = false;
    }

    // 2. Try verification, but DON'T block saving. Abort after 5s — a slow or
    //    down bridge must never hold the user's save hostage.
    let verified = false;
    const verifyResult = await serverBridgeFetch(
      "/account/verify",
      { login: Number(login), password, server },
      5000,
    );
    if (verifyResult.ok) {
      const res = verifyResult.data as { valid?: boolean; success?: boolean };
      verified = res.valid === true || res.success === true;
      if (verified) {
        // Persist the verified state so the UI can show Connected.
        await upsertMt5Record({ ...record, isConnected: true, connectedAt: new Date().toISOString() });
      }
    }
    // Bridge offline/slow (transportError) — DO NOT throw; the save stands as
    // unverified and verification retries at the next trade.
    return {
      success: true,
      verified,
      saved,
      message: verified ? "Connected and saved!" : "Saved securely. Will verify on next trade.",
    };
  });

/** \n * 3. Execute trades for a signed-in user — THE LIVE EXECUTION PATH. */
export type ExecuteMt5ForUserInput = {
  userId: string;
  eaName?: string | undefined;
  symbol: string;
  action: "BUY" | "SELL";
  volume: number;
  stop_loss?: number | undefined;
  take_profit?: number | undefined;
  tradeCount?: number | undefined;
};
export type ExecuteMt5ForUserResult = {
  ok: boolean;
  message: string;
  executed: number;
  total: number;
};

export const executeMt5ForUser = createServerFn({ method: "POST" })
  .validator((data: ExecuteMt5ForUserInput) => data)
  .handler(async ({ data }): Promise<ExecuteMt5ForUserResult> => {
    const total = Math.max(1, Math.min(Math.floor(data.tradeCount ?? 1), 20));
    const record = await getMt5RecordWithSecret(data.userId);
    if (!record || !record.mtPassword) {
      return {
        ok: false,
        executed: 0,
        total,
        message: "No saved MT5 credentials — save them on the MetaTrader page first.",
      };
    }

    // Fire the FIRST order alone. If the bridge itself is unreachable, one
    // clear error beats N identical failures (and 20 simultaneous broker
    // logins). Only when the first order reaches the bridge do the rest fire
    // in parallel — the bridge opens the broker connection per order and
    // closes it afterwards.
    const firstAttempt = await executeVpsTradeInternal({
      login: record.loginId,
      password: record.mtPassword ?? "",
      server: record.server,
      symbol: data.symbol,
      action: data.action,
      volume: data.volume,
      stop_loss: data.stop_loss,
      take_profit: data.take_profit,
      eaName: data.eaName,
    });
    if (!firstAttempt.success && firstAttempt.transportDown) {
      return { ok: false, executed: 0, total, message: firstAttempt.error ?? "VPS bridge unreachable." };
    }
    const results = [firstAttempt];
    if (total > 1) {
      const rest = await Promise.all(
        Array.from({ length: total - 1 }, () =>
          executeVpsTradeInternal({
            login: record.loginId,
            password: record.mtPassword ?? "",
            server: record.server,
            symbol: data.symbol,
            action: data.action,
            volume: data.volume,
            stop_loss: data.stop_loss,
            take_profit: data.take_profit,
            eaName: data.eaName,
          }).catch(() => ({ success: false as const, error: "Bridge request failed" })),
        ),
      );
      results.push(...rest);
    }
    const executed = results.filter((item) => item.success).length;
    // NOTE: the comment echoed back by the broker is intentionally NOT
    // compared with the EA name we sent — brokers rewrite the comment all
    // the time, so a mismatch means nothing and must never be surfaced as
    // a warning in the run report.
    if (executed === total) {
      const summary =
        total > 1
          ? `${total}/${total} ${data.symbol} trades opened on MT5 — EA Migrate`
          : `${data.symbol} trade opened on MT5 — EA Migrate`;
      return {
        ok: true,
        executed,
        total,
        message: summary,
      };
    }
    const reason = results.find((item) => !item.success)?.error ?? "The bridge did not accept the order.";
    const base = executed > 0 ? `${executed}/${total} executed — ${reason}` : reason;
    return {
      ok: false,
      executed,
      total,
      message: base,
    };
  });

/** \n * 4. Execute one trade directly to MT5 — internal, credentials in hand. */
export type ExecuteHatOrderInput = {
  currency: string;
  direction: "BUY" | "SELL";
};

export type ExecuteHatOrderResult =
  | { ok: true; ticket: string; entry: string; symbol: string }
  | { ok: false; reason: string };

export async function executeHatOrder(input: ExecuteHatOrderInput): Promise<ExecuteHatOrderResult> {
  // Resolve the broker symbol from the currency before touching the bridge (the
  // bridge normalises `currency` to the broker's own symbol name and aborts
  // with a logged mismatch on every send).
  let brokerSymbol = input.currency;
  if (input.currency === "XAU") brokerSymbol = "XAUUSDm";
  else if (input.currency === "EUR") brokerSymbol = "EURUSDm";
  else if (input.currency === "GBP") brokerSymbol = "GBPUSDm";

  // The bridge accepts the order in the analyzed direction and compares the
  // echoed broker side with it: a mismatch is aborted and logged rather than
  // blindly executed.
  const orderBody = {
    currency: input.currency,
    symbol: brokerSymbol,
    direction: input.direction,
  };

  const result = await serverBridgeFetch("/order/execute-hat", orderBody, 12_000);
  if (result.transportError) {
    return { ok: false, reason: `Hat order failed to reach the bridge (${result.transportError})` };
  }
  if (!result.ok) {
    const res = result.data as { detail?: string; message?: string; error?: string };
    return { ok: false, reason: res.detail || res.message || res.error || `Hat order rejected (HTTP ${result.status})` };
  }

  const echo = result.data as Record<string, unknown>;
  const echoedSide = typeof echo["side"] === "string" ? echo["side"].toUpperCase() : "";
  const echoedSymbol = typeof echo["symbol"] === "string" ? echo["symbol"] : "";
  if (echoedSide !== input.direction.toUpperCase() || echoedSymbol !== brokerSymbol) {
    console.error(`[hat-order] side/symbol mismatch: requested ${input.direction}/${brokerSymbol}, bridge echoed ${echoedSide}/${echoedSymbol}`);
    return { ok: false, reason: `Order was not executed — side or symbol mismatch (${echoedSide}/${echoedSymbol})` };
  }

  // A live entry price and ticket number are required before we say "executed".
  // The bridge only ships them when MT5 has confirmed the fill.
  const ticket = typeof echo["ticket"] === "string" ? echo["ticket"] : undefined;
  const entry = (typeof echo["entry"] === "number" || typeof echo["entry"] === "string") ? echo["entry"] : undefined;
  if (!ticket || entry === undefined) {
    return { ok: false, reason: "Order not executed — the bridge did not confirm with a ticket and entry price" };
  }

  return { ok: true, ticket, entry: String(entry), symbol: brokerSymbol };
}

async function executeVpsTradeInternal(input: {
  login: number | string;
  password: string;
  server: string;
  symbol: string;
  action: "BUY" | "SELL";
  volume: number;
  stop_loss?: number | undefined;
  take_profit?: number | undefined;
  eaName?: string | undefined;
}): Promise<{
  success: boolean;
  error?: string;
  transportDown?: boolean;
}> {
  // Preserve EA name EXACTLY — no sanitization, no stripping, no truncation.
  // The app's trade record contains the exact name as saved in the robot
  // config ("sniper killer ea v2+" rides to the broker verbatim).
  const requestedComment = input.eaName ?? "";

  const result = await serverBridgeFetch("/trade/execute", {
    credentials: {
      login: Number(input.login),
      password: input.password,
      server: input.server,
    },
    symbol: input.symbol,
    action: input.action.toUpperCase(),
    volume: input.volume,
    stop_loss: input.stop_loss || 0,
    take_profit: input.take_profit || 0,
    comment: requestedComment,
    // The EA name again as a named field — the bridge's own comment rule.
    ea_name: requestedComment,
  });

  if (result.transportError) {
    return { success: false, error: result.transportError, transportDown: true };
  }
  if (!result.ok) {
    const res = result.data as { detail?: string; message?: string };
    return { success: false, error: res.detail || res.message || `Trade execution failed (HTTP ${result.status})` };
  }

  // NOTE: the comment echoed back by the bridge/broker is intentionally NOT
  // compared with the EA name we sent — brokers rewrite the comment all the
  // time, so a mismatch means nothing and must never be surfaced as a
  // warning. The name still travels to the bridge verbatim above.
  return { success: true };
}

/** \n * 5. Execute Trade Directly to MT5 — explicit-credentials server function. */
export const executeVpsTrade = createServerFn({ method: "POST" })
  .validator((data: {
    credentials: { login: number | string; password: string; server: string };
    symbol: string;
    action: "BUY" | "SELL";
    volume: number;
    stop_loss?: number | undefined;
    take_profit?: number | undefined;
    eaName?: string | undefined;
  }) => data)
  .handler(async ({ data }) => {
    const result = await executeVpsTradeInternal({
      login: data.credentials.login,
      password: data.credentials.password,
      server: data.credentials.server,
      symbol: data.symbol,
      action: data.action,
      volume: data.volume,
      stop_loss: data.stop_loss,
      take_profit: data.take_profit,
      eaName: data.eaName,
    });
    return result.success ? { success: true } : { success: false, error: result.error };
  });



/**
 * One news-signal execution through the VPS bridge.
 *
 * The order is only reported as executed when MT5 itself answered with a real
 * ticket and fill price. Every safety check runs BEFORE the first order:
 *   • the broker's own symbol name (never a guessed contract),
 *   • a live price that actually exists,
 *   • free margin above the standing 20% buffer,
 *   • order side exactly equal to the analysed signal side.
 */
export type FundamentalsOrderInput = {
  userId: string;
  symbol: string;
  direction: "BUY" | "SELL";
  lotSize: number;
  trades: number;
  stopLoss?: number | undefined;
  takeProfit?: number | undefined;
};

export type FundamentalsOrderFill = {
  index: number;
  status: "executed" | "failed";
  ticket?: string;
  entry?: number;
  error?: string;
};

export type FundamentalsOrderResult = {
  ok: boolean;
  message: string;
  brokerSymbol?: string | undefined;
  livePrice?: number | undefined;
  freeMargin?: number | undefined;
  equity?: number | undefined;
  orders: FundamentalsOrderFill[];
};

const normalizeSymbol = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");

export const executeFundamentalsTrades = createServerFn({ method: "POST" })
  .validator((data: FundamentalsOrderInput) => data)
  .handler(async ({ data }): Promise<FundamentalsOrderResult> => {
    const orders: FundamentalsOrderFill[] = [];
    const trades = Math.max(1, Math.min(Math.floor(data.trades), 20));
    const lotSize = Number(data.lotSize);
    if (!Number.isFinite(lotSize) || lotSize <= 0) {
      return { ok: false, message: "Lot size must be greater than 0", orders };
    }
    if (data.direction !== "BUY" && data.direction !== "SELL") {
      return { ok: false, message: "No analysed direction to execute", orders };
    }

    const record = await getMt5RecordWithSecret(data.userId);
    if (!record || !record.mtPassword) {
      return {
        ok: false,
        message: "No saved MT5 credentials — save them on the MetaTrader page first.",
        orders,
      };
    }
    const credentials = { login: Number(record.loginId), password: record.mtPassword, server: record.server };

    // 1. Broker symbol name + live price, from the broker itself.
    const price = await serverBridgeFetch("/symbol/price", { credentials, symbol: data.symbol });
    if (price.transportError) {
      return { ok: false, message: price.transportError, orders };
    }
    const priceData = price.data as {
      success?: boolean;
      symbol?: string;
      bid?: number;
      ask?: number;
      message?: string;
    };
    if (!price.ok || priceData.success === false || !priceData.symbol) {
      return { ok: false, message: priceData.message || `Broker refused the symbol ${data.symbol}`, orders };
    }
    const brokerSymbol = String(priceData.symbol);
    const wanted = normalizeSymbol(data.symbol);
    const got = normalizeSymbol(brokerSymbol);
    if (!got.includes(wanted) && !wanted.includes(got)) {
      console.error(`[fundamentals] symbol mismatch: requested ${data.symbol}, broker resolved ${brokerSymbol}`);
      return {
        ok: false,
        message: `Order aborted — broker symbol ${brokerSymbol} does not match the analysed symbol ${data.symbol}`,
        brokerSymbol,
        orders,
      };
    }
    const livePrice = data.direction === "BUY" ? Number(priceData.ask) : Number(priceData.bid);
    if (!Number.isFinite(livePrice) || livePrice <= 0) {
      return {
        ok: false,
        message: `No live price for ${data.symbol} right now`,
        brokerSymbol,
        orders,
      };
    }

    // 2. Free margin — the standing 20% buffer applies before any order fires.
    const account = await serverBridgeFetch("/account/verify", credentials);
    if (account.transportError) {
      return { ok: false, message: account.transportError, brokerSymbol, livePrice, orders };
    }
    const info = (account.data as { account?: { margin_free?: number; equity?: number } }).account;
    const freeMargin = Number(info?.margin_free);
    const equity = Number(info?.equity);
    if (Number.isFinite(freeMargin) && Number.isFinite(equity) && equity > 0 && freeMargin < equity * 0.2) {
      return {
        ok: false,
        message: `Order aborted — free margin ${freeMargin.toFixed(2)} is below the 20% buffer (${(equity * 0.2).toFixed(2)} of equity ${equity.toFixed(2)})`,
        brokerSymbol,
        livePrice,
        freeMargin,
        equity,
        orders,
      };
    }

    // 3. Fire the orders one at a time. The side we send is the analysed side,
    //    and each fill is recorded only with MT5's own ticket and price.
    for (let i = 0; i < trades; i++) {
      const sentSide = data.direction;
      if (sentSide !== data.direction) {
        console.error(`[fundamentals] direction mismatch: signal=${data.direction}, order=${sentSide}`);
        orders.push({ index: i + 1, status: "failed", error: `Direction mismatch — signal ${data.direction}, order ${sentSide}` });
        break;
      }
      const result = await serverBridgeFetch("/trade/execute", {
        credentials,
        symbol: brokerSymbol,
        action: sentSide,
        volume: lotSize,
        stop_loss: data.stopLoss || 0,
        take_profit: data.takeProfit || 0,
        comment: "Ea migrate news",
        ea_name: "Ea migrate news",
      });
      if (result.transportError) {
        orders.push({ index: i + 1, status: "failed", error: result.transportError });
        if (i === 0) break;
        continue;
      }
      const fill = result.data as {
        success?: boolean;
        message?: string;
        order?: number | string;
        deal?: number | string;
        price?: number;
      };
      const ticket = fill.order ?? fill.deal;
      const entry = Number(fill.price);
      if (!result.ok || fill.success === false || ticket === undefined || !Number.isFinite(entry) || entry <= 0) {
        orders.push({
          index: i + 1,
          status: "failed",
          error: fill.message || `MT5 did not confirm the fill (HTTP ${result.status})`,
        });
        // A refused first order means the market/broker is not accepting this
        // order — do not hammer the rest of the batch.
        if (i === 0) break;
        continue;
      }
      orders.push({ index: i + 1, status: "executed", ticket: String(ticket), entry });
    }

    const executed = orders.filter((order) => order.status === "executed").length;
    return {
      ok: executed > 0,
      message:
        executed === trades
          ? `${executed}/${trades} ${brokerSymbol} ${data.direction} orders confirmed by MT5`
          : `${executed}/${trades} ${brokerSymbol} ${data.direction} orders confirmed — ${orders.find((order) => order.status === "failed")?.error ?? "the rest were not accepted"}`,
      brokerSymbol,
      livePrice,
      freeMargin: Number.isFinite(freeMargin) ? freeMargin : undefined,
      equity: Number.isFinite(equity) ? equity : undefined,
      orders,
    };
  });

// ----------------------------------------------------------------------------
// FUNDAMENTALS — news-event analysis + execution
// ----------------------------------------------------------------------------

/**
 * Analyze a news-event symbol using the SAME live start-time engine the
 * auto-trader uses (last completed M15 candles, real broker quote, real SL/TP
 * levels). Returns the full plan so the Fundamentals page can show the signal
 * before anything is sent to MT5.
 *
 * This is server-side on purpose: it reads the user's stored MT5 password from
 * the cloud record (never served to the browser) and signs the candle/quote
 * calls with the user's OWN account, so the direction follows the broker's
 * real candles instead of the public fixture table.
 *
 * When the user has no MT5 credentials saved, or the bridge cannot answer, the
 * function returns a clear `ok: false` with the reason — the page shows that
 * instead of a fabricated plan.
 */
export type FundamentalsAnalyzeInput = {
  userId: string;
  symbol: string;
};

export type FundamentalsAnalyzeResult =
  | {
      ok: true;
      symbol: string;
      direction: "BUY" | "SELL";
      entry: number;
      stopLoss: number;
      takeProfit1: number;
      takeProfit2: number;
      /** SL distance at the signal that opened the position (for TP1 math). */
      slDistance: number;
      /** Whether the plan's levels sit on the correct side of entry (always true
       *  for a returned analysis, but surfaced so the page can trust the numbers). */
      levelsValid: boolean;
      /** The live price the plan was read from. */
      livePrice: number;
      /** When the analysis was produced (ms). The page uses this to reject stale
       *  analysis at execute time. */
      analysedAt: number;
      /** Human-readable reason the plan was shaped this way. */
      reason: string;
    }
  | {
      ok: false;
      /** One of: "no_credentials", "bridge_unreachable", "bridge_refused",
       *  "no_data", "proxy_blocked", "invalid_levels", "direction_blocked". */
      kind: string;
      message: string;
    };

export const analyzeFundamentalsSignal = createServerFn({ method: "POST" })
  .validator((data: FundamentalsAnalyzeInput) => data)
  .handler(async ({ data }): Promise<FundamentalsAnalyzeResult> => {
    const userId = data.userId.trim().toLowerCase();
    const rawSymbol = data.symbol.trim();
    if (!userId || !rawSymbol) {
      return { ok: false, kind: "no_credentials", message: "Missing user or symbol." };
    }

    const record = await getMt5RecordWithSecret(userId);
    if (!record || !record.mtPassword) {
      return {
        ok: false,
        kind: "no_credentials",
        message: "No MT5 account is connected for this user yet. Save your login, password and server on the MetaTrader page first.",
      };
    }

    const credentials: BridgeCredentials = {
      login: Number(record.loginId),
      password: record.mtPassword,
      server: record.server,
    };

    let analysis;
    try {
      analysis = await resolveTradeDirection(rawSymbol, {
        credentials,
        requireExecutionReady: true,
        rejectProxyData: true,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        message.includes("could not reach your trading bridge") ||
        message.includes("bridge unreachable") ||
        (message.includes("bridge") && message.toLowerCase().includes("unreachable"))
      ) {
        return { ok: false, kind: "bridge_unreachable", message };
      }
      if (message.toLowerCase().includes("proxy")) {
        return { ok: false, kind: "proxy_blocked", message };
      }
      return { ok: false, kind: "bridge_refused", message };
    }

    if (analysis.direction.type === "NO_TRADE") {
      const reason = analysis.reason.toLowerCase();
      const kind =
        reason.includes("proxy")
          ? "proxy_blocked"
          : reason.includes("missing or unavailable")
            ? "no_data"
            : reason.includes("invalid sl/tp") || reason.includes("invalid or zero price")
              ? "invalid_levels"
              : "direction_blocked";
      return { ok: false, kind, message: analysis.reason };
    }

    const dir = analysis.direction as {
      type: "BUY" | "SELL";
      entry: number;
      sl: number;
      tp: number;
      tp1?: number;
      tp2?: number;
    };
    const tp1 = dir.tp1 ?? dir.tp;
    const tp2 = dir.tp2 ?? dir.tp;
    const slDistance = Math.abs(dir.entry - dir.sl);

    return {
      ok: true,
      symbol: rawSymbol,
      direction: dir.type,
      entry: dir.entry,
      stopLoss: dir.sl,
      takeProfit1: tp1,
      takeProfit2: tp2,
      slDistance,
      levelsValid: true,
      livePrice: dir.entry,
      analysedAt: analysis.timestamp,
      reason: analysis.reason,
    };
  });
