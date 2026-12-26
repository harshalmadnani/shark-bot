// Accounts on fixed leverage (margin.js) against a Shark that enforces margin (fake_shark.js). No network, no database.
const realTimeout = global.setTimeout;
global.setTimeout = (fn, ms, ...args) => realTimeout(fn, 0, ...args);
const test = require("node:test");
const assert = require("node:assert/strict");
const { fakeShark } = require("./fake_shark");
const { fixedMarginOn, sliceOf, fitBook } = require("./margin");
const store = require("./store");
const rb = require("./rebalance");

let ID = "e7346802-1111-2222-3333-444455556666";
const COINS = {
  BTCUSDT: { price: 48_000, minNotional: 115 }, ETHUSDT: { price: 1_600, minNotional: 23 }, SOLUSDT: { price: 60 },
  ENAUSDT: { price: 0.13, precision: 0, minQty: 1 }, LITUSDT: { price: 2.4, precision: 1 }, ONDOUSDT: { price: 0.16, precision: 1 }, ZROUSDT: { price: 0.63, precision: 1 }, WIFUSDT: { price: 1 },
};
const BOOK = { ENA: 0.6, LIT: 0.6, ONDO: -0.6, ZRO: -0.6 };
/** As a stuck account on 2026-12-24: shorts of the November book in profit, next to nothing free. */
const NOVEMBER = [{ symbol: "ETHUSDT", qty: -0.5, leverage: 8, entry: 1_800 }, { symbol: "SOLUSDT", qty: -10, leverage: 7, entry: 78 }, { symbol: "BTCUSDT", qty: -0.006, leverage: 8, entry: 64_500 }];

function account({ on = true, traded = ["BTCUSDT", "ETHUSDT", "SOLUSDT"], id = "e7346802" } = {}) {
  ID = `${id}-1111-2222-3333-444455556666`;
  process.env.FIXED_MARGIN_ACCOUNTS = on ? id : "";
  process.env.CLOSE_ALL_ACCOUNTS = "";
  const row = { id: ID, book: "moon", api_key: "K", peak_equity: null, last_rebalance_day: null, halted: false };
  const activity = [];
  Object.assign(store, { getAccount: async () => row, secretOf: async () => "S", tradedSymbols: async () => traded, recordActivity: async (e) => { activity.push(e); }, markRun: async (id, m) => { row.marks = m; } });
  return { row, activity };
}
async function run(weights = BOOK, mode = "trade") {
  const { log, error } = console;
  console.log = console.error = () => {};
  try { return await rb.rebalanceAccount(ID, { book: { version: "brake-market", decisionDate: "d", tradeDate: rb.utcDay(), mode, weights } }); } finally { Object.assign(console, { log, error }); }
}
const near = (shark, wanted, scale = 1) => {
  const got = shark.weights();
  for (const [coin, weight] of Object.entries(wanted)) assert.ok(Math.abs((got[`${coin}USDT`] || 0) - weight * scale) < 0.03, `${coin} at ${got[`${coin}USDT`]}, wanted ${weight * scale}`);
};

test("off unless the account is named: the old path, its orders refused, nothing taken from its margin", async () => {
  const shark = fakeShark({ free: 300, coins: COINS, positions: NOVEMBER });
  account({ on: false });
  const result = await run();
  assert.ok(result.errors.length > 0 && result.errors.every((e) => /Insufficient margin/.test(e)));
  assert.deepEqual([shark.orders.length, shark.taken.length], [0, 0]);
  assert.deepEqual([fixedMarginOn(ID, ""), fixedMarginOn(ID, "all"), fixedMarginOn(ID, " 11111111, e7346802 "), fixedMarginOn(ID, "e73")], [false, true, true, false]);
});

test("a stuck account closes in slices, each freeing margin for the next, and ends on the book", async () => {
  const shark = fakeShark({ free: 300, coins: COINS, positions: NOVEMBER });
  const { row } = account();
  const result = await run();
  assert.deepEqual([result.errors, shark.refused], [[], []]);
  assert.ok(shark.orders.filter((o) => o.reduceOnly).length > 3, "more closing orders than positions");
  const firstOpen = shark.orders.findIndex((o) => !o.reduceOnly);
  assert.ok(shark.orders.slice(firstOpen).every((o) => !o.reduceOnly), "every close goes before any increase");
  for (const gone of ["BTCUSDT", "ETHUSDT", "SOLUSDT"]) assert.equal(shark.positions.has(gone), false, gone);
  near(shark, BOOK);
  assert.equal(row.marks.lastRebalanceDay, rb.utcDay());
});

