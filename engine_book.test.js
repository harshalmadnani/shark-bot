// The bot trades the engine's daily book (GET /v1/bots/book) instead of computing its own.
// No network: https.request (Shark) and fetch (Xade) are both replaced with fakes.
const test = require("node:test");
const assert = require("node:assert/strict");
const https = require("https");
const { EventEmitter } = require("events");
const store = require("./store");
const rb = require("./rebalance");
const engine = require("./engine");
const { serveBook, engineBook, today, dayBefore, TOKEN } = require("./fake_engine");

const decided = () => dayBefore(today()); // the current book's decisionDate

const ID = "4d39ae0d-1111-2222-3333-444455556666";
const OTHER = "9a8b7c6d-1111-2222-3333-444455556666";
const DAY = 86_400_000;
const RATE = 106; // INR per USDT

// The real book for 2026-11-28 (gross 0.9). Shark lists all but CASHCAT.
const REAL = {
  APT: -0.09, ARB: -0.09, BCH: 0.09, BTC: -0.09, CRV: -0.09,
  JUP: 0.09, VVV: 0.09, XPL: 0.09, CASHCAT: 0.09, "1000PEPE": -0.09,
};

// USDT prices. 1000PEPEUSDT is priced per 1000 PEPE, as on Shark.
const PRICES = {
  APTUSDT: 6, ARBUSDT: 0.4, BCHUSDT: 480, BTCUSDT: 95000, CRVUSDT: 0.8, JUPUSDT: 0.9,
  VVVUSDT: 4.25, XPLUSDT: 0.5, "1000PEPEUSDT": 0.0123, ETHUSDT: 3500, WIFUSDT: 2, XYZUSDT: 1,
};
const PRECISION = { BTCUSDT: 3, BCHUSDT: 2, ETHUSDT: 3, VVVUSDT: 2, APTUSDT: 1, "1000PEPEUSDT": 0 };

function candles(price) {
  const start = Math.floor(Date.now() / DAY) * DAY;
  return [3, 2, 1].map((d) => ({ startTime: start - d * DAY, endTime: start - (d - 1) * DAY - 1, open: String(price), close: String(price) }))
    .concat([{ startTime: start, endTime: start + DAY - 1, open: "1", close: "1" }]); // today's open candle, ignored
}

/** A fake Shark. Positions are { contractPair, quantity, positionType }. */
function exchange({ wallet = { walletBalance: "100000" }, positions = [], noPrice = [] } = {}) {
  const state = { positions: positions.map((p) => ({ ...p })), orders: [], calls: [] };
  const signed = (symbol) => {
    const row = state.positions.find((x) => x.contractPair === symbol);
    if (!row) return 0;
    return row.positionType === "SHORT" ? -Number(row.quantity) : Number(row.quantity);
  };
  function reply(path, body) {
    const p = path.split("?")[0];
    const params = body ? JSON.parse(body) : {};
    state.calls.push(p);
    if (p === "/v1/wallet/futures-wallet/details") return [200, state.wallet || wallet];
    if (p === "/v1/exchange/exchangeInfo") {
      return [200, {
        contracts: Object.keys(PRICES).map((name) => ({
          name, quantityPrecision: PRECISION[name] ?? 1, maxLeverage: 20,
          filters: [{ filterType: "MARKET_QTY_SIZE", minQty: "0.001" }, { filterType: "MIN_NOTIONAL", notional: "1" }],
        })),
        conversionRates: { INR_MARGIN_USDT: RATE },
      }];
    }
    if (p === "/v1/market/klines") {
      if (noPrice.includes(params.pair) || !PRICES[params.pair]) return [500, { message: "no candles" }];
      return [200, candles(PRICES[params.pair])];
    }
    if (p === "/v1/positions/OPEN") return [200, state.positions.filter((x) => Number(x.quantity) > 0)];
    if (p === "/v1/exchange/update/preference" || p === "/v1/exchange/update/leverage") return [200, {}];
    if (p === "/v1/order/place-order") {
      state.orders.push(params);
      const next = +(signed(params.symbol) + (params.side === "BUY" ? params.quantity : -params.quantity)).toFixed(8);
      state.positions = state.positions.filter((x) => x.contractPair !== params.symbol);
      if (next !== 0) state.positions.push({ contractPair: params.symbol, quantity: String(Math.abs(next)), positionType: next > 0 ? "LONG" : "SHORT" });
      return [200, { orderId: state.orders.length }];
    }
    return [404, { message: `not mocked ${p}` }];
  }
  https.request = (options, callback) => {
    const req = new EventEmitter();
    let body = "";
    req.write = (chunk) => { body += chunk; };
    req.end = () => setImmediate(() => {
      const [status, data] = reply(options.path, body);
      const res = new EventEmitter();
      res.statusCode = status;
      callback(res);
      res.emit("data", JSON.stringify(data));
      res.emit("end");
    });
    return req;
  };
  state.signed = signed;
  return state;
}

