const crypto = require("crypto");
const { Pool } = require("pg");
const { buildAdminPnl } = require("./pnl");

let pool;

function encryptionKey() {
  const secret = process.env.KEY_ENCRYPTION_SECRET;
  if (!secret) throw new Error("KEY_ENCRYPTION_SECRET is not set");
  return crypto.createHash("sha256").update(secret).digest();
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function decrypt(row) {
  const decipher = crypto.createDecipheriv(
    "aes-256-gcm",
    encryptionKey(),
    Buffer.from(row.secret_iv, "base64")
  );
  decipher.setAuthTag(Buffer.from(row.secret_tag, "base64"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(row.secret_ciphertext, "base64")),
    decipher.final(),
  ]);
  return plain.toString("utf8");
}

function getPool() {
  if (pool) return pool;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const external = /render\.com/.test(connectionString);
  pool = new Pool({
    connectionString,
    max: 5,
    ssl: external ? { rejectUnauthorized: false } : undefined,
  });
  return pool;
}

async function migrate() {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY,
      api_key TEXT NOT NULL UNIQUE,
      secret_ciphertext TEXT NOT NULL,
      secret_iv TEXT NOT NULL,
      secret_tag TEXT NOT NULL,
      peak_equity DOUBLE PRECISION,
      last_rebalance_day TEXT,
      halted BOOLEAN NOT NULL DEFAULT FALSE,
      last_error TEXT,
      last_run_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS book TEXT");
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS owner_id TEXT");
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS owner_email TEXT");
  // The engine book (its decisionDate) this account last finished trading without errors. An account
  // is due until it matches the current book, so a new book is traded even after a run the same day.
  await getPool().query("ALTER TABLE accounts ADD COLUMN IF NOT EXISTS last_book_date TEXT");
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS activity (
      id BIGSERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      book TEXT,
      account_id TEXT,
      owner_id TEXT,
      kind TEXT NOT NULL,
      symbol TEXT,
      side TEXT,
      quantity DOUBLE PRECISION,
      price DOUBLE PRECISION,
      notional_usd DOUBLE PRECISION,
      equity DOUBLE PRECISION,
      ok BOOLEAN,
      detail TEXT
    )
  `);
  await getPool().query("CREATE INDEX IF NOT EXISTS activity_book_at ON activity (book, at DESC)");
  await getPool().query("CREATE INDEX IF NOT EXISTS activity_account_at ON activity (account_id, at DESC)");
  await getPool().query("CREATE INDEX IF NOT EXISTS activity_account_equity ON activity (account_id, at) WHERE equity IS NOT NULL");
  await getPool().query("CREATE INDEX IF NOT EXISTS activity_account_orders ON activity (account_id) INCLUDE (notional_usd) WHERE kind = 'order' AND ok IS TRUE");
  // The baseline lookup has no matching index, so the overview scan was reading
  // the whole activity table and missing the admin page's 25 second limit.
  // Concurrently so account writes are not blocked. A failure here must not
  // stop the bot from trading; the overview cache still serves the last totals.
  await getPool().query("CREATE INDEX CONCURRENTLY IF NOT EXISTS activity_account_baseline ON activity (account_id, at DESC) WHERE kind = 'baseline_reset' AND equity IS NOT NULL").catch((error) => {
    console.error("index", error.message);
  });
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** One row per connect, rebalance, order, skip, halt, or failure. Secrets are never written. */
async function recordActivity(event) {
  try {
    await getPool().query(
      `INSERT INTO activity (book, account_id, owner_id, kind, symbol, side, quantity, price, notional_usd, equity, ok, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        event.book || null,
        event.accountId || null,
        event.ownerId || null,
        String(event.kind || "event").slice(0, 40),
        event.symbol || null,
        event.side || null,
        num(event.quantity),
        num(event.price),
        num(event.notionalUsd),
        num(event.equity),
        typeof event.ok === "boolean" ? event.ok : null,
        event.detail ? String(event.detail).slice(0, 2000) : null,
      ]
    );
  } catch (error) {
    console.error("activity", error.message);
  }
}

async function listActivity({ book, accountId, kind, limit } = {}) {
  const where = [];
  const params = [];
  if (book) {
    params.push(book);
    where.push(`book = $${params.length}`);
  }
  if (accountId) {
    params.push(accountId);
    where.push(`account_id = $${params.length}`);
  }
  if (kind) {
    params.push(kind);
    where.push(`kind = $${params.length}`);
  }
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 1000));
  const result = await getPool().query(
    `SELECT id, at, book, account_id, owner_id, kind, symbol, side, quantity, price, notional_usd, equity, ok, detail
     FROM activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY at DESC
     LIMIT $${params.length}`,
    params
  );
  return result.rows;
}

