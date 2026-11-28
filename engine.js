/**
 * The engine's daily book, fetched from Xade's server (agent-station GET /v1/bots/book).
 * The bot no longer computes its own weights; it trades this book.
 *
 * Auth: the same BOT_TOKEN this bot checks on its own routes. Xade's server calls /admin/overview
 * with that value, and the book route accepts it back.
 */
const { RULES } = require("./book");

const DEFAULT_API_URL = "https://api.xade.xyz";
const TIMEOUT_MS = 10_000;
const MODES = new Set(["trade", "hold", "reduce_only", "flatten"]);

function apiUrl() {
  return String(process.env.XADE_API_URL || DEFAULT_API_URL).replace(/\/+$/, "");
}

/**
 * Checks the reply body. Weights are signed fractions of equity keyed by Lighter coin names.
 * Anything malformed is refused whole, never traded in part.
 */
function parseBook(body) {
  if (!body || typeof body !== "object") return { error: "book reply is not an object" };
  const { version, decisionDate, tradeDate, mode, weights } = body;
  if (typeof tradeDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(tradeDate)) return { error: "book has no tradeDate" };
  // decisionDate is the book's key: an account is due until it has traded this decisionDate.
  if (typeof decisionDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(decisionDate)) return { error: "book has no decisionDate" };
  if (!MODES.has(mode)) return { error: `book has unknown mode ${JSON.stringify(mode)}` };
  if (!weights || typeof weights !== "object" || Array.isArray(weights)) return { error: "book has no weights" };
  const clean = {};
  for (const [coin, value] of Object.entries(weights)) {
    if (!/^[A-Za-z0-9]{1,30}$/.test(coin)) return { error: `book has a bad coin name ${JSON.stringify(coin)}` };
    if (typeof value !== "number" || !Number.isFinite(value)) return { error: `book weight for ${coin} is not a number` };
    if (value !== 0) clean[coin.toUpperCase()] = value;
  }
  const gross = Object.values(clean).reduce((sum, w) => sum + Math.abs(w), 0);
  if (gross > RULES.maxGross) return { error: `book gross ${gross} is above the ${RULES.maxGross}x ceiling` };
  return {
    book: {
      version: typeof version === "string" ? version : null,
      decisionDate,
      tradeDate,
      mode,
      weights: clean,
      receivedAt: typeof body.receivedAt === "string" ? body.receivedAt : null,
    },
  };
}

/**
 * Fetches the book once. Returns { book } or { error }. Never throws, never logs the token.
 * 401, 404 NO_BOOK, 503 BOOK_UNUSABLE, a timeout or a network error all come back as { error }.
 */
async function fetchBook() {
  const token = process.env.BOT_TOKEN || "";
  if (!token) return { error: "BOT_TOKEN is not set, cannot fetch the engine book" };
  let response;
  try {
    response = await fetch(`${apiUrl()}/v1/bots/book`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    return { error: `engine book request failed: ${error.name === "TimeoutError" ? "timed out" : error.message}` };
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.status !== 200) {
    const code = body && typeof body === "object" ? body.code || body.error || "" : "";
    return { error: `engine book HTTP ${response.status}${code ? ` ${code}` : ""}` };
  }
  const parsed = parseBook(body);
  return parsed.error ? { error: `engine book unusable: ${parsed.error}` } : parsed;
}

/**
 * Fetches the book and checks it is for `today` (the bot's UTC rebalance day).
 * Returns { book } when it can be traded today, or { skip } with a one-line reason.
 */
async function bookForDay(today) {
  const { book, error } = await fetchBook();
  if (error) return { skip: error };
  if (book.tradeDate !== today) return { skip: `engine book not ready yet: tradeDate ${book.tradeDate}, today ${today}` };
  return { book };
}

/**
 * Shark symbol for a Lighter coin name, or null when Shark does not list it.
 *
 * The weight is a fraction of equity, so it carries no unit. The bot sizes with Shark's own price
 * for the Shark symbol, and that price is per Shark's quantity unit (1000PEPEUSDT trades in lots
 * of 1000 PEPE, priced per 1000 PEPE). So whichever of the 1000-prefixed or plain names Shark lists,
 * quantity = weight x equity / price is in that contract's own unit and needs no extra factor.
 */
function sharkSymbol(coin, contracts) {
  const name = String(coin || "").toUpperCase();
  if (!name) return null;
  const candidates = [`${name}USDT`];
  if (/^1000[A-Z]/.test(name)) candidates.push(`${name.slice(4)}USDT`);
  else candidates.push(`1000${name}USDT`);
  for (const symbol of candidates) if (contracts.has(symbol)) return symbol;
  return null;
}

module.exports = { fetchBook, bookForDay, parseBook, sharkSymbol, apiUrl, DEFAULT_API_URL, TIMEOUT_MS };
