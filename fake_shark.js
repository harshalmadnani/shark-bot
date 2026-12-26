// Test helper: a Shark that keeps books. It refuses what the real one refused on 2026-12-24: any order, a reduce-only
// one too, that asks more margin than is free, and a leverage or margin mode change on a coin with a position.
const https = require("https");
const { EventEmitter } = require("events");

const FEE = 0.0006;

/**
 * @param {object} s
 * @param {number} s.free          free margin, INR
 * @param {Record<string, {price:number, live?:number, minNotional?:number, maxLeverage?:number, precision?:number, suspended?:boolean}>} s.coins
 * @param {Array<{symbol:string, qty:number, leverage:number, entry?:number}>} s.positions  qty signed
 * @param {boolean} s.cross        cross margin enabled
 * @param {string} s.closeAll      what close-all does: "ok", "refuse", or "stuck" (accepted, nothing closes)
 * A coin's `price` is its last daily close; `live`, when given, is the price now, which Shark checks its minimum order at.
 * @param {number} s.stale         after a close-all: one true wallet, then this many from before it
 * @param {number} s.reduceRatio   the share of a position's margin that reduce-margin gives back; 0 refuses
 */
function fakeShark({ free, coins, positions = [], cross = false, rate = 100, reduceRatio = 0.2, closeAll = "ok", stale = 0 }) {
  const state = { free, orders: [], refused: [], taken: [], leverage: {}, positions: new Map(), calls: 0, closeAlls: 0 };
  positions.forEach((p, i) => {
    const entry = p.entry ?? coins[p.symbol].price;
    state.positions.set(p.symbol, { id: `pos-${i}`, qty: p.qty, leverage: p.leverage, entry, margin: (Math.abs(p.qty) * entry * rate) / p.leverage, taken: 0 });
    state.leverage[p.symbol] = p.leverage;
  });
  const pnl = (symbol, p) => p.qty * (coins[symbol].price - p.entry) * rate;
  state.locked = () => [...state.positions.values()].reduce((sum, p) => sum + p.margin, 0);
  state.equity = () => state.free + state.locked() + [...state.positions].reduce((sum, [symbol, p]) => sum + pnl(symbol, p), 0);
  state.weights = () => Object.fromEntries([...state.positions].map(([symbol, p]) => [symbol, (p.qty * coins[symbol].price * rate) / state.equity()]));

  function order({ symbol, side, quantity, reduceOnly }) {
    const refuse = (message) => { state.refused.push(`${symbol}: ${message}`); return [400, { message }]; };
    const coin = coins[symbol];
    if (coin.suspended) return refuse(`New order placement suspended for ${symbol}.`);
    if (quantity * (coin.live ?? coin.price) < (coin.minNotional ?? 5.75)) return refuse("Order quantity is out of range");
    const p = state.positions.get(symbol);
    const leverage = p ? p.leverage : state.leverage[symbol] || 1;
    const need = (quantity * coin.price * rate) / leverage;
    if (need > state.free) return refuse("Insufficient margin");
    const signed = side === "BUY" ? quantity : -quantity;
    state.orders.push({ symbol, quantity: signed, reduceOnly, leverage });
    state.free -= quantity * coin.price * rate * FEE;
    if (reduceOnly) {
      if (!p || Math.sign(signed) === Math.sign(p.qty) || quantity > Math.abs(p.qty) + 1e-9) throw new Error(`bad reduce-only order on ${symbol}`);
      const part = quantity / Math.abs(p.qty);
      state.free += p.margin * part + pnl(symbol, p) * part;
      p.margin *= 1 - part;
      p.qty = Math.round((p.qty + signed) * 1e8) / 1e8;
      if (p.qty === 0) state.positions.delete(symbol);
    } else {
      if (p && Math.sign(signed) !== Math.sign(p.qty)) throw new Error(`an opening order against the ${symbol} position`);
      const next = p || { id: `pos-${symbol}`, qty: 0, leverage, entry: coin.price, margin: 0, taken: 0 };
      next.entry = (next.entry * Math.abs(next.qty) + coin.price * quantity) / (Math.abs(next.qty) + quantity);
      next.qty = Math.round((next.qty + signed) * 1e8) / 1e8;
      next.margin += need;
      state.free -= need;
      state.positions.set(symbol, next);
    }
    return [200, {}];
  }

  function reply(method, path, params) {
    state.calls += 1;
    if (path === "/v1/wallet/futures-wallet/details") {
      if (state.before && state.reads++ > 0 && state.reads <= stale + 1) return [200, state.before];
      const unrealised = [...state.positions].reduce((sum, [symbol, p]) => sum + pnl(symbol, p), 0);
      return [200, { walletBalance: String(state.free + state.locked()), marginBalance: String(state.free), unrealisedPnlCross: "0", unrealisedPnlIsolated: String(unrealised) }];
    }
    if (path === "/v1/exchange/exchangeInfo") {
      return [200, { conversionRates: { INR_MARGIN_USDT: rate }, contracts: Object.entries(coins).map(([name, c]) => ({ name, quantityPrecision: c.precision ?? 3, maxLeverage: c.maxLeverage ?? 10, reduceMarginAllowedRatioPercent: 20,
        filters: [{ filterType: "MARKET_QTY_SIZE", minQty: String(c.minQty ?? 0.001) }, { filterType: "MIN_NOTIONAL", notional: String(c.minNotional ?? 5.75) }] })) }];
    }
    if (path === "/v1/market/klines") {
      const today = Math.floor(Date.now() / 86_400_000) * 86_400_000;
      return [200, [{ startTime: today - 86_400_000, endTime: today - 1, open: "1", close: String(coins[params.pair].price) }]];
    }
    if (path === "/v1/positions/OPEN") {
      return [200, [...state.positions].map(([symbol, p]) => ({ contractPair: symbol, positionId: p.id, quantity: Math.abs(p.qty), positionType: p.qty > 0 ? "LONG" : "SHORT", leverage: p.leverage, marginInMarginAsset: p.margin, marginType: cross ? "CROSS" : "ISOLATED" }))];
    }
    if (path === "/v1/exchange/update/preference") {
      if (state.positions.has(params.contractName)) return [400, { message: "Margin mode can't be updated with an open position" }];
      if (params.marginMode === "CROSS" && !cross) return [400, { message: "Cross margin is not enabled" }];
      state.leverage[params.contractName] = params.leverage;
      return [200, {}];
    }
    if (path === "/v1/exchange/update/leverage") {
      if (state.positions.has(params.contractName)) return [400, { message: "Leverage cannot be updated with open position" }];
      state.leverage[params.contractName] = params.leverage;
      return [200, {}];
    }
    if (path === "/v1/order/reduce-margin") {
      const p = [...state.positions.values()].find((x) => x.id === params.positionId);
      const inr = params.amount * rate; // the amount is in USDT
      if (!p || inr > p.margin * reduceRatio - p.taken) return [500, { message: "Margin reduction is invalid" }];
      p.margin -= inr;
      p.taken += inr;
      state.free += inr;
      state.taken.push(inr);
      return [200, {}];
    }
    if (method === "DELETE" && path === "/v1/positions/close-all-positions") {
      state.closeAlls += 1;
      if (!params.timestamp) return [400, { message: "timestamp is required" }];
      if (closeAll === "refuse") return [400, { message: "Insufficient margin" }];
      if (closeAll === "stuck") return [200, { success: true }];
      for (const [symbol, p] of state.positions) state.free += p.margin + pnl(symbol, p) - Math.abs(p.qty) * coins[symbol].price * rate * FEE;
      state.positions.clear();
      if (stale) Object.assign(state, { before: { walletBalance: "1000", marginBalance: "0", unrealisedPnlCross: "0", unrealisedPnlIsolated: "0" }, reads: 0 });
      return [200, { success: true }];
    }
    if (path === "/v1/order/place-order") return order(params);
    return [404, { message: `not mocked ${method} ${path}` }];
  }

  https.request = (options, callback) => {
    const req = new EventEmitter();
    let body = "";
    req.write = (chunk) => { body += chunk; };
    req.end = () => setImmediate(() => {
      const [status, data] = reply(options.method, options.path.split("?")[0], body ? JSON.parse(body) : {});
      const res = new EventEmitter();
      res.statusCode = status;
      callback(res);
      res.emit("data", JSON.stringify(data));
      res.emit("end");
    });
    return req;
  };
  return state;
}

module.exports = { fakeShark };
