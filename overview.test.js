const test = require("node:test");
const assert = require("node:assert/strict");
const { createOverviewCache } = require("./overview");

test("nothing is cached before the first success", () => {
  const cache = createOverviewCache(async () => ({ accounts: 1 }));
  assert.equal(cache.current(), null);
});

test("one refresh runs at a time and a later failure keeps the last totals", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const cache = createOverviewCache(async () => {
    calls += 1;
    if (calls > 1) throw new Error("db down");
    await gate;
    return { accounts: 2, unit: "INR" };
  });

  const first = cache.refresh();
  const second = cache.refresh();
  assert.equal(second, first);
  release();
  const result = await first;
  assert.equal(result.ok, true);
  assert.equal(result.body.accounts, 2);
  assert.equal(calls, 1);
  assert.deepEqual(cache.current(), { accounts: 2, unit: "INR" });

  const again = await cache.refresh();
  assert.equal(again.ok, false);
  assert.equal(again.error.message, "db down");
  assert.deepEqual(cache.current(), { accounts: 2, unit: "INR" });
  assert.equal(calls, 2);
});
