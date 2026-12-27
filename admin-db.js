'use strict';
/**
 * Admin database (King only): anonymous visit counter + payments/subscriptions.
 * Visitor IPs stored 24h only, auto-purged daily (King 2026-12-27). Visits counter, payments are order/payment metadata only (reference, email,
 * items, amount, status). Access is gated by ADMIN_PASSWORD (env only).
 * Persistence: Postgres when a DB URL is configured (production), else a
 * local SQLite file (dev), else in-memory (resets on redeploy).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function createAdminDb(opts) {
  const site = String((opts && opts.site) || 'SITE');
  const dbUrl = (opts && opts.dbUrl) || '';
  const sqlitePath = (opts && opts.sqlitePath) ||
    process.env.ADMIN_DB_PATH || path.join(__dirname, 'data', 'admin.db');
  let pool = null, sqlite = null, mode = 'memory';
  let visits = 0;
  const memPayments = new Map();
  const memIps=[]; const DAY=86400000;
  async function purgeIps(){const cut=Date.now()-DAY;for(let i=memIps.length-1;i>=0;i--)if(memIps[i].created_at<cut)memIps.splice(i,1);if(pool||sqlite){try{await q('DELETE FROM admin_ips WHERE created_at<?',[cut])}catch{}}}
  setInterval(()=>{init().then(purgeIps).catch(()=>{})},3600000).unref?.();
  let ready = null;

  const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => '$' + (++i)); };
  async function q(sql, params = []) {
    if (pool) return (await pool.query(toPg(sql), params)).rows;
    if (sqlite) {
      const st = sqlite.prepare(sql);
      return /^\s*SELECT/i.test(sql) ? st.all(...params) : (st.run(...params), []);
    }
    return [];
  }

  async function init() {
    if (ready) return ready;
    ready = (async () => {
      try {
        if (dbUrl) {
          const { Pool } = require('pg');
          pool = new Pool({
            connectionString: dbUrl,
            ssl: /sslmode=require|neon\.tech|railway|render\.com|supabase/.test(dbUrl)
              ? { rejectUnauthorized: false } : undefined,
            max: 3,
          });
          mode = 'postgres';
        } else {
          try {
            const { DatabaseSync } = require('node:sqlite');
            fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
            sqlite = new DatabaseSync(sqlitePath);
            mode = 'sqlite';
          } catch (e) { mode = 'memory'; }
        }
        if (pool || sqlite) {
          const ID = pool ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
          await q('CREATE TABLE IF NOT EXISTS admin_counter(id INTEGER PRIMARY KEY, count BIGINT DEFAULT 0)');
          await q(`CREATE TABLE IF NOT EXISTS admin_payments(
            id ${ID}, reference TEXT UNIQUE NOT NULL, email TEXT DEFAULT '',
            name TEXT DEFAULT '', items TEXT DEFAULT '', total_cents BIGINT DEFAULT 0,
            currency TEXT DEFAULT 'CAD', status TEXT DEFAULT 'pending',
            kind TEXT DEFAULT 'payment', expires_at BIGINT DEFAULT 0,
            created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL)`);
          await q(`CREATE TABLE IF NOT EXISTS admin_ips(id ${ID}, ip TEXT NOT NULL, path TEXT DEFAULT '/', created_at BIGINT NOT NULL)`);
          if (pool) await q('INSERT INTO admin_counter(id,count) VALUES(1,0) ON CONFLICT(id) DO NOTHING');
          else await q('INSERT OR IGNORE INTO admin_counter(id,count) VALUES(1,0)');
          const rows = await q('SELECT count FROM admin_counter WHERE id=1');
          if (rows[0]) visits = Math.max(visits, Number(rows[0].count) || 0);
        }
      } catch (e) {
        // Never break the site because the admin DB is unavailable.
        console.error(site + ' admin-db init failed:', e.message);
        pool = null; sqlite = null; mode = 'memory';
      }
      return mode;
    })();
    return ready;
  }

  function incVisit(ip, pathName) {
    visits++;
    const cleanIp=String(ip||'').split(',')[0].trim().replace(/^::ffff:/,'').slice(0,64);
    init().then(async () => {
      await purgeIps();
      if (cleanIp) { memIps.push({ip:cleanIp,path:String(pathName||'/').slice(0,200),created_at:Date.now()});
        if (pool || sqlite) await q('INSERT INTO admin_ips(ip,path,created_at) VALUES(?,?,?)',[cleanIp,String(pathName||'/').slice(0,200),Date.now()]); }
      if (pool || sqlite) return q('UPDATE admin_counter SET count=? WHERE id=1', [visits]);
    }).catch(() => {});
    return visits;
  }

  const clean = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
  function normalize(p) {
    const items = Array.isArray(p.items) ? p.items.join(', ') : clean(p.items, 1000);
    const kind = clean(p.kind, 40) ||
      (/abonnement|subscription|premium|gold|plus|boost|mensuel|monthly/i.test(items)
        ? 'subscription' : 'payment');
    return {
      reference: clean(p.reference, 120),
      email: clean(p.email, 200).toLowerCase(),
      name: clean(p.name, 200),
      items: clean(items, 1000),
      total_cents: Math.round(Number(p.totalCents != null ? p.totalCents : p.total_cents) || 0),
      currency: clean(p.currency || 'CAD', 10).toUpperCase(),
      status: clean(p.status || 'pending', 40),
      kind,
      expires_at: Number(p.expiresAt != null ? p.expiresAt : p.expires_at) || 0,
    };
  }

  async function recordPayment(p) {
    const r = normalize(p || {});
    if (!r.reference) return null;
    const now = Date.now();
    await init();
    if (pool || sqlite) {
      try {
        const existing = (await q('SELECT id FROM admin_payments WHERE reference=?', [r.reference]))[0];
        if (existing) {
          await q(`UPDATE admin_payments SET email=CASE WHEN ?<>'' THEN ? ELSE email END,
            name=CASE WHEN ?<>'' THEN ? ELSE name END,
            items=CASE WHEN ?<>'' THEN ? ELSE items END,
            total_cents=CASE WHEN ?<>0 THEN ? ELSE total_cents END,
            currency=?, status=?, kind=?, expires_at=CASE WHEN ?<>0 THEN ? ELSE expires_at END,
            updated_at=? WHERE reference=?`,
            [r.email, r.email, r.name, r.name, r.items, r.items,
             r.total_cents, r.total_cents, r.currency, r.status, r.kind,
             r.expires_at, r.expires_at, now, r.reference]);
        } else {
          await q(`INSERT INTO admin_payments(reference,email,name,items,total_cents,currency,status,kind,expires_at,created_at,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
            [r.reference, r.email, r.name, r.items, r.total_cents, r.currency,
             r.status, r.kind, r.expires_at, now, now]);
        }
        return r;
      } catch (e) { console.error(site + ' admin-db record failed:', e.message); }
    }
    const prev = memPayments.get(r.reference) || { created_at: now };
    memPayments.set(r.reference, { ...prev, ...r, updated_at: now });
    return r;
  }

  async function updateStatus(reference, status, extra) {
    return recordPayment({ ...(extra || {}), reference, status });
  }

  async function stats() {
    await init();
    let payments = [];
    if (pool || sqlite) {
      try {
        payments = await q('SELECT reference,email,name,items,total_cents,currency,status,kind,expires_at,created_at,updated_at FROM admin_payments ORDER BY created_at DESC LIMIT 500');
      } catch (e) { payments = []; }
    } else {
      payments = [...memPayments.values()].sort((a, b) => b.created_at - a.created_at).slice(0, 500);
    }
    payments = payments.map((p) => ({
      reference: p.reference, email: p.email, name: p.name, items: p.items,
      total_cents: Number(p.total_cents) || 0, total: (Number(p.total_cents) || 0) / 100,
      currency: p.currency, status: p.status, kind: p.kind,
      expires_at: Number(p.expires_at) || 0,
      created_at: Number(p.created_at) || 0, updated_at: Number(p.updated_at) || 0,
    }));
    await purgeIps();
    let ips=[];
    if (pool || sqlite) { try { ips=await q('SELECT ip,path,created_at FROM admin_ips WHERE created_at>=? ORDER BY created_at DESC LIMIT 1000',[Date.now()-DAY]); } catch { ips=[]; } }
    else ips=memIps.filter(x=>x.created_at>=Date.now()-DAY).slice(-1000).reverse();
    ips=ips.map(x=>({ip:x.ip,path:x.path,created_at:Number(x.created_at)||0}));
    const subscriptions = payments.filter((p) =>
      p.kind === 'subscription' || p.expires_at > 0 ||
      /abonnement|subscription|premium|gold|plus|boost|mensuel|monthly/i.test(p.items));
    const totals = {};
    for (const p of payments) {
      const key = p.currency + ':' + p.status;
      totals[key] = (totals[key] || 0) + p.total_cents;
    }
    const paidCents = payments
      .filter((p) => ['paid', 'released', 'activated'].includes(p.status))
      .reduce((a, p) => a + p.total_cents, 0);
    return {
      ok: true, site, visits, db: mode, persistent: mode === 'postgres',
      ips_count_24h: ips.length, ips_24h: ips, payments_count: payments.length, subscriptions_count: subscriptions.length,
      paid_total_cents: paidCents, totals, payments, subscriptions,
    };
  }

  function checkPassword(given) {
    const pw = process.env.ADMIN_PASSWORD;
    if (!pw) return false;
    const a = crypto.createHash('sha256').update(String(given || '')).digest();
    const b = crypto.createHash('sha256').update(pw).digest();
    return crypto.timingSafeEqual(a, b);
  }

  return { init, incVisit, recordPayment, updateStatus, stats, checkPassword,
    get visits() { return visits; }, get mode() { return mode; } };
}

module.exports = { createAdminDb };
