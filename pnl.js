// Closed, open and total profit from the bot's own fills and recorded equity.
// Total is the latest recorded equity minus the first, in INR. Closed replays
// successful orders at average entry price. A fill with no price (a flatten)
// uses the nearest priced fill of that coin. Open is the equity change those
// closes do not explain. No secrets and no order rows leave this function.

const BOOKS = ["moon", "alpha", "flywheel", ""];
const EPS = 1e-8;

function bookOf(value) {
  const name = String(value || "").trim().toLowerCase();
  return BOOKS.includes(name) ? name : "";
}

function timeOf(value) {
  if (value instanceof Date) return value.getTime();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function iso(value) {
  if (value == null || value === "") return null;
  const time = timeOf(value);
  return time ? new Date(time).toISOString() : null;
}

function money(value) {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
}

function percent(value) {
  if (value == null || !Number.isFinite(value)) return null;
  return Math.round(value * 10000) / 10000;
}

function emailOf(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

function labelOf(id) {
  return String(id || "").slice(0, 8);
}

/** Reduce or grow one coin. Realized USDT is only the part that closes. */
function applyFill(qty, avg, side, quantity, price) {
  const signed = side === "BUY" ? quantity : -quantity;
  if (!(Math.abs(signed) > EPS) || !(price > 0)) return { qty, avg, realized: 0 };
  if (Math.abs(qty) < EPS || (qty > 0 && signed > 0) || (qty < 0 && signed < 0)) {
    const next = qty + signed;
    return { qty: next, avg: (Math.abs(qty) * avg + Math.abs(signed) * price) / Math.abs(next), realized: 0 };
  }
  const closed = Math.min(Math.abs(qty), Math.abs(signed));
  const realized = qty > 0 ? (price - avg) * closed : (avg - price) * closed;
  const next = qty + signed;
  if (Math.abs(next) < EPS) return { qty: 0, avg: 0, realized };
  if ((qty > 0) !== (next > 0)) return { qty: next, avg: price, realized };
  return { qty: next, avg, realized };
}

function nearestPrice(series, at) {
  if (!series.length) return null;
  let lo = 0;
  let hi = series.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (series[mid].at < at) lo = mid + 1;
    else hi = mid;
  }
  const right = lo < series.length ? series[lo] : null;
  const left = lo > 0 ? series[lo - 1] : null;
  if (!left) return right.price;
  if (!right) return left.price;
  return Math.abs(right.at - at) < Math.abs(at - left.at) ? right.price : left.price;
}

function tally(rows) {
  const usable = rows.filter((row) => row.totalPnl != null && row.startEquity != null);
  if (!usable.length) {
    return { accounts: 0, startEquity: null, currentEquity: null, closedPnl: null, openPnl: null, totalPnl: null, totalPnlPct: null };
  }
  const startEquity = usable.reduce((sum, row) => sum + row.startEquity, 0);
  const currentEquity = usable.reduce((sum, row) => sum + row.currentEquity, 0);
  const closedPnl = usable.reduce((sum, row) => sum + row.closedPnl, 0);
  const totalPnl = currentEquity - startEquity;
  return {
    accounts: usable.length,
    startEquity: money(startEquity),
    currentEquity: money(currentEquity),
    closedPnl: money(closedPnl),
    openPnl: money(totalPnl - closedPnl),
    totalPnl: money(totalPnl),
    totalPnlPct: startEquity > 0 ? percent((totalPnl / startEquity) * 100) : null,
  };
}

function publicRow(row) {
  return {
    accountId: row.accountId,
    label: row.label,
    email: row.email,
    book: row.book,
    connected: row.connected,
    halted: row.halted,
    startEquity: money(row.startEquity),
    startAt: row.startAt,
    currentEquity: money(row.currentEquity),
    currentAt: row.currentAt,
    closedPnl: money(row.closedPnl),
    openPnl: money(row.openPnl),
    totalPnl: money(row.totalPnl),
    totalPnlPct: percent(row.totalPnlPct),
    fills: row.fills,
  };
}

/**
 * @param {object} input
 * @param {Array<{id: string, book?: string|null, halted?: boolean, owner_email?: string|null, email?: string|null}>} input.accounts
 * @param {Array<{account_id: string, equity: number, at: string|Date}>} input.firstEquity
 * @param {Array<{account_id: string, equity: number, at: string|Date}>} input.lastEquity
 * @param {Array<{account_id: string, at: string|Date, book?: string|null, symbol?: string|null, side?: string|null, quantity?: number|null, price?: number|null}>} input.orders
 * @param {number} input.rate INR per USDT
 * @param {Date} [input.now]
 */
function buildAdminPnl(input) {
  const rate = Number(input.rate);
  if (!(rate > 0)) throw new Error("INR rate is not a positive number");

  const accounts = new Map();
  for (const row of input.accounts || []) {
    accounts.set(String(row.id), {
      book: bookOf(row.book),
      halted: row.halted === true,
      email: emailOf(row.owner_email ?? row.email),
    });
  }

  const first = new Map();
  for (const row of input.firstEquity || []) first.set(String(row.account_id), row);
  const last = new Map();
  for (const row of input.lastEquity || []) last.set(String(row.account_id), row);

  const orders = [...(input.orders || [])].sort((a, b) => timeOf(a.at) - timeOf(b.at));
  const priced = new Map();
  const byAccount = new Map();
  for (const order of orders) {
    const id = String(order.account_id || "");
    if (!id) continue;
    if (!byAccount.has(id)) byAccount.set(id, []);
    byAccount.get(id).push(order);
    const price = Number(order.price);
    const symbol = order.symbol ? String(order.symbol) : "";
    if (symbol && price > 0) {
      if (!priced.has(symbol)) priced.set(symbol, []);
      priced.get(symbol).push({ at: timeOf(order.at), price });
    }
  }

  const ids = new Set([...accounts.keys(), ...first.keys(), ...last.keys(), ...byAccount.keys()]);
  const rows = [];
  for (const accountId of ids) {
    const meta = accounts.get(accountId);
    const start = first.get(accountId);
    const current = last.get(accountId);
    const startEquity = start ? Number(start.equity) : null;
    const currentEquity = current ? Number(current.equity) : null;
    const startAt = start ? timeOf(start.at) : null;
    const fills = byAccount.get(accountId) || [];
    let book = meta ? meta.book : "";
    if (!book) {
      for (let i = fills.length - 1; i >= 0; i -= 1) {
        const tagged = bookOf(fills[i].book);
        if (tagged) {
          book = tagged;
          break;
        }
      }
    }

    const positions = new Map();
    let closedUsdt = 0;
    for (const fill of fills) {
      const symbol = fill.symbol ? String(fill.symbol) : "";
      const side = String(fill.side || "").toUpperCase();
      const quantity = Number(fill.quantity);
      if (!symbol || (side !== "BUY" && side !== "SELL") || !(quantity > 0)) continue;
      let price = Number(fill.price);
      if (!(price > 0)) price = nearestPrice(priced.get(symbol) || [], timeOf(fill.at));
      if (!(price > 0)) continue;
      const position = positions.get(symbol) || { qty: 0, avg: 0 };
      const next = applyFill(position.qty, position.avg, side, quantity, price);
      positions.set(symbol, { qty: next.qty, avg: next.avg });
      if (startAt == null || timeOf(fill.at) >= startAt) closedUsdt += next.realized;
    }

    const closedPnl = closedUsdt * rate;
    const hasEquity = Number.isFinite(startEquity) && Number.isFinite(currentEquity);
    const totalPnl = hasEquity ? currentEquity - startEquity : null;
    const openPnl = totalPnl == null ? null : totalPnl - closedPnl;
    rows.push({
      accountId,
      label: labelOf(accountId),
      email: meta ? meta.email : null,
      book,
      connected: Boolean(meta),
      halted: meta ? meta.halted : false,
      startEquity: hasEquity ? startEquity : null,
      startAt: hasEquity ? iso(start.at) : null,
      currentEquity: hasEquity ? currentEquity : null,
      currentAt: hasEquity ? iso(current.at) : null,
      closedPnl,
      openPnl,
      totalPnl,
      totalPnlPct: hasEquity && startEquity > 0 ? (totalPnl / startEquity) * 100 : null,
      fills: fills.length,
    });
  }

  rows.sort((a, b) => {
    if (a.connected !== b.connected) return a.connected ? -1 : 1;
    const bookOrder = BOOKS.indexOf(a.book) - BOOKS.indexOf(b.book);
    if (bookOrder) return bookOrder;
    return (b.totalPnl ?? -Infinity) - (a.totalPnl ?? -Infinity);
  });

  const books = BOOKS.map((book) => {
    const mine = rows.filter((row) => row.book === book);
    const connected = mine.filter((row) => row.connected);
    const disconnected = mine.filter((row) => !row.connected);
    return {
      book,
      connected: tally(connected),
      disconnected: tally(disconnected),
      combined: tally(mine),
    };
  });

  return {
    unit: "INR",
    rate: money(rate),
    generatedAt: (input.now instanceof Date ? input.now : new Date()).toISOString(),
    books,
    rows: rows.map(publicRow),
  };
}

module.exports = { buildAdminPnl, applyFill };
