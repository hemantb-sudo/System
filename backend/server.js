const path     = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express  = require('express');
const cors     = require('cors');

const app  = express();
const PORT = process.env.PORT || 4000;

app.use(cors({
  origin: function(origin, cb) {
    if (!origin) return cb(null, true);
    if (/localhost|127\.0\.0\.1|\.pages\.dev|\.workers\.dev/.test(origin)) return cb(null, true);
    cb(null, true);
  },
  credentials: true
}));
app.use(express.json());

const FRONTEND = path.join(__dirname, '..', 'frontend');

// ── Database ──────────────────────────────────────────────────────────────────
// Uses SQLite locally (database/mets.db) for zero-config offline dev.
// On Render (or when DATABASE_URL is set and reachable), Postgres is used instead.
// Both expose the same q / q1 / withTx / tq / tq1 API so all route code is unchanged.

const DB_PATH = path.join(__dirname, 'database', 'mets.db');
let _sqliteDb = null;

function getSQLite() {
  if (!_sqliteDb) {
    const Database = require('better-sqlite3');
    _sqliteDb = new Database(DB_PATH);
    _sqliteDb.pragma('journal_mode = WAL');
    _sqliteDb.pragma('foreign_keys = ON');
  }
  return _sqliteDb;
}

// Translate Postgres-style syntax to SQLite.
function pgToSqlite(sql) {
  // Remove type casts
  sql = sql.replace(/::jsonb/gi, '').replace(/::text\[\]/gi, '').replace(/::text/gi, '').replace(/::integer/gi, '');
  // Replace $1,$2,... with ?
  sql = sql.replace(/\$\d+/g, '?');
  // Column type mappings
  sql = sql.replace(/\bTIMESTAMPTZ\b/gi, 'TEXT');
  sql = sql.replace(/\bBIGSERIAL\b/gi, 'INTEGER');
  sql = sql.replace(/\bBOOLEAN\b/gi, 'INTEGER');
  sql = sql.replace(/\bJSONB\b/gi, 'TEXT');
  // now() → (datetime('now'))  — SQLite requires parens around function defaults
  sql = sql.replace(/\bnow\(\)/gi, "(datetime('now'))");
  // Strip CREATE SEQUENCE statements (SQLite doesn't support them)
  sql = sql.replace(/CREATE\s+SEQUENCE\s+IF\s+NOT\s+EXISTS\s+\S+[^;]*;?/gi, '');
  sql = sql.replace(/CREATE\s+SEQUENCE\s+\S+[^;]*;?/gi, '');
  // Convert ON CONFLICT ... DO UPDATE SET col=? to col=excluded.col
  // This avoids duplicate-param issues where $2 appears in both VALUES and SET.
  sql = sql.replace(
    /ON\s+CONFLICT\s*\([^)]+\)\s*DO\s+UPDATE\s+SET\s+([\s\S]*?)(?=\s*(?:WHERE|$|\n\s*\)))/gi,
    (match, setClauses) => {
      const fixedSet = setClauses.replace(
        /(\w+)\s*=\s*\?/g,
        (_, col) => `${col}=excluded.${col}`
      );
      return match.replace(setClauses, fixedSet);
    }
  );
  return sql;
}

// Expand ANY(?) array params in order of occurrence.
// "DELETE ... WHERE NOT (id = ANY(?))" with params=[['a','b']] →
// "DELETE ... WHERE id NOT IN (?,?)" with params=['a','b']
function expandArrayParams(sql, params) {
  let paramIdx = 0;
  sql = sql.replace(/NOT\s*\(\s*(\w+)\s*=\s*ANY\s*\(\s*\?\s*\)\s*\)/gi, (_, col) => {
    const arr = params[paramIdx];
    if (Array.isArray(arr)) {
      params.splice(paramIdx, 1, ...arr);
      paramIdx += arr.length;
      return col + ' NOT IN (' + arr.map(() => '?').join(',') + ')';
    }
    paramIdx++;
    return _;
  });
  sql = sql.replace(/(\w+)\s*=\s*ANY\s*\(\s*\?\s*\)/gi, (_, col) => {
    const arr = params[paramIdx];
    if (Array.isArray(arr)) {
      params.splice(paramIdx, 1, ...arr);
      paramIdx += arr.length;
      return col + ' IN (' + arr.map(() => '?').join(',') + ')';
    }
    paramIdx++;
    return _;
  });
  return sql;
}

// SQLite query wrapper — returns array of plain objects (same shape as pg rows).
function sqliteRun(sql, params = []) {
  const db = getSQLite();
  let translated = pgToSqlite(sql);
  const flatParams = params.slice();
  translated = expandArrayParams(translated, flatParams);
  const trimmed = translated.trim().toUpperCase();
  const mapped = flatParams.map(p =>
    p === true ? 1 : p === false ? 0 :
    (Array.isArray(p) || (typeof p === 'object' && p !== null)) ? JSON.stringify(p) : p
  );

  // Multi-statement DDL — use db.exec() which handles multiple statements and comments.
  if (mapped.length === 0 && (
    /CREATE\s+TABLE/i.test(translated) || /CREATE\s+SEQUENCE/i.test(translated) || /CREATE\s+INDEX/i.test(translated)
  )) {
    db.exec(translated);
    return [];
  }

  // Trim params to match the number of ? placeholders (handles excluded.col rewrite)
  const expectedCount = (translated.match(/\?/g) || []).length;
  const finalMapped = mapped.slice(0, expectedCount);

  if (trimmed.startsWith('SELECT') || trimmed.startsWith('WITH')) {
    return db.prepare(translated).all(...finalMapped);
  }
  db.prepare(translated).run(...finalMapped);
  return [];
}

// Coerce SQLite rows: parse JSON strings back to objects, 0/1 booleans back to bool.
function coerceSqlite(rows) {
  return rows.map(row => {
    const out = {};
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === 'string') {
        const t = v.trim();
        if ((t.startsWith('{') || t.startsWith('[')) && (t.endsWith('}') || t.endsWith(']'))) {
          try { out[k] = JSON.parse(t); continue; } catch(e) {}
        }
      }
      if (v === 0 || v === 1) {
        // Only convert to bool for columns whose name suggests a boolean
        if (/^(active|required|enabled|is_|has_)/.test(k)) { out[k] = v === 1; continue; }
      }
      out[k] = v;
    }
    return out;
  });
}

// SQLite client shim used inside withTx — exposes .query() just like a pg client.
class SqliteClient {
  constructor(db) { this._db = db; }
  async query(sql, params = []) {
    const rows = sqliteRun(sql, params);
    return { rows: coerceSqlite(rows) };
  }
}

// Public DB helpers — identical signatures to the pg versions.
async function q(sql, params = []) {
  return coerceSqlite(sqliteRun(sql, params));
}
async function q1(sql, params = []) {
  const rows = coerceSqlite(sqliteRun(sql, params));
  return rows[0] || null;
}
async function withTx(fn) {
  // better-sqlite3 is synchronous. We simulate a transaction by running all
  // statements inside a BEGIN/COMMIT block using the same client. The async fn
  // is awaited after each individual statement through SqliteClient.query().
  const db = getSQLite();
  db.prepare('BEGIN').run();
  const client = new SqliteClient(db);
  try {
    const result = await fn(client);
    db.prepare('COMMIT').run();
    return result;
  } catch (e) {
    try { db.prepare('ROLLBACK').run(); } catch (_) {}
    throw e;
  }
}
const tq  = (c, sql, p = []) => c.query(sql, p).then(r => r.rows);
const tq1 = (c, sql, p = []) => c.query(sql, p).then(r => r.rows[0] || null);

// Builds one multi-row "INSERT INTO table (cols) VALUES (...),(...),..." so N
// rows cost a single round-trip instead of N — used by the replace-all POST
// routes (Day Planner, Workflow Builder), which otherwise looped one INSERT
// per row. Returns null for an empty row set (nothing to insert).
function buildBulkInsert(table, columns, rows) {
  if (!rows.length) return null;
  const values = [];
  const placeholders = rows.map((row, i) => {
    const base = i * columns.length;
    return '(' + columns.map((_, j) => `$${base + j + 1}`).join(',') + ')';
  }).join(',');
  rows.forEach(row => columns.forEach(col => values.push(row[col])));
  return { sql: `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders}`, values };
}

// ── Core tables (created on first run; safe to re-run) ───────────────────────
q(`CREATE TABLE IF NOT EXISTS admin_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`).catch(e => console.error('admin_settings migrate:', e.message));

q(`CREATE TABLE IF NOT EXISTS mets_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '{}'
)`).catch(e => console.error('mets_settings migrate:', e.message));

q(`CREATE TABLE IF NOT EXISTS mets_pricing (
  field TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '0'
)`).catch(e => console.error('mets_pricing migrate:', e.message));

q(`CREATE TABLE IF NOT EXISTS mets_audit_logs (
  id          INTEGER PRIMARY KEY,
  action      TEXT,
  pool        TEXT,
  channel     TEXT,
  region      TEXT,
  category    TEXT,
  amount      TEXT,
  reason      TEXT,
  notes       TEXT,
  details     TEXT,
  description TEXT,
  ip          TEXT,
  status      TEXT,
  user_name   TEXT,
  department  TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
)`).catch(e => console.error('mets_audit_logs migrate:', e.message));

// ── Feature ↔ channel maps ────────────────────────────────────────────────────
const FEAT_TO_CHANNEL = {
  'Email':        'email',
  'SMS':          'sms',
  'WhatsApp':     'whatsapp',
  'Niaa':         'niaa',
  'Mio AI Guide': 'guide',
  'Mio AI Voice': 'voice',
  'Mio AI Coach': 'coach',
};
const CHANNEL_TO_FEAT = Object.fromEntries(
  Object.entries(FEAT_TO_CHANNEL).map(([f, c]) => [c, f])
);

// ── Serve frontend ────────────────────────────────────────────────────────────
app.use(express.static(FRONTEND));