test("with nothing free it takes margin back from a position it is closing, and only as much as Shark allows", async () => {
  const shark = fakeShark({ free: 0, coins: COINS, positions: NOVEMBER });
  account();
  assert.deepEqual((await run()).errors, []);
  assert.equal(shark.taken.length, 1);
  near(shark, BOOK);
});

test("Shark gives no margin back: no order is sent, the coins are named and the day stays open", async () => {
  const shark = fakeShark({ free: 0, coins: COINS, positions: NOVEMBER, reduceRatio: 0 });
  const { row } = account();
  const result = await run();
  assert.equal(shark.orders.length, 0);
  assert.ok(result.errors.some((e) => /ETHUSDT: not closed, too little free margin/.test(e)));
  assert.notEqual(row.marks.lastRebalanceDay, rb.utcDay());
});

test("isolated accounts open at 5x and cross accounts at 9x, whatever the day's book", async () => {
  for (const [cross, leverage] of [[false, 5], [true, 9]]) {
    const shark = fakeShark({ free: 100_000, coins: COINS, cross });
    account();
    await run({ ENA: 0.1, ONDO: -0.1 });
    assert.deepEqual([...new Set(shark.orders.map((o) => o.leverage))], [leverage]);
  }
});

test("a book too large for the leverage is scaled down evenly", async () => {
  const big = { ENA: 1.3, LIT: 1.3, ONDO: -1.3, ZRO: -1.3 }; // 5.2x: at 5x its margin would be 104% of equity
  const shark = fakeShark({ free: 100_000, coins: COINS });
  account();
  assert.deepEqual((await run(big)).errors, []);
  near(shark, big, 4 / 5.2);
  const { scale } = fitBook(new Map([["ENAUSDT", 5.2]]), new Map([["ENAUSDT", { maxLeverage: 10 }]]), "CROSS");
  assert.equal(scale, 1, "on cross margin the same book fits whole");
});

test("a position under the leverage is closed and opened again once; the next day changes nothing", async () => {
  const shark = fakeShark({ free: 40_000, coins: COINS, positions: [{ symbol: "ENAUSDT", qty: 460_000, leverage: 1 }] });
  account({ traded: ["ENAUSDT"] });
  assert.deepEqual((await run()).errors, []);
  assert.equal(shark.positions.get("ENAUSDT").leverage, 5);
  near(shark, BOOK);
  const sent = shark.orders.length;
  assert.deepEqual((await run()).errors, []);
  assert.equal(shark.orders.length, sent);
});

test("a suspended coin stays as it is, is reported, is not opened on top of, and the rest trades", async () => {
  const shark = fakeShark({ free: 50_000, coins: { ...COINS, ENAUSDT: { ...COINS.ENAUSDT, suspended: true } }, positions: [{ symbol: "ENAUSDT", qty: 10_000, leverage: 2 }] });
  account({ traded: ["ENAUSDT"] });
  const result = await run();
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /suspended/);
  assert.equal(shark.positions.get("ENAUSDT").qty, 10_000);
  assert.deepEqual([...shark.positions.keys()].sort(), ["ENAUSDT", "LITUSDT", "ONDOUSDT", "ZROUSDT"]);
});

test("the user's own coin is never touched, for an order or for its margin", async () => {
  const shark = fakeShark({ free: 0, coins: COINS, positions: [...NOVEMBER, { symbol: "WIFUSDT", qty: 500, leverage: 1 }] });
  account();
  await run();
  assert.equal(shark.positions.get("WIFUSDT").qty, 500);
  assert.equal(shark.positions.get("WIFUSDT").taken, 0);
  assert.ok(!shark.orders.some((o) => o.symbol === "WIFUSDT"));
});

test("a reduce-only book opens nothing and re-levers nothing; a flatten book closes everything", async () => {
  const start = [{ symbol: "ENAUSDT", qty: 10_000, leverage: 1 }, { symbol: "ETHUSDT", qty: -0.5, leverage: 8 }];
  let shark = fakeShark({ free: 20_000, coins: COINS, positions: start });
  account({ traded: ["ENAUSDT", "ETHUSDT"] });
  await run(BOOK, "reduce_only");
  assert.deepEqual([[...shark.positions.keys()], shark.orders.every((o) => o.reduceOnly)], [["ENAUSDT"], true]);
  shark = fakeShark({ free: 300, coins: COINS, positions: start });
  await run({}, "flatten");
  assert.equal(shark.positions.size, 0);
});

