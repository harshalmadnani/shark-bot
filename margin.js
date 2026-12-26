/**
 * Trading that never runs out of margin (2026-12-24), for the accounts named in FIXED_MARGIN_ACCOUNTS.
 *
 * The daily run used to set each coin's leverage from that day's book: 1x to 3x on a small one. Shark refuses to
 * change the leverage of an open position, so when the book grew the wallet was already all locked margin. Shark
 * asks free margin for every order, a reduce-only close included (55 of 55 closes on 2026-12-24 fit that), so those
 * accounts could neither trade nor close: 36 of them, some since November.
 *
 * Here:
 * - leverage is the same every day, enough for the largest book (`LEVERAGE`), and the book is scaled down evenly
 *   when its margin would pass `MARGIN_USE` of equity;
 * - a held position under that leverage is closed and opened again at it, once;
 * - a close that needs more free margin than there is goes out in slices, each one freeing margin for the next; when
 *   not even the smallest slice fits, margin is first taken back from a position about to be closed (reduce-margin);
 * - increases are scaled down together to the margin that is free, so none is refused.
 */
const { sharkError } = require("./shark");
const { roundQty } = require("./book");

/** Cross: the largest book the strategy makes is 7.2x, and 7.2 / 0.8 is 9. Isolated: a position is liquidated on its own after a move of about 1/leverage against it, so it stays at 5x and the largest books are scaled to 4x. */
const LEVERAGE = { CROSS: 9, ISOLATED: 5 };
/** The share of equity a full book may lock as margin. */
const MARGIN_USE = 0.8;
/** The share of the free margin an order may ask for: fees, and prices moving since they were read. */
const FREE_USE = 0.85;
const MAX_SLICES = 40;

/** FIXED_MARGIN_ACCOUNTS: "all", or account ids (or their first 8 characters or more) separated by commas. Empty: nobody. */
function fixedMarginOn(id, setting = process.env.FIXED_MARGIN_ACCOUNTS || "") {
  const names = setting.split(",").map((name) => name.trim().toLowerCase()).filter(Boolean);
  return names.includes("all") || names.some((name) => name.length >= 8 && String(id).toLowerCase().startsWith(name));
}

/** CLOSE_ALL_ACCOUNTS, written as FIXED_MARGIN_ACCOUNTS: who may be closed with one close-all request when not one close fits. Empty: nobody. */
const closeAllOn = (id) => fixedMarginOn(id, process.env.CLOSE_ALL_ACCOUNTS || "");

const number = (value) => (value === null || value === undefined || value === "" ? NaN : Number(value));

/** Each open position by symbol: signed quantity, leverage, margin (INR), its id and its margin mode. Two rows of one symbol are one with no id. */
function positionsBySymbol(rows) {
  const out = new Map();
  for (const row of rows) {
    const symbol = row.contractPair || row.symbol;
    const amount = Math.abs(number(row.quantity ?? row.positionAmount) || 0);
    if (!symbol || !amount) continue;
    const next = {
      symbol,
      qty: row.positionType === "SHORT" ? -amount : amount,
      leverage: Math.max(1, number(row.leverage) || 1),
      marginInr: Math.max(0, number(row.marginInMarginAsset) || 0),
      id: row.positionId || null,
      mode: String(row.marginType || "").toUpperCase(),
    };
    const seen = out.get(symbol);
    out.set(symbol, seen ? { ...seen, qty: seen.qty + next.qty, leverage: Math.min(seen.leverage, next.leverage), marginInr: seen.marginInr + next.marginInr, id: null } : next);
  }
  return out;
}

const leverageOf = (contract, mode) => Math.max(1, Math.min(LEVERAGE[mode], Math.floor(contract?.maxLeverage || 1)));

/** The book scaled down evenly so that its margin is at most MARGIN_USE of equity. */
function fitBook(targets, contracts, mode) {
  let margin = 0;
  for (const [symbol, weight] of targets) margin += Math.abs(weight) / leverageOf(contracts.get(symbol), mode);
  const scale = margin > MARGIN_USE ? MARGIN_USE / margin : 1;
  return { scale, targets: new Map([...targets].map(([symbol, weight]) => [symbol, weight * scale])) };
}