// ── GET /api/mets/balances ────────────────────────────────────────────────────
app.get('/api/mets/balances', async (req, res) => {
  try {
    const poolRows = await q('SELECT pool, label, total FROM mets_pools');
    const chanRows = await q('SELECT pool, channel, balance FROM mets_channels');

    const chanMap = {};
    for (const row of chanRows) {
      if (!chanMap[row.pool]) chanMap[row.pool] = {};
      chanMap[row.pool][row.channel] = row.balance;
    }

    const result = {};
    for (const row of poolRows) {
      const hasChannels = !!chanMap[row.pool];
      result[row.pool] = { label: row.label, total: row.total, hasChannels };
      if (hasChannels) result[row.pool].channels = chanMap[row.pool];
    }

    const shRow = await q1("SELECT COALESCE(SUM(held_amount),0) AS t FROM mets_transit WHERE status='held'");
    result._softHoldTotal = shRow ? (parseFloat(shRow.t) || 0) : 0;

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── POST /api/mets/topup ──────────────────────────────────────────────────────
app.post('/api/mets/topup', async (req, res) => {
  const { pool: poolKey, features, totalAmount, poti, notes } = req.body;
  if (!poolKey || !totalAmount || totalAmount <= 0) {
    return res.status(400).json({ error: 'Invalid pool or amount' });
  }

  try {
    await withTx(async (client) => {
      const poolRow = await tq1(client, 'SELECT pool, total FROM mets_pools WHERE pool = $1', [poolKey]);
      if (!poolRow) throw Object.assign(new Error('Unknown pool: ' + poolKey), { status: 400 });

      const totalRow = await tq1(client,
        "SELECT COALESCE(SUM(total),0) AS t FROM mets_pools WHERE pool IN ('committed','unallocated','allocated')"
      );
      const totalMETSBefore = parseFloat(totalRow.t) || 0;
      const totalMETSAfter  = totalMETSBefore + totalAmount;
      const poolBefore = parseFloat(poolRow.total) || 0;
      const poolAfter  = poolBefore + totalAmount;

      const isComplementary = (poolKey === 'complementary');
      const isTesting       = (poolKey === 'testing');

      await tq(client, 'UPDATE mets_pools SET total = total + $1 WHERE pool = $2', [totalAmount, poolKey]);

      if (Array.isArray(features)) {
        for (const feat of features) {
          const ch = FEAT_TO_CHANNEL[feat.name];
          if (ch && feat.amount > 0) {
            await tq(client,
              'UPDATE mets_channels SET balance = balance + $1 WHERE pool = $2 AND channel = $3',
              [feat.amount, poolKey, ch]
            );
            if (!isComplementary && feat.name === 'WhatsApp' && feat.region && feat.category) {
              await tq(client,
                `INSERT INTO mets_wa_region_balances (pool, region, category, balance) VALUES ($1,$2,$3,$4)
                 ON CONFLICT (pool, region, category) DO UPDATE SET balance = mets_wa_region_balances.balance + $4`,
                [poolKey, feat.region, feat.category, feat.amount]
              );
            }
            if (feat.name === 'SMS' && feat.smsType) {
              await tq(client,
                `INSERT INTO mets_sms_type_balances (pool, sms_type, balance) VALUES ($1,$2,$3)
                 ON CONFLICT (pool, sms_type) DO UPDATE SET balance = mets_sms_type_balances.balance + $3`,
                [poolKey, feat.smsType, feat.amount]
              );
            }
          }
        }
      }

      const fmtBal = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const poolDisplayNames = { committed:'Committed', allocated:'Allocated', unallocated:'Unallocated', complementary:'Complementary', testing:'Testing' };
      const poolDisplayName = poolDisplayNames[poolKey] || (poolKey.charAt(0).toUpperCase() + poolKey.slice(1));
      const featNames  = (features || []).map(f => f.name).filter(Boolean);
      const typeLabel  = poolKey.charAt(0).toUpperCase() + poolKey.slice(1);
      const details    = typeLabel + (featNames.length ? ' \u203a ' + featNames.join(', ') : '');
      const action     = isComplementary ? 'Complementary Credits' : 'METS Top-up';
      const showTotal  = (poolKey === 'committed' || poolKey === 'unallocated');

      const hasPoti  = poti  && String(poti).trim();
      const hasNotes = notes && String(notes).trim();
      let withClause = '';
      if (hasPoti || hasNotes) {
        const parts = [];
        if (hasPoti)  parts.push('PO/TI: ' + String(poti).trim());
        if (hasNotes) parts.push('Notes: ' + String(notes).trim());
        withClause = ' with ' + parts.join(' and ');
      }

      const featClause = (poolKey === 'committed' && (features || []).length)
        ? ' in ' + (features || []).filter(f => f.name && f.amount > 0).map(f => {
            let label = f.name;
            const q2 = [];
            if (f.name === 'SMS' && f.smsType) q2.push(f.smsType.charAt(0).toUpperCase() + f.smsType.slice(1));
            if (f.name === 'WhatsApp') {
              if (f.region)   q2.push(f.region.includes('-') ? f.region.split('-').slice(1).join('-') : f.region);
              if (f.category) q2.push(f.category.charAt(0).toUpperCase() + f.category.slice(1));
            }
            if (q2.length) label += ' (' + q2.join(', ') + ')';
            return label + ': ' + fmtBal(f.amount) + ' METS';
          }).join(', ')
        : '';

      let description;
      if (isComplementary || isTesting) {
        const creditLabel = isComplementary ? 'Complementary' : 'Testing';
        const featDetail = (features || []).filter(f => f.name && f.amount > 0)
          .map(f => f.name + ': ' + fmtBal(f.amount) + ' credits').join(', ');
        const featClauseCredits = featDetail ? ' for ' + featDetail : '';
        description = creditLabel + ' credits of ' + fmtBal(totalAmount) + ' added' + featClauseCredits + '.'
          + ' Total ' + creditLabel + ' credits updated from ' + fmtBal(poolBefore) + ' to ' + fmtBal(poolAfter) + '.';
      } else {
        description = 'METS Top-up of ' + fmtBal(totalAmount) + ' METS added to ' + poolDisplayName + ' pool' + featClause + withClause + '.'
          + (showTotal ? ' Total available METS updated from ' + fmtBal(totalMETSBefore) + ' to ' + fmtBal(totalMETSAfter) + '.' : '');
      }

      await tq(client,
        `INSERT INTO mets_audit_logs
           (action, pool, channel, region, category, amount, reason, notes, details, description, ip, status, user_name, department)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Hemant Bhadoria','Admin')`,
        [action, poolKey, null, null, null, totalAmount, poti||null, notes||null, details, description, req.ip||null, 'Success']
      );
    });

    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── POST /api/mets/reversal ───────────────────────────────────────────────────
app.post('/api/mets/reversal', async (req, res) => {
  const { pool: poolKey, channel, amount, reason, notes, region, category, smsType } = req.body;
  if (!poolKey || !amount || amount <= 0) {
    return res.status(400).json({ error: 'Invalid pool or amount' });
  }

  try {
    await withTx(async (client) => {
      const poolRow = await tq1(client, 'SELECT total, label FROM mets_pools WHERE pool = $1', [poolKey]);
      if (!poolRow) throw Object.assign(new Error('Unknown pool: ' + poolKey), { status: 400 });
      if (parseFloat(poolRow.total) < amount) throw Object.assign(new Error('Insufficient pool balance for ' + poolKey), { status: 400 });

      if (['complementary', 'testing', 'committed'].includes(poolKey) && channel) {
        const chanRow = await tq1(client, 'SELECT balance FROM mets_channels WHERE pool = $1 AND channel = $2', [poolKey, channel]);
        if (!chanRow || parseFloat(chanRow.balance) < amount) {
          throw Object.assign(new Error('Insufficient channel balance for ' + poolKey + ' / ' + channel), { status: 400 });
        }
      }

      await tq(client, 'UPDATE mets_pools SET total = GREATEST(0, total - $1) WHERE pool = $2', [amount, poolKey]);

      if (channel) {
        await tq(client, 'UPDATE mets_channels SET balance = GREATEST(0, balance - $1) WHERE pool = $2 AND channel = $3', [amount, poolKey, channel]);
        if (channel === 'whatsapp' && region && category) {
          await tq(client, 'UPDATE mets_wa_region_balances SET balance = balance - $1 WHERE pool = $2 AND region = $3 AND category = $4', [amount, poolKey, region, category]);
        }
        if (channel === 'sms' && smsType) {
          await tq(client, 'UPDATE mets_sms_type_balances SET balance = balance - $1 WHERE pool = $2 AND sms_type = $3', [amount, poolKey, smsType]);
        }
      }

      const fmtAmt = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const revPoolNames = { committed:'Committed', allocated:'Allocated', unallocated:'Unallocated', complementary:'Complementary', testing:'Testing' };
      const poolLabel   = revPoolNames[poolKey] || (poolKey.charAt(0).toUpperCase() + poolKey.slice(1));
      const channelName = channel ? (channel.charAt(0).toUpperCase() + channel.slice(1)) : null;
      const qualifiers  = [];
      if (channelName) qualifiers.push(channelName);
      if (channel === 'sms' && smsType)  qualifiers.push(smsType.charAt(0).toUpperCase() + smsType.slice(1));
      if (channel === 'whatsapp') {
        if (category) qualifiers.push(category.charAt(0).toUpperCase() + category.slice(1));
        if (region)   qualifiers.push(region.includes('-') ? region.split('-').slice(1).join('-') : region);
      }
      const featureClause = channelName ? ' (' + qualifiers.join(', ') + ')' : '';

      const hasReason = reason && String(reason).trim();
      const hasNotes2 = notes  && String(notes).trim();
      let withClause  = '';
      if (hasReason || hasNotes2) {
        const parts = [];
        if (hasReason) parts.push('Reason: ' + String(reason).trim());
        if (hasNotes2) parts.push('Additional Notes: ' + String(notes).trim());
        withClause = ' with ' + parts.join(' and ');
      }

      const isRevComp    = (poolKey === 'complementary');
      const isRevTesting = (poolKey === 'testing');
      const showRevMETS  = ['committed','unallocated','allocated'].includes(poolKey);

      let totalClause = '';
      if (showRevMETS) {
        const metsRow = await tq1(client, "SELECT COALESCE(SUM(total),0) AS t FROM mets_pools WHERE pool IN ('committed','unallocated','allocated')");
        const metsAfter  = parseFloat(metsRow.t) || 0;
        const metsBefore = metsAfter + amount;
        totalClause = ' Total Available METS updated from ' + fmtAmt(metsBefore) + ' to ' + fmtAmt(metsAfter) + '.';
      } else if (isRevComp || isRevTesting) {
        const creditLabel = isRevComp ? 'Complementary' : 'Testing';
        const poolBefore2 = parseFloat(poolRow.total);
        const poolAfter2  = poolBefore2 - amount;
        totalClause = ' Total ' + creditLabel + ' credits updated from ' + fmtAmt(poolBefore2) + ' to ' + fmtAmt(poolAfter2) + '.';
      }

      const crumb       = poolLabel + (channelName ? ' › ' + qualifiers.join(', ') : '');
      const description = fmtAmt(amount) + ' deducted from ' + poolLabel + featureClause + withClause + '.' + totalClause;

      await tq(client,
        `INSERT INTO mets_audit_logs
           (action, pool, channel, region, category, amount, reason, notes, details, description, ip, status, user_name, department)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Hemant Bhadoria','Admin')`,
        ['METS Deduction', poolKey, channel||null, region||null, category||null, amount, reason||null, notes||null, crumb, description, req.ip||null, 'Success']
      );
    });

    res.json({ ok: true });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/mets/wa-region-balances ─────────────────────────────────────────
app.get('/api/mets/wa-region-balances', async (req, res) => {
  try {
    const poolKey = req.query.pool;
    const rows = poolKey
      ? await q('SELECT region, category, balance FROM mets_wa_region_balances WHERE pool = $1 AND balance > 0', [poolKey])
      : await q('SELECT pool, region, category, balance FROM mets_wa_region_balances WHERE balance > 0');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mets/sms-type-balances ──────────────────────────────────────────
app.get('/api/mets/sms-type-balances', async (req, res) => {
  try {
    const poolKey = req.query.pool;
    const rows = poolKey
      ? await q('SELECT sms_type, balance FROM mets_sms_type_balances WHERE pool = $1 AND balance > 0', [poolKey])
      : await q('SELECT pool, sms_type, balance FROM mets_sms_type_balances WHERE balance > 0');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mets/statement ───────────────────────────────────────────────────
app.get('/api/mets/statement', async (req, res) => {
  try {
    const logs = await q('SELECT * FROM mets_audit_logs ORDER BY ts ASC, id ASC');
    let metsBalance = 0;
    const rows = [];

    for (const log of logs) {
      if (!log.amount || log.amount === 0) continue;
      const poolKey = log.pool;
      if (!poolKey) continue;
      if (!['committed','unallocated','allocated'].includes(poolKey)) continue;

      const isCredit = log.action === 'METS Top-up';
      const isDebit  = ['METS Deduction','METS Reversal'].includes(log.action);
      if (!isCredit && !isDebit) continue;

      const opening = metsBalance;
      metsBalance  += isCredit ? log.amount : -log.amount;

      const classification = poolKey === 'committed' ? 'Committed METS' : 'Un-allocated/Allocated METS';
      let feature = '';
      if (log.channel) {
        const ch = CHANNEL_TO_FEAT[log.channel] || (log.channel.charAt(0).toUpperCase() + log.channel.slice(1));
        const qp = [];
        if (log.category) qp.push(log.category.charAt(0).toUpperCase() + log.category.slice(1));
        if (log.region)   qp.push(log.region.includes('-') ? log.region.split('-').slice(1).join('-') : log.region);
        feature = qp.length ? ch + ' (' + qp.join(', ') + ')' : ch;
      } else if (log.details) {
        const idx = log.details.indexOf('\u203a');
        if (idx !== -1) feature = log.details.slice(idx + 1).trim();
      }

      rows.push({
        ts: log.ts, txType: isCredit ? 'Credited' : 'Deducted',
        classification, feature,
        credited: isCredit  ? log.amount : null,
        debited:  !isCredit ? log.amount : null,
        opening, net: metsBalance,
      });
    }

    rows.reverse();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mets/complementary-report ───────────────────────────────────────
app.get('/api/mets/complementary-report', async (req, res) => {
  try {
    const logs = await q('SELECT * FROM mets_audit_logs ORDER BY ts ASC, id ASC');
    let compBalance = 0;
    const rows = [];

    for (const log of logs) {
      if (!log.amount || log.amount === 0) continue;
      if (log.pool !== 'complementary') continue;

      const isCredit = log.action === 'Complementary Credits';
      const isDebit  = ['METS Deduction','METS Reversal'].includes(log.action);
      if (!isCredit && !isDebit) continue;

      const opening = compBalance;
      compBalance  += isCredit ? log.amount : -log.amount;

      let feature = '';
      if (log.channel) {
        const ch = CHANNEL_TO_FEAT[log.channel] || (log.channel.charAt(0).toUpperCase() + log.channel.slice(1));
        const qp = [];
        if (log.category) qp.push(log.category.charAt(0).toUpperCase() + log.category.slice(1));
        if (log.region)   qp.push(log.region.includes('-') ? log.region.split('-').slice(1).join('-') : log.region);
        feature = qp.length ? ch + ' (' + qp.join(', ') + ')' : ch;
      } else if (log.details) {
        const idx = log.details.indexOf('\u203a');
        if (idx !== -1) feature = log.details.slice(idx + 1).trim();
      }

      rows.push({ ts: log.ts, txType: isCredit ? 'Credited' : 'Deducted', feature,
        credited: isCredit ? log.amount : null, debited: !isCredit ? log.amount : null,
        opening, net: compBalance });
    }

    rows.reverse();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mets/testing-report ─────────────────────────────────────────────
app.get('/api/mets/testing-report', async (req, res) => {
  try {
    const logs = await q('SELECT * FROM mets_audit_logs ORDER BY ts ASC, id ASC');
    let testBalance = 0;
    const rows = [];

    for (const log of logs) {
      if (!log.amount || log.amount === 0) continue;
      if (log.pool !== 'testing') continue;

      const isCredit = log.action === 'METS Top-up';
      const isDebit  = ['METS Deduction','METS Reversal'].includes(log.action);
      if (!isCredit && !isDebit) continue;

      const opening = testBalance;
      testBalance  += isCredit ? log.amount : -log.amount;

      let feature = '';
      if (log.channel) {
        const ch = CHANNEL_TO_FEAT[log.channel] || (log.channel.charAt(0).toUpperCase() + log.channel.slice(1));
        const qp = [];
        if (log.category) qp.push(log.category.charAt(0).toUpperCase() + log.category.slice(1));
        if (log.region)   qp.push(log.region.includes('-') ? log.region.split('-').slice(1).join('-') : log.region);
        feature = qp.length ? ch + ' (' + qp.join(', ') + ')' : ch;
      } else if (log.details) {
        const idx = log.details.indexOf('\u203a');
        if (idx !== -1) feature = log.details.slice(idx + 1).trim();
      }

      rows.push({ ts: log.ts, txType: isCredit ? 'Credited' : 'Deducted', feature,
        credited: isCredit ? log.amount : null, debited: !isCredit ? log.amount : null,
        opening, net: testBalance });
    }

    rows.reverse();
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mets/audit-logs ──────────────────────────────────────────────────
app.get('/api/mets/audit-logs', async (req, res) => {
  try {
    const logs = await q("SELECT * FROM mets_audit_logs ORDER BY ts DESC LIMIT 200");
    res.json(logs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mets/usage ───────────────────────────────────────────────────────
app.get('/api/mets/usage', async (req, res) => {
  try {
    const rows = await q(`
      SELECT job_id, ts, pingback_ts, feature, channel, region, category, sms_type,
             credits_held, held_amount, source_breakdown
      FROM mets_transit
      WHERE status = 'consumed'
      ORDER BY pingback_ts DESC NULLS LAST, ts DESC
    `);

    const result = rows.map(row => {
      const bd          = row.source_breakdown || {};
      const testingCred = bd.testing       ? (bd.testing.credits      || 0) : 0;
      const compCred    = bd.complementary ? (bd.complementary.credits || 0) : 0;
      const commMets    = bd.committed     ? (bd.committed.mets        || 0) : 0;
      const unallocMets = bd.unallocated   ? (bd.unallocated.mets      || 0) : 0;
      const metsUsed    = Math.round((commMets + unallocMets) * 1e6) / 1e6;
      const { rate }    = getFeatureRate(row.feature, row.sms_type, row.category);

      return {
        ts:             row.pingback_ts || row.ts,
        type:           row.sms_type ? (row.sms_type.charAt(0).toUpperCase() + row.sms_type.slice(1)) : 'NA',
        channel:        CHANNEL_TO_FEAT[row.channel] || row.feature,
        templateType:   row.category ? (row.category.charAt(0).toUpperCase() + row.category.slice(1)) : '-',
        sentCount:      row.credits_held || 0,
        cpmcps:         rate,
        metsUsed:       metsUsed || null,
        compCredits:    compCred  || null,
        testingCredits: testingCred || null,
      };
    });

    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mets/pricing ─────────────────────────────────────────────────────
app.get('/api/mets/pricing', async (req, res) => {
  try {
    const rows = await q('SELECT field, value FROM mets_pricing');
    const result = {};
    for (const row of rows) result[row.field] = row.value;
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/mets/pricing-change ────────────────────────────────────────────
app.post('/api/mets/pricing-change', async (req, res) => {
  const { changes } = req.body;
  if (!Array.isArray(changes) || !changes.length) {
    return res.status(400).json({ error: 'Missing or empty changes array' });
  }

  try {
    await withTx(async (client) => {
      for (const c of changes) {
        await tq(client,
          'INSERT INTO mets_pricing (field, value) VALUES ($1,$2) ON CONFLICT (field) DO UPDATE SET value = $2',
          [c.field, String(c.newValue)]
        );
      }

      const lines       = changes.map(c => (c.field||'?') + ': ' + (c.oldValue??'0') + ' to ' + (c.newValue??'0'));
      const details     = changes.map(c => c.field).join(', ');
      const description = 'Pricing updated for ' + lines.join(', ') + '.';

      await tq(client,
        `INSERT INTO mets_audit_logs
           (action, pool, channel, region, category, amount, reason, notes, details, description, ip, status, user_name, department)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Hemant Bhadoria','Admin')`,
        ['Pricing Change', null, null, null, null, null, null, null, details, description, req.ip||null, 'Success']
      );
    });

    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Helper: resolve feature → pricing rate ────────────────────────────────────
function getFeatureRate(feature, smsType, category) {
  const staticMap = {
    'Email': 'Email (CPM)', 'Niaa': 'Niaa (CPS)',
    'Mio AI Guide': 'Mio AI Guide (CPS)', 'Mio AI Voice': 'Mio AI Voice Cost Per Pulse',
    'Mio AI Coach': 'Mio AI Coach (CPS)',
  };
  let field;
  if (feature === 'SMS') {
    field = (smsType === 'international') ? 'SMS International (CPS)' : 'SMS Domestic (CPS)';
  } else if (feature === 'WhatsApp') {
    const catMap = { service:'WhatsApp Service (CPS)', marketing:'WhatsApp Marketing (CPS)',
                     utility:'WhatsApp Utility (CPS)', authentication:'WhatsApp Authentication (CPS)' };
    field = catMap[(category || '').toLowerCase()] || 'WhatsApp Service (CPS)';
  } else {
    field = staticMap[feature] || null;
  }
  return { field, rate: 0 }; // rate resolved async in routes that need it
}

// Async version that hits the DB
async function getFeatureRateAsync(feature, smsType, category) {
  const { field } = getFeatureRate(feature, smsType, category);
  if (!field) return { field: null, rate: 0 };
  const row = await q1('SELECT value FROM mets_pricing WHERE field = $1', [field]);
  return { field, rate: row ? (parseFloat(row.value) || 0) : 0 };
}

// ── Helper: get channel balance (within transaction) ──────────────────────────
async function getChannelBal(client, poolKey, channel) {
  const row = await tq1(client, 'SELECT balance FROM mets_channels WHERE pool = $1 AND channel = $2', [poolKey, channel]);
  return row ? (parseFloat(row.balance) || 0) : 0;
}

// ── GET /api/mets/available-credits ──────────────────────────────────────────
app.get('/api/mets/available-credits', async (req, res) => {
  try {
    const { feature, smsType, category } = req.query;
    const channel = FEAT_TO_CHANNEL[feature];
    if (!channel) return res.status(400).json({ error: 'Unknown feature: ' + feature });

    const { rate, field: pricingField } = await getFeatureRateAsync(feature, smsType, category);

    const testingBal   = (await q1('SELECT balance FROM mets_channels WHERE pool=$1 AND channel=$2', ['testing',       channel]))?.balance || 0;
    const compBal      = (await q1('SELECT balance FROM mets_channels WHERE pool=$1 AND channel=$2', ['complementary', channel]))?.balance || 0;
    const committedBal = (await q1('SELECT balance FROM mets_channels WHERE pool=$1 AND channel=$2', ['committed',     channel]))?.balance || 0;
    const unallocRow   = await q1("SELECT total FROM mets_pools WHERE pool = 'unallocated'");
    const unallocBal   = unallocRow ? (parseFloat(unallocRow.total) || 0) : 0;

    const metsCredits  = rate > 0 ? Math.floor((parseFloat(committedBal) + unallocBal) / rate) : 0;
    const totalCredits = parseFloat(testingBal) + parseFloat(compBal) + metsCredits;

    res.json({
      feature, channel, rate, pricing_field: pricingField,
      balances: { testing: testingBal, complementary: compBal, committed: committedBal, unallocated: unallocBal },
      credits:  { testing: testingBal, complementary: compBal, mets: metsCredits, total: totalCredits },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/mets/consume ────────────────────────────────────────────────────
app.post('/api/mets/consume', async (req, res) => {
  const { feature, credits, smsType, region, category } = req.body;
  const creditsReq = Math.floor(Number(credits));
  if (!feature || !creditsReq || creditsReq <= 0) {
    return res.status(400).json({ error: 'Invalid feature or credits amount' });
  }

  const channel = FEAT_TO_CHANNEL[feature];
  if (!channel) return res.status(400).json({ error: 'Unknown feature: ' + feature });

  const prefixMap = { 'Email':'EML', 'SMS':'SMS', 'WhatsApp':'WA', 'Niaa':'NIA', 'Mio AI Guide':'GDE', 'Mio AI Voice':'AIV', 'Mio AI Coach':'AIC' };
  const jobId = prefixMap[feature] + '-' + String(Math.floor(10000 + Math.random() * 90000));

  try {
    const { rate, field: pricingField } = await getFeatureRateAsync(feature, smsType, category);

    const result = await withTx(async (client) => {
      let creditsLeft = creditsReq;
      const breakdown = {};

      // 1. Testing credits
      const testBal = await getChannelBal(client, 'testing', channel);
      if (testBal > 0 && creditsLeft > 0) {
        const take = Math.min(creditsLeft, testBal);
        await tq(client, 'UPDATE mets_channels SET balance = GREATEST(0, balance - $1) WHERE pool=$2 AND channel=$3', [take, 'testing', channel]);
        await tq(client, 'UPDATE mets_pools SET total = GREATEST(0, total - $1) WHERE pool=$2', [take, 'testing']);
        breakdown.testing = { credits: take };
        creditsLeft -= take;
      }

      // 2. Complementary credits
      if (creditsLeft > 0) {
        const compBal = await getChannelBal(client, 'complementary', channel);
        if (compBal > 0) {
          const take = Math.min(creditsLeft, compBal);
          await tq(client, 'UPDATE mets_channels SET balance = GREATEST(0, balance - $1) WHERE pool=$2 AND channel=$3', [take, 'complementary', channel]);
          await tq(client, 'UPDATE mets_pools SET total = GREATEST(0, total - $1) WHERE pool=$2', [take, 'complementary']);
          breakdown.complementary = { credits: take };
          creditsLeft -= take;
        }
      }

      // 3. Committed METS
      if (creditsLeft > 0 && rate > 0) {
        const commBal = await getChannelBal(client, 'committed', channel);
        if (commBal > 0) {
          const maxCred  = Math.floor(commBal / rate);
          const takeCred = Math.min(creditsLeft, maxCred);
          const takeMets = Math.round(takeCred * rate * 1e6) / 1e6;
          if (takeMets > 0) {
            await tq(client, 'UPDATE mets_channels SET balance = GREATEST(0, balance - $1) WHERE pool=$2 AND channel=$3', [takeMets, 'committed', channel]);
            await tq(client, 'UPDATE mets_pools SET total = GREATEST(0, total - $1) WHERE pool=$2', [takeMets, 'committed']);
            breakdown.committed = { credits: takeCred, mets: takeMets };
            creditsLeft -= takeCred;
          }
        }
      }

      // 4. Unallocated METS
      if (creditsLeft > 0 && rate > 0) {
        const unallocRow = await tq1(client, "SELECT total FROM mets_pools WHERE pool='unallocated'");
        const unallocBal = unallocRow ? (parseFloat(unallocRow.total) || 0) : 0;
        if (unallocBal > 0) {
          const maxCred  = Math.floor(unallocBal / rate);
          const takeCred = Math.min(creditsLeft, maxCred);
          const takeMets = Math.round(takeCred * rate * 1e6) / 1e6;
          if (takeMets > 0) {
            await tq(client, "UPDATE mets_pools SET total = total - $1 WHERE pool='unallocated'", [takeMets]);
            breakdown.unallocated = { credits: takeCred, mets: takeMets };
            creditsLeft -= takeCred;
          }
        }
      }

      const creditsHeld = creditsReq - creditsLeft;
      if (creditsHeld <= 0) throw Object.assign(new Error('Insufficient credits balance across all pools'), { status: 400 });

      const metsHeld = (breakdown.committed   ? (breakdown.committed.mets   || 0) : 0)
                     + (breakdown.unallocated ? (breakdown.unallocated.mets || 0) : 0);

      await tq(client,
        `INSERT INTO mets_transit
           (job_id, feature, channel, region, category, sms_type, requested_amount, held_amount, credits_held, source_breakdown)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [jobId, feature, channel, region||null, category||null, smsType||null, creditsReq, metsHeld, creditsHeld, JSON.stringify(breakdown)]
      );

      return { job_id: jobId, credits_held: creditsHeld, mets_held: metsHeld, source_breakdown: breakdown, rate, partial: creditsLeft > 0 };
    });

    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── Helper: consume credits from pools inside a transaction ───────────────────
async function consumeCreditsFromPools(client, channel, rate, creditsReq) {
  let creditsLeft = creditsReq;
  const bd = {};

  const testBal = await getChannelBal(client, 'testing', channel);
  if (testBal > 0 && creditsLeft > 0) {
    const take = Math.min(creditsLeft, testBal);
    await tq(client, 'UPDATE mets_channels SET balance = GREATEST(0, balance - $1) WHERE pool=$2 AND channel=$3', [take, 'testing', channel]);
    await tq(client, 'UPDATE mets_pools SET total = GREATEST(0, total - $1) WHERE pool=$2', [take, 'testing']);
    bd.testing = { credits: take };
    creditsLeft -= take;
  }
  if (creditsLeft > 0) {
    const compBal = await getChannelBal(client, 'complementary', channel);
    if (compBal > 0) {
      const take = Math.min(creditsLeft, compBal);
      await tq(client, 'UPDATE mets_channels SET balance = GREATEST(0, balance - $1) WHERE pool=$2 AND channel=$3', [take, 'complementary', channel]);
      await tq(client, 'UPDATE mets_pools SET total = GREATEST(0, total - $1) WHERE pool=$2', [take, 'complementary']);
      bd.complementary = { credits: take };
      creditsLeft -= take;
    }
  }
  if (creditsLeft > 0 && rate > 0) {
    const commBal = await getChannelBal(client, 'committed', channel);
    if (commBal > 0) {
      const maxCred = Math.floor(commBal / rate); const takeCred = Math.min(creditsLeft, maxCred);
      const takeMets = Math.round(takeCred * rate * 1e6) / 1e6;
      if (takeMets > 0) {
        await tq(client, 'UPDATE mets_channels SET balance = GREATEST(0, balance - $1) WHERE pool=$2 AND channel=$3', [takeMets, 'committed', channel]);
        await tq(client, 'UPDATE mets_pools SET total = GREATEST(0, total - $1) WHERE pool=$2', [takeMets, 'committed']);
        bd.committed = { credits: takeCred, mets: takeMets };
        creditsLeft -= takeCred;
      }
    }
  }
  if (creditsLeft > 0 && rate > 0) {
    const unallocRow = await tq1(client, "SELECT total FROM mets_pools WHERE pool='unallocated'");
    const unallocBal = unallocRow ? (parseFloat(unallocRow.total) || 0) : 0;
    if (unallocBal > 0) {
      const maxCred = Math.floor(unallocBal / rate); const takeCred = Math.min(creditsLeft, maxCred);
      const takeMets = Math.round(takeCred * rate * 1e6) / 1e6;
      if (takeMets > 0) {
        await tq(client, "UPDATE mets_pools SET total = total - $1 WHERE pool='unallocated'", [takeMets]);
        bd.unallocated = { credits: takeCred, mets: takeMets };
        creditsLeft -= takeCred;
      }
    }
  }
  return { breakdown: bd, creditsConsumed: creditsReq - creditsLeft };
}

// ── Helper: insert deduction audit log entries ────────────────────────────────
async function insertDeductionLogs(client, transit, poolBreakdown, jobId) {
  const fmtN = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  for (const [pool, v] of Object.entries(poolBreakdown)) {
    const credAmt = typeof v === 'object' ? (v.credits || 0) : v;
    const metsAmt = typeof v === 'object' ? (v.mets    || 0) : v;
    const isMetsBased = ['committed','unallocated'].includes(pool);
    const logAmt = isMetsBased ? metsAmt : credAmt;
    if (logAmt <= 0) continue;
    const desc = isMetsBased
      ? `${fmtN(credAmt)} credits (${fmtN(metsAmt)} METS) consumed from ${pool} for ${transit.feature} — Job ${jobId}`
      : `${fmtN(credAmt)} credits consumed from ${pool} for ${transit.feature} — Job ${jobId}`;
    await tq(client,
      `INSERT INTO mets_audit_logs
         (action, pool, channel, region, category, amount, reason, notes, details, description, ip, status, user_name, department)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'Hemant Bhadoria','Admin')`,
      ['METS Deduction', pool, transit.channel, transit.region, transit.category, logAmt, 'Consumption — Job: '+jobId, null, jobId, desc, null, 'Success']
    );
  }
}

// ── POST /api/mets/pingback ───────────────────────────────────────────────────
app.post('/api/mets/pingback', async (req, res) => {
  const { job_id, status, success_credits, failure_credits, extra_credits } = req.body;
  if (!job_id) return res.status(400).json({ error: 'job_id required' });

  try {
    const result = await withTx(async (client) => {
      const transit = await tq1(client, 'SELECT * FROM mets_transit WHERE job_id = $1', [job_id]);
      if (!transit) throw Object.assign(new Error('Job not found: ' + job_id), { status: 404 });
      if (transit.status !== 'held') throw Object.assign(new Error('Job already settled with status: ' + transit.status), { status: 400 });

      const now        = Math.floor(Date.now() / 1000);
      const breakdown  = transit.source_breakdown || {};
      const fmtN       = n => Number(n).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
      const getMets    = v => (typeof v === 'object' ? (v.mets    || 0) : v);
      const getCredits = v => (typeof v === 'object' ? (v.credits || 0) : v);
      const totalCred  = parseFloat(transit.credits_held) || parseFloat(transit.held_amount);

      let sucCred, failCred;
      if (success_credits !== undefined || failure_credits !== undefined) {
        sucCred  = Math.max(0, Math.round((Number(success_credits)  || 0) * 1e6) / 1e6);
        failCred = Math.max(0, Math.round((Number(failure_credits) || 0) * 1e6) / 1e6);
      } else if (status === 'success') {
        sucCred = totalCred; failCred = 0;
      } else if (status === 'failure') {
        sucCred = 0; failCred = totalCred;
      } else {
        throw Object.assign(new Error('Provide status or success_credits/failure_credits'), { status: 400 });
      }

      if (sucCred + failCred > totalCred + 0.0001) throw Object.assign(new Error(`success+failure exceeds held (${totalCred})`), { status: 400 });
      if (sucCred + failCred <= 0) throw Object.assign(new Error('At least one of success_credits or failure_credits must be > 0'), { status: 400 });

      const pendingCred = Math.max(0, Math.round((totalCred - sucCred - failCred) * 1e6) / 1e6);
      const PRIORITY    = ['testing','complementary','committed','unallocated'];

      // Success breakdown
      const sucBreakdown = {};
      let sucLeft = sucCred;
      for (const pool of PRIORITY) {
        if (!breakdown[pool] || sucLeft <= 0) continue;
        const v = breakdown[pool]; const heldCred = getCredits(v);
        if (heldCred <= 0) continue;
        const takeCred = Math.min(sucLeft, heldCred);
        const isM = ['committed','unallocated'].includes(pool);
        sucBreakdown[pool] = isM
          ? { credits: takeCred, mets: heldCred > 0 ? Math.round((takeCred/heldCred)*getMets(v)*1e6)/1e6 : 0 }
          : { credits: takeCred };
        sucLeft -= takeCred;
      }

      // Remaining after success
      const remainBreakdown = {};
      let remainCred = 0;
      for (const pool of PRIORITY) {
        if (!breakdown[pool]) continue;
        const v = breakdown[pool]; const heldCred = getCredits(v);
        const sucCred_ = sucBreakdown[pool] ? getCredits(sucBreakdown[pool]) : 0;
        const remCred  = Math.round((heldCred - sucCred_) * 1e6) / 1e6;
        if (remCred <= 0) continue;
        const isM = ['committed','unallocated'].includes(pool);
        remainBreakdown[pool] = isM
          ? { credits: remCred, mets: Math.round((getMets(v)-(sucBreakdown[pool]?getMets(sucBreakdown[pool]):0))*1e6)/1e6 }
          : { credits: remCred };
        remainCred += remCred;
      }

      // Return failed credits
      if (failCred > 0 && remainCred > 0) {
        const failRatio = Math.min(1, failCred / remainCred);
        for (const [pool, v] of Object.entries(remainBreakdown)) {
          const isM = ['committed','unallocated'].includes(pool);
          const returnAmt = isM
            ? Math.round(getMets(v) * failRatio * 1e6) / 1e6
            : Math.round(getCredits(v) * failRatio * 1e6) / 1e6;
          if (returnAmt <= 0) continue;
          if (pool === 'unallocated') {
            await tq(client, "UPDATE mets_pools SET total = total + $1 WHERE pool='unallocated'", [returnAmt]);
          } else {
            await tq(client, 'UPDATE mets_channels SET balance = balance + $1 WHERE pool=$2 AND channel=$3', [returnAmt, pool, transit.channel]);
            await tq(client, 'UPDATE mets_pools SET total = total + $1 WHERE pool=$2', [returnAmt, pool]);
          }
        }
      }

      if (sucCred > 0) await insertDeductionLogs(client, transit, sucBreakdown, job_id);

      // Extra credits
      let extraResult = null;
      const extraCred = Math.max(0, Math.round((Number(extra_credits)||0)*1e6)/1e6);
      if (extraCred > 0) {
        const { rate } = await getFeatureRateAsync(transit.feature, transit.sms_type, transit.category);
        extraResult = await consumeCreditsFromPools(client, transit.channel, rate, extraCred);
        if (extraResult.creditsConsumed > 0) await insertDeductionLogs(client, transit, extraResult.breakdown, job_id);
      }

      if (pendingCred > 0) {
        const pendRatio = remainCred > 0 ? pendingCred / remainCred : 0;
        const newBreakdown = {};
        for (const [pool, v] of Object.entries(remainBreakdown)) {
          const pCred = Math.round(getCredits(v) * pendRatio * 1e6) / 1e6;
          if (pCred <= 0) continue;
          const isM = ['committed','unallocated'].includes(pool);
          newBreakdown[pool] = isM ? { credits: pCred, mets: Math.round(getMets(v)*pendRatio*1e6)/1e6 } : { credits: pCred };
        }
        const newMetsHeld = (newBreakdown.committed   ? (newBreakdown.committed.mets   || 0) : 0)
                          + (newBreakdown.unallocated ? (newBreakdown.unallocated.mets || 0) : 0);
        await tq(client,
          'UPDATE mets_transit SET held_amount=$1, credits_held=$2, source_breakdown=$3 WHERE job_id=$4',
          [newMetsHeld, pendingCred, JSON.stringify(newBreakdown), job_id]
        );
        return { status:'partial', success_credits:sucCred, failure_credits:failCred, pending_credits:pendingCred, pending_mets:newMetsHeld,
          extra_credits_consumed: extraResult ? extraResult.creditsConsumed : 0,
          message: `${fmtN(sucCred)} consumed, ${fmtN(failCred)} released, ${fmtN(pendingCred)} still pending for job ${job_id}` };
      }

      const finalStatus   = sucCred > 0 ? 'consumed' : 'released';
      const pingbackLabel = sucCred === totalCred ? 'success' : failCred === totalCred ? 'failure' : 'partial';
      let finalCreditsHeld = sucCred;
      let finalBreakdown   = { ...sucBreakdown };
      if (extraResult && extraResult.creditsConsumed > 0) {
        finalCreditsHeld += extraResult.creditsConsumed;
        for (const [pool, v] of Object.entries(extraResult.breakdown)) {
          const eCred = typeof v === 'object' ? (v.credits||0) : v;
          const eMets = typeof v === 'object' ? (v.mets||0) : 0;
          if (finalBreakdown[pool]) {
            finalBreakdown[pool] = {
              credits: Math.round((getCredits(finalBreakdown[pool])+eCred)*1e6)/1e6,
              ...(eMets || getMets(finalBreakdown[pool]) ? { mets: Math.round((getMets(finalBreakdown[pool])+eMets)*1e6)/1e6 } : {}),
            };
          } else {
            finalBreakdown[pool] = typeof v === 'object' ? { ...v } : { credits: v };
          }
        }
      }

      await tq(client,
        'UPDATE mets_transit SET status=$1, pingback_ts=$2, pingback_status=$3, credits_held=$4, source_breakdown=$5 WHERE job_id=$6',
        [finalStatus, now, pingbackLabel, finalCreditsHeld, JSON.stringify(finalBreakdown), job_id]
      );

      return { status: finalStatus, success_credits: sucCred, failure_credits: failCred, pending_credits: 0,
        extra_credits_consumed: extraResult ? extraResult.creditsConsumed : 0,
        message: sucCred > 0 ? `${fmtN(sucCred)} credits permanently consumed for job ${job_id}` : `${fmtN(failCred)} credits released back to pools for job ${job_id}` };
    });

    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message });
  }
});

// ── GET /api/mets/transit ─────────────────────────────────────────────────────
app.get('/api/mets/transit', async (req, res) => {
  try {
    const rows = await q(`
      SELECT job_id, ts, feature, channel, region, category, sms_type,
             requested_amount, held_amount, credits_held, source_breakdown, status
      FROM mets_transit WHERE status='held' ORDER BY ts DESC
    `);
    res.json(rows.map(row => ({
      ...row,
      created_at:       row.ts,
      credits_held:     row.credits_held || row.held_amount,
      source_breakdown: row.source_breakdown || {},
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/mets/audit-logs ───────────────────────────────────────────────
app.delete('/api/mets/audit-logs', async (req, res) => {
  try {
    await q('DELETE FROM mets_audit_logs');
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── METS Settings ─────────────────────────────────────────────────────────────
app.get('/api/mets/settings', async (req, res) => {
  try {
    const rows = await q('SELECT key, value FROM mets_settings');
    const out = {};
    rows.forEach(r => {
      if (r.value === null || r.value === undefined) { out[r.key] = null; return; }
      if (typeof r.value === 'object') { out[r.key] = r.value; return; }
      try { out[r.key] = JSON.parse(r.value); } catch(e) { out[r.key] = null; }
    });
    res.json({ ok: true, settings: out });
  } catch(e) { res.json({ ok: true, settings: {} }); }
});

app.post('/api/mets/settings', async (req, res) => {
  try {
    const { settings } = req.body;
    if (settings && typeof settings === 'object') {
      for (const k of Object.keys(settings)) {
        await q(
          'INSERT INTO mets_settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2',
          [k, JSON.stringify(settings[k])]
        );
      }
    }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Admin Settings (generic key/value store backing the Settings module —
// CRM, Account Setup, Security, etc.) ─────────────────────────────────────────
app.get('/api/admin-settings', async (req, res) => {
  try {
    const rows = await q('SELECT key, value FROM admin_settings');
    const out = {};
    rows.forEach(r => {
      if (r.value === null || r.value === undefined) { out[r.key] = null; return; }
      if (typeof r.value === 'object') { out[r.key] = r.value; return; }
      try { out[r.key] = JSON.parse(r.value); } catch(e) { out[r.key] = null; }
    });
    res.json({ ok: true, settings: out });
  } catch(e) { res.json({ ok: true, settings: {} }); }
});

app.post('/api/admin-settings', async (req, res) => {
  try {
    const { settings } = req.body;
    if (!settings || typeof settings !== 'object') {
      return res.status(400).json({ ok: false, error: 'Missing settings object' });
    }
    for (const k of Object.keys(settings)) {
      await q(
        'INSERT INTO admin_settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now()',
        [k, JSON.stringify(settings[k])]
      );
    }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Consent Webhook (generic — works for IDfy, custom partners, any vendor) ──
// Any configured consent partner POSTs to /api/v1/consent/webhook when a
// consent event occurs. The request must carry two headers:
//   x-api-key    — issued from Settings > Consent Management > Webhook
//   x-api-secret — issued alongside the key
// Both are stored in admin_settings under CM_KEY.webhookCredentials.
// Raw events land in consent_webhook_events for audit / reconciliation.
const CONSENT_WEBHOOK_MIGRATE = `
  CREATE TABLE IF NOT EXISTS consent_webhook_events (
    id                       BIGSERIAL PRIMARY KEY,
    data_fiduciary_id        TEXT,
    data_principal_id        TEXT,
    notice_id                TEXT,
    reference_id             TEXT,
    business_process_name    TEXT,
    business_process_code    TEXT,
    business_process_version INTEGER,
    status                   TEXT,
    consent_status           TEXT,
    selected_language        TEXT,
    resource_type            TEXT,
    submitted_consents       JSONB NOT NULL DEFAULT '[]',
    dprm_link                TEXT,
    inserted_at_src          TIMESTAMPTZ,
    updated_at_src           TIMESTAMPTZ,
    raw_payload              JSONB NOT NULL DEFAULT '{}',
    received_at              TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  -- backwards-compat alias: also keep old IDfy-specific table if it exists
  CREATE TABLE IF NOT EXISTS idfy_consent_events (
    id             BIGSERIAL PRIMARY KEY,
    event_type     TEXT,
    lead_ref       TEXT,
    notice_id      TEXT,
    consent_status TEXT,
    raw_payload    JSONB NOT NULL DEFAULT '{}',
    received_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;
q(CONSENT_WEBHOOK_MIGRATE).catch(e => console.error('Consent webhook migrate:', e.message));
// All business processes configured under Settings → Extension → IDfy →
// Integration & Flow (an account can handle more than one), so Consent
// Management can show "+N more" alongside the primary business_process_name/code.
q('ALTER TABLE consent_webhook_events ADD COLUMN business_processes TEXT').catch(() => {});
// Where the lead itself came from (Lead Manager's "Lead Source" field, e.g.
// Google Ads, Referral, Walk-in) — shown as "Lead Origin" in Consent Management.
q('ALTER TABLE consent_webhook_events ADD COLUMN lead_origin TEXT').catch(() => {});
// A consent event can receive several webhook payloads over its lifetime
// (initial lead creation, grant notification, revoke, re-grant, etc.).
// payload_history is an append-only JSON array of {received_at, event_type, payload}
// so the drawer can show every one with its own timestamp.
q('ALTER TABLE consent_webhook_events ADD COLUMN payload_history TEXT').catch(() => {});

// One-time cleanup at boot: collapse duplicate leads (same phone) and
// duplicate consent_webhook_events rows (same reference_id) into a single
// canonical row each, merging timeline history so nothing is lost. Safe to
// run on every start — it's idempotent and only acts on duplicates.
async function runDedupLeadsAndConsent() {
  try {
    // 1) Leads — keep the oldest row per PERSON (matched by last-10-digits
    // phone OR email). Walk the leads oldest-first, keep the earliest row
    // per identity cluster, and route every other duplicate's consent
    // history onto the keeper's reference_id before deleting them.
    const leads = await q('SELECT id, phone, email, reference_id, created_at FROM leads ORDER BY created_at ASC').catch(() => []);
    const keepByPhone = new Map();   // phone-tail → keeper
    const keepByEmail = new Map();   // lowercase email → keeper
    const victims = [];
    for (const l of leads) {
      const tail  = String(l.phone || '').replace(/\D/g, '').slice(-10);
      const email = String(l.email || '').trim().toLowerCase();
      let keeper = (tail && keepByPhone.get(tail)) || (email && keepByEmail.get(email));
      if (keeper) {
        victims.push({ loser: l, keeper: keeper });
        // Also index this identity against the keeper so future rows that
        // share only email or only phone with THIS loser still collapse to
        // the same keeper.
        if (tail  && !keepByPhone.has(tail))  keepByPhone.set(tail, keeper);
        if (email && !keepByEmail.has(email)) keepByEmail.set(email, keeper);
      } else {
        if (tail)  keepByPhone.set(tail, l);
        if (email) keepByEmail.set(email, l);
      }
    }
    for (const v of victims) {
      try {
        if (v.keeper.reference_id && v.loser.reference_id && v.keeper.reference_id !== v.loser.reference_id) {
          await q('UPDATE consent_webhook_events SET reference_id = $1 WHERE reference_id = $2', [v.keeper.reference_id, v.loser.reference_id]).catch(() => {});
        }
        await q('DELETE FROM leads WHERE id = $1', [v.loser.id]).catch(() => {});
      } catch (_) {}
    }

    // 2) Consent events — keep the oldest row per reference_id; merge the
    // other rows' payload_history into it, then delete the extras.
    const events = await q('SELECT id, reference_id, payload_history, created_at FROM consent_webhook_events ORDER BY created_at ASC').catch(() => []);
    const byRef = new Map();
    for (const ev of events) {
      if (!ev.reference_id) continue;
      if (!byRef.has(ev.reference_id)) byRef.set(ev.reference_id, [ev]);
      else byRef.get(ev.reference_id).push(ev);
    }
    for (const [refId, rows] of byRef.entries()) {
      if (rows.length < 2) continue;
      const keeper = rows[0];
      let merged = [];
      try {
        if (keeper.payload_history) {
          merged = typeof keeper.payload_history === 'string' ? JSON.parse(keeper.payload_history) : keeper.payload_history;
          if (!Array.isArray(merged)) merged = [];
        }
      } catch (_) { merged = []; }
      for (let i = 1; i < rows.length; i++) {
        let extra = [];
        try {
          if (rows[i].payload_history) {
            extra = typeof rows[i].payload_history === 'string' ? JSON.parse(rows[i].payload_history) : rows[i].payload_history;
            if (!Array.isArray(extra)) extra = [];
          }
        } catch (_) { extra = []; }
        merged = merged.concat(extra);
      }
      merged.sort((a, b) => String(a.received_at || '').localeCompare(String(b.received_at || '')));
      await q('UPDATE consent_webhook_events SET payload_history = $1 WHERE id = $2', [JSON.stringify(merged), keeper.id]).catch(() => {});
      for (let i = 1; i < rows.length; i++) {
        await q('DELETE FROM consent_webhook_events WHERE id = $1', [rows[i].id]).catch(() => {});
      }
    }

    const consentDupGroups = Array.from(byRef.values()).filter(v => v.length > 1).length;
    if (victims.length || consentDupGroups) {
      console.log(`[dedup] Collapsed ${victims.length} duplicate leads and merged ${consentDupGroups} consent-row clusters.`);
    }
    return { leadsRemoved: victims.length, consentRowsMerged: consentDupGroups };
  } catch (e) {
    console.error('[dedup] cleanup failed:', e.message);
    return { leadsRemoved: 0, consentRowsMerged: 0, error: e.message };
  }
}
// Run it once at boot…
runDedupLeadsAndConsent();
// …and expose an endpoint so the user can force a cleanup without a restart.
app.post('/api/v1/admin/dedup-leads', async (req, res) => {
  const result = await runDedupLeadsAndConsent();
  res.json(Object.assign({ ok: !result.error }, result));
});

// admin_settings.value is TEXT on both Postgres and the SQLite shim, but
// coerceSqlite() (see sqliteRun) already parses JSON-looking TEXT columns
// back into objects for the SQLite path — so a row's .value may arrive as
// either a raw JSON string (Postgres) or an already-parsed object (SQLite).
// Use this instead of a bare JSON.parse(row.value) to handle both.
function parseSettingValue(row) {
  if (!row) return {};
  return typeof row.value === 'string' ? JSON.parse(row.value) : (row.value || {});
}

// Constant-time comparison to prevent timing attacks.
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// POST /api/v1/consent/webhook
// Generic consent webhook — any partner configured in Consent Management
// can call this endpoint. Old /api/idfy/consent-webhook is kept as an alias.
async function handleConsentWebhook(req, res) {
  try {
    const incomingKey    = (req.get('x-api-key')    || '').trim();
    const incomingSecret = (req.get('x-api-secret') || '').trim();

    const row = await q1('SELECT value FROM admin_settings WHERE key = $1', ['sec-accsettings-extra::consent_management']);
    const saved = parseSettingValue(row);
    const creds = saved.webhookCredentials || {};

    if (!creds.apiKey || !creds.apiSecret) {
      return res.status(403).json({
        ok: false, error: 'Webhook credentials have not been generated for this account.',
        hint: 'Generate credentials from Settings → Consent Management → Webhook.'
      });
    }
    if (!safeEqual(incomingKey, creds.apiKey) || !safeEqual(incomingSecret, creds.apiSecret)) {
      return res.status(401).json({ ok: false, error: 'Invalid x-api-key or x-api-secret.' });
    }

    const body = req.body || {};
    const {
      data_fiduciary_id, data_principal_id, notice_id, reference_id,
      business_process_name, business_process_code, business_process_version,
      status, consent_status, selected_language, resource_type,
      submitted_consents, dprm_link, inserted_at, updated_at
    } = body;

    // If we already have a row for this reference_id, append this new vendor
    // payload to its history and update the latest status, instead of creating
    // a separate event row — consistent with "a consent event accumulates
    // multiple webhook deliveries over its lifetime".
    const refId = reference_id || null;
    let existing = null;
    if (refId) {
      try { existing = await q1('SELECT id, payload_history FROM consent_webhook_events WHERE reference_id = $1 ORDER BY id DESC LIMIT 1', [refId]); } catch (_) {}
    }
    const nowIso = new Date().toISOString();
    const newEntry = {
      received_at: nowIso,
      event_type: 'webhook_received',
      payload: body
    };
    if (existing && existing.id) {
      let hist = [];
      try {
        if (existing.payload_history) hist = typeof existing.payload_history === 'string' ? JSON.parse(existing.payload_history) : existing.payload_history;
        if (!Array.isArray(hist)) hist = [];
      } catch (_) { hist = []; }
      hist.push(newEntry);
      await q(
        `UPDATE consent_webhook_events
           SET data_fiduciary_id = COALESCE($1, data_fiduciary_id),
               data_principal_id = COALESCE($2, data_principal_id),
               notice_id = COALESCE($3, notice_id),
               business_process_name = COALESCE($4, business_process_name),
               business_process_code = COALESCE($5, business_process_code),
               business_process_version = COALESCE($6, business_process_version),
               status = COALESCE($7, status),
               consent_status = COALESCE($8, consent_status),
               selected_language = COALESCE($9, selected_language),
               resource_type = COALESCE($10, resource_type),
               submitted_consents = $11::jsonb,
               dprm_link = COALESCE($12, dprm_link),
               updated_at_src = COALESCE($13, updated_at_src),
               raw_payload = $14::jsonb,
               payload_history = $15
         WHERE id = $16`,
        [
          data_fiduciary_id || null, data_principal_id || null, notice_id || null,
          business_process_name || null, business_process_code || null,
          business_process_version != null ? parseInt(business_process_version, 10) : null,
          status || null, consent_status || null, selected_language || null, resource_type || null,
          JSON.stringify(submitted_consents || []), dprm_link || null,
          updated_at || null,
          JSON.stringify(body),
          JSON.stringify(hist),
          existing.id
        ]
      );
    } else {
      await q(
        `INSERT INTO consent_webhook_events (
           data_fiduciary_id, data_principal_id, notice_id, reference_id,
           business_process_name, business_process_code, business_process_version,
           status, consent_status, selected_language, resource_type,
           submitted_consents, dprm_link, inserted_at_src, updated_at_src, raw_payload,
           payload_history
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16::jsonb,$17)`,
        [
          data_fiduciary_id || null, data_principal_id || null, notice_id || null, refId,
          business_process_name || null, business_process_code || null,
          business_process_version != null ? parseInt(business_process_version, 10) : null,
          status || null, consent_status || null, selected_language || null, resource_type || null,
          JSON.stringify(submitted_consents || []), dprm_link || null,
          inserted_at || null, updated_at || null,
          JSON.stringify(body),
          JSON.stringify([newEntry])
        ]
      );
    }
    res.json({ ok: true, message: 'Consent event recorded.' });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
}
app.post('/api/v1/consent/webhook', handleConsentWebhook);
app.post('/api/idfy/consent-webhook', handleConsentWebhook); // legacy alias

// POST /api/v1/consent/grant
// Proxy that calls the configured consent partner's Create Grant Notice API and
// returns its response verbatim. Keeps credentials server-side so the frontend
// never needs to handle them directly.
app.post('/api/v1/consent/grant', async (req, res) => {
  try {
    const { vendorKey, noticeId, businessProcessCode, businessProcessVersion,
            referenceId, leadOrigin, dataPrincipalId, metadata, fields } = req.body || {};

    const row = await q1(
      'SELECT value FROM admin_settings WHERE key = $1',
      ['sec-accsettings-extra::consent_management']
    );
    const saved = parseSettingValue(row);

    if (vendorKey === 'IDfy') {
      const cfg = saved.vendorConfig || {};
      if (!cfg.accountId || !cfg.apiKey) {
        return res.status(400).json({ ok: false, error: 'IDfy credentials not configured. Set Account ID and API Key in the Configuration tab first.' });
      }
      if (!businessProcessCode) {
        return res.status(400).json({ ok: false, error: 'Business Process Code is required. Set it in Notice Settings for the selected notice.' });
      }

      const body = {
        reference_id: referenceId || '',
        data_principal_id: dataPrincipalId || '',
        business_process: { code: businessProcessCode }
      };
      if (businessProcessVersion) body.business_process.version = businessProcessVersion;
      const metaArr = (metadata || []).filter(m => m.key && m.value !== undefined && m.value !== '');
      if (leadOrigin) metaArr.push({ key: 'lead_origin', value: leadOrigin });
      if (metaArr.length) body.metadata = metaArr;

      const upstream = await fetch('https://privy.idfy.com/api/v1/notices/grant/create', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'account-id': cfg.accountId,
          'api-key': cfg.apiKey,
          'x-privy-user-type': 'data-fiduciary'
        },
        body: JSON.stringify(body)
      });
      const data = await upstream.json().catch(() => ({}));
      return res.status(upstream.status).json({ ok: upstream.ok, status: upstream.status, data, requestBody: body });
    }

    // Custom partner
    const partners = saved.customPartners || [];
    const partner = partners.find(p => p.id === vendorKey);
    if (!partner) return res.status(404).json({ ok: false, error: 'Partner not found.' });
    if (!partner.endpointUrl) return res.status(400).json({ ok: false, error: 'No API endpoint URL configured for this partner. Set it in the Configuration tab.' });

    const reqBody = {};
    (fields || []).forEach(f => { if (f.apiField) reqBody[f.apiField] = f.value !== undefined ? f.value : ''; });

    const upstream = await fetch(partner.endpointUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(reqBody)
    });
    const data = await upstream.json().catch(() => ({}));
    return res.status(upstream.status).json({ ok: upstream.ok, status: upstream.status, data, requestBody: reqBody });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/v1/consent/webhook/generate-credentials
// Generates a new API key + secret, stores them in the consent_management
// settings blob, and returns them ONCE — not retrievable afterwards.
function generateSecureToken(len) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  const crypto = require('crypto');
  const bytes = crypto.randomBytes(len);
  for (let i = 0; i < len; i++) out += chars[bytes[i] % chars.length];
  return out;
}
async function handleGenerateWebhookCredentials(req, res) {
  try {
    const row = await q1('SELECT value FROM admin_settings WHERE key = $1', ['sec-accsettings-extra::consent_management']);
    const saved = parseSettingValue(row);

    const apiKey    = 'mk_' + generateSecureToken(32);
    const apiSecret = 'ms_' + generateSecureToken(48);
    saved.webhookCredentials = { apiKey, apiSecret, generatedAt: new Date().toISOString() };

    if (row) {
      await q('UPDATE admin_settings SET value = $1, updated_at = now() WHERE key = $2',
        [JSON.stringify(saved), 'sec-accsettings-extra::consent_management']);
    } else {
      await q('INSERT INTO admin_settings (key, value) VALUES ($1, $2)',
        ['sec-accsettings-extra::consent_management', JSON.stringify(saved)]);
    }
    res.json({ ok: true, apiKey, apiSecret });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
}
app.post('/api/v1/consent/webhook/generate-credentials', handleGenerateWebhookCredentials);
app.post('/api/idfy/generate-webhook-credentials', handleGenerateWebhookCredentials); // legacy alias

// GET /api/v1/consent/webhook/credential-status
// Returns whether credentials exist + generatedAt — never returns key/secret.
async function handleWebhookCredentialStatus(req, res) {
  try {
    const row = await q1('SELECT value FROM admin_settings WHERE key = $1', ['sec-accsettings-extra::consent_management']);
    const saved = parseSettingValue(row);
    const creds = saved.webhookCredentials || {};
    res.json({ ok: true, hasCredentials: !!(creds.apiKey), generatedAt: creds.generatedAt || null });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
}
app.get('/api/v1/consent/webhook/credential-status', handleWebhookCredentialStatus);
app.get('/api/idfy/webhook-credential-status', handleWebhookCredentialStatus); // legacy alias

// GET /api/v1/consent/webhook/events — recent events for audit log
app.get('/api/v1/consent/webhook/events', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const rows = await q('SELECT * FROM consent_webhook_events ORDER BY received_at DESC LIMIT $1', [limit]);
    // business_processes is a plain TEXT column (not JSONB) so it comes back
    // as a raw JSON string under Postgres; SQLite's coerceSqlite() already
    // auto-parses it. Normalize both to a real array (or undefined) here.
    rows.forEach(r => {
      if (typeof r.business_processes === 'string') {
        try { r.business_processes = JSON.parse(r.business_processes); } catch (e) { r.business_processes = null; }
      }
      if (typeof r.payload_history === 'string') {
        try { r.payload_history = JSON.parse(r.payload_history); } catch (e) { r.payload_history = null; }
      }
    });
    res.json({ ok: true, events: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});
app.get('/api/idfy/consent-webhook/events', async (req, res) => { // legacy alias
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const rows = await q('SELECT * FROM idfy_consent_events ORDER BY received_at DESC LIMIT $1', [limit]);
    res.json({ ok: true, events: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// GET /api/v1/consent/status?ref=<comma-separated reference_ids>
// Latest consent_webhook_events row per reference_id — lets Lead Manager's
// Consent columns stay in sync with whatever the webhook has last reported,
// without the frontend needing to fetch the whole audit log.
app.get('/api/v1/consent/status', async (req, res) => {
  try {
    const refs = String(req.query.ref || '').split(',').map(s => s.trim()).filter(Boolean);
    if (!refs.length) return res.json({ ok: true, statuses: {} });
    const placeholders = refs.map((_, i) => '$' + (i + 1)).join(',');
    const rows = await q(
      `SELECT reference_id, consent_status, submitted_consents, updated_at_src
         FROM consent_webhook_events
        WHERE reference_id IN (${placeholders})
        ORDER BY id DESC`,
      refs
    );
    const statuses = {};
    rows.forEach(r => {
      if (!statuses[r.reference_id]) {
        statuses[r.reference_id] = {
          consent_status: r.consent_status,
          submitted_consents: r.submitted_consents || [],
          updated_at: r.updated_at_src
        };
      }
    });
    res.json({ ok: true, statuses });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Leads (Lead Manager) ────────────────────────────────────────────────────
// Each lead created from the Lead Manager UI is persisted here, and a
// corresponding GRANTED consent event is also written into
// consent_webhook_events so the Consent Management page shows it.
const LEADS_MIGRATE = `
  CREATE TABLE IF NOT EXISTS leads (
    id            BIGSERIAL PRIMARY KEY,
    name          TEXT NOT NULL,
    email         TEXT,
    phone         TEXT,
    country_code  TEXT,
    state         TEXT,
    city          TEXT,
    source        TEXT,
    form_interest TEXT,
    remarks       TEXT,
    stage         TEXT DEFAULT 'New',
    owner         TEXT DEFAULT 'Unassigned',
    score         INTEGER DEFAULT 0,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;
q(LEADS_MIGRATE).catch(e => console.error('Leads migrate:', e.message));
// Lead ID shown across Lead Manager / Consent Management — a 32-char random
// token generated once at creation, not the row's sequential primary key.
q('ALTER TABLE leads ADD COLUMN reference_id TEXT').catch(() => {});

// POST /api/v1/leads — create a lead from the Lead Manager UI and mirror a
// GRANTED consent event on the Consent Management page.
app.post('/api/v1/leads', async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ ok: false, error: 'Name is required' });

    // Dedup guard — one person = one Lead ID. Match on phone (last 10
    // digits) OR email (case-insensitive) — if ANY existing lead shares
    // either, return it instead of creating another. If consent_given=true
    // was passed, also flip the existing lead's consent to GRANTED on the
    // same reference_id. This keeps every flow (Apply Now, chatbot, Add
    // Quick Lead) from minting a fresh reference_id for a person already
    // on file.
    const phoneDigits = String(b.phone || '').replace(/\D/g, '');
    const emailLower  = String(b.email || '').trim().toLowerCase();
    if (phoneDigits.length >= 7 || emailLower) {
      const tail = phoneDigits.length >= 7 ? phoneDigits.slice(-10) : '';
      const recent = await q('SELECT * FROM leads ORDER BY created_at ASC LIMIT 2000');
      const dup = recent.find(l => {
        const ld = String(l.phone || '').replace(/\D/g, '').slice(-10);
        const le = String(l.email || '').trim().toLowerCase();
        return (tail && ld === tail) || (emailLower && le && le === emailLower);
      });
      if (dup) {
        // If consent is newly granted via this call, flip the mirrored row
        // and append a consent_granted timeline entry — but DO NOT insert a
        // new consent_webhook_events row.
        if (b.consent_given === true || b.consent_given === 'true') {
          try {
            const ev = await q1('SELECT * FROM consent_webhook_events WHERE reference_id = $1 ORDER BY id DESC LIMIT 1', [dup.reference_id]);
            if (ev) {
              let hist = [];
              try {
                if (ev.payload_history) hist = typeof ev.payload_history === 'string' ? JSON.parse(ev.payload_history) : ev.payload_history;
                if (!Array.isArray(hist)) hist = [];
              } catch (_) { hist = []; }
              hist.push({
                received_at: new Date().toISOString(),
                event_type: 'consent_granted',
                payload: { source: 'dedup-reuse', triggered_via: 'POST /api/v1/leads (dedup → existing lead)' }
              });
              const submitted = (ev.submitted_consents || []).map(c => Object.assign({}, c, { status: 'GRANTED' }));
              await q(`UPDATE consent_webhook_events SET consent_status='GRANTED', status='ACTIVE', submitted_consents=$1::jsonb, payload_history=$2, updated_at_src=$3 WHERE id=$4`,
                [JSON.stringify(submitted), JSON.stringify(hist), new Date().toISOString(), ev.id]);
            }
          } catch (_) {}
        }
        return res.json({ ok: true, lead: dup, deduped: true });
      }
    }

    // Lead ID: a 32-character random token, generated once and persisted —
    // not the row's sequential primary key — so it can't be guessed/enumerated.
    const referenceId = generateSecureToken(32);

    // Insert the lead (SQLite shim can't return RETURNING rows — fetch after insert)
    await q(
      `INSERT INTO leads (
         name, email, phone, country_code, state, city, source,
         form_interest, remarks, stage, owner, score, reference_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [
        name,
        b.email || null,
        b.phone || null,
        b.country_code || '+91',
        b.state || null,
        b.city || null,
        b.source || null,
        b.form_interest || null,
        b.remarks || null,
        b.stage || 'New',
        b.owner || 'Unassigned',
        parseInt(b.score, 10) || 0,
        referenceId
      ]
    );
    const inserted = await q1('SELECT * FROM leads WHERE reference_id = $1', [referenceId]);
    if (!inserted) throw new Error('Insert failed');

    // Mirror into consent_webhook_events so Consent Management shows it.
    // A lead's consent starts as PENDING; it only flips to GRANTED once the
    // applicant actually grants consent (via /api/v1/leads/:id/consent).
    const consentGiven = b.consent_given === true || b.consent_given === 'true';
    const consentStatus = consentGiven ? 'GRANTED' : 'PENDING';
    // principalId: resolved from the Data Principal ID field actually configured
    // under Settings → Extension → IDfy → Integration & Flow (vendorConfig.fieldMap.data_principal_id).
    // "lead_id" ⇒ the Lead ID (reference_id); "email" ⇒ email; "mobile" ⇒ phone, etc.
    // Resolved further below after the config blob is loaded.
    let principalId = b.email || b.phone || ('lead-' + inserted.id);

    // Pull the consent fields (purposes) actually configured under the IDfy
    // extension's "Consent Fields" tab (Settings → Extension → IDfy → Consent
    // Fields), stored in admin_settings under CM_KEY.fields. Each submitted
    // consent carries consentFieldKey so the Consent Management page's detail
    // view resolves the exact same field title the admin configured, instead
    // of a hardcoded generic label — keeping the two screens in sync.
    //
    // Same idea for the Notice ID: use the Notice ID actually configured under
    // Settings → Extension → IDfy → Integration & Flow ("Notice ID" — the
    // notice whose consent this integration triggers), stored in admin_settings
    // under CM_KEY.vendorConfig.selectedNoticeId. Falls back to a per-business-
    // process notice (Notice Settings tab) matching "LEAD_REG", then finally to
    // a synthetic placeholder if nothing has been configured yet.
    let configuredFields = [];
    let noticeId = 'NOTICE-LEAD-' + inserted.id;
    let businessProcessVersion = 1;
    let businessProcessName = 'Lead Registration';
    let businessProcessCode = 'LEAD_REG';
    let businessProcesses = null;
    let leadOriginPrimary = null;
    try {
      const cmRow = await q1('SELECT value FROM admin_settings WHERE key = $1', ['sec-accsettings-extra::consent_management']);
      const cmSaved = parseSettingValue(cmRow);
      configuredFields = Array.isArray(cmSaved.fields) ? cmSaved.fields : [];
      const selectedNoticeId = cmSaved.vendorConfig && cmSaved.vendorConfig.selectedNoticeId && cmSaved.vendorConfig.selectedNoticeId.trim();
      if (selectedNoticeId) {
        noticeId = selectedNoticeId;
      } else {
        const notices = Array.isArray(cmSaved.notices) ? cmSaved.notices : [];
        const leadNotice = notices.find(n => n.businessProcessCode === 'LEAD_REG' && n.noticeId && n.noticeId.trim());
        if (leadNotice) {
          noticeId = leadNotice.noticeId.trim();
          if (leadNotice.businessProcessVersion && !isNaN(parseInt(leadNotice.businessProcessVersion, 10))) {
            businessProcessVersion = parseInt(leadNotice.businessProcessVersion, 10);
          }
        }
      }
      // Data Principal ID: use whichever lead field the admin mapped to it
      // under Integration & Flow → "Data Principal ID" (fieldMap.data_principal_id).
      // Falls back to the existing email/phone/synthetic chain if no mapping.
      const dpidKey = cmSaved.vendorConfig && cmSaved.vendorConfig.fieldMap && cmSaved.vendorConfig.fieldMap.data_principal_id;
      if (dpidKey) {
        const dpidMap = {
          lead_id:        referenceId,
          email:          b.email,
          mobile:         b.phone,
          first_name:     (b.name ? String(b.name).trim().split(/\s+/)[0] : null),
          last_name:      (b.name ? String(b.name).trim().split(/\s+/).slice(-1)[0] : null),
          full_name:      b.name,
          application_no: b.application_no,
          college_id:     b.college_id,
          course:         b.form_interest,
          program:        b.form_interest,
          city:           b.city,
          state:          b.state
        };
        const resolved = dpidMap[dpidKey];
        if (resolved) principalId = String(resolved);
      }
      // Business Process(es): use the list actually configured under
      // Settings → Extension → IDfy → Integration & Flow → Business Processes.
      // The first one becomes the primary business_process_name/code (kept for
      // sorting/search/legacy consumers); the full list is stored separately so
      // Consent Management can show "+N more" when more than one is configured.
      const vcBizProcs = (cmSaved.vendorConfig && Array.isArray(cmSaved.vendorConfig.businessProcesses))
        ? cmSaved.vendorConfig.businessProcesses.filter(b => b && (b.name || b.code))
        : [];
      if (vcBizProcs.length) {
        businessProcessName = vcBizProcs[0].name || vcBizProcs[0].code;
        businessProcessCode = vcBizProcs[0].code || vcBizProcs[0].name;
        businessProcesses = vcBizProcs;
      }
      // Lead Origin: use the primary (first) origin configured on the LEAD_REG
      // notice under Notice Settings → "Lead Origin Source". That's the business-
      // defined origin for the lead-registration consent flow; if none is set, we
      // fall through to the request's own `source`, then default to "Offline"
      // (since this API only runs for manual Lead Manager entries).
      const _notices = Array.isArray(cmSaved.notices) ? cmSaved.notices : [];
      const _leadNoticeForOrigin = _notices.find(n => n.businessProcessCode === 'LEAD_REG' || (n.origins && n.origins.length));
      if (_leadNoticeForOrigin && Array.isArray(_leadNoticeForOrigin.origins) && _leadNoticeForOrigin.origins.length) {
        leadOriginPrimary = _leadNoticeForOrigin.origins[0];
      }
    } catch (fe) {
      console.error('Could not load IDfy consent field config:', fe.message);
    }
    // Explicit `lead_origin` in the request body (e.g. "Online" from landing-
    // page leads) always wins — the configured primary origin is a vendor-side
    // default, not an override. Then fall back to the configured primary,
    // then the request's `source`, then "Offline".
    const resolvedLeadOrigin = (b.lead_origin && String(b.lead_origin).trim()) || leadOriginPrimary || b.source || 'Offline';

    // Only mirror consent fields that are actually configured under IDfy's
    // Consent Fields tab — no generic "Lead Communication / Marketing / DPDP"
    // fallback. That way the Lead Manager and Consent Management pages show
    // exactly what the admin set up, never hardcoded placeholders.
    const submitted = configuredFields.map(f => ({
      consentFieldKey: f.key,
      purpose: f.title || f.key,
      status: consentStatus,
      language: 'en'
    }));
    try {
      await q(
        `INSERT INTO consent_webhook_events (
           data_fiduciary_id, data_principal_id, notice_id, reference_id,
           business_process_name, business_process_code, business_process_version,
           status, consent_status, selected_language, resource_type,
           submitted_consents, dprm_link, inserted_at_src, updated_at_src, raw_payload,
           business_processes, lead_origin, payload_history
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16::jsonb,$17,$18,$19)`,
        [
          'LEAD-MGR',
          principalId,
          noticeId,
          referenceId,
          businessProcessName,
          businessProcessCode,
          businessProcessVersion,
          consentGiven ? 'ACTIVE' : 'AWAITING_CONSENT',
          consentStatus,
          'en',
          'lead',
          JSON.stringify(submitted),
          null,
          new Date().toISOString(),
          new Date().toISOString(),
          JSON.stringify({ source: 'lead-manager', lead: inserted, consent_given: consentGiven }),
          businessProcesses ? JSON.stringify(businessProcesses) : null,
          resolvedLeadOrigin,
          JSON.stringify((function() {
            const nowIso = new Date().toISOString();
            const h = [
              {
                received_at: nowIso,
                event_type: 'lead_created',
                payload: { source: 'lead-manager', lead: inserted, consent_given: consentGiven }
              }
            ];
            // Offline leads (manual Lead Manager entries) go through an extra
            // "trigger" step — the backend fires the consent communication on
            // their behalf because they never saw the landing-page form. Log it
            // as its own distinct timeline activity.
            const isOffline = String(resolvedLeadOrigin || '').toLowerCase() === 'offline';
            if (isOffline) {
              h.push({
                received_at: nowIso,
                event_type: 'communication_triggered',
                payload: {
                  reason: 'Offline lead — consent communication triggered by Lead Manager',
                  lead_origin: resolvedLeadOrigin,
                  triggered_via: 'POST /api/v1/leads (offline trigger)'
                }
              });
            }
            // First communication actually dispatched to the data principal —
            // same moment as creation. Channels default to the three the vendor
            // would normally hit.
            h.push({
              received_at: nowIso,
              event_type: 'communication_sent',
              payload: {
                channels: ['email', 'sms', 'whatsapp'],
                to: { email: b.email || null, phone: b.phone || null },
                triggered_via: 'POST /api/v1/leads (initial)'
              }
            });
            // When the applicant has already granted consent at registration
            // (landing-page flow checks "I authorize…" before Apply), log the
            // granted status change so the drawer timeline shows the grant
            // event right alongside creation + communication.
            if (consentGiven) {
              h.push({
                received_at: nowIso,
                event_type: 'consent_granted',
                payload: {
                  source: 'lead-manager',
                  status: 'GRANTED',
                  submitted_consents: submitted,
                  triggered_via: 'POST /api/v1/leads (consent_given=true)'
                }
              });
            }
            return h;
          })())
        ]
      );
    } catch (ce) {
      console.error('Consent mirror insert failed:', ce.message);
      // Don't fail the lead creation if the consent mirror has a problem.
    }

    res.json({ ok: true, lead: inserted });
  } catch (e) {
    console.error('Lead create error:', e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/v1/leads — recent leads
app.get('/api/v1/leads', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
    const rows = await q('SELECT * FROM leads ORDER BY created_at DESC LIMIT $1', [limit]);
    res.json({ ok: true, leads: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// GET /api/v1/leads/lookup?phone=XXXXXXXXXX — find the most recent lead
// matching the given phone number plus its consent status. Used by the
// landing-page chatbot to decide whether to show the consent popup or skip
// straight to OTP. Phone matching is loose (strip non-digits and compare
// the last 10 digits) so +91 / spaces / dashes don't throw it off.
app.get('/api/v1/leads/lookup', async (req, res) => {
  try {
    const rawPhone = String((req.query && req.query.phone) || '');
    const digits = rawPhone.replace(/\D/g, '');
    if (digits.length < 7) return res.json({ ok: true, lead: null });
    const tail = digits.slice(-10);
    // Pull recent leads and match in-memory — the dataset here is small and
    // this avoids needing a normalised phone column.
    const rows = await q('SELECT * FROM leads ORDER BY created_at DESC LIMIT 500');
    const match = rows.find(l => {
      const ld = String(l.phone || '').replace(/\D/g, '').slice(-10);
      return ld && ld === tail;
    });
    if (!match) return res.json({ ok: true, lead: null });
    // Pull current consent status from the mirrored webhook event.
    let consentStatus = 'PENDING';
    if (match.reference_id) {
      const ev = await q1(
        'SELECT status FROM consent_webhook_events WHERE reference_id = $1 ORDER BY created_at DESC LIMIT 1',
        [match.reference_id]
      );
      if (ev && ev.status) consentStatus = String(ev.status).toUpperCase();
    }
    res.json({
      ok: true,
      lead: {
        id: match.id,
        reference_id: match.reference_id,
        name: match.name,
        email: match.email,
        phone: match.phone,
        country_code: match.country_code,
        consent_status: consentStatus
      }
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// POST /api/v1/leads/:id/consent — applicant grants (or revokes) consent.
// Flips the mirrored consent_webhook_events row for this lead from PENDING
// to the new status, so Consent Management reflects the real state.
app.post('/api/v1/leads/:id/consent', async (req, res) => {
  try {
    const leadId = parseInt(req.params.id, 10);
    if (!leadId) return res.status(400).json({ ok: false, error: 'Invalid lead id' });
    const status = String((req.body && req.body.status) || 'GRANTED').toUpperCase();
    if (['GRANTED','REVOKED','PENDING','EXPIRED'].indexOf(status) === -1) {
      return res.status(400).json({ ok: false, error: 'Invalid status' });
    }
    const lead = await q1('SELECT reference_id FROM leads WHERE id = $1', [leadId]);
    if (!lead || !lead.reference_id) return res.status(404).json({ ok: false, error: 'Lead not found' });
    const referenceId = lead.reference_id;
    // Find the latest event for this lead
    const row = await q1(
      `SELECT * FROM consent_webhook_events WHERE reference_id = $1 ORDER BY id DESC LIMIT 1`,
      [referenceId]
    );
    if (!row) return res.status(404).json({ ok: false, error: 'No consent record for this lead' });
    const submitted = (row.submitted_consents || []).map(function(c){ return Object.assign({}, c, { status: status }); });
    const nowIso = new Date().toISOString();
    // Append a new entry to the payload history — treat this status change as
    // its own "received" payload so the drawer can show every status-change
    // event (initial lead, grant, revoke, re-grant, etc.) with its own timestamp.
    let history = [];
    try {
      if (row.payload_history) {
        history = typeof row.payload_history === 'string' ? JSON.parse(row.payload_history) : row.payload_history;
        if (!Array.isArray(history)) history = [];
      }
    } catch (_) { history = []; }
    history.push({
      received_at: nowIso,
      event_type: status === 'GRANTED' ? 'consent_granted' : status === 'REVOKED' ? 'consent_revoked' : status === 'EXPIRED' ? 'consent_expired' : 'consent_pending',
      payload: {
        source: 'lead-manager',
        reference_id: referenceId,
        status: status,
        submitted_consents: submitted,
        triggered_via: 'POST /api/v1/leads/:id/consent'
      }
    });
    await q(
      `UPDATE consent_webhook_events
         SET consent_status = $1,
             status = $2,
             submitted_consents = $3::jsonb,
             updated_at_src = $4,
             payload_history = $5
       WHERE id = $6`,
      [
        status,
        status === 'GRANTED' ? 'ACTIVE' : (status === 'REVOKED' ? 'REVOKED' : 'AWAITING_CONSENT'),
        JSON.stringify(submitted),
        nowIso,
        JSON.stringify(history),
        row.id
      ]
    );
    res.json({ ok: true, status: status });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// POST /api/v1/consent/field — grant / withdraw consent for ONE specific
// consent field on a consent event (referenced by reference_id). Lets the
// admin flip a single purpose (e.g. "Marketing Consent") without touching
// the others on the same event. Recomputes the event's overall consent_status
// from the per-field statuses afterwards.
// POST /api/v1/consent/log-communication — appends a communication_sent /
// communication_resent event to the consent event's payload_history so the
// drawer's Timeline can show first-time + resend activity side-by-side with
// status changes. Does not change any status itself.
app.post('/api/v1/consent/log-communication', async (req, res) => {
  try {
    const { referenceId, kind, channels, note } = req.body || {};
    if (!referenceId) return res.status(400).json({ ok: false, error: 'referenceId is required' });
    const row = await q1('SELECT id, payload_history FROM consent_webhook_events WHERE reference_id = $1 ORDER BY id DESC LIMIT 1', [referenceId]);
    if (!row) return res.status(404).json({ ok: false, error: 'No consent event for this reference' });
    let history = [];
    try {
      if (row.payload_history) history = typeof row.payload_history === 'string' ? JSON.parse(row.payload_history) : row.payload_history;
      if (!Array.isArray(history)) history = [];
    } catch (_) { history = []; }
    const nowIso = new Date().toISOString();
    history.push({
      received_at: nowIso,
      event_type: kind === 'resent' ? 'communication_resent' : 'communication_sent',
      payload: {
        channels: Array.isArray(channels) && channels.length ? channels : ['email', 'sms', 'whatsapp'],
        note: note || null,
        triggered_via: 'POST /api/v1/consent/log-communication'
      }
    });
    await q('UPDATE consent_webhook_events SET payload_history = $1 WHERE id = $2', [JSON.stringify(history), row.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/v1/consent/field', async (req, res) => {
  try {
    const { referenceId, consentFieldKey, status } = req.body || {};
    if (!referenceId) return res.status(400).json({ ok: false, error: 'referenceId is required' });
    if (!consentFieldKey) return res.status(400).json({ ok: false, error: 'consentFieldKey is required' });
    const newStatus = String(status || 'GRANTED').toUpperCase();
    if (['GRANTED','REVOKED','PENDING','EXPIRED'].indexOf(newStatus) === -1) {
      return res.status(400).json({ ok: false, error: 'Invalid status' });
    }
    const row = await q1('SELECT * FROM consent_webhook_events WHERE reference_id = $1 ORDER BY id DESC LIMIT 1', [referenceId]);
    if (!row) return res.status(404).json({ ok: false, error: 'No consent event for this reference' });
    const current = Array.isArray(row.submitted_consents) ? row.submitted_consents : [];
    let touched = false;
    const updated = current.map(c => {
      if (c.consentFieldKey === consentFieldKey || c.purpose === consentFieldKey) {
        touched = true;
        return Object.assign({}, c, { status: newStatus });
      }
      return c;
    });
    if (!touched) return res.status(404).json({ ok: false, error: 'Field not found on event' });
    // Event's overall consent_status: if every field is GRANTED → GRANTED; every REVOKED → REVOKED;
    // any PENDING → PENDING; any EXPIRED → EXPIRED; otherwise PARTIAL.
    const allStatuses = updated.map(c => (c.status || '').toUpperCase());
    const uniq = Array.from(new Set(allStatuses));
    const overallStatus = uniq.length === 1 ? uniq[0] : (allStatuses.indexOf('PENDING') !== -1 ? 'PENDING' : 'PARTIAL');

    const nowIso = new Date().toISOString();
    let history = [];
    try {
      if (row.payload_history) history = typeof row.payload_history === 'string' ? JSON.parse(row.payload_history) : row.payload_history;
      if (!Array.isArray(history)) history = [];
    } catch (_) { history = []; }
    history.push({
      received_at: nowIso,
      event_type: newStatus === 'GRANTED' ? 'consent_field_granted' : newStatus === 'REVOKED' ? 'consent_field_revoked' : 'consent_field_updated',
      payload: {
        source: 'admin-ui',
        reference_id: referenceId,
        consent_field_key: consentFieldKey,
        status: newStatus,
        triggered_via: 'POST /api/v1/consent/field'
      }
    });
    await q(
      `UPDATE consent_webhook_events
         SET consent_status = $1,
             status = $2,
             submitted_consents = $3::jsonb,
             updated_at_src = $4,
             payload_history = $5
       WHERE id = $6`,
      [
        overallStatus,
        overallStatus === 'GRANTED' ? 'ACTIVE' : (overallStatus === 'REVOKED' ? 'REVOKED' : 'AWAITING_CONSENT'),
        JSON.stringify(updated),
        nowIso,
        JSON.stringify(history),
        row.id
      ]
    );
    res.json({ ok: true, consent_status: overallStatus, submitted_consents: updated });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// DELETE /api/v1/leads/:id — delete a lead
app.delete('/api/v1/leads/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ ok: false, error: 'Invalid id' });
    await q('DELETE FROM leads WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Redacto Consent Management webhook ──────────────────────────────────────
// Receives consent.granted / consent.withdrawn / consent.updated events pushed
// by Redacto (configured in Settings > Account Setup > Consent Management) and
// stores them so the platform's own consent cache can be reconciled. See
// /docs/redacto-webhook-api.md for the full contract.
const REDACTO_MIGRATE = `
  CREATE TABLE IF NOT EXISTS redacto_consent_events (
    id            BIGSERIAL PRIMARY KEY,
    event_type    TEXT NOT NULL,
    channel       TEXT,
    contact_ref   TEXT,
    consent_status TEXT,
    workspace_id  TEXT,
    raw_payload   JSONB NOT NULL DEFAULT '{}',
    received_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;
q(REDACTO_MIGRATE).catch(e => console.error('Redacto migrate:', e.message));

const REDACTO_EVENT_TYPES = ['consent.granted', 'consent.withdrawn', 'consent.updated'];

app.post('/api/redacto/webhook', async (req, res) => {
  try {
    const authHeader = req.get('authorization') || '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const row = await q1('SELECT value FROM admin_settings WHERE key = $1', ['sec-accsettings-extra::consent_management']);
    const saved = parseSettingValue(row);
    const redacto = saved.redacto || {};
    if (!redacto.enabled) return res.status(403).json({ ok: false, error: 'Redacto sync is not enabled for this workspace' });
    if (redacto.apiKey && bearer !== redacto.apiKey) return res.status(401).json({ ok: false, error: 'Invalid or missing bearer token' });

    const { event, channel, contact, consent_status, workspace_id } = req.body || {};
    if (!event || REDACTO_EVENT_TYPES.indexOf(event) === -1) {
      return res.status(400).json({ ok: false, error: 'event must be one of: ' + REDACTO_EVENT_TYPES.join(', ') });
    }
    const contactRef = (contact && (contact.email || contact.phone || contact.id)) || null;
    await q(
      `INSERT INTO redacto_consent_events (event_type, channel, contact_ref, consent_status, workspace_id, raw_payload)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [event, channel || null, contactRef, consent_status || null, workspace_id || null, JSON.stringify(req.body || {})]
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/redacto/webhook/events', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const rows = await q('SELECT * FROM redacto_consent_events ORDER BY received_at DESC LIMIT $1', [limit]);
    res.json({ ok: true, events: rows });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Consent Management — Processing Logic rules ─────────────────────────────
// The Consent Management Config page (Consent Fields → Logic) lets an admin
// build conditional rules — "stop system functionality X while field F
// matches condition C" — scoped to Lead Manager / Application Manager /
// Opportunity Manager / Panel Assignment / Communication (with its own
// channel + per-channel template narrowing). The page already saves its whole
// draft (vendor config, fields, notices, these rules) as one JSONB blob under
// admin_settings so nothing is lost on reload; this table is the dedicated,
// queryable store for the rules themselves — one row per rule, kept in sync
// with that blob on every save — so the condition/scope engine below can be
// evaluated with a plain indexed SELECT instead of unpacking the whole blob.
const CONSENT_LOGIC_MIGRATE = `
  CREATE TABLE IF NOT EXISTS consent_logic_rules (
    id         TEXT PRIMARY KEY,
    field_key  TEXT NOT NULL,
    operator   TEXT NOT NULL,
    value      TEXT NOT NULL DEFAULT '',
    active     BOOLEAN NOT NULL DEFAULT true,
    scope      JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;
q(CONSENT_LOGIC_MIGRATE).catch(e => console.error('Consent logic migrate:', e.message));

function clRuleRow(r) {
  return {
    id: r.id, fieldKey: r.field_key, operator: r.operator, value: r.value,
    active: r.active, scope: r.scope || {}, updatedAt: r.updated_at
  };
}

app.get('/api/consent-logic-rules', async (req, res) => {
  try {
    const rows = await q('SELECT * FROM consent_logic_rules ORDER BY created_at ASC');
    res.json({ ok: true, rules: rows.map(clRuleRow) });
  } catch (e) { res.json({ ok: true, rules: [] }); }
});

// The Logic tab edits its whole rule list client-side and saves it in one shot
// (same shape as admin_settings' logicRules array) — mirror that here with a
// single upsert-all-delete-missing call instead of a CRUD endpoint per rule,
// so the dedicated table never drifts from what the page just saved.
app.post('/api/consent-logic-rules/sync', async (req, res) => {
  try {
    const rules = Array.isArray(req.body && req.body.rules) ? req.body.rules : null;
    if (!rules) return res.status(400).json({ ok: false, error: 'Missing rules array' });
    await withTx(async (client) => {
      const keepIds = [];
      for (const r of rules) {
        if (!r || !r.id || !r.fieldKey || !r.operator) continue;
        keepIds.push(r.id);
        await client.query(`
          INSERT INTO consent_logic_rules (id, field_key, operator, value, active, scope, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6::jsonb,now())
          ON CONFLICT (id) DO UPDATE SET
            field_key = $2, operator = $3, value = $4, active = $5, scope = $6::jsonb, updated_at = now()
        `, [r.id, r.fieldKey, r.operator, r.value || '', r.active !== false, JSON.stringify(r.scope || {})]);
      }
      if (keepIds.length) {
        await client.query('DELETE FROM consent_logic_rules WHERE NOT (id = ANY($1::text[]))', [keepIds]);
      } else {
        await client.query('DELETE FROM consent_logic_rules');
      }
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.delete('/api/consent-logic-rules/:id', async (req, res) => {
  try {
    await q('DELETE FROM consent_logic_rules WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Condition engine — mirrors the frontend's CL_OPERATORS exactly (equals /
// not_equals / is_empty / is_not_empty against fieldValues[rule.field_key]).
function clConditionMatches(rule, fieldValues) {
  const actual = (fieldValues || {})[rule.field_key];
  const expected = rule.value;
  switch (rule.operator) {
    case 'equals':        return String(actual == null ? '' : actual) === String(expected == null ? '' : expected);
    case 'not_equals':    return String(actual == null ? '' : actual) !== String(expected == null ? '' : expected);
    case 'is_empty':      return actual == null || String(actual).trim() === '';
    case 'is_not_empty':  return !(actual == null || String(actual).trim() === '');
    default:               return false;
  }
}

// Scope engine — a rule covers a functionality only if that functionality is
// in scope.functions. The 'promotional' functionality narrows by channel (email,
// sms, whatsapp) and optionally by per-channel template. A rule with no
// scope.functions predates scoping and means "cover everything".
function clScopeCovers(scope, functionality, channel, template) {
  if (!scope || !Array.isArray(scope.functions) || !scope.functions.length) return true;
  if (scope.functions.indexOf(functionality) === -1) return false;
  if (functionality === 'promotional') {
    if (channel && Array.isArray(scope.channels) && scope.channels.length && scope.channels.indexOf(channel) === -1) return false;
    const tpls = scope.templates && scope.templates[channel];
    if (template && Array.isArray(tpls) && tpls.length && tpls.indexOf(template) === -1) return false;
  }
  return true;
}

// The actual enforcement check — call this before any Lead Manager /
// Application Manager / Opportunity Manager / Panel Assignment action, before
// sending a Communication on a given channel/template, or before a Landing
// Page / Widget / Mio Web Agent / Mio SAP Agent / Consent Link instance acts,
// passing the record's field values (keyed by Consent Field key).
//
// A covered functionality is BLOCKED BY DEFAULT and only ALLOWED while the
// record matches the rule's condition — the inverse of a typical "stop on
// match" rule. So it's blocked here if any active, scope-covering rule's
// condition does NOT currently match (i.e. permission hasn't been granted
// yet, or has lapsed); it becomes allowed again the moment the record
// matches every such rule.
app.post('/api/consent-logic/evaluate', async (req, res) => {
  try {
    const { fieldValues, functionality, channel, template } = req.body || {};
    if (!functionality) return res.status(400).json({ ok: false, error: 'functionality is required' });
    const rows = await q('SELECT * FROM consent_logic_rules WHERE active = true');
    const covering = rows.filter(r => clScopeCovers(r.scope, functionality, channel, template));
    const unmatched = covering.filter(r => !clConditionMatches(r, fieldValues));
    res.json({ ok: true, blocked: unmatched.length > 0, blockedBy: unmatched.map(clRuleRow) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Consent Fields (dedicated queryable store) ───────────────────────────────
// The consent_management blob in admin_settings embeds fields[] as part of the
// full settings object. This table mirrors them as individual rows so queries
// (e.g. "which active fields exist?") don't need to unpack the whole blob.
// The frontend syncs both on every field save.
const CONSENT_FIELDS_MIGRATE = `
  CREATE TABLE IF NOT EXISTS consent_fields (
    id          TEXT PRIMARY KEY,
    key         TEXT NOT NULL UNIQUE,
    title       TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    type        TEXT NOT NULL DEFAULT 'text',
    required    BOOLEAN NOT NULL DEFAULT false,
    active      BOOLEAN NOT NULL DEFAULT true,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;
q(CONSENT_FIELDS_MIGRATE).catch(e => console.error('Consent fields migrate:', e.message));

function cfFieldRow(r) {
  return {
    id: r.id, key: r.key, title: r.title, description: r.description,
    type: r.type, required: r.required, active: r.active,
    sortOrder: r.sort_order, updatedAt: r.updated_at
  };
}

app.get('/api/consent-fields', async (req, res) => {
  try {
    const rows = await q('SELECT * FROM consent_fields ORDER BY sort_order ASC, created_at ASC');
    res.json({ ok: true, fields: rows.map(cfFieldRow) });
  } catch (e) { res.json({ ok: true, fields: [] }); }
});

// Sync all fields in one shot (replace-all, same pattern as consent-logic-rules/sync).
app.post('/api/consent-fields/sync', async (req, res) => {
  try {
    const fields = Array.isArray(req.body && req.body.fields) ? req.body.fields : null;
    if (!fields) return res.status(400).json({ ok: false, error: 'Missing fields array' });
    await withTx(async (client) => {
      const keepIds = [];
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        if (!f || !f.id || !f.key || !f.title) continue;
        keepIds.push(f.id);
        await client.query(`
          INSERT INTO consent_fields (id, key, title, description, type, required, active, sort_order, updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())
          ON CONFLICT (id) DO UPDATE SET
            key=$2, title=$3, description=$4, type=$5, required=$6, active=$7, sort_order=$8, updated_at=now()
        `, [f.id, f.key, f.title, f.description || '', f.type || 'text',
            f.required !== false, f.active !== false, i]);
      }
      if (keepIds.length) {
        await client.query('DELETE FROM consent_fields WHERE NOT (id = ANY($1::text[]))', [keepIds]);
      } else {
        await client.query('DELETE FROM consent_fields');
      }
    });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.delete('/api/consent-fields/:id', async (req, res) => {
  try {
    await q('DELETE FROM consent_fields WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Extension Vendor Config ───────────────────────────────────────────────────
// Stores the per-vendor configuration for each extension (e.g. IDfy): vendor
// credentials, notice ID, data-principal field mapping, business processes,
// logic rules scoped to that extension. The admin_settings blob also carries
// this under CM_KEY for backward-compat; this table is the authoritative,
// queryable store. One row per vendor key.
const EXT_VENDOR_CONFIG_MIGRATE = `
  CREATE TABLE IF NOT EXISTS ext_vendor_config (
    vendor_key      TEXT PRIMARY KEY,
    account_id      TEXT NOT NULL DEFAULT '',
    api_key         TEXT NOT NULL DEFAULT '',
    notice_id       TEXT NOT NULL DEFAULT '',
    data_principal_field TEXT NOT NULL DEFAULT '',
    business_processes   JSONB NOT NULL DEFAULT '[]',
    logic_rules     JSONB NOT NULL DEFAULT '[]',
    extra           JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;
q(EXT_VENDOR_CONFIG_MIGRATE).catch(e => console.error('Ext vendor config migrate:', e.message));

function extVcRow(r) {
  const extra = r.extra || {};
  return {
    vendorKey: r.vendor_key,
    accountId: r.account_id,
    apiKey: r.api_key,
    noticeId: r.notice_id,
    dataPrincipalField: r.data_principal_field,
    businessProcesses: r.business_processes || [],
    logicRules: r.logic_rules || [],
    // V2 (multi-notice) fields are stored inside `extra` so the base table
    // schema stays unchanged. Surface them alongside the base fields.
    version: extra.version || 'v1',
    multiNotices: Array.isArray(extra.multiNotices) ? extra.multiNotices : [],
    metadata: Array.isArray(extra.metadata) ? extra.metadata : [],
    extra: extra,
    updatedAt: r.updated_at
  };
}

const EXT_V2_MAX_NOTICES = 10;

app.get('/api/ext-vendor-config', async (req, res) => {
  try {
    const rows = await q('SELECT * FROM ext_vendor_config ORDER BY created_at ASC');
    res.json({ ok: true, configs: rows.map(extVcRow) });
  } catch (e) { res.json({ ok: true, configs: [] }); }
});

app.get('/api/ext-vendor-config/:vendorKey', async (req, res) => {
  try {
    const row = await q1('SELECT * FROM ext_vendor_config WHERE vendor_key = $1', [req.params.vendorKey]);
    if (!row) return res.json({ ok: true, config: null });
    res.json({ ok: true, config: extVcRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/ext-vendor-config/:vendorKey', async (req, res) => {
  try {
    const vk = req.params.vendorKey;
    const { accountId, apiKey, noticeId, dataPrincipalField, businessProcesses, logicRules, extra, version, multiNotices, metadata } = req.body || {};

    // Enforce the max-notice cap for V2 multi-notice configuration.
    let notices = Array.isArray(multiNotices) ? multiNotices.slice() : [];
    if (notices.length > EXT_V2_MAX_NOTICES) {
      return res.status(400).json({ ok: false, error: `A maximum of ${EXT_V2_MAX_NOTICES} notices is allowed.` });
    }

    // Fold version + V2 arrays + metadata into the extra JSONB so we don't
    // need a schema migration to hold them.
    const mergedExtra = Object.assign({}, (extra && typeof extra === 'object') ? extra : {}, {
      version: (version === 'v2' ? 'v2' : 'v1'),
      multiNotices: notices,
      metadata: Array.isArray(metadata) ? metadata : []
    });

    await q(`
      INSERT INTO ext_vendor_config
        (vendor_key, account_id, api_key, notice_id, data_principal_field,
         business_processes, logic_rules, extra, updated_at)
      VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::jsonb,now())
      ON CONFLICT (vendor_key) DO UPDATE SET
        account_id=$2, api_key=$3, notice_id=$4, data_principal_field=$5,
        business_processes=$6::jsonb, logic_rules=$7::jsonb, extra=$8::jsonb, updated_at=now()
    `, [vk,
        accountId || '', apiKey || '', noticeId || '', dataPrincipalField || '',
        JSON.stringify(businessProcesses || []), JSON.stringify(logicRules || []),
        JSON.stringify(mergedExtra)]);

    // Mirror logic rules into the shared consent_logic_rules table so the
    // evaluate endpoint can query across all vendors in one SELECT.
    if (Array.isArray(logicRules)) {
      const prefix = vk + ':';
      await withTx(async (client) => {
        const keepIds = [];
        for (const r of logicRules) {
          if (!r || !r.id || !r.fieldKey || !r.operator) continue;
          const rid = prefix + r.id;
          keepIds.push(rid);
          await client.query(`
            INSERT INTO consent_logic_rules (id, field_key, operator, value, active, scope, updated_at)
            VALUES ($1,$2,$3,$4,$5,$6::jsonb,now())
            ON CONFLICT (id) DO UPDATE SET
              field_key=$2, operator=$3, value=$4, active=$5, scope=$6::jsonb, updated_at=now()
          `, [rid, r.fieldKey, r.operator, r.value || '', r.active !== false, JSON.stringify(r.scope || {})]);
        }
        // Remove old rules for this vendor that were deleted
        await client.query(
          `DELETE FROM consent_logic_rules WHERE id LIKE $1 AND NOT (id = ANY($2::text[]))`,
          [prefix + '%', keepIds]
        );
      });
    }

    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.delete('/api/ext-vendor-config/:vendorKey', async (req, res) => {
  try {
    const vk = req.params.vendorKey;
    await q('DELETE FROM ext_vendor_config WHERE vendor_key = $1', [vk]);
    await q('DELETE FROM consent_logic_rules WHERE id LIKE $1', [vk + ':%']);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Tiny in-memory write-through cache for Day Planner / Workflow Builder ──────
// GETs happen far more often than POSTs (every page load, every time either
// page opens) and a POST already carries the complete new state, so there's
// no need to ever re-SELECT after a write — just cache the request body
// directly. Between writes, GET is served straight from memory with zero DB
// round-trip. FAIL_CACHE_MS also means a DB outage is only "discovered" once
// per window instead of on every single request, so repeated GETs during an
// outage return instantly instead of each paying the connection-timeout cost.
// (Single-process assumption — fine at this app's scale; a clustered/multi-
// instance deployment would need a shared cache instead.)
const CACHE_FAIL_MS = 5000;
const dpCache = { data: null, failedAt: 0 };
const wfCache = { data: null, failedAt: 0 };

// ── Day Planner (My Day tasks + Team Tracker + custom statuses) ────────────────
// The frontend always reads/writes the whole thing as one blob (dpLoadData/
// dpSaveData), so POST replaces the full set within a transaction rather than
// diffing — simplest way to keep the relational tables and the frontend's
// in-memory shape in sync.
app.get('/api/day-planner', async (req, res) => {
  if (dpCache.data) return res.json({ ok: true, ...dpCache.data });
  if (dpCache.failedAt && Date.now() - dpCache.failedAt < CACHE_FAIL_MS) {
    return res.json({ ok: true, taskList: [], tracker: [], customTaskStatuses: [], customAssignees: [], auditLog: [] });
  }
  try {
    const [tasks, tracker, customStatuses, customAssignees, auditLog] = await Promise.all([
      q(`SELECT id, title, description, time, start_date::text AS "startDate",
                expected_close_date::text AS "expectedCloseDate", status,
                closed_date::text AS "closedDate", assignee, task_state AS "taskState",
                order_index AS "order", notes, comments
         FROM dp_tasks ORDER BY created_at`),
      q(`SELECT id, title, team, status, due_date::text AS "dueDate", notes, assignee
         FROM dp_tracker_items ORDER BY created_at`),
      q('SELECT name FROM dp_custom_statuses ORDER BY name'),
      q('SELECT name FROM dp_custom_assignees ORDER BY name'),
      q('SELECT id, ts, action, detail FROM dp_audit_log ORDER BY id DESC LIMIT 300')
    ]);
    dpCache.data = {
      taskList: tasks, tracker,
      customTaskStatuses: customStatuses.map(r => r.name),
      customAssignees: customAssignees.map(r => r.name),
      auditLog: auditLog.map(r => ({ id: r.id, ts: Number(r.ts), action: r.action, detail: r.detail }))
    };
    dpCache.failedAt = 0;
    res.json({ ok: true, ...dpCache.data });
  } catch (e) {
    dpCache.failedAt = Date.now();
    res.json({ ok: true, taskList: [], tracker: [], customTaskStatuses: [], customAssignees: [], auditLog: [] });
  }
});

app.post('/api/day-planner', async (req, res) => {
  try {
    const { taskList, tracker, customTaskStatuses, customAssignees, auditLog } = req.body;
    if (!Array.isArray(taskList) || !Array.isArray(tracker) || !Array.isArray(customTaskStatuses) || !Array.isArray(customAssignees) || !Array.isArray(auditLog)) {
      return res.status(400).json({ ok: false, error: 'Missing taskList/tracker/customTaskStatuses/customAssignees/auditLog arrays' });
    }
    await withTx(async (c) => {
      await c.query('DELETE FROM dp_tasks');
      const taskRows = buildBulkInsert(
        'dp_tasks', ['id', 'title', 'description', 'time', 'start_date', 'expected_close_date', 'status', 'closed_date', 'assignee', 'task_state', 'order_index', 'notes', 'comments'],
        taskList.map(t => ({
          id: t.id, title: t.title, description: t.description || '', time: t.time || '',
          start_date: t.startDate, expected_close_date: t.expectedCloseDate || null, status: t.status, closed_date: t.closedDate || null,
          assignee: t.assignee || '', task_state: t.taskState || 'Open', order_index: (typeof t.order === 'number') ? t.order : null,
          notes: t.notes || '', comments: JSON.stringify(t.comments || [])
        }))
      );
      if (taskRows) await c.query(taskRows.sql, taskRows.values);

      await c.query('DELETE FROM dp_tracker_items');
      const trackerRows = buildBulkInsert(
        'dp_tracker_items', ['id', 'title', 'team', 'status', 'due_date', 'notes', 'assignee'],
        tracker.map(t => ({ id: t.id, title: t.title, team: t.team || 'Other Team', status: t.status || 'Pending', due_date: t.dueDate || null, notes: t.notes || '', assignee: t.assignee || '' }))
      );
      if (trackerRows) await c.query(trackerRows.sql, trackerRows.values);

      await c.query('DELETE FROM dp_custom_statuses');
      const statusRows = buildBulkInsert('dp_custom_statuses', ['name'], customTaskStatuses.map(name => ({ name })));
      if (statusRows) await c.query(statusRows.sql + ' ON CONFLICT DO NOTHING', statusRows.values);

      await c.query('DELETE FROM dp_custom_assignees');
      const assigneeRows = buildBulkInsert('dp_custom_assignees', ['name'], customAssignees.map(name => ({ name })));
      if (assigneeRows) await c.query(assigneeRows.sql + ' ON CONFLICT DO NOTHING', assigneeRows.values);

      await c.query('DELETE FROM dp_audit_log');
      const auditRows = buildBulkInsert('dp_audit_log', ['ts', 'action', 'detail'], auditLog.map(l => ({ ts: l.ts, action: l.action, detail: l.detail })));
      if (auditRows) await c.query(auditRows.sql, auditRows.values);
    });
    dpCache.data = { taskList, tracker, customTaskStatuses, customAssignees, auditLog };
    dpCache.failedAt = 0;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Workflow Builder (workflows + steps + automation log + pending waits) ──────
app.get('/api/workflows', async (req, res) => {
  if (wfCache.data) return res.json({ ok: true, ...wfCache.data });
  if (wfCache.failedAt && Date.now() - wfCache.failedAt < CACHE_FAIL_MS) {
    return res.json({ ok: true, workflows: [], log: [], pending: [] });
  }
  try {
    const [workflows, steps, log, pending] = await Promise.all([
      q('SELECT id, name, trigger, active FROM wf_workflows ORDER BY created_at'),
      q('SELECT id, workflow_id, step_order, type, detail FROM wf_steps ORDER BY workflow_id, step_order'),
      q('SELECT ts, message FROM wf_log ORDER BY id DESC LIMIT 20'),
      q(`SELECT id, workflow_id AS "workflowId", workflow_name AS "workflowName",
                task_id AS "taskId", resume_at::text AS "resumeAt", next_step_index AS "nextStepIndex"
         FROM wf_pending_runs`)
    ]);
    const stepsByWorkflow = {};
    steps.forEach(s => {
      if (!stepsByWorkflow[s.workflow_id]) stepsByWorkflow[s.workflow_id] = [];
      stepsByWorkflow[s.workflow_id].push({ id: s.id, type: s.type, detail: s.detail || '' });
    });
    wfCache.data = {
      workflows: workflows.map(w => ({ id: w.id, name: w.name, trigger: w.trigger, active: w.active, steps: stepsByWorkflow[w.id] || [] })),
      log: log.map(l => ({ ts: Number(l.ts), message: l.message })),
      pending
    };
    wfCache.failedAt = 0;
    res.json({ ok: true, ...wfCache.data });
  } catch (e) {
    wfCache.failedAt = Date.now();
    res.json({ ok: true, workflows: [], log: [], pending: [] });
  }
});

app.post('/api/workflows', async (req, res) => {
  try {
    const { workflows, log, pending } = req.body;
    if (!Array.isArray(workflows) || !Array.isArray(log) || !Array.isArray(pending)) {
      return res.status(400).json({ ok: false, error: 'Missing workflows/log/pending arrays' });
    }
    await withTx(async (c) => {
      await c.query('DELETE FROM wf_workflows'); // cascades to wf_steps + wf_pending_runs
      const workflowRows = buildBulkInsert(
        'wf_workflows', ['id', 'name', 'trigger', 'active'],
        workflows.map(w => ({ id: w.id, name: w.name, trigger: w.trigger, active: !!w.active }))
      );
      if (workflowRows) await c.query(workflowRows.sql, workflowRows.values);

      const allSteps = [];
      workflows.forEach(w => {
        (Array.isArray(w.steps) ? w.steps : []).forEach((s, i) => {
          allSteps.push({ id: s.id, workflow_id: w.id, step_order: i, type: s.type, detail: s.detail || '' });
        });
      });
      const stepRows = buildBulkInsert('wf_steps', ['id', 'workflow_id', 'step_order', 'type', 'detail'], allSteps);
      if (stepRows) await c.query(stepRows.sql, stepRows.values);

      const workflowIds = new Set(workflows.map(w => w.id));
      const pendingRows = buildBulkInsert(
        'wf_pending_runs', ['id', 'workflow_id', 'workflow_name', 'task_id', 'resume_at', 'next_step_index'],
        pending.filter(p => workflowIds.has(p.workflowId)) // FK safety: skip orphaned entries
          .map(p => ({ id: p.id, workflow_id: p.workflowId, workflow_name: p.workflowName, task_id: p.taskId || null, resume_at: p.resumeAt, next_step_index: p.nextStepIndex }))
      );
      if (pendingRows) await c.query(pendingRows.sql, pendingRows.values);

      await c.query('DELETE FROM wf_log');
      const logRows = buildBulkInsert('wf_log', ['ts', 'message'], log.map(l => ({ ts: l.ts, message: l.message })));
      if (logRows) await c.query(logRows.sql, logRows.values);
    });
    wfCache.data = { workflows, log, pending };
    wfCache.failedAt = 0;
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Day Planner Agent (LLM-backed via DeepSeek's OpenAI-compatible API) ────────
// The API key stays server-side; the browser only ever talks to this proxy.
// Tool *execution* happens back in the browser (that's where the real Day
// Planner data and functions live) — this endpoint just runs one DeepSeek
// call per turn and hands back whatever it decided (text, or tool calls for
// the frontend to execute and report back on the next turn).
const AGENT_TOOLS = [
  { type: 'function', function: { name: 'add_task', description: 'Add a new task to My Day.', parameters: { type: 'object', properties: {
    title: { type: 'string', description: 'Task heading' },
    description: { type: 'string', description: 'Optional longer description' },
    date: { type: 'string', description: 'Start date YYYY-MM-DD; defaults to the currently selected day if omitted' },
    status: { type: 'string', description: 'Initial status; defaults to "Me"' }
  }, required: ['title'] } } },
  { type: 'function', function: { name: 'set_task_status', description: 'Change a task\'s Task Owner (who/what stage it sits with — e.g. "Me", "In Dev", "At CS"). Does not close or complete the task; use set_task_state for that. Look up task_id from the current context by title.', parameters: { type: 'object', properties: {
    task_id: { type: 'string' }, status: { type: 'string' }
  }, required: ['task_id', 'status'] } } },
  { type: 'function', function: { name: 'set_task_state', description: 'Change a task\'s Status — Open, Hold, or Closed. Use "Closed" to close/complete a task (it then only shows on the day it was closed instead of carrying forward); "Open" makes it carry forward again. Look up task_id from the current context by title.', parameters: { type: 'object', properties: {
    task_id: { type: 'string' }, state: { type: 'string', enum: ['Open', 'Hold', 'Closed'] }
  }, required: ['task_id', 'state'] } } },
  { type: 'function', function: { name: 'delete_task', description: 'Delete a task.', parameters: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] } } },
  { type: 'function', function: { name: 'set_expected_closure', description: 'Set a task\'s expected closure date.', parameters: { type: 'object', properties: {
    task_id: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' }
  }, required: ['task_id', 'date'] } } },
  { type: 'function', function: { name: 'add_tracker_item', description: 'Track a task owned by another team (Team Tracker).', parameters: { type: 'object', properties: {
    title: { type: 'string' }, team: { type: 'string' }, due_date: { type: 'string', description: 'YYYY-MM-DD, optional' }, notes: { type: 'string' }
  }, required: ['title', 'team'] } } },
  { type: 'function', function: { name: 'create_workflow', description: 'Create a new automation workflow (steps are added afterward in the Workflow Builder).', parameters: { type: 'object', properties: {
    name: { type: 'string' }, trigger: { type: 'string', enum: ['Task Added', 'Task Status Changed', 'Task Closed', 'Task Moved to Team'] }
  }, required: ['name', 'trigger'] } } },
  { type: 'function', function: { name: 'toggle_workflow', description: 'Activate or pause a workflow.', parameters: { type: 'object', properties: {
    workflow_id: { type: 'string' }, active: { type: 'boolean' }
  }, required: ['workflow_id', 'active'] } } },
  { type: 'function', function: { name: 'delete_workflow', description: 'Delete a workflow.', parameters: { type: 'object', properties: { workflow_id: { type: 'string' } }, required: ['workflow_id'] } } },
  { type: 'function', function: { name: 'navigate_date', description: 'Move the Day Planner\'s selected date.', parameters: { type: 'object', properties: {
    date: { type: 'string', description: 'YYYY-MM-DD, or the literal word "today"' }
  }, required: ['date'] } } }
];

function dpAgentSystemPrompt(context) {
  return [
    'You are the Day Planner Agent inside the Meritto Admin Dashboard. You help the user manage their personal task list ("My Day"), team-tracked tasks, and automation workflows by calling the tools provided — never claim to have done something without actually calling the matching tool.',
    'When the user names a task or workflow, look it up by title in the CURRENT CONTEXT below to find its id, and pass that id to the tool. If nothing matches with reasonable confidence, ask a short clarifying question instead of guessing.',
    'Today\'s date is ' + (context.today || '') + '. Any date you pass to a tool must be YYYY-MM-DD.',
    'After taking one or more actions, reply with a brief, friendly confirmation of what changed. Keep replies short.',
    '',
    'CURRENT CONTEXT (JSON):',
    JSON.stringify(context || {})
  ].join('\n');
}

app.post('/api/agent/chat', async (req, res) => {
  try {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    if (!apiKey) {
      return res.json({ ok: false, code: 'not_configured', error: 'DEEPSEEK_API_KEY is not set in backend/.env' });
    }
    const { messages, context } = req.body;
    if (!Array.isArray(messages)) {
      return res.status(400).json({ ok: false, error: 'Missing messages array' });
    }
    const fullMessages = [{ role: 'system', content: dpAgentSystemPrompt(context || {}) }, ...messages];
    // Bounds worst-case latency: an LLM call that stalls should fail fast
    // rather than leaving the chat panel's typing indicator spinning forever.
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    let resp;
    try {
      resp = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: 'deepseek-chat',
          messages: fullMessages,
          tools: AGENT_TOOLS,
          tool_choice: 'auto',
          temperature: 0.3
        }),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }
    const json = await resp.json();
    if (!resp.ok) {
      return res.status(502).json({ ok: false, error: (json && json.error && json.error.message) || 'DeepSeek API error' });
    }
    const message = json.choices && json.choices[0] && json.choices[0].message;
    res.json({ ok: true, message });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Manage Accounts / Account Setup ─────────────────────────────────────────
// One row per account. The columns shown in the Manage Accounts table are kept
// denormalized (name, vertical, package, plan, status, ...) so the list query
// never has to unpack JSON; everything else the Account Setup wizard edits
// (account detail fields, limits, package plan overrides, add-on grants) is
// saved as a single JSONB blob matching the frontend's own `ea_data` shape —
// the wizard already batches all of that into one object on "Save Changes",
// so there's no need to normalize it into its own columns.
const ACCT_MIGRATE = `
  CREATE TABLE IF NOT EXISTS acct_accounts (
    id              TEXT PRIMARY KEY,
    name            TEXT NOT NULL,
    account_manager TEXT DEFAULT '',
    vertical        TEXT DEFAULT '',
    package         TEXT DEFAULT '',
    plan            TEXT DEFAULT '',
    associate_spoc  TEXT DEFAULT '',
    status          TEXT NOT NULL DEFAULT 'On-Boarded',
    created_by      TEXT DEFAULT 'NA',
    data            JSONB NOT NULL DEFAULT '{}',
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE SEQUENCE IF NOT EXISTS acct_id_seq START WITH 9000;
`;
q(ACCT_MIGRATE)
  .then(() => q(`
    INSERT INTO acct_accounts (id, name, account_manager, vertical, package, plan, created_by, data) VALUES
      ('221',  'Demo',                 '',  'Higher Education', 'Application Automation Cloud', 'Pro',      'NA',       '{}'),
      ('7142', 'Park Institutions',    '',  'Higher Education', 'Enrollment Cloud',              'Starter',  'Imran',    '{}'),
      ('5137', 'Prestige University',  '',  'Higher Education', 'Enrollment Cloud',              'Standard', 'NA',       '{}'),
      ('176',  'Testing Institute',    'Abhihek0000...\nChauhan0000...', 'Higher Education', 'Enrollment Cloud', 'Pro', 'NA', '{}')
    ON CONFLICT (id) DO NOTHING
  `))
  .catch(e => console.error('Accounts migrate:', e.message));

function acctRow(r) {
  return {
    id: r.id, name: r.name, accountManager: r.account_manager, vertical: r.vertical,
    package: r.package, plan: r.plan, associateSpoc: r.associate_spoc, status: r.status,
    createdBy: r.created_by, data: r.data,
    createdAt: r.created_at, updatedAt: r.updated_at
  };
}

app.get('/api/accounts', async (req, res) => {
  try {
    const status = req.query.status;
    const rows = status
      ? await q('SELECT * FROM acct_accounts WHERE status = $1 ORDER BY created_at DESC', [status])
      : await q('SELECT * FROM acct_accounts ORDER BY created_at DESC');
    res.json({ ok: true, accounts: rows.map(acctRow) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/accounts/:id', async (req, res) => {
  try {
    const row = await q1('SELECT * FROM acct_accounts WHERE id = $1', [req.params.id]);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    res.json({ ok: true, account: acctRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/accounts', async (req, res) => {
  try {
    const { name, vertical, package: pkg, plan, accountManager } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ ok: false, error: 'Account name is required' });
    const idRow = await q1(`SELECT nextval('acct_id_seq') AS id`);
    const id = String(idRow.id);
    const row = await q1(`
      INSERT INTO acct_accounts (id, name, account_manager, vertical, package, plan, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, 'Internal User')
      RETURNING *
    `, [id, name.trim(), accountManager || '-', vertical || '', pkg || '', plan || '']);
    res.json({ ok: true, account: acctRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Saves the whole Account Setup payload (Account Details + Limits + Package Selection's
// plan/addon state) in one call — mirrors the wizard's single "Save Changes" action, which
// batches all three steps' edits into one `ea_data` object rather than saving per-step.
app.put('/api/accounts/:id', async (req, res) => {
  try {
    const d = req.body || {};
    const row = await q1(`
      UPDATE acct_accounts SET
        name    = COALESCE($2, name),
        vertical = COALESCE($3, vertical),
        package = COALESCE($4, package),
        plan    = COALESCE($5, plan),
        data    = $6::jsonb,
        updated_at = now()
      WHERE id = $1
      RETURNING *
    `, [req.params.id, d.accountName || null, d.vertical || null, d.package || null, d.plan || null, JSON.stringify(d)]);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    res.json({ ok: true, account: acctRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.put('/api/accounts/:id/status', async (req, res) => {
  try {
    const { status } = req.body;
    if (!status) return res.status(400).json({ ok: false, error: 'Missing status' });
    const row = await q1(`
      UPDATE acct_accounts SET status = $2, updated_at = now() WHERE id = $1 RETURNING *
    `, [req.params.id, status]);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    res.json({ ok: true, account: acctRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.delete('/api/accounts/:id', async (req, res) => {
  try {
    await q('DELETE FROM acct_accounts WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Webhooks / Manage Connector ──────────────────────────────────────────────
// One row per configured connector. The columns the Webhooks list table reads
// (name, vendor, module, triggers, active, created_by) are kept denormalized so
// the list query never has to unpack JSON; everything else the Manage Connector
// wizard edits across its 4 steps (template, field conditions, request/response
// config, refresh token config) is saved as a single JSONB blob matching the
// frontend's own `whw` wizard-state shape.
const WH_MIGRATE = `
  CREATE TABLE IF NOT EXISTS wh_webhooks (
    id         TEXT PRIMARY KEY,
    display_id TEXT NOT NULL,
    name       TEXT NOT NULL,
    module     TEXT DEFAULT '',
    vendor     TEXT DEFAULT '',
    triggers   TEXT[] NOT NULL DEFAULT '{}',
    active     BOOLEAN NOT NULL DEFAULT true,
    created_by TEXT DEFAULT 'NA',
    data       JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE SEQUENCE IF NOT EXISTS wh_id_seq START WITH 1000;
`;
q(WH_MIGRATE).catch(e => console.error('Webhooks migrate:', e.message));

function whRow(r) {
  return {
    id: r.id, displayId: r.display_id, name: r.name, module: r.module, vendor: r.vendor,
    triggers: r.triggers || [], active: r.active, createdBy: r.created_by, data: r.data,
    createdOn: r.created_at, updatedAt: r.updated_at
  };
}

app.get('/api/webhooks', async (req, res) => {
  try {
    const rows = await q('SELECT * FROM wh_webhooks ORDER BY created_at DESC');
    res.json({ ok: true, webhooks: rows.map(whRow) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.get('/api/webhooks/:id', async (req, res) => {
  try {
    const row = await q1('SELECT * FROM wh_webhooks WHERE id = $1', [req.params.id]);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    res.json({ ok: true, webhook: whRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.post('/api/webhooks', async (req, res) => {
  try {
    const d = req.body || {};
    if (!d.name || !d.name.trim()) return res.status(400).json({ ok: false, error: 'Webhook name is required' });
    const idRow = await q1(`SELECT nextval('wh_id_seq') AS id`);
    const id = String(idRow.id);
    const displayId = String(Math.floor(1000000000 + Math.random() * 9000000000));
    const row = await q1(`
      INSERT INTO wh_webhooks (id, display_id, name, module, vendor, triggers, created_by, data)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
      RETURNING *
    `, [id, displayId, d.name.trim(), d.module || '', d.vendor || '', d.triggers || [], d.createdBy || 'Internal User', JSON.stringify(d)]);
    res.json({ ok: true, webhook: whRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Saves the whole Manage Connector payload (all 4 steps) in one call — mirrors the
// wizard's single "Save"/"Preview & Test Webhook" action on finish.
app.put('/api/webhooks/:id', async (req, res) => {
  try {
    const d = req.body || {};
    const row = await q1(`
      UPDATE wh_webhooks SET
        name     = COALESCE($2, name),
        module   = COALESCE($3, module),
        vendor   = COALESCE($4, vendor),
        triggers = COALESCE($5, triggers),
        data     = $6::jsonb,
        updated_at = now()
      WHERE id = $1
      RETURNING *
    `, [req.params.id, d.name || null, d.module || null, d.vendor || null, d.triggers || null, JSON.stringify(d)]);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    res.json({ ok: true, webhook: whRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.put('/api/webhooks/:id/status', async (req, res) => {
  try {
    const { active } = req.body;
    const row = await q1(`
      UPDATE wh_webhooks SET active = $2, updated_at = now() WHERE id = $1 RETURNING *
    `, [req.params.id, !!active]);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    res.json({ ok: true, webhook: whRow(row) });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

app.delete('/api/webhooks/:id', async (req, res) => {
  try {
    await q('DELETE FROM wh_webhooks WHERE id = $1', [req.params.id]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── Limited View Mappings ────────────────────────────────────────────────────
// Write-through cache: GETs are always served from memory (zero DB round-trip).
// Writes go to DB first, then update the cache; on DB failure the cache acts as
// the authoritative store so the feature keeps working during outages.
// On first GET, the cache is populated from DB (or stays empty on failure).
const LV_MIGRATE = `
  CREATE TABLE IF NOT EXISTS limited_view_mappings (
    id          SERIAL PRIMARY KEY,
    username    TEXT NOT NULL,
    section     TEXT NOT NULL CHECK (section IN ('am', 'lm')),
    fields      JSONB NOT NULL DEFAULT '[]',
    active      BOOLEAN NOT NULL DEFAULT true,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(username, section)
  )`;
q(LV_MIGRATE).catch(e => console.error('LV migrate:', e.message));

const lvCache = {
  data: null,       // null = not yet loaded; [] = loaded empty
  failedAt: 0,      // timestamp of last DB failure
  nextMemId: 1,     // auto-increment for fallback inserts
};

function lvRow(m) {
  return { id: m.id, username: m.username, section: m.section, fields: m.fields, active: m.active, createdAt: m.createdAt, updatedAt: m.updatedAt };
}

async function lvEnsureCache() {
  if (lvCache.data !== null) return;
  if (lvCache.failedAt && Date.now() - lvCache.failedAt < CACHE_FAIL_MS) {
    lvCache.data = [];
    return;
  }
  try {
    const rows = await q(`SELECT id, username, section, fields, active,
      created_at AS "createdAt", updated_at AS "updatedAt"
      FROM limited_view_mappings ORDER BY created_at`);
    lvCache.data = rows;
    lvCache.failedAt = 0;
    const maxId = rows.reduce((mx, r) => Math.max(mx, r.id), 0);
    if (maxId >= lvCache.nextMemId) lvCache.nextMemId = maxId + 1;
  } catch (e) {
    lvCache.failedAt = Date.now();
    lvCache.data = [];
  }
}

app.get('/api/limited-view', async (req, res) => {
  await lvEnsureCache();
  res.json({ ok: true, mappings: lvCache.data.map(lvRow) });
});

app.post('/api/limited-view', async (req, res) => {
  const { username, section, fields } = req.body;
  if (!username || !section || !fields) return res.status(400).json({ ok: false, error: 'Missing fields' });
  await lvEnsureCache();
  try {
    const row = await q1(`
      INSERT INTO limited_view_mappings (username, section, fields)
      VALUES ($1, $2, $3::jsonb)
      ON CONFLICT (username, section)
      DO UPDATE SET fields = $3::jsonb, updated_at = now()
      RETURNING id, username, section, fields, active,
        created_at AS "createdAt", updated_at AS "updatedAt"
    `, [username, section, JSON.stringify(fields)]);
    lvCache.failedAt = 0;
    const idx = lvCache.data.findIndex(m => m.username === username && m.section === section);
    if (idx >= 0) lvCache.data[idx] = row; else lvCache.data.push(row);
    if (row.id >= lvCache.nextMemId) lvCache.nextMemId = row.id + 1;
    res.json({ ok: true, mapping: lvRow(row) });
  } catch (e) {
    lvCache.failedAt = Date.now();
    const now = new Date().toISOString();
    const idx = lvCache.data.findIndex(m => m.username === username && m.section === section);
    if (idx >= 0) {
      lvCache.data[idx].fields = fields;
      lvCache.data[idx].updatedAt = now;
      res.json({ ok: true, mapping: lvRow(lvCache.data[idx]) });
    } else {
      const m = { id: lvCache.nextMemId++, username, section, fields, active: true, createdAt: now, updatedAt: now };
      lvCache.data.push(m);
      res.json({ ok: true, mapping: lvRow(m) });
    }
  }
});

app.put('/api/limited-view/:id/toggle', async (req, res) => {
  await lvEnsureCache();
  const cIdx = lvCache.data.findIndex(x => x.id === +req.params.id);
  try {
    const row = await q1(`
      UPDATE limited_view_mappings SET active = NOT active, updated_at = now()
      WHERE id = $1
      RETURNING id, username, section, fields, active,
        created_at AS "createdAt", updated_at AS "updatedAt"
    `, [req.params.id]);
    if (!row) return res.status(404).json({ ok: false, error: 'Not found' });
    lvCache.failedAt = 0;
    if (cIdx >= 0) lvCache.data[cIdx] = row;
    res.json({ ok: true, mapping: lvRow(row) });
  } catch (e) {
    lvCache.failedAt = Date.now();
    if (cIdx >= 0) {
      lvCache.data[cIdx].active = !lvCache.data[cIdx].active;
      lvCache.data[cIdx].updatedAt = new Date().toISOString();
      res.json({ ok: true, mapping: lvRow(lvCache.data[cIdx]) });
    } else {
      res.status(404).json({ ok: false, error: 'Not found' });
    }
  }
});

app.put('/api/limited-view/toggle-user', async (req, res) => {
  const { username, active } = req.body;
  await lvEnsureCache();
  try {
    const rows = await q(`
      UPDATE limited_view_mappings SET active = $2, updated_at = now()
      WHERE username = $1
      RETURNING id, username, section, fields, active,
        created_at AS "createdAt", updated_at AS "updatedAt"
    `, [username, active]);
    lvCache.failedAt = 0;
    rows.forEach(r => { const i = lvCache.data.findIndex(m => m.id === r.id); if (i >= 0) lvCache.data[i] = r; });
    res.json({ ok: true, mappings: rows.map(lvRow) });
  } catch (e) {
    lvCache.failedAt = Date.now();
    const now = new Date().toISOString();
    const updated = lvCache.data.filter(m => m.username === username);
    updated.forEach(m => { m.active = active; m.updatedAt = now; });
    res.json({ ok: true, mappings: updated.map(lvRow) });
  }
});

app.delete('/api/limited-view/:id', async (req, res) => {
  await lvEnsureCache();
  try {
    await q('DELETE FROM limited_view_mappings WHERE id = $1', [req.params.id]);
    lvCache.failedAt = 0;
  } catch (e) {
    lvCache.failedAt = Date.now();
  }
  lvCache.data = lvCache.data.filter(m => m.id !== +req.params.id);
  res.json({ ok: true });
});

app.delete('/api/limited-view/user/:username', async (req, res) => {
  await lvEnsureCache();
  const uname = decodeURIComponent(req.params.username);
  try {
    await q('DELETE FROM limited_view_mappings WHERE username = $1', [uname]);
    lvCache.failedAt = 0;
  } catch (e) {
    lvCache.failedAt = Date.now();
  }
  lvCache.data = lvCache.data.filter(m => m.username !== uname);
  res.json({ ok: true });
});

// ── Fallback → index.html ─────────────────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(FRONTEND, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`\n  Meritto Admin → http://localhost:${PORT}\n`);
});