test("disconnecting a stuck account closes it the same way", async () => {
  const shark = fakeShark({ free: 300, coins: COINS, positions: NOVEMBER });
  account();
  assert.deepEqual(await rb.flattenAccount(ID), { flattened: true });
  assert.equal(shark.positions.size, 0);
});

test("a slice never leaves less than one minimum order behind", () => {
  const leg = { delta: -10, price: 1, contract: { minQty: 0.1, minNotional: 5, quantityPrecision: 1 }, position: { leverage: 1 } };
  assert.equal(sliceOf(leg, 1_200, 100), 10, "all of it when it fits");
  assert.equal(sliceOf(leg, 1_100, 100), 0, "9.3 would leave 0.7, and half would leave less than 5.25");
  assert.equal(sliceOf({ ...leg, delta: -20 }, 2_200, 100), 14.7, "18.7 would leave 1.3");
  assert.equal(sliceOf({ ...leg, delta: -4 }, 1_200, 100), 0, "under one minimum order");
});

test("close-all: a named account with nothing free is closed in one request and opened on the book", async () => {
  const shark = fakeShark({ free: 0, coins: COINS, positions: NOVEMBER, reduceRatio: 0 });
  const { row, activity } = account({ id: "aaaaaaa1" });
  process.env.CLOSE_ALL_ACCOUNTS = "aaaaaaa1";
  assert.deepEqual((await run()).errors, []);
  assert.equal(shark.closeAlls, 1);
  assert.deepEqual([...shark.positions.keys()].sort(), ["ENAUSDT", "LITUSDT", "ONDOUSDT", "ZROUSDT"]);
  near(shark, BOOK);
  assert.equal(row.marks.lastRebalanceDay, rb.utcDay());
  assert.equal(activity.filter((e) => e.kind === "order" && /close all/.test(e.detail)).length, 3);
});

test("close-all is not sent for an account not named, one holding a coin the bot never traded, or one that can close in slices", async () => {
  for (const [id, named, positions, free] of [["aaaaaaa2", "", NOVEMBER, 0], ["aaaaaaa3", "aaaaaaa3", [...NOVEMBER, { symbol: "WIFUSDT", qty: 20, leverage: 5 }], 0], ["aaaaaaa4", "aaaaaaa4", NOVEMBER, 300]]) {
    const shark = fakeShark({ free, coins: COINS, positions, reduceRatio: 0 });
    account({ id });
    process.env.CLOSE_ALL_ACCOUNTS = named;
    await run();
    assert.equal(shark.closeAlls, 0, id);
    if (!free) assert.equal(shark.positions.size, positions.length, id);
  }
});

test("close-all refused, or accepted with nothing closed: no new position, the day stays open, asked once a day", async () => {
  for (const [id, closeAll, why] of [["aaaaaaa5", "refuse", /close all: Insufficient margin/], ["aaaaaaa6", "stuck", /still shows positions/]]) {
    const shark = fakeShark({ free: 0, coins: COINS, positions: NOVEMBER, reduceRatio: 0, closeAll });
    const { row } = account({ id });
    process.env.CLOSE_ALL_ACCOUNTS = id;
    const result = await run();
    assert.ok(result.errors.some((e) => why.test(e)), result.errors.join("; "));
    await run();
    assert.deepEqual([shark.closeAlls, shark.orders.length, shark.positions.size], [1, 0, 3]);
    assert.notEqual(row.marks.lastRebalanceDay, rb.utcDay());
  }
});

test("close-all: an old wallet read just after it does not leave the account in cash; one that never clears keeps the day open", async () => {
  for (const [id, stale, done] of [["aaaaaaa7", 5, true], ["aaaaaaa8", 500, false]]) {
    const shark = fakeShark({ free: 0, coins: COINS, positions: NOVEMBER, reduceRatio: 0, stale });
    const { row } = account({ id });
    process.env.CLOSE_ALL_ACCOUNTS = id;
    const result = await run();
    assert.equal(row.marks.lastRebalanceDay === rb.utcDay(), done, id);
    if (done) near(shark, BOOK);
    else assert.ok(result.errors.some((e) => /nothing opened/.test(e)), result.errors.join("; "));
  }
});

