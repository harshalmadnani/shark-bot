const { UNIVERSE, RULES, grossOf, leverageForGross, shouldHalt, roundQty } = require("./book");
const { SharkClient, sharkError, requestJson } = require("./shark");
const engine = require("./engine");
const store = require("./store");
const margin = require("./margin");

const running = new Set();

/**
 * The old fixed Momentum Rider universe. The weights now come from the engine's book, but these
 * stay the bot's own coins so positions opened before the switch are still managed and closed.
 */
const BOOK_SYMBOLS = new Set(UNIVERSE.map((coin) => `${coin}USDT`));

/**
 * The contracts the bot may trade or close on this account: the old universe plus every contract it
 * has filled an order in (coins opened from engine books). Anything else is the user's own.
 */
async function ownSymbols(accountId) {
  return new Set([...BOOK_SYMBOLS, ...(await store.tradedSymbols(accountId))]);
}

function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  async function worker() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      out[index] = await fn(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return out;
}

async function exchangeInfo() {
  const response = await requestJson("GET", "/v1/exchange/exchangeInfo?market=USDT", {
    Accept: "application/json",
  });
  if (response.status >= 400) throw new Error(sharkError(response) || "Could not load markets");
  const contracts = new Map();
  for (const contract of response.body.contracts || []) {
    const filters = Object.fromEntries((contract.filters || []).map((filter) => [filter.filterType, filter]));
    contracts.set(contract.name, {
      name: contract.name,
      quantityPrecision: Number(contract.quantityPrecision) || 0,
      maxLeverage: Number(contract.maxLeverage) || 1,
      minQty: Number((filters.MARKET_QTY_SIZE || {}).minQty) || 0,
      minNotional: Number((filters.MIN_NOTIONAL || {}).notional) || 0,
      reduceMarginPercent: Number(contract.reduceMarginAllowedRatioPercent) || 0,
    });
  }
  const rate = Number(response.body.conversionRates && response.body.conversionRates.INR_MARGIN_USDT) || 102;
  return { contracts, rate };
}

async function dailyHistory(symbol) {
  const body = JSON.stringify({ pair: symbol, interval: "1d", limit: 400 });
  const response = await requestJson(
    "POST",
    "/v1/market/klines?priceType=LAST_PRICE",
    {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    },
    body
  );
  if (response.status >= 400 || !Array.isArray(response.body)) {
    throw new Error(sharkError(response) || `No daily candles for ${symbol}`);
  }
  const now = Date.now();
  const bars = [];
  for (const candle of response.body) {
    if (Number(candle.endTime) > now) continue;
    const open = Number(candle.open);
    const close = Number(candle.close);
    if (!(open > 0) || !(close > 0)) continue;
    bars.push({
      date: new Date(Number(candle.startTime)).toISOString().slice(0, 10),
      open,
      close,
    });
  }
  return { symbol, bars };
}

/** The last completed daily close in USDT, the price the run sizes with. Throws when there is none. */
async function lastClose(symbol) {
  const { bars } = await dailyHistory(symbol);
  const last = bars[bars.length - 1];
  if (!last || !(last.close > 0)) throw new Error(`No daily candles for ${symbol}`);
  return last.close;
}

/** A number only when the field really holds one: null, "", missing or non-numeric give NaN, never 0. */
function reported(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return NaN;
  return Number(value);
}