function numOrNull(value) {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Connected accounts and their recorded book, without keys or secrets. */
async function adminOverview() {
  const client = await getPool().connect();
  let result;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL statement_timeout = '180s'");
    result = await client.query(`
    WITH first_equity AS (
      SELECT DISTINCT ON (account_id) account_id, equity AS start_equity
      FROM activity
      WHERE equity IS NOT NULL
      ORDER BY account_id, at ASC
    ),
    baseline AS (
      SELECT DISTINCT ON (account_id) account_id, equity AS start_equity
      FROM activity
      WHERE kind = 'baseline_reset' AND equity IS NOT NULL
      ORDER BY account_id, at DESC
    ),
    last_equity AS (
      SELECT DISTINCT ON (account_id) account_id, equity AS aum
      FROM activity
      WHERE equity IS NOT NULL
      ORDER BY account_id, at DESC
    ),
    volume AS (
      SELECT account_id, SUM(notional_usd)::float8 AS volume
      FROM activity
      WHERE kind = 'order' AND ok IS TRUE
      GROUP BY account_id
    )
    SELECT a.id,
           a.owner_id,
           a.owner_email,
           COALESCE(NULLIF(a.book, ''), 'alpha') AS book,
           a.halted,
           a.last_run_at,
           COALESCE(v.volume, 0)::float8 AS volume,
           -- Start = the latest baseline_reset row, else the first equity row.
           COALESCE(b.start_equity, f.start_equity) AS start_equity,
           l.aum
    FROM accounts a
    LEFT JOIN baseline b ON b.account_id = a.id
    LEFT JOIN first_equity f ON f.account_id = a.id
    LEFT JOIN last_equity l ON l.account_id = a.id
    LEFT JOIN volume v ON v.account_id = a.id
    ORDER BY a.created_at ASC
  `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const rows = result.rows.map((row) => {
    const volume = Number(row.volume) || 0;
    const startEquity = numOrNull(row.start_equity);
    const aum = numOrNull(row.aum);
    return {
      id: row.id,
      ownerId: row.owner_id || null,
      email: row.owner_email || null,
      label: String(row.id).slice(0, 8),
      book: row.book,
      halted: row.halted,
      lastRunAt: row.last_run_at,
      volume,
      startEquity,
      aum,
      // PnL = change in recorded equity (walletBalance + unrealised PnL) since connect (or the
      // latest baseline_reset). Rows recorded before this fix used marginBalance and are
      // understated whenever positions were open.
      pnl: startEquity != null && aum != null ? aum - startEquity : null,
      fees: 0,
      unrealized: null,
    };
  });
  const pnls = rows.map((row) => row.pnl).filter((value) => value != null);
  const aums = rows.map((row) => row.aum).filter((value) => value != null);
  return {
    unit: "INR",
    feeBps: 0,
    accounts: rows.length,
    volume: rows.reduce((sum, row) => sum + row.volume, 0),
    pnl: pnls.length ? pnls.reduce((sum, value) => sum + value, 0) : null,
    aum: aums.length ? aums.reduce((sum, value) => sum + value, 0) : null,
    fees: 0,
    unrealized: null,
    rows,
  };
}

/** Closed, open and total profit for every account the history still knows. */
async function adminPnl(rate) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '180s'");
    const accounts = await client.query("SELECT id, book, halted, owner_email FROM accounts");
    const firstEquity = await client.query(
      `SELECT DISTINCT ON (account_id) account_id, equity, at
       FROM activity
       WHERE equity IS NOT NULL
       ORDER BY account_id, at ASC`
    );
    const lastEquity = await client.query(
      `SELECT DISTINCT ON (account_id) account_id, equity, at
       FROM activity
       WHERE equity IS NOT NULL
       ORDER BY account_id, at DESC`
    );
    const orders = await client.query(
      `SELECT account_id, at, book, symbol, side, quantity, price
       FROM activity
       WHERE kind = 'order' AND ok IS TRUE
       ORDER BY at ASC, id ASC`
    );
    await client.query("COMMIT");
    return buildAdminPnl({
      accounts: accounts.rows,
      firstEquity: firstEquity.rows,
      lastEquity: lastEquity.rows,
      orders: orders.rows,
      rate,
      now: new Date(),
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function activitySummary() {
  const result = await getPool().query(`
    SELECT COALESCE(book, 'untagged') AS book,
           kind,
           count(*)::int AS events,
           count(DISTINCT account_id)::int AS accounts,
           coalesce(sum(notional_usd) FILTER (WHERE ok IS TRUE AND kind = 'order'), 0)::float8 AS filled_notional_usd
    FROM activity
    GROUP BY 1, 2
    ORDER BY 1, 2
  `);
  return result.rows;
}

async function saveAccount(apiKey, apiSecret, meta = {}) {
  const sealed = encrypt(apiSecret);
  const book = meta.book || null;
  const ownerId = meta.ownerId || null;
  const ownerEmail = meta.ownerEmail || null;
  const existing = await getPool().query("SELECT id FROM accounts WHERE api_key = $1", [apiKey]);
  if (existing.rows[0]) {
    const id = existing.rows[0].id;
    await getPool().query(
      `UPDATE accounts
       SET secret_ciphertext = $2, secret_iv = $3, secret_tag = $4,
           halted = FALSE, peak_equity = NULL, last_rebalance_day = NULL, last_book_date = NULL, last_error = NULL,
           book = COALESCE($5, book), owner_id = COALESCE($6, owner_id),
           owner_email = COALESCE($7, owner_email)
       WHERE id = $1`,
      [id, sealed.ciphertext, sealed.iv, sealed.tag, book, ownerId, ownerEmail]
    );
    return id;
  }
  const id = crypto.randomUUID();
  await getPool().query(
    `INSERT INTO accounts (id, api_key, secret_ciphertext, secret_iv, secret_tag, book, owner_id, owner_email)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [id, apiKey, sealed.ciphertext, sealed.iv, sealed.tag, book, ownerId, ownerEmail]
  );
  return id;
}

async function getAccount(id) {
  const result = await getPool().query("SELECT * FROM accounts WHERE id = $1", [id]);
  return result.rows[0] || null;
}

/** The account this login already connected for one book. Empty when there is none. */
async function findOwned(ownerId, email, book) {
  const result = await getPool().query(
    `SELECT id FROM accounts
     WHERE COALESCE(NULLIF(book, ''), 'alpha') = $3
       AND (owner_id = $1 OR ($2 <> '' AND lower(owner_email) = lower($2)))
     ORDER BY created_at DESC
     LIMIT 1`,
    [ownerId || "", email || "", book || "alpha"]
  );
  return result.rows[0]?.id || "";
}

async function secretOf(row) {
  return decrypt(row);
}

async function listTradable() {
  const result = await getPool().query(
    "SELECT * FROM accounts WHERE halted = FALSE ORDER BY created_at ASC"
  );
  return result.rows;
}

/** fields.lastBookDate: set only when the run for that book finished; left out or null keeps the old value. */
async function markRun(id, fields) {
  await getPool().query(
    `UPDATE accounts
     SET peak_equity = $2, last_rebalance_day = $3, halted = $4, last_error = $5, last_run_at = NOW(),
         last_book_date = COALESCE($6, last_book_date)
     WHERE id = $1`,
    [id, fields.peakEquity, fields.lastRebalanceDay, fields.halted, fields.lastError, fields.lastBookDate ?? null]
  );
}

/**
 * Every contract the bot has filled an order in on this account. These are the bot's own coins
 * besides the old fixed universe: a coin it opened from an engine book is closed once it leaves
 * the book. Positions in any other contract stay the user's own and are never touched.
 */
async function tradedSymbols(accountId) {
  const result = await getPool().query(
    "SELECT DISTINCT symbol FROM activity WHERE account_id = $1 AND kind = 'order' AND ok IS TRUE AND symbol IS NOT NULL",
    [accountId]
  );
  return result.rows.map((row) => row.symbol);
}

async function deleteAccount(id) {
  await getPool().query("DELETE FROM accounts WHERE id = $1", [id]);
}

function publicAccount(row) {
  if (!row) return null;
  const key = row.api_key || "";
  return {
    accountId: row.id,
    apiKeyHint: key.length > 8 ? `${key.slice(0, 4)}…${key.slice(-4)}` : "••••",
    halted: row.halted,
    lastRebalanceDay: row.last_rebalance_day,
    lastBookDate: row.last_book_date || null,
    lastRunAt: row.last_run_at,
    lastError: row.last_error,
    peakEquity: row.peak_equity,
    book: row.book || null,
    ownerId: row.owner_id || null,
  };
}

module.exports = {
  migrate,
  saveAccount,
  getAccount,
  findOwned,
  secretOf,
  listTradable,
  markRun,
  tradedSymbols,
  deleteAccount,
  publicAccount,
  recordActivity,
  listActivity,
  activitySummary,
  adminOverview,
  adminPnl,
};