/** In-memory accounts table. markRun keeps last_book_date when given none, as the SQL does. */
function accounts(rows = [{}], { traded = [] } = {}) {
  const db = new Map();
  const activity = [];
  rows.forEach((overrides, i) => {
    const id = overrides.id || (i === 0 ? ID : OTHER);
    db.set(id, { id, book: "alpha", owner_id: "did:privy:x", api_key: "FAKEKEYFAKEKEYFAKE", peak_equity: 100000, last_rebalance_day: null, last_book_date: null, halted: false, ...overrides });
  });
  store.getAccount = async (id) => (db.has(id) ? { ...db.get(id) } : null);
  store.listTradable = async () => [...db.values()].filter((row) => !row.halted).map((row) => ({ ...row }));
  store.secretOf = async () => "FAKESECRETFAKESECRET";
  store.tradedSymbols = async () => traded;
  store.recordActivity = async (event) => { activity.push(event); };
  store.markRun = async (id, m) => Object.assign(db.get(id), {
    peak_equity: m.peakEquity, last_rebalance_day: m.lastRebalanceDay, halted: m.halted, last_error: m.lastError,
    last_book_date: m.lastBookDate ?? db.get(id).last_book_date,
  });
  return { row: (id = ID) => db.get(id), activity };
}

const pos = (symbol, qty) => ({ contractPair: symbol, quantity: String(Math.abs(qty)), positionType: qty > 0 ? "LONG" : "SHORT" });

