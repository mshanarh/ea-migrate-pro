/**
 * AI CHART ANALYSIS — the vision model, server-side only.
 *
 * The browser sends the uploaded screenshot; the key that calls the model
 * lives here, in `OPENAI_API_KEY`, and never reaches the client. When no key is
 * configured the handler says exactly that instead of failing vaguely.
 *
 * The model is asked for strict JSON and the answer is checked here: a side is
 * only returned when the levels are on the correct side of the entry, and an
 * unreadable chart becomes NO_TRADE with a reason rather than a forced side.
 */
type ApiRequest = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
};
type ApiResponse = {
  status(code: number): ApiResponse;
  json(body: unknown): void;
  setHeader(name: string, value: string): void;
};

const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
const MODEL = process.env["OPENAI_VISION_MODEL"]?.trim() || "gpt-4o-mini";
const REQUEST_TIMEOUT_MS = 45_000;

const PROMPT = `You are a professional trading chart analyst. Read the attached screenshot of a MetaTrader 5 chart.

Return STRICT JSON with exactly these fields:
{
  "readable": boolean,
  "symbol": string,            // the instrument shown, e.g. "XAUUSD", "US30", "BTCUSD", "EURUSD"
  "timeframe": string,         // "M1" | "M5" | "M15" | "M30" | "H1" | "H4" | "D1"
  "price": number,             // the current price on the chart
  "direction": "BUY" | "SELL" | "NO_TRADE",
  "confidence": "low" | "medium" | "high",
  "summary": string,           // ONE sentence
  "analysis": string,          // one detailed paragraph: trend, support/resistance WITH prices, candle behaviour, momentum
  "entry": number,
  "stopLoss": number,
  "takeProfit1": number,
  "takeProfit2": number,
  "takeProfit3": number,
  "noTradeReason": string      // only when direction is NO_TRADE
}

Rules:
- Decide the direction from the chart itself. Never default to BUY or SELL.
- If the chart is unclear, the symbol is unreadable, or the signals conflict, return "NO_TRADE" and explain in noTradeReason.
- stopLoss must be BELOW entry for BUY and ABOVE entry for SELL.
- takeProfit1/2/3 must be ABOVE entry for BUY and BELOW entry for SELL, increasing in distance.
- Use real prices visible on the chart for entry, stop and targets.
- Reply with JSON only.`;

type ModelReply = {
  readable?: unknown;
  symbol?: unknown;
  timeframe?: unknown;
  price?: unknown;
  direction?: unknown;
  confidence?: unknown;
  summary?: unknown;
  analysis?: unknown;
  entry?: unknown;
  stopLoss?: unknown;
  takeProfit1?: unknown;
  takeProfit2?: unknown;
  takeProfit3?: unknown;
  noTradeReason?: unknown;
};

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

export default async function handler(request: ApiRequest, response: ApiResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  if (request.method !== "POST") {
    response.status(405).json({ ok: false, error: "Use POST." });
    return;
  }

  const apiKey = process.env["OPENAI_API_KEY"]?.trim();
  if (!apiKey) {
    response.status(503).json({
      ok: false,
      error:
        "AI analysis is not configured on the server — set OPENAI_API_KEY in the deployment environment.",
    });
    return;
  }

  const body = (request.body ?? {}) as Record<string, unknown>;
  const image = typeof body["image"] === "string" ? body["image"] : "";
  if (!image.startsWith("data:image/")) {
    response.status(400).json({ ok: false, error: "No chart image was uploaded." });
    return;
  }
  // Vercel caps the request body; a chart pasted straight from the gallery can
  // exceed it. The client downsizes, and this is the honest backstop.
  if (image.length > 6_000_000) {
    response.status(413).json({ ok: false, error: "The chart image is too large — use a smaller screenshot." });
    return;
  }
  const hint = typeof body["symbolHint"] === "string" ? body["symbolHint"].trim() : "";

  let upstream: Response;
  try {
    upstream = await fetch(OPENAI_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: PROMPT },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: hint
                  ? `The trader says the symbol may be "${hint}". Read it from the chart and correct it if needed.`
                  : "Read the chart and analyse it.",
              },
              { type: "image_url", image_url: { url: image } },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut =
      error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");
    response.status(504).json({
      ok: false,
      error: timedOut
        ? `The AI model did not answer within ${REQUEST_TIMEOUT_MS / 1000}s — try again.`
        : `Could not reach the AI model — ${error instanceof Error ? error.message : String(error)}`,
    });
    return;
  }

  const payload = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
  if (!upstream.ok) {
    const detail =
      (payload["error"] as Record<string, unknown> | undefined)?.["message"] ??
      `The AI model refused the request (HTTP ${upstream.status}).`;
    response.status(502).json({ ok: false, error: String(detail) });
    return;
  }

  const content = (
    (payload["choices"] as Array<{ message?: { content?: string } }> | undefined)?.[0]?.message?.content ?? ""
  ).trim();
  let parsed: ModelReply;
  try {
    parsed = JSON.parse(content) as ModelReply;
  } catch {
    response.status(502).json({ ok: false, error: "The AI model returned a reply that was not JSON — try again." });
    return;
  }

  const symbol = str(parsed.symbol);
  const timeframe = str(parsed.timeframe) || "—";
  const price = num(parsed.price);
  const rawDirection = str(parsed.direction).toUpperCase();
  const direction = rawDirection === "BUY" || rawDirection === "SELL" ? rawDirection : "NO_TRADE";
  const confidenceRaw = str(parsed.confidence).toLowerCase();
  const confidence =
    confidenceRaw === "low" || confidenceRaw === "medium" || confidenceRaw === "high" ? confidenceRaw : "low";
  const summary = str(parsed.summary);
  const analysis = str(parsed.analysis);
  const entry = num(parsed.entry);
  const stopLoss = num(parsed.stopLoss);
  const takeProfit1 = num(parsed.takeProfit1);
  const takeProfit2 = num(parsed.takeProfit2);
  const takeProfit3 = num(parsed.takeProfit3);
  const noTradeReason = str(parsed.noTradeReason);

  if (!symbol) {
    response.json({ ok: true, result: { symbol: "", timeframe, price, direction: "NO_TRADE", confidence, summary, analysis, noTradeReason: "The symbol could not be read from the chart — pick or type it." } });
    return;
  }

  if (direction !== "NO_TRADE") {
    const levelsValid =
      entry !== null &&
      entry > 0 &&
      stopLoss !== null &&
      takeProfit1 !== null &&
      takeProfit2 !== null &&
      takeProfit3 !== null &&
      (direction === "BUY"
        ? stopLoss < entry && takeProfit1 > entry && takeProfit2 > entry && takeProfit3 > entry
        : stopLoss > entry && takeProfit1 < entry && takeProfit2 < entry && takeProfit3 < entry);
    if (!levelsValid) {
      response.json({
        ok: true,
        result: {
          symbol,
          timeframe,
          price,
          direction: "NO_TRADE",
          confidence: "low",
          summary,
          analysis,
          noTradeReason: "The model's entry, stop and targets were not consistent with its direction.",
        },
      });
      return;
    }
  }

  response.json({
    ok: true,
    result: {
      symbol,
      timeframe,
      price,
      direction,
      confidence,
      summary,
      analysis,
      entry,
      stopLoss,
      takeProfit1,
      takeProfit2,
      takeProfit3,
      noTradeReason:
        direction === "NO_TRADE"
          ? noTradeReason || "The chart was not clear enough for a trade."
          : "",
    },
  });
}