test("RERUN_ACCOUNTS trades one account's finished day once more, for that day only", async () => {
  const engine = require("./engine");
  engine.bookForDay = async () => ({ book: { version: "brake-market", decisionDate: "2026-12-25", tradeDate: rb.utcDay(), mode: "trade", weights: BOOK } });
  const { log } = console;
  for (const [setting, opens] of [["", 0], ["2026-12-24:bbbbbbb1", 0], ["2026-12-25:bbbbbbb2", 0], ["2026-12-25:bbbbbbb1", 4]]) {
    const shark = fakeShark({ free: 100_000, coins: COINS });
    account({ id: "bbbbbbb1" });
    store.listTradable = async () => [{ id: ID, last_book_date: "2026-12-25", last_rebalance_day: rb.utcDay() }];
    process.env.RERUN_ACCOUNTS = setting;
    console.log = () => {};
    try { await rb.runDue(); await rb.runDue(); } finally { console.log = log; }
    assert.equal(shark.orders.length, opens, setting);
  }
  process.env.RERUN_ACCOUNTS = "";
});

/** ICP on 2026-12-26: 4 coins were $5.89 at the daily close and $5.67 at the price then, under Shark's $5.75. */
const DIPPED = { ...COINS, ICPUSDT: { price: 1.473, live: 1.417, precision: 0, minQty: 1 } };
const SMALL_BOOK = { ENA: 0.6, LIT: 0.6, ONDO: -0.6, ICP: -0.12 };

test("an order Shark finds too small at the current price is skipped: no error, the rest trades, the day is done", async () => {
  const shark = fakeShark({ free: 5_000, coins: DIPPED });
  const { row, activity } = account();
  assert.deepEqual((await run(SMALL_BOOK)).errors, []);
  assert.deepEqual(shark.refused, ["ICPUSDT: Order quantity is out of range"], "it was sent, and refused");
  assert.deepEqual([...shark.positions.keys()].sort(), ["ENAUSDT", "LITUSDT", "ONDOUSDT"]);
  assert.equal(row.marks.lastRebalanceDay, rb.utcDay());
  assert.deepEqual(activity.filter((e) => e.symbol === "ICPUSDT").map((e) => [e.kind, e.ok, e.detail]), [["skip", false, "below Shark's minimum order at the current price"]]);
});

test("a position too small to close stays as it is: nothing opened on top of it, no close-all, the day is done", async () => {
  for (const book of [SMALL_BOOK, { ...SMALL_BOOK, ICP: 0.12 }, { ENA: 0.6, LIT: 0.6, ONDO: -0.6 }]) {
    const shark = fakeShark({ free: 4_700, coins: DIPPED, positions: [{ symbol: "ICPUSDT", qty: -4, leverage: 2 }] });
    const { row } = account({ id: "ccccccc1", traded: ["ICPUSDT"] });
    assert.deepEqual((await run(book)).errors, []);
    assert.deepEqual([shark.positions.get("ICPUSDT").qty, shark.closeAlls, shark.positions.size], [-4, 0, 4]);
    assert.equal(row.marks.lastRebalanceDay, rb.utcDay());
  }
});

test("the same refusal of an order well above the minimum is still an error, and the day stays open", async () => {
  const shark = fakeShark({ free: 5_000, coins: { ...DIPPED, ONDOUSDT: { price: 0.16, live: 0.01, precision: 1 } } });
  const { row } = account();
  assert.deepEqual((await run(SMALL_BOOK)).errors, ["ONDOUSDT: Order quantity is out of range"]);
  assert.equal(shark.positions.size, 2);
  assert.notEqual(row.marks.lastRebalanceDay, rb.utcDay());
});

test("closing an account for good still reports a position too small to close", async () => {
  const shark = fakeShark({ free: 4_700, coins: DIPPED, positions: [{ symbol: "ICPUSDT", qty: -4, leverage: 2 }] });
  account({ id: "ccccccc2", traded: ["ICPUSDT"] });
  await assert.rejects(rb.flattenAccount(ID), /did not close: ICPUSDT: Order quantity is out of range/);
  assert.equal(shark.positions.size, 1);
});
