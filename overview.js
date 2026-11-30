// The admin overview scans the whole activity table. That scan was running
// longer than the admin page waits (25 seconds), and each timed-out request
// started another one. Keep one scan in flight and hand the page the last
// totals that finished.

function createOverviewCache(load) {
  let cached = null;
  let pending = null;

  function refresh() {
    if (pending) return pending;
    const started = Date.now();
    pending = Promise.resolve()
      .then(() => load())
      .then((body) => {
        cached = body;
        return { ok: true, body, ms: Date.now() - started };
      })
      .catch((error) => ({ ok: false, error, ms: Date.now() - started }))
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  function current() {
    return cached;
  }

  return { refresh, current };
}

module.exports = { createOverviewCache };