/**
 * What to close and what to open. `band`: a change under this share of equity is left alone. A position under the
 * day's leverage is closed whole and opened again at its target. `reduceOnly`: only what shrinks a position.
 */
function planLegs({ targets, positions, prices, contracts, equity, rate, mode, band, reduceOnly = false }) {
  const closes = [];
  const opens = [];
  const skipped = [];
  for (const symbol of new Set([...targets.keys(), ...positions.keys()])) {
    const contract = contracts.get(symbol);
    const price = prices.get(symbol);
    const held = positions.get(symbol);
    const weight = targets.get(symbol) || 0;
    if (!contract || !(price > 0)) {
      skipped.push({ symbol, reason: contract ? "no price" : "not listed", error: Boolean(contract) });
      continue;
    }
    const current = held ? held.qty : 0;
    const target = roundQty((weight * equity) / (price * rate), contract.quantityPrecision);
    const inr = (qty) => Math.abs(qty) * price * rate;
    const leverage = leverageOf(contract, mode);
    const relever = !reduceOnly && current !== 0 && target !== 0 && held.leverage < leverage && inr(target) / rate >= contract.minNotional;
    if (!relever && target !== 0 && inr(target - current) <= equity * band) {
      if (target !== current) skipped.push({ symbol, reason: "inside rebalance band" });
      continue;
    }
    const flips = current !== 0 && target !== 0 && Math.sign(current) !== Math.sign(target);
    const whole = current !== 0 && (target === 0 || flips || relever);
    const shrinks = current !== 0 && !whole && Math.abs(target) < Math.abs(current);
    if (whole || shrinks) closes.push({ symbol, delta: whole ? -current : target - current, left: whole ? 0 : Math.abs(target), price, contract, position: held });
    const open = whole ? target : shrinks ? 0 : target - current;
    if (open !== 0 && !reduceOnly) opens.push({ symbol, delta: open, price, contract, leverage: current !== 0 && !whole ? held.leverage : leverage, fresh: current === 0 || whole });
  }
  return { closes, opens, skipped };
}

/** Rounded down, so a slice never asks for more than it was sized for. */
function floorQty(qty, precision) {
  const factor = 10 ** Math.max(0, Number(precision) || 0);
  return Math.floor(qty * factor + 1e-9) / factor;
}

/**
 * The largest part of a close that `free` INR of margin allows, or 0. A part never leaves behind less than one
 * minimum order, which could not be closed later.
 */
function sliceOf(leg, free, rate) {
  const { contract, price, position } = leg;
  const rest = Math.abs(leg.delta);
  const smallest = Math.max(contract.minQty, contract.minNotional / price);
  if (rest < smallest) return 0;
  const most = floorQty((free * FREE_USE * position.leverage) / (price * rate), contract.quantityPrecision);
  if (most >= rest) return rest;
  const part = Math.min(most, floorQty(rest - smallest * 1.05, contract.quantityPrecision));
  return part >= smallest * 1.02 ? part : 0;
}

/**
 * Sends the closes, whatever the free margin. `io`: free() reads the free margin (INR), place(leg, signed quantity)
 * sends one reduce-only order, takeMargin(position, INR) takes margin back; the last two throw when Shark refuses.
 * Returns, by symbol with why: `failed`, not fully closed, and `small`, left open because Shark refused the whole rest
 * as below its minimum order (error.tooSmall). A small one is not an error: nothing can be sent for it.
 */
