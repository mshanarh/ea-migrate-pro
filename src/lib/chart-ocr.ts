/**
 * ON-DEVICE CHART OCR — tesseract.js, in the browser.
 *
 * The trader's screenshot is read on the phone (or desktop browser) with no
 * server request, no API key and no third party seeing the image. The worker,
 * its WASM core and the English model are fetched once from the public
 * tesseract.js CDN and then reused for the rest of the session.
 *
 * What is extracted is only the header text a chart already prints:
 *   "BTCUSD · M15"  →  symbol BTCUSD, timeframe M15
 * When it cannot be read confidently the caller keeps the fields editable — a
 * screenshot is optional for the scanner.
 */
import type { ScannerTimeframe } from "./scanner-analysis";
import { SCANNER_TIMEFRAMES } from "./scanner-analysis";

type TesseractWorker = {
  recognize: (image: Blob | string) => Promise<{ data: { text: string } }>;
};

let workerPromise: Promise<TesseractWorker> | null = null;
let progressListener: ((progress: number) => void) | null = null;

async function getWorker(): Promise<TesseractWorker> {
  if (!workerPromise) {
    workerPromise = (async () => {
      const { createWorker } = await import("tesseract.js");
      return (await createWorker("eng", 1, {
        logger: (message: { status: string; progress: number }) => {
          if (message.status === "recognizing text" && typeof message.progress === "number") {
            progressListener?.(message.progress);
          }
        },
      })) as unknown as TesseractWorker;
    })().catch((error: unknown) => {
      workerPromise = null;
      throw error;
    });
  }
  return workerPromise;
}

/** Drop the worker's heavy state when the page unmounts. */
export async function disposeChartOcr(): Promise<void> {
  const pending = workerPromise;
  workerPromise = null;
  progressListener = null;
  if (!pending) return;
  try {
    const worker = (await pending) as TesseractWorker & { terminate?: () => Promise<unknown> };
    await worker.terminate?.();
  } catch {
    /* the worker never started — nothing to release */
  }
}

/** A phone screenshot is large; OCR only needs a readable, high-contrast copy. */
async function prepareImage(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  const maxSide = 1600;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This device could not read the image.");
  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();

  const image = context.getImageData(0, 0, width, height);
  const pixels = image.data;
  // Chart screenshots are usually light text on a dark plate; tesseract reads
  // dark text on light far better, so invert a dark image and raise contrast.
  let luminance = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    luminance += 0.299 * (pixels[i] ?? 0) + 0.587 * (pixels[i + 1] ?? 0) + 0.114 * (pixels[i + 2] ?? 0);
  }
  const dark = luminance / (pixels.length / 4) < 128;
  for (let i = 0; i < pixels.length; i += 4) {
    let grey = 0.299 * (pixels[i] ?? 0) + 0.587 * (pixels[i + 1] ?? 0) + 0.114 * (pixels[i + 2] ?? 0);
    if (dark) grey = 255 - grey;
    // Contrast around mid-grey keeps thin chart text from disappearing.
    grey = Math.max(0, Math.min(255, (grey - 128) * 1.35 + 128));
    pixels[i] = grey;
    pixels[i + 1] = grey;
    pixels[i + 2] = grey;
  }
  context.putImageData(image, 0, 0);

  return await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("Could not prepare the image."))), "image/png");
  });
}

const TIMEFRAME_PATTERNS: Array<{ timeframe: ScannerTimeframe; pattern: RegExp }> = SCANNER_TIMEFRAMES.map(
  (timeframe) => ({ timeframe, pattern: new RegExp(`\\b${timeframe}\\b`, "i") }),
).reverse();

/** Read "M15" / "15m" / "H1" out of the OCR text. */
export function parseTimeframe(text: string): ScannerTimeframe | null {
  for (const { timeframe, pattern } of TIMEFRAME_PATTERNS) {
    if (pattern.test(text)) return timeframe;
  }
  const bridgeStyle = text.match(/\b(\d{1,2})\s*(m|min|h|hr|d|day)\b/i);
  if (bridgeStyle) {
    const amount = Number(bridgeStyle[1]);
    const unit = (bridgeStyle[2] ?? "").toLowerCase();
    if (unit.startsWith("m")) return amount === 1 ? "M1" : amount === 5 ? "M5" : amount === 15 ? "M15" : amount === 30 ? "M30" : null;
    if (unit.startsWith("h")) return amount === 1 ? "H1" : amount === 4 ? "H4" : null;
    if (unit.startsWith("d")) return "D1";
  }
  return null;
}

const NOT_A_SYMBOL = new Set([
  "MT4",
  "MT5",
  "BUY",
  "SELL",
  "STOP",
  "LIMIT",
  "LONG",
  "SHORT",
  "OPEN",
  "HIGH",
  "LOW",
  "CLOSE",
  "PRICE",
  "CHART",
  "SYMBOL",
  "TIME",
  "TRADE",
  "PROFIT",
  "LOSS",
  "ORDER",
  "MARKET",
  "OANDA",
  "FOREX",
  "METATRADER",
  "ACCOUNT",
  "BALANCE",
  "EQUITY",
  "TICK",
  "BID",
  "ASK",
]);

/**
 * The symbol printed in the header. Known broker names win (an exact match on a
 * real instrument is never a coincidence); otherwise the best uppercase ticker
 * near the top of the screenshot is taken.
 */
export function parseSymbol(text: string, knownSymbols: string[] = []): string {
  const upper = text.toUpperCase();
  const compact = upper.replace(/[^A-Z0-9]/g, "");

  const known = knownSymbols
    .map((symbol) => ({ symbol, compact: symbol.toUpperCase().replace(/[^A-Z0-9]/g, "") }))
    .filter((entry) => entry.compact.length >= 5)
    .sort((a, b) => b.compact.length - a.compact.length);
  for (const entry of known) {
    if (compact.includes(entry.compact)) return entry.symbol;
  }

  const lines = upper
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8);
  let bestSymbol = "";
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const timeframeHere = parseTimeframe(line) !== null;
    for (const match of line.matchAll(/\b[A-Z]{2,8}(?:[._-]?[A-Z0-9]{1,4})?\b/g)) {
      const raw = match[0];
      if (raw.length < 4) continue;
      if (SCANNER_TIMEFRAMES.includes(raw as ScannerTimeframe)) continue;
      if (NOT_A_SYMBOL.has(raw)) continue;
      if (/^\d/.test(raw)) continue;
      const score =
        (timeframeHere ? 3 : 0) +
        (index < 3 ? 2 : 0) +
        (/\d/.test(raw) ? 1 : 0) +
        (raw.length >= 5 ? 1 : 0) -
        index * 0.25;
      if (score > bestScore) {
        bestScore = score;
        bestSymbol = raw;
      }
    }
  }
  return bestSymbol;
}

export type ChartOcrResult = {
  text: string;
  symbol: string;
  timeframe: ScannerTimeframe | null;
};

/** Read the header of an uploaded chart on this device. */
export async function readChartImage(
  file: File,
  knownSymbols: string[],
  onProgress?: (progress: number) => void,
): Promise<ChartOcrResult> {
  progressListener = onProgress ?? null;
  try {
    const image = await prepareImage(file);
    const worker = await getWorker();
    const { data } = await worker.recognize(image);
    const text = data.text ?? "";
    return {
      text,
      symbol: parseSymbol(text, knownSymbols),
      timeframe: parseTimeframe(text),
    };
  } finally {
    progressListener = null;
  }
}