test("the book is traded: orders toward its weights, a coin that left the book is closed, the user's own coin is left alone", async () => {
  const server = serveBook(engineBook(REAL));
  const state = exchange({ positions: [pos("ETHUSDT", 2), pos("WIFUSDT", -50), pos("XYZUSDT", 7)] });
  const db = accounts([{}], { traded: ["WIFUSDT"] }); // the bot opened WIF from an earlier book
  const result = await rb.rebalanceAccount(ID);

  assert.deepEqual(result.errors, []);
  assert.equal(server.calls.length, 1);
  assert.equal(server.calls[0].url, "https://xade.test/v1/bots/book");
  assert.equal(server.calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(server.calls[0].signal instanceof AbortSignal, "the request has a timeout");

  for (const [coin, weight] of Object.entries(REAL)) {
    if (coin === "CASHCAT") continue;
    assert.equal(Math.sign(state.signed(`${coin}USDT`)), Math.sign(weight), coin);
  }
  assert.equal(state.signed("ETHUSDT"), 0, "old-universe coin outside the book closed");
  assert.equal(state.signed("WIFUSDT"), 0, "coin the bot traded before, now outside the book, closed");
  assert.equal(state.signed("XYZUSDT"), 7, "the user's own position is untouched");
  assert.ok(state.orders.filter((o) => ["ETHUSDT", "WIFUSDT"].includes(o.symbol)).every((o) => o.reduceOnly === true));
  assert.ok(!state.orders.some((o) => o.symbol === "XYZUSDT"));

  assert.ok(!state.orders.some((o) => /CASHCAT/.test(o.symbol)), "unlisted coin not traded");
  assert.ok(db.activity.some((a) => a.kind === "skip" && a.symbol === "CASHCAT" && /not listed/.test(a.detail)));
  assert.equal(db.row().last_rebalance_day, today());
  assert.equal(db.row().last_book_date, decided());
});

test("a book whose tradeDate is not today trades nothing and leaves the day open", async () => {
  const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  serveBook(engineBook(REAL, { tradeDate: yesterday }));
  const state = exchange({ positions: [pos("BTCUSDT", 1)] });
  const db = accounts();
  const result = await rb.rebalanceAccount(ID);
  assert.equal(result.skipped, true);
  assert.match(result.reason, /not ready yet/);
  assert.equal(state.orders.length, 0);
  assert.equal(db.row().last_rebalance_day, null);
  assert.equal(db.row().last_book_date, null);
});

for (const [label, setup] of [
  ["401", (s) => { s.status = 401; s.body = { error: "Unauthorized" }; }],
  ["404 NO_BOOK", (s) => { s.status = 404; s.body = { code: "NO_BOOK" }; }],
  ["503 BOOK_UNUSABLE", (s) => { s.status = 503; s.body = { code: "BOOK_UNUSABLE" }; }],
  ["a network error", (s) => { s.fail = new TypeError("fetch failed"); }],
  ["a malformed book", (s) => { s.body = { ...engineBook(REAL), weights: { BTC: "lots" } }; }],
]) {
  test(`a book fetch with ${label} trades nothing and leaves the day open`, async () => {
    const server = serveBook(engineBook(REAL));
    setup(server);
    const state = exchange({ positions: [pos("BTCUSDT", 1)] });
    const db = accounts();
    const result = await rb.rebalanceAccount(ID);
    assert.equal(result.skipped, true);
    assert.equal(state.orders.length, 0);
    assert.ok(!state.calls.includes("/v1/order/place-order"));
    assert.equal(db.row().last_rebalance_day, null);
    assert.equal(db.row().last_book_date, null);
  });
}

test("no BOT_TOKEN: the book is not even requested", async () => {
  const server = serveBook(engineBook(REAL));
  delete process.env.BOT_TOKEN;
  const result = await engine.fetchBook();
  assert.match(result.error, /BOT_TOKEN/);
  assert.equal(server.calls.length, 0);
});

test("hold places no orders but finishes the day and the book", async () => {
  serveBook(engineBook(REAL, { mode: "hold" }));
  const state = exchange({ positions: [pos("BTCUSDT", 1), pos("ETHUSDT", -2)] });
  const db = accounts();
  const result = await rb.rebalanceAccount(ID);
  assert.equal(result.mode, "hold");
  assert.equal(state.orders.length, 0);
  assert.equal(db.row().last_rebalance_day, today());
  assert.equal(db.row().last_book_date, decided());
  assert.ok(db.activity.some((a) => a.kind === "hold" && a.ok === true));
});

test("reduce_only only shrinks positions toward the target: it never opens, grows or flips", async () => {
  serveBook(engineBook(REAL, { mode: "reduce_only" }));
  const before = {
    CRVUSDT: -10, // target short 0.09 x 100000 / (0.8 x 106) = 106.1: would grow, must not
    APTUSDT: 50, // target short: flip, may only close to zero
    BCHUSDT: 1, // target long about 0.18: shrink to target
    ETHUSDT: 2, // not in the book: close
  };
  const state = exchange({ positions: Object.entries(before).map(([s, q]) => pos(s, q)) });
  const db = accounts();
  const result = await rb.rebalanceAccount(ID);
  assert.deepEqual(result.errors, []);
  assert.ok(state.orders.length > 0);
  assert.ok(state.orders.every((o) => o.reduceOnly === true), "every order is reduce-only");
  for (const [symbol, qty] of Object.entries(before)) {
    const after = state.signed(symbol);
    assert.ok(Math.abs(after) <= Math.abs(qty), `${symbol} did not grow`);
    assert.ok(after === 0 || Math.sign(after) === Math.sign(qty), `${symbol} did not flip`);
  }
  assert.equal(state.signed("CRVUSDT"), -10);
  assert.equal(state.signed("APTUSDT"), 0);
  assert.equal(state.signed("BCHUSDT"), 0.18); // 0.09 x 100000 / (480 x 106) = 0.1769 -> 0.18
  assert.equal(state.signed("ETHUSDT"), 0);
  for (const symbol of ["BTCUSDT", "JUPUSDT", "VVVUSDT", "XPLUSDT", "1000PEPEUSDT"]) assert.equal(state.signed(symbol), 0, `${symbol} not opened`);
  assert.equal(db.row().last_book_date, decided());
});

test("flatten closes every coin of the bot's own, reduce-only, and leaves the user's own", async () => {
  serveBook(engineBook(REAL, { mode: "flatten" }));
  const state = exchange({ positions: [pos("BTCUSDT", -0.5), pos("VVVUSDT", 30), pos("ETHUSDT", 1), pos("XYZUSDT", 7)] });
  const db = accounts([{}], { traded: ["VVVUSDT"] });
  const result = await rb.rebalanceAccount(ID);
  assert.deepEqual(result.errors, []);
  assert.ok(state.orders.every((o) => o.reduceOnly === true));
  for (const symbol of ["BTCUSDT", "VVVUSDT", "ETHUSDT"]) assert.equal(state.signed(symbol), 0, symbol);
  assert.equal(state.signed("XYZUSDT"), 7);
  assert.equal(state.orders.length, 3, "nothing opened");
  assert.equal(db.row().last_book_date, decided());
});

test("sizing: weight x INR equity / (USDT price x INR per USDT), in each contract's own unit", async () => {
  serveBook(engineBook({ VVV: 0.09, "1000PEPE": -0.09 }));
  const state = exchange({ wallet: { walletBalance: "50000", unrealisedPnlCross: "0" } });
  accounts();
  const result = await rb.rebalanceAccount(ID);
  assert.deepEqual(result.errors, []);
  const bySymbol = Object.fromEntries(state.orders.map((o) => [o.symbol, o]));
  // 0.09 x 50000 INR = 4500 INR = 42.45 USDT; / 4.25 USDT = 9.989 VVV -> 9.99 at precision 2.
  assert.equal(bySymbol.VVVUSDT.side, "BUY");
  assert.equal(bySymbol.VVVUSDT.quantity, 9.99);
  // Same 4500 INR short in 1000PEPEUSDT at 0.0123 USDT per 1000 PEPE: 3451.4 lots -> 3451 at precision 0.
  assert.equal(bySymbol["1000PEPEUSDT"].side, "SELL");
  assert.equal(bySymbol["1000PEPEUSDT"].quantity, 3451);
  assert.equal(bySymbol.VVVUSDT.marginAsset, "INR");
});

test("Lighter coin names map to Shark's listed symbol, or to nothing", () => {
  const only = (...names) => new Map(names.map((n) => [n, {}]));
  assert.equal(engine.sharkSymbol("BTC", only("BTCUSDT")), "BTCUSDT");
  assert.equal(engine.sharkSymbol("1000PEPE", only("1000PEPEUSDT")), "1000PEPEUSDT");
  assert.equal(engine.sharkSymbol("1000PEPE", only("PEPEUSDT")), "PEPEUSDT");
  assert.equal(engine.sharkSymbol("PEPE", only("1000PEPEUSDT")), "1000PEPEUSDT");
  assert.equal(engine.sharkSymbol("CASHCAT", only("BTCUSDT")), null);
});

test("a coin with no price is not traded and the book is not marked done", async () => {
  serveBook(engineBook({ BTC: -0.09, VVV: 0.09 }));
  const state = exchange({ noPrice: ["VVVUSDT"] });
  const db = accounts();
  const result = await rb.rebalanceAccount(ID);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /VVVUSDT: no price/);
  assert.ok(!state.orders.some((o) => o.symbol === "VVVUSDT"));
  assert.ok(state.orders.some((o) => o.symbol === "BTCUSDT"), "the rest is still traded");
  assert.equal(db.row().last_book_date, null);
  assert.equal(db.row().last_rebalance_day, null);
});

