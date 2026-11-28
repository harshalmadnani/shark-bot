// Test helper: a fake Xade server answering GET /v1/bots/book. No network: global fetch is replaced.
const TOKEN = "test-bot-token";

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** The day before `day`: the server decides on D-1's close and trades on D. */
function dayBefore(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** A book as the server sends it, for today unless told otherwise. */
function engineBook(weights, { mode = "trade", tradeDate = today(), decisionDate = dayBefore(tradeDate) } = {}) {
  return { version: "brake-market", decisionDate, tradeDate, mode, weights, receivedAt: new Date().toISOString() };
}

/**
 * Serves `book` (or a failure) to the bot. Returns the server; set `server.status`, `server.body`
 * or `server.fail` to change the next replies. `server.calls` records every request.
 */
function serveBook(book) {
  process.env.BOT_TOKEN = TOKEN;
  process.env.XADE_API_URL = "https://xade.test";
  const server = { status: 200, body: book, fail: null, calls: [] };
  global.fetch = async (url, options = {}) => {
    server.calls.push({ url: String(url), headers: options.headers || {}, signal: options.signal });
    if (server.fail) throw server.fail;
    const { status, body } = server;
    return { status, ok: status >= 200 && status < 300, json: async () => body };
  };
  return server;
}

/** Eight of the old universe's coins, four long and four short, as a stand-in engine book. A long comes first (min_notional.test.js relies on it). */
const LEGACY_BOOK = { SOL: 0.09, BTC: -0.09, ETH: -0.09, BNB: 0.09, XRP: -0.09, DOGE: 0.09, ADA: -0.09, AAVE: 0.09 };

module.exports = { TOKEN, today, dayBefore, engineBook, serveBook, LEGACY_BOOK };