/** A reported unrealised-PnL field, or 0 when it is missing, null, empty or non-numeric. */
function pnlField(value) {
  const n = reported(value);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Unrealised PnL in INR across cross and isolated positions (each missing field counts as 0),
 * or null when there is no wallet object. Every caller uses this instead of re-deriving the sum.
 */
function unrealisedOf(wallet) {
  if (!wallet || typeof wallet !== "object") return null;
  return pnlField(wallet.unrealisedPnlCross) + pnlField(wallet.unrealisedPnlIsolated);
}

/**
 * Futures equity in INR: walletBalance + unrealisedPnlCross + unrealisedPnlIsolated,
 * or null when the wallet reply does not carry a usable balance.
 *
 * marginBalance is deliberately NOT used. On Shark it is free cash: walletBalance minus the
 * margin locked in open positions, with no unrealised PnL (live: 4859.96 - 1428.35 = 3431.61).
 * Using it made equity drop by all locked margin whenever positions were open.
 *
 * Shark's walletBalance does NOT include unrealised PnL (marginBalance = walletBalance - locked,
 * with no PnL term, and portfolio.js reports the two separately), so adding unrealisedOf() here
 * counts PnL exactly once. Do not add unrealised PnL to this value again anywhere else.
 *
 * A missing, null or empty walletBalance must never read as zero: zero equity looks like a 100%
 * loss and would trip the drawdown stop, closing the whole book. So it returns null instead.
 */
function equityOf(wallet) {
  if (!wallet || typeof wallet !== "object") return null;
  const balance = reported(wallet.walletBalance);
  if (!Number.isFinite(balance) || balance <= 0) return null;
  const equity = balance + unrealisedOf(wallet);
  return Number.isFinite(equity) && equity > 0 ? equity : null;
}

function signedQty(position) {
  const qty = Math.abs(Number(position.quantity ?? position.positionAmount ?? 0));
  if (position.positionType === "SHORT") return -qty;
  if (position.positionType === "LONG") return qty;
  return Number(position.quantity ?? position.positionAmount ?? 0);
}

async function positionRows(client) {
  const response = await client.get("/v1/positions/OPEN", { sortOrder: "desc", pageSize: "100" });
  if (response.status >= 400) {
    const error = new Error(sharkError(response) || "Could not load positions");
    error.status = response.status;
    throw error;
  }
  if (!Array.isArray(response.body)) throw new Error("Unexpected positions response");
  return response.body;
}

async function openPositions(client) {
  const rows = await positionRows(client);
  const qty = new Map();
  for (const position of rows) {
    const symbol = position.contractPair || position.symbol;
    if (!symbol) continue;
    qty.set(symbol, (qty.get(symbol) || 0) + signedQty(position));
  }
  return qty;
}

async function setLeverage(client, symbol, leverage, state) {
  if (state.mode !== "LEVERAGE_ONLY") {
    const preference = await client.post("/v1/exchange/update/preference", {
      leverage,
      marginMode: state.mode,
      contractName: symbol,
    });
    const preferenceError = sharkError(preference);
    if (!preferenceError) return null;
    if (/cross margin is not enabled/i.test(preferenceError)) {
      state.mode = "LEVERAGE_ONLY";
    } else if (!leverageLocked(preferenceError)) {
      return preferenceError;
    }
    // Shark will not change the margin mode while this coin has an open position. Set the leverage
    // alone for this coin; the account keeps its margin mode for the others.
  }
  const updated = await client.post("/v1/exchange/update/leverage", {
    leverage,
    contractName: symbol,
  });
  return sharkError(updated);
}

/**
 * Shark refuses some setting changes while the coin has an open position. Its message has been both
 * "cannot be updated with open position" and "Margin mode can't be updated with an open position"; the
 * second did not match before, so every order on a held coin was skipped and the day was retried every
 * 15 minutes (14,890 failures across 40 accounts on 2026-11-12).
 */
function leverageLocked(error) {
  return typeof error === "string" && /(cannot|can't|can not) be updated with (an )?open position/i.test(error);
}

function track(row, fields) {
  return store.recordActivity({
    book: row?.book || null,
    accountId: row?.id || null,
    ownerId: row?.owner_id || null,
    equity: fields.equity,
    ...fields,
  });
}

async function place(client, symbol, delta, precision, reduceOnly, allowed) {
  if (!allowed || !allowed.has(symbol)) throw new Error(`${symbol}: not a book coin, refusing to trade it`);
  const quantity = roundQty(Math.abs(delta), precision);
  if (!(quantity > 0)) return null;
  const response = await client.post("/v1/order/place-order", {
    placeType: "ORDER_FORM",
    quantity,
    side: delta > 0 ? "BUY" : "SELL",
    symbol,
    reduceOnly,
    marginAsset: "INR",
    type: "MARKET",
  });
  const error = sharkError(response);
  if (error) {
    const failure = new Error(`${symbol}: ${error}`);
    failure.status = response.status;
    throw failure;
  }
  return response.body;
}

/**
 * Closes the bot's own coins (see ownSymbols), reduce-only. Positions in any other contract belong
 * to the user and are left alone. Every coin is attempted; failures are collected and thrown together.
 */
async function flatten(client, info, row, own) {
  if (margin.fixedMarginOn(row.id)) return flattenInSlices(client, info, row, own);
  const positions = await openPositions(client);
  const orders = [];
  const failures = [];
  for (const [symbol, qty] of positions) {
    if (qty === 0 || !own.has(symbol)) continue;
    const contract = info.contracts.get(symbol);
    const precision = contract ? contract.quantityPrecision : 0;
    const minQty = contract ? contract.minQty : 0;
    const quantity = roundQty(Math.abs(qty), precision);
    if (!(quantity > 0) || quantity < minQty) continue;
    const side = qty > 0 ? "SELL" : "BUY";
    try {
      orders.push(await place(client, symbol, -qty, precision, true, own));
      await track(row, { kind: "order", symbol, side, quantity, ok: true, detail: "flatten" });
    } catch (error) {
      failures.push(error.message);
      await track(row, { kind: "order", symbol, side, quantity, ok: false, detail: error.message });
    }
    await sleep(150);
  }
  if (failures.length) throw new Error(`Some positions did not close: ${failures.join("; ")}`);
  return orders.filter(Boolean);
}

/**
 * Whether the account trades on cross margin. Asked of Shark by setting up a book coin that has no position (as the
 * order for it needs anyway); with every book coin held, the held positions say.
 */
async function marginModeOf(client, targets, positions, contracts) {
  const symbol = [...targets.keys()].find((name) => targets.get(name) !== 0 && !positions.has(name) && contracts.has(name));
  if (symbol) {
    const reply = await client.post("/v1/exchange/update/preference", { leverage: margin.leverageOf(contracts.get(symbol), "CROSS"), marginMode: "CROSS", contractName: symbol });
    const error = sharkError(reply);
    if (!error) return "CROSS";
    if (/cross margin is not enabled/i.test(error)) return "ISOLATED";
    if (!leverageLocked(error)) throw new Error(`${symbol} margin mode: ${error}`);
  }
  const held = [...positions.values()];
  return held.length > 0 && held.every((position) => position.mode === "CROSS") ? "CROSS" : "ISOLATED";
}

/** What margin.js trades through on one account: the wallet's free margin, orders and margin taken back, each recorded. */
function marginIo(client, row, equity, allowed, rate) {
  const send = async (leg, quantity, reduceOnly, detail) => {
    const fields = { kind: "order", symbol: leg.symbol, side: quantity > 0 ? "BUY" : "SELL", quantity: Math.abs(quantity), price: leg.price, notionalUsd: Math.abs(quantity) * leg.price, equity };
    try {
      await place(client, leg.symbol, quantity, leg.contract.quantityPrecision, reduceOnly, allowed);
      await track(row, { ...fields, ok: true, detail });
    } catch (error) {
      // Orders are valued at the last daily close, Shark checks its minimum at the price now: when a coin has fallen
      // since, an order just above the minimum is refused (2026-12-26: 4 ICP, $5.89 at the close, $5.67 by then, minimum $5.75).
      error.tooSmall = /quantity is out of range/i.test(error.message) && fields.notionalUsd < 2 * leg.contract.minNotional;
      await track(row, { ...fields, kind: error.tooSmall ? "skip" : "order", ok: false, detail: error.tooSmall ? "below Shark's minimum order at the current price" : error.message });
      throw error;
    } finally {
      await sleep(150);
    }
  };
  const io = {
    closed: 0,
    send,
    place: async (leg, quantity) => {
      await send(leg, quantity, true, "reduce-only");
      io.closed += 1;
    },
    free: async () => {
      // Shark allows 60 of these requests a minute, and the last fill has to show in the wallet first.
      await sleep(600);
      const wallet = await client.get("/v1/wallet/futures-wallet/details", { marginAsset: "INR" });
      const error = sharkError(wallet);
      if (error) throw new Error(error);
      return margin.freeOf(wallet.body);
    },
    takeMargin: async (position, amount) => {
      try {
        await margin.takeMargin(client, position, amount, rate);
        await track(row, { kind: "margin", symbol: position.symbol, equity, ok: true, detail: `took back ${amount} INR of margin` });
      } catch (error) {
        await track(row, { kind: "margin", symbol: position.symbol, equity, ok: false, detail: error.message });
        throw error;
      }
    },
  };
  return io;
}

/** The day each account last asked Shark to close everything: once a day, whatever the answer. */
const closeAllAsked = new Map();

/**
 * Closes every position of the account with Shark's one close-all request, for an account so short of free margin
 * that not one close fits. Shark's request takes no list, so it is only sent when every open position is the bot's own
 * and on INR margin. Returns true once Shark shows no position and the margin is free again; throws when it does not.
 */
async function closeEverything({ client, row, own, prices, equity, io }) {
  if (closeAllAsked.get(row.id) === utcDay()) return false;
  const rows = await positionRows(client);
  const open = [...margin.positionsBySymbol(rows).values()].filter((position) => position.qty !== 0);
  const foreign = open.filter((position) => !own.has(position.symbol)).map((position) => position.symbol);
  if (foreign.length || rows.some((position) => position.marginAsset && position.marginAsset !== "INR")) {
    await track(row, { kind: "close_all", equity, ok: false, detail: `not asked: the account holds positions the bot did not open (${foreign.join(", ") || "not on INR margin"})` });
    return false;
  }
  if (!open.length) return false;
  closeAllAsked.set(row.id, utcDay());
  const refused = sharkError(await client.delete("/v1/positions/close-all-positions"));
  await track(row, { kind: "close_all", equity, ok: !refused, detail: refused || `asked Shark to close all ${open.length} positions` });
  if (refused) throw new Error(`close all: ${refused}`);
  for (let tries = 0; tries < 15; tries += 1) {
    await sleep(1000);
    const left = new Set((await openPositions(client)).keys());
    if (left.size === 0 && (await io.free()) >= equity * 0.5) {
      for (const { symbol, qty } of open) {
        const price = prices.get(symbol) || null;
        await track(row, { kind: "order", symbol, side: qty > 0 ? "SELL" : "BUY", quantity: Math.abs(qty), price, notionalUsd: price ? Math.abs(qty) * price : null, equity, ok: true, detail: "reduce-only, close all" });
      }
      return true;
    }
  }
  throw new Error("close all: Shark accepted it but still shows positions or locked margin");
}

/** The day's orders for an account on fixed leverage (margin.js). Returns the errors, as the other path collects them. */
async function tradeFixedMargin(run) {
  const { client, row, info, own, targets: book, equity, mode: bookMode } = run;
  const errors = [];
  const held = new Map([...margin.positionsBySymbol(await positionRows(client))].filter(([symbol, position]) => position.qty !== 0 && (own.has(symbol) || book.has(symbol))));
  const mode = await marginModeOf(client, book, held, info.contracts);
  const { scale, targets } = margin.fitBook(book, info.contracts, mode);
  const symbols = [...new Set([...targets.keys(), ...held.keys()])];
  const allowed = new Set(symbols);
  const prices = new Map(await mapPool(symbols, 4, async (symbol) => [symbol, await lastClose(symbol).catch(() => null)]));
  const { closes, opens, skipped } = margin.planLegs({ targets, positions: held, prices, contracts: info.contracts, equity, rate: info.rate, mode, band: RULES.rebalanceBand, reduceOnly: bookMode === "reduce_only" });
  for (const { symbol, reason, error } of skipped) {
    if (error) errors.push(`${symbol}: ${reason}, not traded`);
    await track(row, { kind: "skip", symbol, equity, ok: false, detail: reason });
  }
  const io = marginIo(client, row, equity, allowed, info.rate);
  const { failed, small } = await margin.sendCloses(closes, info.rate, io);
  if (failed.size && io.closed === 0 && bookMode !== "reduce_only" && margin.closeAllOn(row.id)) {
    try {
      if (await closeEverything({ client, row, own, prices, equity, io })) return await tradeFixedMargin({ ...run, closedAll: true });
    } catch (error) {
      // What is left open now is not known here: nothing is opened, and the next run reads it afresh.
      return { errors: [...errors, ...failed.values(), error.message], mode: mode === "CROSS" ? "CROSS" : "LEVERAGE_ONLY" };
    }
  }
  errors.push(...failed.values());

  // A coin whose old position is still (partly) open is not opened again on top of it.
  const ready = opens.filter((leg) => !failed.has(leg.symbol) && !small.has(leg.symbol));
  let free = ready.length ? await io.free() : 0;
  // Just after a close-all Shark still answers now and then with the wallet from before it (2026-12-26: free 4,047 INR,
  // then next to nothing two seconds later). Everything is closed, so read again until the money shows as free.
  for (let tries = 0; run.closedAll && ready.length && free < equity * 0.5 && tries < 20; tries += 1) {
    await sleep(1000);
    free = await io.free();
  }
  const fit = margin.fitOpens(ready, free, info.rate);
  if (scale < 1 || fit.scale < 1) {
    await track(row, { kind: "margin", equity, ok: true, detail: `${mode.toLowerCase()} margin: book at ${(scale * 100).toFixed(0)}%, increases at ${(fit.scale * 100).toFixed(0)}% of plan` });
  }
  const state = { mode: mode === "CROSS" ? "CROSS" : "LEVERAGE_ONLY" };
  let opened = 0;
  for (const leg of fit.opens) {
    const quantity = Math.abs(leg.delta);
    if (quantity < leg.contract.minQty || quantity * leg.price < leg.contract.minNotional || !(quantity > 0)) {
      await track(row, { kind: "skip", symbol: leg.symbol, quantity, price: leg.price, equity, ok: false, detail: "below Shark's minimum order" });
      continue;
    }
    try {
      if (leg.fresh) {
        const problem = await setLeverage(client, leg.symbol, leg.leverage, state);
        // Never opened at a leverage that could not be set: that is how the margin ran out.
        if (problem) throw new Error(`${leg.symbol} leverage: ${problem}`);
      }
      await io.send(leg, leg.delta, false, null);
      opened += 1;
    } catch (error) {
      if (!error.tooSmall) errors.push(error.message);
    }
  }
  // Holding nothing for want of free margin is not a finished day: the next pass tries again.
  if (!opened && held.size === 0 && ready.length && fit.scale < 1) errors.push("nothing opened: Shark shows too little free margin");
  return { errors, mode: state.mode };
}

/** `flatten` for an account on fixed leverage: the same closes, in slices when there is too little free margin. */
async function flattenInSlices(client, info, row, own) {
  const held = [...margin.positionsBySymbol(await positionRows(client)).values()].filter((position) => position.qty !== 0 && own.has(position.symbol) && info.contracts.has(position.symbol));
  const legs = [];
  const failures = [];
  for (const position of held) {
    const price = await lastClose(position.symbol).catch(() => null);
    if (price > 0) legs.push({ symbol: position.symbol, delta: -position.qty, price, contract: info.contracts.get(position.symbol), position });
    else failures.push(`${position.symbol}: no price`);
  }
  const { failed, small } = await margin.sendCloses(legs, info.rate, marginIo(client, row, null, new Set(held.map((position) => position.symbol)), info.rate));
  // Here everything must close, so a position too small for Shark is still reported as left open.
  failures.push(...failed.values(), ...small.values());
  if (failures.length) throw new Error(`Some positions did not close: ${failures.join("; ")}`);
  return [];
}

/**
 * One account's daily run against the engine's book. `book` is the pass's book, or `skip` the
 * pass's reason for having none (runDue fetches it once); with neither (a new connection) it is
 * fetched here. The 75% drawdown stop runs either way. Without a usable book for today nothing else
 * is traded and nothing is marked, so the 15-minute loop tries again.
 */
async function rebalanceAccount(id, { book: passBook = null, skip: passSkip = null } = {}) {
  if (running.has(id)) {
    await store.recordActivity({ accountId: id, kind: "skip", ok: false, detail: "already running" });
    return { skipped: true };
  }
  running.add(id);
  const today = utcDay();
  try {
    const row = await store.getAccount(id);
    if (!row) return { missing: true };
    const loaded = passSkip
      ? { skip: passSkip }
      : passBook
        ? passBook.tradeDate === today
          ? { book: passBook }
          : { skip: `engine book not ready yet: tradeDate ${passBook.tradeDate}, today ${today}` }
        : await engine.bookForDay(today);
    const book = loaded.book || null;
    await track(row, { kind: "rebalance", ok: true, detail: book ? `started book=${book.version} ${book.tradeDate} mode=${book.mode}` : "started, drawdown check only" });
    const client = new SharkClient(row.api_key, await store.secretOf(row));
    const wallet = await client.get("/v1/wallet/futures-wallet/details", { marginAsset: "INR" });
    const walletError = sharkError(wallet);
    if (walletError) throw new Error(walletError);
    const equity = equityOf(wallet.body);
    if (equity == null) throw new Error("Shark did not report a readable futures wallet balance");
    const peak = row.peak_equity == null ? equity : Math.max(row.peak_equity, equity);
    const info = await exchangeInfo();

    if (row.halted) {
      await track(row, { kind: "halt", equity, ok: false, detail: "already halted" });
      return { halted: true };
    }

    const own = await ownSymbols(id);

    if (shouldHalt(equity, peak)) {
      await flatten(client, info, row, own);
      await store.markRun(id, {
        peakEquity: peak,
        lastRebalanceDay: today,
        halted: true,
        lastError: null,
      });
      await track(row, { kind: "halt", equity, ok: true, detail: "75% drawdown" });
      return { halted: true, equity };
    }

    if (!book) {
      // The drawdown stop has run; trading waits for the book.
      console.log(`rebalance ${id} skipped: ${loaded.skip}`);
      await track(row, { kind: "skip", equity, ok: false, detail: loaded.skip });
      return { skipped: true, reason: loaded.skip, equity };
    }

    if (book.mode === "hold") {
      // The engine says keep what is held: no orders, and the day is done.
      await store.markRun(id, { peakEquity: peak, lastRebalanceDay: today, halted: false, lastError: null, lastBookDate: book.decisionDate });
      await track(row, { kind: "hold", equity, ok: true, detail: `engine book ${book.tradeDate} says hold` });
      console.log(`rebalance ${id} hold`);
      return { date: book.tradeDate, mode: book.mode, weights: book.weights, equity, errors: [] };
    }

    // Book coins to Shark symbols. A coin Shark does not list is skipped; the other weights are
    // kept as they are, not renormalised. "flatten" targets zero for everything.
    const targets = new Map();
    if (book.mode !== "flatten") {
      for (const [coin, weight] of Object.entries(book.weights)) {
        const symbol = engine.sharkSymbol(coin, info.contracts);
        if (!symbol) {
          console.error(`rebalance ${id} ${coin}: not listed on Shark, skipped`);
          await track(row, { kind: "skip", symbol: coin, equity, ok: false, detail: "book coin not listed on Shark" });
          continue;
        }
        targets.set(symbol, (targets.get(symbol) || 0) + weight);
      }
    }

    if (margin.fixedMarginOn(id)) {
      const run = await tradeFixedMargin({ client, row, info, own, targets, equity, mode: book.mode });
      return await finish(run.errors, run.mode);
    }

    const positions = await openPositions(client);
    // Every book coin plus every held coin of the bot's own: one no longer in the book goes to zero.
    const held = [...positions].filter(([symbol, qty]) => qty !== 0 && own.has(symbol)).map(([symbol]) => symbol);
    const symbols = [...new Set([...targets.keys(), ...held])];
    const allowed = new Set(symbols);
    const priced = await mapPool(symbols, 4, async (symbol) => {
      try {
        return [symbol, await lastClose(symbol)];
      } catch {
        return [symbol, null];
      }
    });
    const prices = new Map(priced);
    const leverage = leverageForGross(grossOf(book.weights), 100);
    const errors = [];
    const marginState = { mode: "CROSS" };

    // Plan every coin first, as reduce-only reductions and opening increases, so that all
    // reductions go out before any increase. The user's own coins are never looked at.
    const reductions = [];
    const increases = [];
    for (const symbol of symbols) {
      const contract = info.contracts.get(symbol);
      const price = prices.get(symbol);
      const current = positions.get(symbol) || 0;
      const weight = targets.get(symbol) || 0;
      if (!(price > 0)) {
        errors.push(`${symbol}: no price, not traded`);
        await track(row, { kind: "skip", symbol, equity, ok: false, detail: "no price" });
        continue;
      }
      // Equity is INR, the price USDT: weight x INR / (USDT per coin x INR per USDT) = coins.
      let target = 0;
      if (weight !== 0 && equity > 0) {
        target = (weight * equity) / (price * info.rate);
      }
      const precision = contract ? contract.quantityPrecision : 0;
      const minQty = contract ? contract.minQty : 0;
      const roundedTarget = roundQty(target, precision);
      const roundedCurrent = roundQty(current, precision);
      const delta = roundedTarget - roundedCurrent;
      const quantity = roundQty(Math.abs(delta), precision);
      if (!(quantity > 0)) continue;
      const side = delta > 0 ? "BUY" : "SELL";
      const closing = roundedTarget === 0;
      const notionalUsdt = quantity * price;
      const notionalInr = notionalUsdt * info.rate;
      const base = { symbol, contract, price, precision, minQty, equity };
      if (!closing && notionalInr <= equity * RULES.rebalanceBand) {
        await track(row, { kind: "skip", symbol, side, quantity, price, notionalUsd: notionalUsdt, equity, ok: false, detail: "inside rebalance band" });
        continue;
      }

      const flips = roundedCurrent !== 0 && !closing && Math.sign(roundedCurrent) !== Math.sign(roundedTarget);
      const shrinking = roundedCurrent !== 0 && !closing && !flips && Math.abs(roundedTarget) < Math.abs(roundedCurrent);
      if (roundedCurrent !== 0 && (closing || flips || shrinking)) {
        // Close (all of it for a close or a flip, the difference when shrinking), reduce-only.
        const reduceDelta = closing || flips ? -roundedCurrent : delta;
        reductions.push({ ...base, delta: reduceDelta, closing: closing || flips });
      }
      const opening = closing || shrinking ? 0 : flips ? roundedTarget : delta;
      if (opening !== 0 && book.mode === "reduce_only") {
        // Reduce-only day: shrink toward the target, never open, grow or flip.
        await track(row, { kind: "skip", symbol, side: opening > 0 ? "BUY" : "SELL", quantity: roundQty(Math.abs(opening), precision), price, equity, ok: false, detail: "reduce-only book: no increase" });
      } else if (opening !== 0) {
        increases.push({ ...base, delta: opening });
      }
    }

    for (const leg of reductions) {
      const { symbol, delta, precision, minQty, price, contract } = leg;
      const quantity = roundQty(Math.abs(delta), precision);
      const side = delta > 0 ? "BUY" : "SELL";
      const notionalUsdt = quantity * (price || 0);
      const orderFields = { kind: "order", symbol, side, quantity, price, notionalUsd: notionalUsdt, equity };
      if (quantity < minQty) {
        await track(row, { kind: "skip", symbol, side, quantity, price, notionalUsd: notionalUsdt, equity, ok: false, detail: "close below min quantity" });
        continue;
      }
      // Shark rejects any order worth less than the contract's minimum notional ("Order quantity is out of
      // range"), reduce-only ones included. Skip it like an increase of that size; what is left over is less
      // than one minimum order. Sending it made the run end with errors and retry every 15 minutes.
      if (contract && notionalUsdt < contract.minNotional) {
        await track(row, { kind: "skip", symbol, side, quantity, price, notionalUsd: notionalUsdt, equity, ok: false, detail: "reduction below min notional" });
        continue;
      }
      try {
        // A reduction needs no leverage change, so the user's leverage settings are not touched for it.
        await place(client, symbol, delta, precision, true, allowed);
        await track(row, { ...orderFields, ok: true, detail: "reduce-only" });
      } catch (error) {
        errors.push(error.message);
        await track(row, { ...orderFields, ok: false, detail: error.message });
      }
      await sleep(150);
    }

    for (const leg of increases) {
      const { symbol, delta, precision, minQty, price, contract } = leg;
      const quantity = roundQty(Math.abs(delta), precision);
      const side = delta > 0 ? "BUY" : "SELL";
      const notionalUsdt = quantity * (price || 0);
      const orderFields = { kind: "order", symbol, side, quantity, price, notionalUsd: notionalUsdt, equity };
      if (quantity < minQty) {
        await track(row, { kind: "skip", symbol, side, quantity, price, notionalUsd: notionalUsdt, equity, ok: false, detail: "below min quantity" });
        continue;
      }
      if (contract && notionalUsdt < contract.minNotional) {
        await track(row, { kind: "skip", symbol, side, quantity, price, notionalUsd: notionalUsdt, equity, ok: false, detail: "below min notional" });
        continue;
      }
      const maxLeverage = contract ? contract.maxLeverage : leverage;
      const symbolLeverage = leverageForGross(grossOf(book.weights), maxLeverage);
      try {
        const preferenceError = await setLeverage(client, symbol, symbolLeverage, marginState);
        const locked = leverageLocked(preferenceError);
        if (preferenceError && !locked) {
          errors.push(`${symbol} leverage (${marginState.mode}): ${preferenceError}`);
          await track(row, { ...orderFields, ok: false, detail: preferenceError });
          await sleep(150);
          continue;
        }
        await place(client, symbol, delta, precision, false, allowed);
        await track(row, { ...orderFields, ok: true, detail: null });
      } catch (error) {
        errors.push(error.message);
        await track(row, { ...orderFields, ok: false, detail: error.message });
      }
      await sleep(150);
    }

    return await finish(errors, marginState.mode);

    async function finish(errors, marginMode) {
      await store.markRun(id, {
        peakEquity: peak,
        lastRebalanceDay: errors.length ? row.last_rebalance_day : today,
        halted: false,
        lastError: errors.length ? errors.join("; ") : null,
        // Same rule as the day marker: the book counts as traded only when the run had no errors.
        lastBookDate: errors.length ? null : book.decisionDate,
      });
      console.log(`rebalance ${id} book=${book.tradeDate} ${book.mode} mode=${marginMode} errors=${errors.length}`);
      await track(row, {
        kind: "rebalance",
        equity,
        ok: errors.length === 0,
        detail: `finished book=${book.tradeDate} ${book.mode} mode=${marginMode} errors=${errors.length}`,
      });
      return { date: book.tradeDate, mode: book.mode, weights: book.weights, equity, errors };
    }
  } catch (error) {
    console.error(`rebalance ${id} failed: ${error.message}`);
    const saved = await store.getAccount(id).catch(() => null);
    await store.markRun(id, {
      peakEquity: saved?.peak_equity ?? null,
      lastRebalanceDay: saved?.last_rebalance_day ?? null,
      halted: false,
      lastError: error.message,
    }).catch(() => {});
    await track(saved || { id, book: null, owner_id: null }, { kind: "error", ok: false, detail: error.message });
    return { error: error.message };
  } finally {
    running.delete(id);
  }
}

async function flattenAccount(id) {
  const row = await store.getAccount(id);
  if (!row) return { missing: true };
  const client = new SharkClient(row.api_key, await store.secretOf(row));
  const info = await exchangeInfo();
  await flatten(client, info, row, await ownSymbols(id));
  return { flattened: true };
}

/**
 * Due = has not yet finished trading the current book (last_book_date differs from its
 * decisionDate), so a new book is traded even by accounts that already ran today. The book is
 * fetched once per pass. Missing, unusable or not for today: only the drawdown stop runs, nothing
 * else is traded and nothing is marked, so the next pass (15 minutes) tries again.
 */
/**
 * RERUN_ACCOUNTS, "2026-12-25:e4f07f0d": accounts that trade that decision day's book once more although it is marked
 * done. Once per start of the bot, and nothing for any other day.
 */
const rerun = new Set();
function rerunDue(id, day) {
  const [date, names = ""] = String(process.env.RERUN_ACCOUNTS || "").split(":");
  if (date.trim() !== day || !margin.fixedMarginOn(id, names) || rerun.has(`${id} ${day}`)) return false;
  rerun.add(`${id} ${day}`);
  return true;
}

async function runDue() {
  const today = utcDay();
  const accounts = await store.listTradable();
  if (!accounts.length) return;
  const { book, skip } = await engine.bookForDay(today);
  if (skip) {
    // No trading this pass, but the drawdown stop still runs, for the accounts that have not run
    // today (the rule from before the engine book).
    const check = accounts.filter((account) => account.last_rebalance_day !== today);
    console.log(`rebalance pass skipped: ${skip}; drawdown check for ${check.length}`);
    for (const account of check) await rebalanceAccount(account.id, { skip });
    return;
  }
  const due = accounts.filter((account) => account.last_book_date !== book.decisionDate || rerunDue(account.id, book.decisionDate));
  console.log(`rebalance due ${due.length} book=${book.decisionDate}`);
  for (const account of due) await rebalanceAccount(account.id, { book });
}

function isRunning(id) {
  return running.has(id);
}

module.exports = { rebalanceAccount, flattenAccount, runDue, isRunning, utcDay, equityOf, unrealisedOf, exchangeInfo, BOOK_SYMBOLS, setLeverage, leverageLocked };