test("due means not yet traded this book: an account that ran today without a book date is traded, one on this book is not", async () => {
  const server = serveBook(engineBook({ BTC: -0.09, VVV: 0.09 }));
  const state = exchange();
  const db = accounts([
    { id: ID, last_rebalance_day: today(), last_book_date: null }, // ran today on the old rules
    { id: OTHER, last_rebalance_day: today(), last_book_date: decided() }, // already traded this book
  ]);
  const seen = [];
  const getAccount = store.getAccount;
  store.getAccount = async (id) => { seen.push(id); return getAccount(id); };
  await rb.runDue();
  assert.equal(server.calls.length, 1, "one book fetch per pass");
  assert.deepEqual([...new Set(seen)], [ID]);
  assert.ok(state.orders.length > 0);
  assert.equal(db.row(ID).last_book_date, decided());

  // The next pass finds nothing due and places nothing.
  const sent = state.orders.length;
  seen.length = 0;
  await rb.runDue();
  assert.deepEqual(seen, []);
  assert.equal(state.orders.length, sent);
});

test("no book, equity below the halt line: the account is halted and flattened over its own coins only", async () => {
  const server = serveBook(engineBook(REAL));
  server.status = 503;
  server.body = { code: "BOOK_UNUSABLE" };
  // Peak 100000 INR, equity 20000: an 80% drawdown.
  const state = exchange({ wallet: { walletBalance: "20000" }, positions: [pos("BTCUSDT", -0.5), pos("VVVUSDT", 30), pos("XYZUSDT", 7)] });
  const db = accounts([{ peak_equity: 100000 }], { traded: ["VVVUSDT"] });
  await rb.runDue();
  assert.equal(db.row().halted, true);
  assert.equal(state.signed("BTCUSDT"), 0);
  assert.equal(state.signed("VVVUSDT"), 0);
  assert.equal(state.signed("XYZUSDT"), 7, "the user's own position is untouched");
  assert.ok(state.orders.length === 2 && state.orders.every((o) => o.reduceOnly === true));
  assert.ok(db.activity.some((a) => a.kind === "halt" && a.ok === true));
});

test("no book, equity fine: the drawdown check runs but nothing is traded or marked", async () => {
  const yesterday = new Date(Date.now() - DAY).toISOString().slice(0, 10);
  serveBook(engineBook(REAL, { tradeDate: yesterday })); // not ready yet
  const state = exchange({ positions: [pos("BTCUSDT", -0.5)] });
  const db = accounts([
    { id: ID, last_rebalance_day: null },
    { id: OTHER, last_rebalance_day: today() }, // ran today: not checked again
  ]);
  const seen = [];
  const getAccount = store.getAccount;
  store.getAccount = async (id) => { seen.push(id); return getAccount(id); };
  await rb.runDue();
  assert.deepEqual([...new Set(seen)], [ID]);
  assert.ok(state.calls.includes("/v1/wallet/futures-wallet/details"), "equity was read");
  assert.equal(state.orders.length, 0);
  assert.equal(db.row(ID).halted, false);
  assert.equal(db.row(ID).last_rebalance_day, null);
  assert.equal(db.row(ID).last_book_date, null);
  assert.ok(db.activity.some((a) => a.kind === "skip" && /not ready yet/.test(a.detail)));
});
