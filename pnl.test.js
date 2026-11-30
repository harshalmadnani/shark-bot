const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAdminPnl } = require("./pnl");

const NOW = new Date("2026-11-30T12:00:00.000Z");

test("a buy then a sell locks in the price difference, and open is what equity still holds", () => {
  const result = buildAdminPnl({
    rate: 106,
    now: NOW,
    accounts: [{ id: "acct-1", book: "moon", halted: false, owner_email: "Trader@Example.com" }],
    firstEquity: [{ account_id: "acct-1", equity: 10000, at: "2026-11-10T00:00:00.000Z" }],
    lastEquity: [{ account_id: "acct-1", equity: 11000, at: "2026-11-30T00:00:00.000Z" }],
    orders: [
      { account_id: "acct-1", at: "2026-11-11T00:00:00.000Z", book: "moon", symbol: "BTCUSDT", side: "BUY", quantity: 1, price: 100 },
      { account_id: "acct-1", at: "2026-11-12T00:00:00.000Z", book: "moon", symbol: "BTCUSDT", side: "SELL", quantity: 1, price: 110 },
    ],
  });

  const row = result.rows[0];
  assert.equal(row.email, "trader@example.com");
  assert.equal(row.connected, true);
  assert.equal(row.closedPnl, 1060);
  assert.equal(row.totalPnl, 1000);
  assert.equal(row.openPnl, -60);
  assert.equal(row.totalPnlPct, 10);
  assert.equal(result.books.find((book) => book.book === "moon").connected.totalPnlPct, 10);
  assert.equal(result.books.find((book) => book.book === "alpha").connected.accounts, 0);
});

test("a flatten with no price uses the nearest priced fill of that coin", () => {
  const result = buildAdminPnl({
    rate: 100,
    now: NOW,
    accounts: [
      { id: "acct-a", book: "alpha", halted: false, email: "a@example.com" },
      { id: "acct-b", book: "alpha", halted: true, email: "b@example.com" },
    ],
    firstEquity: [
      { account_id: "acct-a", equity: 5000, at: "2026-11-01T00:00:00.000Z" },
      { account_id: "acct-b", equity: 5000, at: "2026-11-01T00:00:00.000Z" },
    ],
    lastEquity: [
      { account_id: "acct-a", equity: 5000, at: "2026-11-20T00:00:00.000Z" },
      { account_id: "acct-b", equity: 4000, at: "2026-11-20T00:00:00.000Z" },
    ],
    orders: [
      { account_id: "acct-a", at: "2026-11-02T00:00:00.000Z", book: "alpha", symbol: "ETHUSDT", side: "BUY", quantity: 2, price: 100 },
      { account_id: "acct-b", at: "2026-11-03T00:00:00.000Z", book: "alpha", symbol: "ETHUSDT", side: "BUY", quantity: 1, price: 130 },
      { account_id: "acct-a", at: "2026-11-04T00:00:00.000Z", book: "alpha", symbol: "ETHUSDT", side: "SELL", quantity: 2, price: null },
    ],
  });

  const row = result.rows.find((item) => item.accountId === "acct-a");
  // (130 - 100) x 2 coins x 100 INR per USDT.
  assert.equal(row.closedPnl, 6000);
  assert.equal(row.totalPnl, 0);
  assert.equal(row.openPnl, -6000);
  assert.equal(row.halted, false);
  assert.equal(result.rows.find((item) => item.accountId === "acct-b").halted, true);
});

test("an account that only remains in the history is disconnected and keeps its last book", () => {
  const result = buildAdminPnl({
    rate: 106,
    now: NOW,
    accounts: [],
    firstEquity: [{ account_id: "gone", equity: 2000, at: "2026-11-01T00:00:00.000Z" }],
    lastEquity: [{ account_id: "gone", equity: 1800, at: "2026-11-15T00:00:00.000Z" }],
    orders: [
      { account_id: "gone", at: "2026-11-02T00:00:00.000Z", book: "flywheel", symbol: "SOLUSDT", side: "BUY", quantity: 1, price: 50 },
      { account_id: "gone", at: "2026-11-03T00:00:00.000Z", book: "flywheel", symbol: "SOLUSDT", side: "SELL", quantity: 1, price: 40 },
    ],
  });

  const row = result.rows[0];
  assert.equal(row.connected, false);
  assert.equal(row.book, "flywheel");
  assert.equal(row.email, null);
  assert.equal(row.closedPnl, -1060);
  assert.equal(row.totalPnl, -200);
  assert.equal(result.books.find((book) => book.book === "flywheel").disconnected.totalPnlPct, -10);
  assert.equal(result.books.find((book) => book.book === "flywheel").combined.accounts, 1);
});