async function sendCloses(legs, rate, io) {
  const failed = new Map();
  const small = new Map();
  const waiting = [];
  for (const leg of legs) {
    const smallest = Math.max(leg.contract.minQty, leg.contract.minNotional / leg.price);
    // Worth less than one minimum order: nothing can be sent for it, and it is not an error.
    if (Math.abs(leg.delta) >= smallest) waiting.push({ ...leg });
  }
  const asked = new Set();
  let factor = 1;
  for (let sent = 0; waiting.length && sent < MAX_SLICES; sent += 1) {
    const free = (await io.free()) * factor;
    let best = null;
    for (const leg of waiting) {
      const quantity = sliceOf(leg, free, rate);
      const frees = (quantity * leg.price * rate) / leg.position.leverage;
      if (quantity > 0 && (!best || frees > best.frees)) best = { leg, quantity, frees };
    }
    if (!best) {
      // Not one minimum order fits: take margin back from a position being closed, largest first, each asked once.
      const source = waiting.filter((leg) => leg.position.id && leg.position.marginInr > 0 && !asked.has(leg.symbol)).sort((a, b) => b.position.marginInr - a.position.marginInr)[0];
      if (!source) break;
      asked.add(source.symbol);
      const ratio = Math.min(0.5, (source.contract.reduceMarginPercent || 0) / 100);
      const amount = Math.floor(source.position.marginInr * ratio * 0.9);
      if (amount > 0) {
        try {
          await io.takeMargin(source.position, amount);
          factor = 1;
        } catch (error) {
          failed.set(`${source.symbol} margin`, error.message);
        }
      }
      continue;
    }
    const { leg, quantity } = best;
    try {
      await io.place(leg, Math.sign(leg.delta) * quantity);
      factor = 1;
      leg.delta = Math.sign(leg.delta) * roundQty(Math.abs(leg.delta) - quantity, leg.contract.quantityPrecision);
      if (leg.delta === 0) waiting.splice(waiting.indexOf(leg), 1);
    } catch (error) {
      if (/insufficient margin/i.test(error.message)) {
        // The price moved, or more was locked than read: try half as much.
        factor /= 2;
        if (factor < 0.2) break;
      } else {
        waiting.splice(waiting.indexOf(leg), 1);
        (error.tooSmall && quantity >= Math.abs(leg.delta) ? small : failed).set(leg.symbol, error.message);
      }
    }
  }
  for (const leg of waiting) failed.set(leg.symbol, `${leg.symbol}: not closed, too little free margin on Shark`);
  // A refused margin take is only a reason when something stayed open.
  if (!waiting.length) for (const key of [...failed.keys()]) if (key.endsWith(" margin")) failed.delete(key);
  return { failed, small };
}

/** The increases, all scaled by the same factor when their margin is more than the free margin allows. */
function fitOpens(opens, free, rate) {
  const need = opens.reduce((sum, leg) => sum + (Math.abs(leg.delta) * leg.price * rate) / leg.leverage, 0);
  const allowed = Math.max(0, free) * 0.95;
  const scale = need > allowed ? allowed / need : 1;
  return { scale, opens: opens.map((leg) => ({ ...leg, delta: Math.sign(leg.delta) * floorQty(Math.abs(leg.delta) * scale, leg.contract.quantityPrecision) })) };
}

/** Free margin (INR) from the futures wallet: marginBalance, which on Shark is the wallet less all locked margin (see rebalance.js equityOf). */
function freeOf(wallet) {
  const free = number(wallet?.marginBalance);
  if (!Number.isFinite(free)) throw new Error("Shark did not report the free margin");
  return Math.max(0, free);
}

/** Takes `amount` INR of margin back from a position. The wallet is read again after, so only what Shark really freed is used. */
async function takeMargin(client, position, amount, rate) {
  // Sent in USDT: rupees were refused as "Margin reduction is invalid" (2026-12-26), and the margin history in
  // Shark's docs pairs an amount of 0.1 with 8.7 INR. The unit itself is not documented.
  const usdt = Math.floor((amount / rate) * 100) / 100;
  if (!(usdt > 0)) throw new Error(`${position.symbol}: margin not reduced: too little to take back`);
  const error = sharkError(await client.post("/v1/order/reduce-margin", { positionId: position.id, amount: usdt }));
  if (error) throw new Error(`${position.symbol}: margin not reduced: ${error}`);
}

module.exports = { LEVERAGE, MARGIN_USE, fixedMarginOn, closeAllOn, positionsBySymbol, leverageOf, fitBook, planLegs, sliceOf, sendCloses, fitOpens, freeOf, takeMargin };
