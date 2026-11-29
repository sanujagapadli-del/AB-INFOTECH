// ══════════════════════════════════════════════════════
// 🚀 AUTO-INSTALL BOOTSTRAP
// Automatically runs npm install if any dependency is missing
// (no SSH terminal needed on first deploy to Hostinger)
// ══════════════════════════════════════════════════════
(function autoInstallDependencies() {
  // Skip on Vercel/serverless — filesystem is read-only and deps are pre-installed during build.
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) return;

  const fs = require('fs');
  const path = require('path');
  const { execSync } = require('child_process');

  const pkgPath = path.join(__dirname, 'package.json');
  const nodeModulesPath = path.join(__dirname, 'node_modules');

  if (!fs.existsSync(pkgPath)) return; // safety guard

  let needsInstall = false;
  let missingPkg = '';

  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const deps = Object.keys(pkg.dependencies || {});

    // Check 1: node_modules folder exists?
    if (!fs.existsSync(nodeModulesPath)) {
      needsInstall = true;
    } else {
      // Check 2: Are all dependencies present in node_modules?
      for (const dep of deps) {
        if (!fs.existsSync(path.join(nodeModulesPath, dep))) {
          needsInstall = true;
          missingPkg = dep;
          break;
        }
      }
    }
  } catch (err) {
    console.error('  ⚠️  package.json read error:', err.message);
    return;
  }

  if (needsInstall) {
    console.log('  📦 Dependencies missing' + (missingPkg ? ` (${missingPkg})` : '') + ' — installing...');
    console.log('  ⏳ This may take 1-2 minutes, please wait...');
    try {
      execSync('npm install --production --no-audit --no-fund', {
        stdio: 'inherit',
        cwd: __dirname
      });
      console.log('  ✅ Dependencies installed successfully!');
    } catch (err) {
      console.error('  ❌ npm install failed:', err.message);
      console.error('  ⚠️  Please run "npm install" manually via SSH/Terminal');
      process.exit(1);
    }
  }
})();

require('dotenv').config();
const express = require('express');
const bcrypt = require('bcryptjs'); // only for comparing legacy bcrypt hashes (auto-migrate)
const jwt = require('jsonwebtoken');
const path = require('path');
const nodemailer = require('nodemailer');
const crypto = require('crypto');

// Passwords are stored as bcrypt hashes. Some rows may still hold a plaintext
// value left over from before hashing was added — a successful plaintext
// match is auto-migrated to a hash on login (see /api/login) so every
// account converges to a hash over time without a forced reset.
function checkPassword(plain, stored) {
  if (!stored || plain == null) return { ok: false };
  if (/^\$2[aby]\$/.test(stored)) {
    try { return { ok: bcrypt.compareSync(plain, stored), legacy: false }; }
    catch(_) { return { ok: false }; }
  }
  if (plain === stored) return { ok: true, legacy: true };
  return { ok: false };
}
function hashPassword(plain) {
  return bcrypt.hashSync(plain, 10);
}

const app = express();
const PORT = process.env.PORT || 3000;
let JWT_SECRET = process.env.SESSION_SECRET;
if (!JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    // Refuse to boot rather than silently sign JWTs (including admin logins)
    // with a secret anyone with repo access could read and forge tokens with.
    console.error('  ❌ SESSION_SECRET is not set. Refusing to start in production — set it in your environment.');
    process.exit(1);
  }
  console.warn('  ⚠️  SESSION_SECRET is not set — using an insecure development-only fallback. Set SESSION_SECRET before deploying.');
  JWT_SECRET = 'dev_only_insecure_secret_do_not_use_in_production';
}

// ── Vercel free plan: only ~4 h of server CPU a month (the site was paused
// on 2026-10-09 for going over). Keep server work small: ──
// 1) Log any request that burns a lot of CPU, so heavy endpoints show up in
//    `vercel logs`. Approximate when requests overlap on one instance.
app.use((req, res, next) => {
  const t0 = process.cpuUsage();
  res.on('finish', () => {
    const d = process.cpuUsage(t0);
    const ms = Math.round((d.user + d.system) / 1000);
    if (ms >= 150) console.log(`[cpu] ${ms}ms ${req.method} ${req.path} ${res.statusCode}`);
  });
  next();
});
// 2) Pages and static files: browsers and any CDN in front (Hostinger) must
//    re-check every time (ETag → a cheap 304 when nothing changed), so a new
//    deployment shows up at once. (The old year-long s-maxage relied on
//    Vercel clearing its CDN on deploy; Hostinger's CDN doesn't.)
const CDN_CACHE = 'no-cache';

// Basic browser hardening (vendor portal is used from outside the company):
// no framing by other sites, no MIME sniffing, no full URLs leaked onward.
app.use((req, res, next) => {
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// 3) Sheet-backed FMS reads (O2D, Service, Purchase) are cached per instance,
//    but kept right across Vercel instances: every successful write under the
//    routes below bumps a version in app_settings ('ver_<key>') BEFORE its
//    response goes out, and a cached copy is used only while the version still
//    matches. (A plain TTL cache made "Mark Done" look lost on other
//    instances.) The TTL only bounds edits made straight in the sheet / forms.
//    Re-reading these sheets on every call was most of the CPU (2026-10-24).
const SHEET_VER_ROUTES = [
  ['/api/o2d-fms', 'o2d'],
];
// MySQL-only writes under those prefixes that nothing in the cached lists
// reads (the O2D list = sheet + o2d_media / o2d_order_flags / o2d_step_doers;
// Purchase = sheet rows + live step doers). A catalogue PDF upload (dozens of
// chunk POSTs) used to force full O2D sheet re-reads everywhere, and every
// stock entry re-read the Purchase sheet (audit 2026-10-31).
const SHEET_VER_SKIP = ['/api/o2d-fms/dealers', '/api/o2d-fms/team-group'];
// 10 min (was 3) — Vercel free plan Active CPU hit 90% on 2026-11-20; every ERP write bumps the sheet version,
// so only a hand edit inside the Google Sheet waits up to 10 min to show.
const SHEET_CACHE_TTL_MS = 10 * 60 * 1000;
const _sheetVerCache = new Map(); // key -> { ver, ts, data }
async function sheetVer(key) {
  const [[r]] = await db.query('SELECT setting_value AS v FROM app_settings WHERE setting_key=?', [`ver_${key}`]);
  return r ? String(r.v) : '';
}
function bumpSheetVer(key) {
  _sheetVerCache.delete(key);
  return db.query(
    'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)',
    [`ver_${key}`, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]);
}
// The finished JSON of a list that is the same for every user (O2D / Service FMS):
// rebuilt only when a write bumps its version (or after ttl as a safety net), so a
// repeat call is one small DB read instead of rebuilding + serialising ~700 KB
// (Vercel CPU over the free limit, 2026-10-29).
const _jsonCache = new Map(); // key -> { ver, ts, body }
async function sendCachedJson(res, key, verKey, build, ttl = SHEET_CACHE_TTL_MS) { // was 60 s — O2D / SFMS list rebuilds were the top CPU (2026-11-20)
  let ver = null;
  try { ver = await sheetVer(verKey); } catch (e) { console.error(`ver_${verKey} read:`, e.message); }
  const c = _jsonCache.get(key);
  if (ver !== null && c && c.ver === ver && Date.now() - c.ts < ttl) return res.type('application/json').send(c.body);
  const body = JSON.stringify(await build());
  if (ver !== null) _jsonCache.set(key, { ver, ts: Date.now(), body });
  res.type('application/json').send(body);
}
// load() runs on a miss. clone=true when callers mutate what they get back.
// verKey: cache a different read of the same sheet (other range / render
// option) under its own key, still invalidated by that sheet's version.
async function cachedBySheetVer(key, load, clone = false, verKey = key) {
  let ver = null;
  try { ver = await sheetVer(verKey); } catch (e) { console.error(`ver_${verKey} read:`, e.message); }
  const c = _sheetVerCache.get(key);
  if (ver !== null && c && c.ver === ver && Date.now() - c.ts < SHEET_CACHE_TTL_MS) return clone ? structuredClone(c.data) : c.data;
  const data = await load();
  if (ver !== null) _sheetVerCache.set(key, { ver, ts: Date.now(), data: clone ? structuredClone(data) : data });
  return data;
}
app.use((req, res, next) => {
  if (req.method === 'GET') return next();
  if (SHEET_VER_SKIP.some(p => req.path === p || req.path.startsWith(p + '/'))) return next();
  const keys = [...new Set(SHEET_VER_ROUTES.filter(([p]) => req.path === p || req.path.startsWith(p + '/')).map(([, k]) => k))];
  if (!keys.length) return next();
  keys.forEach(k => _sheetVerCache.delete(k));
  const json = res.json.bind(res);
  res.json = body => {
    if (res.statusCode >= 400) return json(body);
    Promise.all(keys.map(bumpSheetVer)).catch(e => console.error('sheet ver bump:', e.message)).finally(() => json(body));
    return res;
  };
  next();
});

// "Something on the dashboards changed" version (client 2026-11-02: a step marked
// done reached the next doer only on the 15-min dashboard refresh). Every FMS /
// task write bumps it; an open dashboard asks /api/dash-ver every 2 min (one
// small DB read) and reloads only when it moved, at most once per 5 min.
const DASH_VER_PREFIXES = ['/api/o2d-fms', '/api/tasks', '/api/transfers', '/api/approvals'];
app.use((req, res, next) => {
  if (req.method === 'GET') return next();
  if (SHEET_VER_SKIP.some(p => req.path === p || req.path.startsWith(p + '/'))) return next();
  if (!DASH_VER_PREFIXES.some(p => req.path === p || req.path.startsWith(p + '/'))) return next();
  const json = res.json.bind(res);
  res.json = body => {
    if (res.statusCode >= 400) return json(body);
    bumpSheetVer('dash').catch(e => console.error('dash ver bump:', e.message)).finally(() => json(body));
    return res;
  };
  next();
});

const cookieParser = require('cookie-parser');
app.use(cookieParser());
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ extended: true, limit: '100mb' }));
app.use(express.static(path.join(__dirname, 'public'), { index: false, setHeaders: r => r.setHeader('Cache-Control', CDN_CACHE) })); // '/' and '/app' are served below, with versioned asset links

// ══════════════════════════════════════════════════════
// LIGHTWEIGHT RATE LIMITING — in-memory per-process sliding window, used on
// login and OTP verification (previously unprotected against brute force).
// On a single always-on instance (the traditional/Hostinger deploy target)
// this is a real limiter; on multi-instance serverless it's best-effort
// only, since each instance keeps its own counters — the same inherent
// limitation as any per-instance in-memory state.
// ══════════════════════════════════════════════════════
const _rateLimitHits = new Map(); // key -> [timestamps]
function rateLimit(keyFn, max, windowMs) {
  return (req, res, next) => {
    const key = keyFn(req);
    const now = Date.now();
    const hits = (_rateLimitHits.get(key) || []).filter(t => now - t < windowMs);
    if (hits.length >= max) {
      return res.status(429).json({ error: 'Too many attempts — please wait a bit and try again.' });
    }
    hits.push(now);
    _rateLimitHits.set(key, hits);
    next();
  };
}
setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [key, hits] of _rateLimitHits) {
    const fresh = hits.filter(t => t > cutoff);
    if (fresh.length) _rateLimitHits.set(key, fresh); else _rateLimitHits.delete(key);
  }
}, 5 * 60 * 1000).unref();

// ══════════════════════════════════════════════════════
// DATABASE — MySQL (mysql-db.js) when DB_HOST is set. Without it the app
// still boots and serves its pages (so it can be deployed before the DB
// exists); every query then fails with "Database not configured".
// ══════════════════════════════════════════════════════
const _usingMysql = !!process.env.DB_HOST;
const _noDb = () => Promise.reject(Object.assign(new Error('Database not configured — set DB_HOST / DB_USER / DB_PASSWORD / DB_NAME'), { code: 'NO_DB' }));
const db = _usingMysql ? require('./mysql-db') : {
  init: async () => { console.warn('  ⚠️  DB_HOST is not set — running without a database (pages only).'); },
  query: _noDb, execute: _noDb, getConnection: _noDb, resync: _noDb,
};
const _dbReady = db.init()
  .then(async () => {
    if (!_usingMysql) return;
    console.log('  ✅ MySQL DB ready');
    // Fresh database: create the tables from schema.sql (every statement is
    // CREATE TABLE IF NOT EXISTS, so it never touches existing data).
    try {
      const [[t]] = await db.query("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'users'");
      if (!Number(t.n)) {
        const sql = require('fs').readFileSync(path.join(__dirname, 'schema.sql'), 'utf8')
          .split('\n').filter(l => !/^\s*--/.test(l)).join('\n');
        for (const stmt of sql.split(';').map(x => x.trim()).filter(Boolean)) await db.query(stmt);
        console.log('  🧱 Database tables created from schema.sql');
      }
    } catch (e) { console.error('  ❌ Creating tables from schema.sql failed:', e.message); }
    // First admin: a fresh database has no users. With ADMIN_EMAIL + ADMIN_PASSWORD
    // set, create that admin once (only while no admin exists; never overwrites).
    try {
      const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
      const adminPass = String(process.env.ADMIN_PASSWORD || '');
      if (adminEmail && adminPass) {
        const [[a]] = await db.query("SELECT COUNT(*) AS n FROM users WHERE role='admin'");
        if (!Number(a.n)) {
          await db.query("INSERT INTO users (name, email, password, role, department, is_active) VALUES (?,?,?,?,?,1)",
            [process.env.ADMIN_NAME || 'Admin', adminEmail, hashPassword(adminPass), 'admin', 'Admin']);
          console.log(`  👑 First admin created: ${adminEmail}`);
        }
      }
    } catch (e) { console.warn('  ⚠️ First-admin setup skipped:', e.message); }
    // Migration: set is_active=1 for users where it is null/empty (added after initial deploy)
    try {
      const [rows] = await db.query('SELECT id, is_active FROM users');
      for (const u of rows) {
        if (u.is_active === '' || u.is_active === null || u.is_active === undefined) {
          await db.query('UPDATE users SET is_active=1 WHERE id=?', [u.id]);
        }
      }
    } catch(e) { console.warn('  ⚠️ is_active migration skipped:', e.message); }
    // Migrations: columns added after the first deploy (users: page_access,
    // force_logout_at, track_km; delegation_tasks: photo-proof, reference
    // photo, reference file + voice note). One look at the existing columns, then ALTER only what is missing:
    // this used to run 15 ALTERs on every cold start, and every request
    // waits for _dbReady (performance audit 2026-11-24).
    if (_usingMysql) {
      const STARTUP_COLS = [
        ['users', 'page_access', 'TEXT DEFAULT NULL'],
        ['users', 'force_logout_at', 'DATETIME DEFAULT NULL'],
        ['users', 'track_km', 'TINYINT DEFAULT 0'],
        ['delegation_tasks', 'attachment_required', "VARCHAR(10) DEFAULT 'no'"],
        ['delegation_tasks', 'attachment_link', 'TEXT DEFAULT NULL'],
        ['delegation_tasks', 'photo_link', 'TEXT DEFAULT NULL'],
        ['delegation_tasks', 'ref_file_link', 'TEXT DEFAULT NULL'],
        ['delegation_tasks', 'ref_file_name', 'VARCHAR(255) DEFAULT NULL'],
        ['delegation_tasks', 'audio_link', 'TEXT DEFAULT NULL']
      ];
      let haveCol = null, haveTable = null;
      try {
        const [cols] = await db.query(`SELECT LOWER(table_name) AS t, LOWER(column_name) AS c FROM information_schema.columns
          WHERE table_schema = DATABASE() AND table_name IN ('users', 'delegation_tasks')`);
        haveCol = new Set(cols.map(r => `${r.t}.${r.c}`));
        haveTable = new Set(cols.map(r => r.t));
      } catch (e) { console.warn('  ⚠️ column check skipped, trying every migration:', e.message); }
      for (const [table, col, def] of STARTUP_COLS) {
        // Missing table = nothing to migrate yet (it is created with these columns).
        if (haveCol && (haveCol.has(`${table}.${col}`) || !haveTable.has(table))) continue;
        try { await db.query(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`); }
        catch (e) { if (e.code !== 'ER_DUP_FIELDNAME' && e.code !== 'ER_NO_SUCH_TABLE') console.warn(`  ⚠️ ${table}.${col} migration skipped:`, e.message); }
      }
    }
  })
  .catch(err => {
    console.error('  ❌ MySQL DB init failed:', err.message);
    console.error('  💡 Check DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME in .env.');
  });

// ══════════════════════════════════════════════════════
// EMAIL CONFIGURATION (Gmail SMTP via Nodemailer)
// ══════════════════════════════════════════════════════
const mailTransporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS
  }
});

(async () => {
  try {
    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      await mailTransporter.verify();
      console.log('  ✅ Gmail SMTP Ready');
    } else {
      console.log('  ⚠️  SMTP credentials missing — emails disabled');
    }
  } catch (err) {
    console.error('  ❌ SMTP verification failed:', err.message);
  }
})();

// Reusable email sender — never throws (failures are logged only)
async function sendMail(to, subject, html) {
  if (!to || !process.env.SMTP_USER) return;
  try {
    await mailTransporter.sendMail({
      from: `"${process.env.SMTP_FROM_NAME || 'Task Manager'}" <${process.env.SMTP_USER}>`,
      to, subject, html
    });
    console.log(`  📧 Email sent to ${to} — ${subject}`);
  } catch (err) {
    console.error(`  ❌ Email failed (${to}):`, err.message);
  }
}

// Helper: get user's notification email + name
async function getNotifyTarget(userId) {
  try {
    const [rows] = await db.query(
      'SELECT name, notification_email FROM users WHERE id=? LIMIT 1',
      [userId]
    );
    if (!rows[0] || !rows[0].notification_email) return null;
    return { name: rows[0].name, email: rows[0].notification_email };
  } catch { return null; }
}

// Email template for delegation task
function delegationEmailHtml({ assigneeName, assignerName, desc, dueDate, priority, approval, remarks }) {
  const appUrl = process.env.APP_URL || '#';
  return `
  <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#f6f9fc;padding:20px;">
    <div style="background:#fff;border-radius:8px;padding:30px;box-shadow:0 2px 8px rgba(0,0,0,0.05);">
      <h2 style="color:#1976d2;margin-top:0;">📋 New Task Assigned to You</h2>
      <p>Hi <b>${assigneeName || 'there'}</b>,</p>
      <p><b>${assignerName || 'Someone'}</b> has assigned you a new delegation task:</p>
      <table style="width:100%;border-collapse:collapse;margin:20px 0;">
        <tr><td style="padding:8px;background:#f0f4f8;width:140px;"><b>Task</b></td><td style="padding:8px;">${desc}</td></tr>
        <tr><td style="padding:8px;background:#f0f4f8;"><b>Due Date</b></td><td style="padding:8px;">${dueDate}</td></tr>
        <tr><td style="padding:8px;background:#f0f4f8;"><b>Priority</b></td><td style="padding:8px;text-transform:capitalize;">${priority}</td></tr>
        <tr><td style="padding:8px;background:#f0f4f8;"><b>Approval Required</b></td><td style="padding:8px;text-transform:capitalize;">${approval}</td></tr>
        ${remarks ? `<tr><td style="padding:8px;background:#f0f4f8;"><b>Remarks</b></td><td style="padding:8px;">${remarks}</td></tr>` : ''}
      </table>
      <a href="${appUrl}" style="display:inline-block;background:#1976d2;color:#fff;text-decoration:none;padding:12px 24px;border-radius:6px;font-weight:600;">Open Task Manager</a>
      <p style="color:#777;font-size:12px;margin-top:30px;">This is an automated email from AB INFOTECH Task Manager.</p>
    </div>
  </div>`;
}

// ══════════════════════════════════════════════════════
// v16: DELEGATION REMINDER EMAILS (daily at 12:00 PM)
// Multiple employees may share the same email address — so tasks are grouped
// per user into a single combined email. Reminder window:
// due_date <= today+2 AND status='pending'. Reminders stop when a task is
// completed or deleted. A task is reminded at most once per day
// (tracked via last_reminder_date column).
// ══════════════════════════════════════════════════════

// Build the combined reminder email HTML for a single notification_email
// `byUser` = { "User Name": [task, task, ...], ... }
function reminderEmailHtml(byUser, todayStr) {
  const appUrl = process.env.APP_URL || '#';
  const userNames = Object.keys(byUser);
  const totalTasks = userNames.reduce((s, n) => s + byUser[n].length, 0);

  // Per-user blocks — user name at top, tasks table below
  const sections = userNames.map(name => {
    const tasks = byUser[name];
    const rows = tasks.map(t => {
      const isOverdue = t.due_date < todayStr;
      const dueLabel = isOverdue
        ? `<span style="color:#dc2626;font-weight:700">${t.due_date} ⏰ Overdue</span>`
        : (t.due_date === todayStr
            ? `<span style="color:#d97706;font-weight:700">${t.due_date} (Today)</span>`
            : `<b>${t.due_date}</b>`);
      return `<tr>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:13px">${t.description||'—'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:13px;white-space:nowrap">${dueLabel}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:12px;text-transform:capitalize;color:#64748b">${t.priority||'low'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #eef2f7;font-size:12px;color:#64748b">${t.assignerName||'—'}</td>
      </tr>`;
    }).join('');
    return `
    <div style="background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:16px;margin-bottom:14px">
      <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap">
        <span style="background:#1976d2;color:#fff;width:34px;height:34px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-weight:700;font-size:14px">${(name||'?').charAt(0).toUpperCase()}</span>
        <div>
          <div style="font-weight:700;font-size:15px;color:#1e293b">${name||'Unknown'}</div>
          <div style="font-size:12px;color:#64748b">${tasks.length} pending task${tasks.length>1?'s':''}</div>
        </div>
      </div>
      <table style="width:100%;border-collapse:collapse;background:#fafbfc;border-radius:8px;overflow:hidden">
        <thead>
          <tr style="background:#f1f5f9">
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Task</th>
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Due Date</th>
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Priority</th>
            <th style="padding:8px 10px;text-align:left;font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.4px">Assigned By</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  }).join('');

  return `
  <div style="font-family:Arial,sans-serif;max-width:680px;margin:0 auto;background:#f6f9fc;padding:20px;">
    <div style="background:#fff;border-radius:10px;padding:24px;box-shadow:0 2px 8px rgba(0,0,0,0.05)">
      <h2 style="color:#dc2626;margin:0 0 4px 0">⏰ Pending Task Reminder</h2>
      <p style="margin:0 0 18px 0;color:#475569;font-size:14px">
        Today is <b>${todayStr}</b> — the tasks below are due within 2 days. Please complete them on time.
        ${userNames.length > 1 ? `<br><span style="font-size:12px;color:#64748b">This email covers <b>${userNames.length} user${userNames.length>1?'s':''}</b> (same email account): ${userNames.join(', ')}</span>` : ''}
      </p>
      ${sections}
      <a href="${appUrl}" style="display:inline-block;background:#1976d2;color:#fff;text-decoration:none;padding:11px 22px;border-radius:6px;font-weight:600;margin-top:6px">Open Task Manager</a>
      <p style="color:#94a3b8;font-size:11px;margin-top:18px;border-top:1px solid #eef2f7;padding-top:12px">
        Total <b>${totalTasks}</b> pending task${totalTasks>1?'s':''}. Reminders are sent daily at 12:00 PM until tasks are completed.
        To stop reminders, complete or delete the task.
      </p>
    </div>
  </div>`;
}

// Run the daily delegation reminder pass.
// Filter: status='pending' AND due_date <= (today + 2 days) AND last_reminder_date != today
async function runDelegationReminders() {
  try {
    const today = new Date();
    const todayStr = today.toISOString().split('T')[0];
    const cutoff = new Date(today.getTime() + 2 * 24 * 60 * 60 * 1000)
      .toISOString().split('T')[0];

    const [allUsr] = await db.query('SELECT id,name,notification_email FROM users');
    const uMapR = {};
    allUsr.forEach(u => { uMapR[u.id] = u; });

    const [rawTasks] = await db.query(`
      SELECT t.id, t.description, t.assigned_to, t.assigned_by, t.priority,
             COALESCE(t.approval,'no') AS approval, t.remarks,
             DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date
      FROM delegation_tasks t
      WHERE t.status = 'pending'
        AND t.due_date <= ?
        AND (t.last_reminder_date IS NULL OR t.last_reminder_date < ?)
      ORDER BY t.due_date ASC
    `, [cutoff, todayStr]);
    const tasks = rawTasks.map(t => ({
      ...t,
      assigneeName: uMapR[t.assigned_to]?.name || '',
      assigneeEmail: uMapR[t.assigned_to]?.notification_email || '',
      assignerName: uMapR[t.assigned_by]?.name || ''
    }));

    if (!tasks.length) {
      console.log(`  🔔 Reminder pass @ ${todayStr}: 0 pending tasks in window`);
      return { sent: 0, skipped: 0 };
    }

    // Group by notification_email — one email per inbox
    const groups = {};
    for (const t of tasks) {
      const email = (t.assigneeEmail || '').trim().toLowerCase();
      if (!email) continue; // skip users without notification_email
      if (!groups[email]) groups[email] = { byUser: {}, taskIds: [] };
      if (!groups[email].byUser[t.assigneeName]) groups[email].byUser[t.assigneeName] = [];
      groups[email].byUser[t.assigneeName].push(t);
      groups[email].taskIds.push(t.id);
    }

    let sent = 0, failed = 0;
    for (const email of Object.keys(groups)) {
      const { byUser, taskIds } = groups[email];
      const totalForEmail = taskIds.length;
      const userNames = Object.keys(byUser);
      const subject = userNames.length === 1
        ? `⏰ ${totalForEmail} pending task${totalForEmail>1?'s':''} for ${userNames[0]}`
        : `⏰ ${totalForEmail} pending task${totalForEmail>1?'s':''} (${userNames.length} users)`;
      try {
        await sendMail(email, subject, reminderEmailHtml(byUser, todayStr));
        // Mark all included tasks as reminded today (prevents same-day duplicates if pass re-runs)
        if (taskIds.length) {
          await db.query(
            `UPDATE delegation_tasks SET last_reminder_date=? WHERE id IN (${taskIds.map(()=>'?').join(',')})`,
            [todayStr, ...taskIds]
          );
        }
        sent++;
      } catch (e) {
        console.error('  ❌ Reminder failed for', email, e.message);
        failed++;
      }
    }
    console.log(`  🔔 Reminder pass @ ${todayStr}: ${sent} email(s) sent, ${failed} failed, ${tasks.length} tasks covered, ${Object.keys(groups).length} unique inbox(es)`);
    return { sent, failed };
  } catch (err) {
    console.error('  ❌ runDelegationReminders error:', err.message);
    return { error: err.message };
  }
}

// Scheduler — checks every minute, fires once at the first 12:00 onwards each day.
// Server restart-safe: if started after 12 PM and not yet run today,
// fires immediately (so a Hostinger restart does not miss the daily send).
let _lastReminderRunDate = ''; // YYYY-MM-DD of last successful run
function reminderScheduler() {
  setInterval(async () => {
    try {
      const now = new Date();
      const todayStr = now.toISOString().split('T')[0];
      const hour = now.getHours();
      // Fire any time at/after 12:00 PM — at most once per day
      if (hour >= 12 && _lastReminderRunDate !== todayStr) {
        _lastReminderRunDate = todayStr;
        console.log(`  🔔 Triggering daily delegation reminders (${now.toLocaleString()})`);
        await runDelegationReminders();
      }
    } catch(e) { console.error('  ❌ Scheduler tick error:', e.message); }
  }, 60 * 1000); // tick every 60 seconds
  console.log('  ✅ Delegation reminder scheduler started (fires daily at 12:00 PM)');
}

// Manual trigger endpoint for testing / catch-up (admin only)
app.post('/api/admin/run-reminders', requireAuth, requireAdmin, async (req, res) => {
  const r = await runDelegationReminders();
  res.json(r);
});

// Kick off scheduler after SMTP verify (deferred 5s so verify can finish first)
setTimeout(() => {
  if (process.env.SMTP_USER && process.env.SMTP_PASS) {
    reminderScheduler();
  } else {
    console.log('  ⚠️  Reminder scheduler skipped — SMTP credentials missing');
  }
}, 5000);

// ══════════════════════════════════════════════════════
// MIDDLEWARE
// ══════════════════════════════════════════════════════
// Login stays until the user logs out (client, 2026-10-17: staff were being
// signed out every 7 days). A year-long token, renewed quietly once a day
// while the app is used, so an active login never runs out.
// Outside vendors get a shorter (still self-renewing) login than staff.
const LOGIN_TTL_DAYS = 365, VENDOR_LOGIN_TTL_DAYS = 30;
function issueLoginCookie(res, user) {
  const days = user.role === 'vendor' ? VENDOR_LOGIN_TTL_DAYS : LOGIN_TTL_DAYS;
  const token = jwt.sign({ userId: user.id, role: user.role, name: user.name }, JWT_SECRET, { expiresIn: `${days}d` });
  res.cookie('token', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: days * 86400000 });
  return token;
}
async function requireAuth(req, res, next) {
  const token = req.cookies?.token || req.headers['authorization']?.replace('Bearer ','');
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.session = { userId: decoded.userId, role: decoded.role, name: decoded.name };
    // One lookup per request: role / name / active come from the users row (a
    // login lasts long, so a role change or deactivation applies at once), and
    // an admin "sign out" / password reset (force_logout_at) rejects older
    // tokens. The time comparison runs inside MySQL — force_logout_at is
    // written with NOW() in the DB's IST clock, while Vercel runs in UTC; a JS
    // comparison read it 5.5 h late and threw every fresh login straight out
    // (vendor portal, 2026-10-17).
    let u = null;
    try {
      [[u]] = await db.query('SELECT role, name, is_active, page_access, (force_logout_at IS NOT NULL AND force_logout_at > FROM_UNIXTIME(?)) AS kicked FROM users WHERE id=?',
        [Number(decoded.iat) || 0, decoded.userId]);
    } catch (e) {
      try { [[u]] = await db.query('SELECT role, name, is_active FROM users WHERE id=?', [decoded.userId]); } catch (e2) { /* fail open — old schema */ }
    }
    if (u === undefined) return res.status(401).json({ error: 'Account not found — please sign in again.' });
    if (u) {
      if (Number(u.kicked) === 1) return res.status(401).json({ error: 'You were signed out remotely. Please sign in again.' });
      if (u.is_active != null && Number(u.is_active) === 0) return res.status(401).json({ error: 'Account inactive — please contact admin.' });
      if (u.role) req.session.role = u.role;
      if (u.name) req.session.name = u.name;
      // Page grants ride along on this same row, so hasPageGrant / hasPageDeny
      // don't re-read users on every check (audit 2026-10-31).
      if (Object.prototype.hasOwnProperty.call(u, 'page_access')) req.session.pageAccessRaw = u.page_access;
      // PC Follow-up given in Users → Access (client 2026-11-07: "tick karne ka option do"): that page's own data
      // reads (GET, marked ?pcview=1) run as the PC role so they show everyone's tasks. Nothing else changes.
      if (req.method === 'GET' && req.query && req.query.pcview === '1' && !['admin', 'pc'].includes(req.session.role)
        && parsePageAccess(u.page_access, req.session.role).includes('pc-followup')) req.session.role = 'pc';
    }
    // Vendor accounts (Purchase FMS vendor page) are outside the company —
    // they may only reach their own vendor APIs, never staff data.
    if (req.session.role === 'vendor' && !VENDOR_ALLOWED_PATH.test(req.path)) {
      return res.status(403).json({ error: 'Not available for vendor accounts' });
    }
    if (req.cookies?.token === token && decoded.iat && Date.now() - decoded.iat * 1000 > 86400000) {
      try { issueLoginCookie(res, { id: decoded.userId, role: req.session.role, name: req.session.name }); } catch (e) { /* keep the current cookie */ }
    }
    next();
  } catch(e) { res.status(401).json({ error: 'Invalid token' }); }
}
const VENDOR_ALLOWED_PATH = /^\/api\/(me|vendor\/[\w-]+)$/;
function requireAdmin(req, res, next) {
  if (req.session.role === 'admin') return next();
  res.status(403).json({ error: 'Admin only' });
}
function requireAdminOrHod(req, res, next) {
  if (req.session.role === 'admin' || req.session.role === 'hod' || req.session.role === 'pc') return next();
  res.status(403).json({ error: 'Admin or HOD only' });
}
function requireAdminOrPC(req, res, next) {
  if (req.session.role === 'admin' || req.session.role === 'pc') return next();
  res.status(403).json({ error: 'Admin or PC only' });
}

// Per-user page access — only these pages are ever restrictable; everything
// else (dashboard, all tasks, approvals, profile) stays open to everyone.
// 'all-delegations' isn't a page — sees every employee's delegation tasks (view + comment only).
// 'delegate' = may delegate to others; 'dealers-edit' = O2D dealer details add / edit without Admin.
const RESTRICTABLE_PAGES = ['users', 'o2d-fms', 'o2d-new-order', 'all-delegations', 'delegate', 'dealers-edit'];
// page_access of the signed-in user: read by requireAuth already, else one query.
async function sessionPageAccessRaw(req) {
  if (req.session && Object.prototype.hasOwnProperty.call(req.session, 'pageAccessRaw')) return req.session.pageAccessRaw;
  const [rows] = await db.query('SELECT page_access FROM users WHERE id=?', [req.session.userId]);
  return rows[0] ? rows[0].page_access : null;
}
async function hasPageGrant(req, key) {
  if (req.session.role === 'admin') return true;
  return parsePageAccess(await sessionPageAccessRaw(req), req.session.role).includes(key);
}
// "Deny" keys (Users → Access): on by default for anyone with the parent page,
// unticking stores 'deny:<key>'. Lets existing users keep forms
// without a data migration. Admins are never denied.
const DENY_KEYS = ['form-o2d-order'].map(k => 'deny:' + k);
async function hasPageDeny(req, key) {
  if (req.session.role === 'admin') return false;
  return parsePageAccess(await sessionPageAccessRaw(req), req.session.role).includes('deny:' + key);
}
const FORM_DENIED = { error: "You don't have access to this form" };
const DEFAULT_USER_PAGES = [];
function parsePageAccess(raw, role) {
  if (role === 'admin') return RESTRICTABLE_PAGES.slice();
  if (!raw) return DEFAULT_USER_PAGES.slice();
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter(p => RESTRICTABLE_PAGES.includes(p) || DENY_KEYS.includes(p)) : DEFAULT_USER_PAGES.slice();
  } catch(e) { return DEFAULT_USER_PAGES.slice(); }
}
function getTable(type) {
  return type === 'delegation' ? 'delegation_tasks' : 'checklist_tasks';
}

// Unexpected-error responder — logs the real error server-side (so it's
// still debuggable) but never forwards internal exception text (SQL
// fragments, column names, driver-specific messages) to the client, unlike
// a raw `sendServerError(res, err)`.
const DB_DOWN_CODES = new Set(['ER_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_BAD_DB_ERROR', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'PROTOCOL_CONNECTION_LOST']);
function sendServerError(res, err) {
  const rq = res.req || {};
  if (err && err.code === 'NO_DB') return res.status(503).json({ error: 'Database is not set up yet — please ask the admin to set up the database.' });
  if (err && err.code === 'NOT_CONFIGURED') return res.status(503).json({ error: err.message });
  if (err && err.status === 413) return res.status(413).json({ error: err.message });
  // Database unreachable / wrong credentials: say so instead of a generic error (details stay in the log).
  if (err && DB_DOWN_CODES.has(err.code)) {
    console.error(`[503] ${rq.method || ''} ${rq.originalUrl || rq.url || ''} database unreachable:`, err.code, err.message);
    return res.status(503).json({ error: 'Cannot connect to the database — please check the database settings (DB_HOST / DB_USER / DB_PASSWORD).' });
  }
  console.error(`[500] ${rq.method || ''} ${rq.originalUrl || rq.url || ''} user=${rq.session ? rq.session.userId : '-'}`, err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
}

// Runs fn(conn) in one MySQL transaction — all of its writes land, or none.
async function withTx(fn) {
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* connection already gone */ }
    throw e;
  } finally { conn.release(); }
}

// Enforce that only an assigned "doer" for this step (or an admin) can act
// on it. A step with no doers configured at all stays open to anyone with
// route access — treated as "not yet restricted", the same way the UI's own
// isMyStep flag treats an empty doer list — so this only closes the gap for
// steps that actually have doers assigned, without breaking sheets nobody's
// configured yet. `table` is always one of the two fixed literals below,
// never user input.
async function assertIsStepDoer(res, table, stepN, userId, role) {
  if (role === 'admin') return true;
  try {
    const [rows] = await db.query(`SELECT 1 FROM ${table} WHERE step_n=? AND user_id=?`, [stepN, userId]);
    if (rows.length) return true;
    const [any] = await db.query(`SELECT 1 FROM ${table} WHERE step_n=? LIMIT 1`, [stepN]);
    if (!any.length) return true;
    res.status(403).json({ error: 'You are not assigned to this step' });
    return false;
  } catch (e) {
    // Table not created yet (nobody's ever saved a doer assignment for this
    // FMS) — same as "not yet restricted", not a real error.
    if (e.code === 'ER_NO_SUCH_TABLE') return true;
    throw e;
  }
}

// ── Sequential id generation (service-fms groupNo, O2D orderNo, Purchase
// indentNo) ──────────────────────────────────────────────────────────────
// These ids are computed as "max existing + 1" from a live Sheet read, with
// no locking — two near-simultaneous submissions can compute the same
// candidate number, and since downstream code groups sheet rows purely by
// that id string, two unrelated complaints/orders/indents would be silently
// merged into one record. This claims the candidate atomically via a small
// DB-backed table with a composite primary key: INSERT IGNORE either wins
// outright (row inserted, affectedRows=1) or loses to a concurrent claim of
// the same number (primary-key collision, affectedRows=0), in which case we
// just try the next number.
async function ensureIdSequenceClaimsTable() {
  await db.query(`CREATE TABLE IF NOT EXISTS id_sequence_claims (
    seq_name VARCHAR(50) NOT NULL,
    seq_value INT NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (seq_name, seq_value)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
}
async function claimNextSeqValue(seqName, startCandidate, maxAttempts = 50) {
  let candidate = startCandidate;
  for (let i = 0; i < maxAttempts; i++) {
    let result;
    try {
      [result] = await db.query('INSERT IGNORE INTO id_sequence_claims (seq_name, seq_value) VALUES (?, ?)', [seqName, candidate]);
    } catch (e) {
      if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
      await ensureIdSequenceClaimsTable();
      [result] = await db.query('INSERT IGNORE INTO id_sequence_claims (seq_name, seq_value) VALUES (?, ?)', [seqName, candidate]);
    }
    if (result.affectedRows) return candidate;
    candidate++;
  }
  throw new Error(`Could not claim a sequential id for ${seqName} after ${maxAttempts} attempts`);
}

// ══════════════════════════════════════════════════════
// GOOGLE SHEETS HELPERS
// ══════════════════════════════════════════════════════
let _sheetsReadClient = null;
let _sheetsWriteClient = null;

// All app sheets (O2D, SFMS, Debtors, generic FMS) are shared with this one
// service account (celestile-fms) — falls back to the older env vars/local
// credentials.json only if that's not set, so local dev without it still works.
function loadGoogleCreds() {
  let creds;
  if (process.env.GOOGLE_CREDENTIALS_CELESTILE_B64) {
    creds = JSON.parse(Buffer.from(process.env.GOOGLE_CREDENTIALS_CELESTILE_B64.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8'));
  } else if (process.env.GOOGLE_CREDENTIALS_B64) {
    creds = JSON.parse(Buffer.from(process.env.GOOGLE_CREDENTIALS_B64.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64').toString('utf8'));
  } else if (process.env.GOOGLE_CREDENTIALS) {
    creds = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  } else {
    try { creds = require('./credentials.json'); }
    catch (e) { throw Object.assign(new Error('Google credentials are not set — add GOOGLE_CREDENTIALS_B64 to the hosting environment variables'), { code: 'NOT_CONFIGURED' }); }
  }
  if (creds && creds.private_key) {
    creds.private_key = creds.private_key.replace(/\\\\n/g, '\n').replace(/\\n/g, '\n');
  }
  return creds;
}

// Google Sheets / Drive calls had no time limit: a slow Google answer held the
// request until Vercel cut it at 60 s (a bare 504). 45 s gives a clear error
// first; every upload here is under Vercel's 4.5 MB body limit, so it fits.
const GOOGLE_API_TIMEOUT_MS = 45000;
let _googleOptsSet = false;
function googleLib() {
  const { google } = require('googleapis');
  if (!_googleOptsSet) { google.options({ timeout: GOOGLE_API_TIMEOUT_MS }); _googleOptsSet = true; }
  return google;
}

async function getGoogleSheetsClient(scopes) {
  const google = googleLib();
  const creds = loadGoogleCreds();
  const isWrite = scopes.some(s => !s.includes('readonly'));
  if (isWrite) {
    if (_sheetsWriteClient) return _sheetsWriteClient;
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    _sheetsWriteClient = google.sheets({ version: 'v4', auth: await auth.getClient() });
    return _sheetsWriteClient;
  } else {
    if (_sheetsReadClient) return _sheetsReadClient;
    const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'] });
    _sheetsReadClient = google.sheets({ version: 'v4', auth: await auth.getClient() });
    return _sheetsReadClient;
  }
}

// ══════════════════════════════════════════════════════
// O2D ON MYSQL (2026-11-29). Without O2D_SHEET_ID the O2D "sheet" lives in
// MySQL: table o2d_sheet, one row per sheet row, its cells as a JSON array
// (column A = index 0). It answers the same Google Sheets calls the O2D code
// makes — values.get / update / batchUpdate / batchClear and spreadsheets.get
// / batchUpdate — with RAW semantics, so every O2D rule (columns, steps, bill,
// delivery) stays exactly as it was. With O2D_SHEET_ID set, Google Sheets is
// used as before. Writes run in a transaction with the touched rows locked.
// ══════════════════════════════════════════════════════
const O2D_MYSQL_SHEET = 'mysql:o2d';
const SHEET_MAX_ROW = 2147483647;
function parseA1(range) {
  const m = /^(?:'?([^'!]*)'?!)?([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/.exec(String(range || '').trim());
  if (!m) throw new Error('Bad sheet range: ' + range);
  const c1 = colToIdx(m[2]), r1 = m[3] ? Number(m[3]) : 1;
  const c2 = m[4] ? colToIdx(m[4]) : c1;
  const r2 = m[4] ? (m[5] ? Number(m[5]) : Infinity) : r1;
  return { c1, r1, c2, r2 };
}
let _o2dSheetTableOk = false;
async function ensureO2dSheetTable() {
  if (_o2dSheetTableOk) return;
  await db.query(`CREATE TABLE IF NOT EXISTS o2d_sheet (
    row_num INT PRIMARY KEY,
    cells MEDIUMTEXT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  _o2dSheetTableOk = true;
}
const sheetCell = v => (v === undefined || v === null ? '' : v);
async function o2dSheetGet(p) {
  await ensureO2dSheetTable();
  const { c1, r1, c2, r2 } = parseA1(p.range);
  const [rows] = await db.query('SELECT row_num, cells FROM o2d_sheet WHERE row_num >= ? AND row_num <= ? ORDER BY row_num',
    [r1, Number.isFinite(r2) ? r2 : SHEET_MAX_ROW]);
  const byRow = new Map(rows.map(r => [Number(r.row_num), JSON.parse(r.cells)]));
  const last = rows.length ? Number(rows[rows.length - 1].row_num) : r1 - 1;
  const out = [];
  for (let rn = r1; rn <= Math.min(last, r2); rn++) {
    const cells = byRow.get(rn) || [];
    const row = [];
    for (let c = c1; c <= c2 && c < cells.length; c++) row.push(sheetCell(cells[c]));
    while (row.length && row[row.length - 1] === '') row.pop(); // like Google: no trailing blanks
    out.push(row);
  }
  while (out.length && !out[out.length - 1].length) out.pop(); // …and no trailing blank rows
  return { data: { range: p.range, values: out.length ? out : undefined } };
}
// ops: [{ range, values }] writes, [{ range, clear: true }] clears
async function o2dSheetWrite(ops) {
  if (!ops.length) return { data: {} };
  await ensureO2dSheetTable();
  const parsed = ops.map(o => ({ ...o, a: parseA1(o.range) }));
  let lo = Infinity, hi = -Infinity;
  parsed.forEach(o => {
    lo = Math.min(lo, o.a.r1);
    hi = Math.max(hi, o.clear ? o.a.r2 : o.a.r1 + Math.max(0, (o.values || []).length - 1));
  });
  const conn = await db.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT row_num, cells FROM o2d_sheet WHERE row_num BETWEEN ? AND ? FOR UPDATE',
      [lo, Number.isFinite(hi) ? hi : SHEET_MAX_ROW]);
    const map = new Map(rows.map(r => [Number(r.row_num), JSON.parse(r.cells)]));
    const dirty = new Set();
    for (const o of parsed) {
      if (o.clear) {
        for (const rn of [...map.keys()]) {
          if (rn < o.a.r1 || rn > o.a.r2) continue;
          const cells = map.get(rn);
          for (let c = o.a.c1; c <= o.a.c2 && c < cells.length; c++) cells[c] = '';
          dirty.add(rn);
        }
      } else {
        (o.values || []).forEach((vals, i) => {
          const rn = o.a.r1 + i;
          const cells = map.get(rn) || [];
          (vals || []).forEach((val, j) => { cells[o.a.c1 + j] = sheetCell(val); });
          map.set(rn, cells);
          dirty.add(rn);
        });
      }
    }
    const up = [...dirty].map(rn => [rn, JSON.stringify(Array.from(map.get(rn), sheetCell))]);
    if (up.length) await conn.query('INSERT INTO o2d_sheet (row_num, cells) VALUES ? ON DUPLICATE KEY UPDATE cells = VALUES(cells)', [up]);
    await conn.commit();
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* connection already broken */ }
    throw e;
  } finally { conn.release(); }
  return { data: {} };
}
const bodyOf = p => (p && (p.requestBody || p.resource)) || {};
const o2dMysqlSheets = {
  spreadsheets: {
    values: {
      get: p => o2dSheetGet(p),
      update: p => o2dSheetWrite([{ range: p.range, values: bodyOf(p).values || [] }]),
      batchUpdate: p => o2dSheetWrite((bodyOf(p).data || []).map(d => ({ range: d.range, values: d.values || [] }))),
      batchClear: p => o2dSheetWrite((bodyOf(p).ranges || []).map(r => ({ range: r, clear: true })))
    },
    // the grid never runs out of rows, so "add rows" requests have nothing to do
    get: async () => ({ data: { sheets: [{ properties: { sheetId: 0, title: O2D_TAB, index: 0, gridProperties: { rowCount: 1000000, columnCount: 200 } } }] } }),
    batchUpdate: async () => ({ data: {} })
  }
};
// Same surface as the Google client; calls for the MySQL O2D sheet go to MySQL,
// every other spreadsheet to Google (whose client is only built when needed).
async function getSheetsClient(scopes) {
  let real = null;
  const google = async () => real || (real = await getGoogleSheetsClient(scopes));
  const mine = p => !!p && p.spreadsheetId === O2D_MYSQL_SHEET;
  const values = name => async (p, ...rest) => mine(p) ? o2dMysqlSheets.spreadsheets.values[name](p) : (await google()).spreadsheets.values[name](p, ...rest);
  const sheet = name => async (p, ...rest) => mine(p) ? o2dMysqlSheets.spreadsheets[name](p) : (await google()).spreadsheets[name](p, ...rest);
  return { spreadsheets: { values: { get: values('get'), update: values('update'), batchUpdate: values('batchUpdate'), batchClear: values('batchClear'), batchGet: values('batchGet') }, get: sheet('get'), batchUpdate: sheet('batchUpdate') } };
}

// Pre-warm Google auth on startup (reduces cold start time) — long-running
// server only; on Vercel every cold start would pay for it even when the
// request never touches Sheets.
const _hasGoogleCreds = !!(process.env.GOOGLE_CREDENTIALS_CELESTILE_B64 || process.env.GOOGLE_CREDENTIALS_B64 || process.env.GOOGLE_CREDENTIALS
  || require('fs').existsSync(path.join(__dirname, 'credentials.json')));
if (!process.env.VERCEL && _hasGoogleCreds) (async () => {
  try {
    await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    console.log('  ✅ Google Auth pre-warmed');
  } catch(e) { console.log('  ⚠️ Google Auth pre-warm failed:', e.message); }
})();


// ══════════════════════════════════════════════════════
// GOOGLE DRIVE — photo uploads (Service FMS bill/product photos)
// Service accounts have no storage quota of their own, so uploads only work
// inside a Shared Drive the account has been added to as a member.
// ══════════════════════════════════════════════════════
const SFMS_PHOTOS_DRIVE_ID = (process.env.DRIVE_FOLDER_ID || '').trim(); // Shared Drive / folder for uploads
// Google sheets / files of this company — all from env (blank = feature off).
function needCfg(value, name) {
  if (!value) throw Object.assign(new Error(`${name} is not set — add ${name} to the hosting environment variables`), { code: 'NOT_CONFIGURED' });
  return value;
}
let _driveClient = null;
async function getDriveClient() {
  if (_driveClient) return _driveClient;
  const google = googleLib();
  const creds = loadGoogleCreds();
  const auth = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/drive'] });
  _driveClient = google.drive({ version: 'v3', auth: await auth.getClient() });
  return _driveClient;
}

// Uploads any buffer to the Shared Drive. By default the file is left
// private to the service account — NOT shared "anyone with the link" — and
// this returns our own authenticated proxy path for it (see GET
// /api/drive-file/:fileId below), so only logged-in app users can view it.
// This is the right default since uploads include sensitive KYC documents
// (Aadhaar/PAN/GST). Pass `{ public: true }` for the specific cases that
// genuinely need an unauthenticated link — e.g. an invoice photo sent
// straight to a dealer over WhatsApp, who has no app login at all.
// ── Uploads without Google Drive (2026-11-29): when DRIVE_FOLDER_ID or the
// Google key is missing, files (invoices, photos, dispatch videos, KYC) are
// kept in MySQL (app_files). Private files: /api/drive-file/db-<token> (login
// + the same name-based checks as Drive files). Public ones (sent to dealers
// on WhatsApp): /f/<token> — 24 random hex chars, no login.
const DB_FILE_MAX_BYTES = 15 * 1024 * 1024;
let _appFilesOk = false;
async function ensureAppFilesTable() {
  if (_appFilesOk) return;
  await db.query(`CREATE TABLE IF NOT EXISTS app_files (
    id INT AUTO_INCREMENT PRIMARY KEY,
    token CHAR(24) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    mime VARCHAR(120) NOT NULL,
    size INT NOT NULL,
    is_public TINYINT NOT NULL DEFAULT 0,
    data LONGBLOB NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  _appFilesOk = true;
}
const driveConfigured = () => !!(SFMS_PHOTOS_DRIVE_ID && (process.env.GOOGLE_CREDENTIALS_CELESTILE_B64 || process.env.GOOGLE_CREDENTIALS_B64
  || process.env.GOOGLE_CREDENTIALS || require('fs').existsSync(path.join(__dirname, 'credentials.json'))));
// This site's own address, for links that leave the app (WhatsApp to a dealer).
let _siteOrigin = '';
app.use((req, res, next) => {
  if (!_siteOrigin && req.headers.host) {
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    _siteOrigin = `${proto}://${req.headers.host}`;
  }
  next();
});
const siteBase = () => (process.env.APP_URL && !/localhost/.test(process.env.APP_URL) ? process.env.APP_URL : _siteOrigin || process.env.APP_URL || '').replace(/\/$/, '');
async function saveFileToDb(buffer, filename, mimeType, isPublic) {
  if (buffer.length > DB_FILE_MAX_BYTES) throw Object.assign(new Error(`File is too large (max ${DB_FILE_MAX_BYTES / 1048576} MB)`), { status: 413 });
  await ensureAppFilesTable();
  const token = require('crypto').randomBytes(12).toString('hex');
  try {
    await db.query('INSERT INTO app_files (token, name, mime, size, is_public, data) VALUES (?,?,?,?,?,?)',
      [token, String(filename || 'file').slice(0, 255), String(mimeType || 'application/octet-stream').slice(0, 120), buffer.length, isPublic ? 1 : 0, buffer]);
  } catch (e) {
    // the host's MySQL max_allowed_packet can be below our own limit
    if (e.code === 'ER_NET_PACKET_TOO_LARGE') throw Object.assign(new Error('File is too large for the database — please upload a smaller file'), { status: 413 });
    throw e;
  }
  return isPublic ? `${siteBase()}/f/${token}` : `${siteBase()}/api/drive-file/db-${token}`;
}
async function sendDbFile(res, row, download) {
  res.setHeader('Content-Type', row.mime || 'application/octet-stream');
  res.setHeader('Content-Length', row.size);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (download) res.setHeader('Content-Disposition', `attachment; filename="${String(row.name || 'download').replace(/"/g, '')}"`);
  res.end(row.data);
}
// Public file (dealer links). Unknown / private token → 404, never a hint.
app.get('/f/:token', async (req, res) => {
  try {
    if (!/^[a-f0-9]{24}$/.test(req.params.token)) return res.status(404).send('Not found');
    await ensureAppFilesTable();
    const [[row]] = await db.query('SELECT name, mime, size, data FROM app_files WHERE token=? AND is_public=1', [req.params.token]);
    if (!row) return res.status(404).send('Not found');
    await sendDbFile(res, row, req.query.download);
  } catch (err) { res.status(500).send('Could not load file'); }
});

async function uploadBufferToDrive(buffer, filename, mimeType, { public: isPublic = false } = {}) {
  if (!driveConfigured()) return saveFileToDb(buffer, filename, mimeType, isPublic);
  const { Readable } = require('stream');
  const drive = await getDriveClient();
  const created = await drive.files.create({
    requestBody: { name: filename, parents: [needCfg(SFMS_PHOTOS_DRIVE_ID, 'DRIVE_FOLDER_ID')] },
    media: { mimeType, body: Readable.from(buffer) },
    supportsAllDrives: true,
    fields: 'id'
  });
  const fileId = created.data.id;
  if (isPublic) {
    await drive.permissions.create({
      fileId, supportsAllDrives: true, requestBody: { role: 'reader', type: 'anyone' }
    });
    return `https://drive.google.com/uc?export=view&id=${fileId}`;
  }
  // Absolute when APP_URL is configured (e.g. so a link pasted into the
  // underlying Sheet, or sent in a notification, still resolves outside
  // the app) — falls back to a same-origin relative path otherwise.
  return `${process.env.APP_URL || ''}/api/drive-file/${fileId}`;
}

// Streams a previously-uploaded file back to an authenticated app user.
// This is the only way to view an uploaded file now that uploadBufferToDrive
// no longer makes files public — the service account itself always retains
// access (it created/owns the file), so it can fetch and re-stream it here.
app.get('/api/drive-file/:fileId', requireAuth, async (req, res) => {
  try {
    const dbTok = (/^db-([a-f0-9]{24})$/.exec(req.params.fileId) || [])[1];
    if (dbTok) {
      await ensureAppFilesTable();
      const [[row]] = await db.query('SELECT name, mime, size, data FROM app_files WHERE token=?', [dbTok]);
      if (!row) return res.status(404).json({ error: 'File not found' });
      if (/^emp-\d+-/.test(row.name) && !(await canSeeEmployees(req))) return res.status(403).json({ error: 'No access to this file' });
      if (/-kyc-(aadhar|pan|gst|shop)-\d+\.jpg$/.test(row.name) && !(await canAccessDealers(req))) return res.status(403).json({ error: 'No access to this file' });
      return sendDbFile(res, row, req.query.download);
    }
    const drive = await getDriveClient();
    const meta = await drive.files.get({ fileId: req.params.fileId, fields: 'name,mimeType', supportsAllDrives: true });
    // Sensitive uploads are recognised by the name they were saved under:
    // employee papers ("emp-<id>-…") need the Employees page, dealer KYC
    // ("<dealer>-kyc-<type>-…") needs Dealer access. Everything else
    // (task proofs, bills, product photos) stays open to logged-in staff.
    const fname = String(meta.data.name || '');
    if (/^emp-\d+-/.test(fname) && !(await canSeeEmployees(req))) return res.status(403).json({ error: 'No access to this file' });
    if (/-kyc-(aadhar|pan|gst|shop)-\d+\.jpg$/.test(fname) && !(await canAccessDealers(req))) return res.status(403).json({ error: 'No access to this file' });
    if (/^mech-aadhaar-/.test(fname) && !(await hasPageGrant(req, 'mechanics'))) return res.status(403).json({ error: 'No access to this file' });
    const resp = await drive.files.get(
      { fileId: req.params.fileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'stream' }
    );
    res.setHeader('Content-Type', meta.data.mimeType || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    // ?download=1 forces a Save-As instead of the browser's inline
    // preview — replaces the old direct `drive.google.com/uc?export=
    // download` link, which relied on the file being publicly shared.
    if (req.query.download) {
      res.setHeader('Content-Disposition', `attachment; filename="${(meta.data.name || 'download').replace(/"/g, '')}"`);
    }
    resp.data.pipe(res);
  } catch (err) {
    if (err.code === 404) return res.status(404).json({ error: 'File not found' });
    res.status(500).json({ error: 'Could not load file' });
  }
});

// Uploads a data-URI (e.g. "data:image/jpeg;base64,...") — same format
// already used by older complaints' Drive-based photo links.
async function uploadPhotoToDrive(dataUri, filename, opts) {
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUri);
  if (!match) throw new Error('Invalid image data');
  const [, mimeType, base64Data] = match;
  return uploadBufferToDrive(Buffer.from(base64Data, 'base64'), filename, mimeType, opts);
}


// Generic upload — any "photo" extra field (O2D's invoice photo, etc.) can
// upload straight away and just carry the resulting link like any other
// text field, instead of needing its own bespoke endpoint per feature.
// Public: this is the endpoint behind O2D's invoice-photo field, whose link
// gets sent straight to a dealer over WhatsApp (see the Make Bill step) —
// someone with no app login at all, so it needs an unauthenticated link.
// Files that run code when a browser opens them (HTML / SVG / JS / XML) are
// refused: these links are public, and /api/drive-file serves them from the
// app's own origin (audit 2026-10-31). Photos, PDFs and office files still pass.
const ACTIVE_CONTENT_MIME = /^(text\/(html|javascript|xml|ecmascript)|image\/svg\+xml|application\/(xhtml\+xml|xml|javascript|x-javascript|ecmascript))$/i;
app.post('/api/upload-photo', requireAuth, async (req, res) => {
  try {
    const { image, filename } = req.body;
    if (!image) return res.status(400).json({ error: 'image is required' });
    const mime = (/^data:([^;,]+);base64,/.exec(String(image)) || [])[1];
    if (!mime) return res.status(400).json({ error: 'Could not read the file — please select it again' });
    if (ACTIVE_CONTENT_MIME.test(mime) || /\.(html?|svg|js|xml|xhtml)$/i.test(String(filename || ''))) return res.status(400).json({ error: 'This file type is not allowed — please upload a photo or PDF' });
    const link = await uploadPhotoToDrive(image, filename || `upload-${Date.now()}.jpg`, { public: true });
    res.json({ success: true, url: link });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please add the service account to the photos Shared Drive.' });
    sendServerError(res, err);
  }
});

// ══════════════════════════════════════════════════════
// MASTER DATA WORKBOOK — a manually-maintained .xlsx (Product Master, Dealer
// Master, etc.), uploaded to Drive rather than a native Google Sheet, so the
// Sheets API can't read it directly — downloaded as bytes and parsed with
// the xlsx library instead. Cached since it only changes when someone
// re-uploads it.
// ══════════════════════════════════════════════════════





function colToIdx(col) {
  if (!col) return -1;
  col = col.toUpperCase().trim();
  let idx = 0;
  for (let i = 0; i < col.length; i++) idx = idx * 26 + (col.charCodeAt(i) - 64);
  return idx - 1;
}

function idxToCol(idx) {
  let s = '', n = idx + 1;
  while (n > 0) { const r = (n-1) % 26; s = String.fromCharCode(65+r) + s; n = Math.floor((n-1)/26); }
  return s;
}

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed SHARED FMS STATS ENGINE module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════
// Previously /api/mis/all and /api/mis/fms each read Google Sheets independently
// — different filtering, different aggregation, silent error swallowing — causing
// "numbers sometimes differ" and "HOD sees a different total" bugs.
//
// Now both use the same function:
//   • Each sheet is read once per request + 60s cache
//     => numbers are STABLE on refresh (deterministic).
//   • Step-level pending/done is counted in one place => per-FMS overview and
//     per-user attribution never disagree.
//   • On read failure the sheet name goes into `errors[]` (not silently 0)
//     => totals don't shift unexpectedly; UI can show a warning.
//   • HOD department filter is applied identically in both places.


// ══════════════════════════════════════════════════════
// AUTH
// ══════════════════════════════════════════════════════
// Failed logins are counted in MySQL, not only in memory — on Vercel every
// request can land on a fresh instance, so the in-memory limiter alone can be
// bypassed by spreading guesses. 10 wrong passwords per login ID or 30 per IP
// in 15 minutes locks that key until the window passes.
const LOGIN_FAIL_WINDOW_MIN = 15, LOGIN_FAIL_MAX_ID = 10, LOGIN_FAIL_MAX_IP = 30;
let _loginFailsReady = null;
function loginFailsTable() {
  if (!_loginFailsReady) _loginFailsReady = db.query(`CREATE TABLE IF NOT EXISTS login_failures (
      id INT AUTO_INCREMENT PRIMARY KEY, fail_key VARCHAR(255) NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, INDEX idx_key_time (fail_key, created_at))`)
    .catch(e => { _loginFailsReady = null; throw e; });
  return _loginFailsReady;
}
// Without 'trust proxy', req.ip on Vercel is the proxy's address (shared by
// everyone); Vercel puts the real caller in x-real-ip and overwrites any
// value the client sends.
const loginClientIp = req => String((process.env.VERCEL && req.headers['x-real-ip']) || req.ip || '').slice(0, 60);
async function loginLocked(email, ip) {
  try {
    await loginFailsTable();
    const [[r]] = await db.query(`SELECT SUM(fail_key=?) AS byId, SUM(fail_key=?) AS byIp FROM login_failures
      WHERE fail_key IN (?, ?) AND created_at > DATE_SUB(NOW(), INTERVAL ${LOGIN_FAIL_WINDOW_MIN} MINUTE)`,
      [`id:${email}`, `ip:${ip}`, `id:${email}`, `ip:${ip}`]);
    return Number(r.byId) >= LOGIN_FAIL_MAX_ID || Number(r.byIp) >= LOGIN_FAIL_MAX_IP;
  } catch (e) { console.error('login lock check failed:', e.message); return false; }
}
async function loginFailed(email, ip) {
  try {
    await loginFailsTable();
    await db.query('INSERT INTO login_failures (fail_key) VALUES (?), (?)', [`id:${email}`, `ip:${ip}`]);
    if (Math.random() < 0.05) await db.query('DELETE FROM login_failures WHERE created_at < DATE_SUB(NOW(), INTERVAL 1 DAY)');
  } catch (e) { console.error('login failure log failed:', e.message); }
}

app.post('/api/login',
  rateLimit(req => `login:${req.ip}`, 20, 5 * 60 * 1000),
  rateLimit(req => `login:${(req.body?.email || '').toLowerCase()}`, 10, 5 * 60 * 1000),
  async (req, res) => {
  try {
    const { email, password, name } = req.body;
    const failKeyId = String(email || '').trim().toLowerCase().slice(0, 200);
    if (await loginLocked(failKeyId, loginClientIp(req))) {
      return res.status(429).json({ error: `Too many wrong passwords — please wait ${LOGIN_FAIL_WINDOW_MIN} minutes and try again.` });
    }

    let [rows] = await db.query('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [email]);

    // No user found in memory — resync from Sheet and retry
    if (!rows.length) {
      try { await db.resync(); } catch(_) {}
      const [rows2] = await db.query('SELECT * FROM users WHERE LOWER(email) = LOWER(?)', [email]);
      rows = rows2;
    }

    // Multiple accounts can share one email address (see reminder-email grouping).
    // Narrow to the accounts whose password actually matches before deciding.
    let matches = rows.filter(r => checkPassword(password, r.password).ok);

    if (!matches.length) {
      await loginFailed(failKeyId, loginClientIp(req));
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    if (matches.length > 1) {
      if (name && name.trim()) {
        const byName = matches.filter(r => r.name && r.name.trim().toLowerCase() === name.trim().toLowerCase());
        if (byName.length === 1) {
          matches = byName;
        } else {
          return res.json({ needsName: true, error: 'Could not find that name on this account. Please check the spelling and try again.' });
        }
      } else {
        return res.json({ needsName: true, error: 'This email is shared by multiple accounts. Please enter your full name to continue.' });
      }
    }

    const user = matches[0];
    const check = checkPassword(password, user.password);

    // Legacy plaintext row → migrate to a bcrypt hash now that we know the real password.
    if (check.legacy) {
      try { await db.query('UPDATE users SET password=? WHERE id=?', [hashPassword(password), user.id]); } catch(e) { console.error('Password re-hash failed:', e.message); }
    }

    const token = issueLoginCookie(res, user);
    res.json({ id: user.id, name: user.name, email: user.email, role: user.role, token });
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ success: true });
});

// "Log out on all devices" — e.g. after a lost phone. Every login cookie
// issued before now stops working (same check as an admin sign-out).
app.post('/api/me/signout-all', requireAuth, async (req, res) => {
  try {
    await db.query('UPDATE users SET force_logout_at=NOW() WHERE id=?', [req.session.userId]);
    res.clearCookie('token');
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/sync-db', requireAuth, async (req, res) => {
  if (req.session.role !== 'admin' && req.session.role !== 'pc') {
    return res.status(403).json({ error: 'Admin only' });
  }
  try {
    await db.resync();
    res.json({ success: true, message: 'Database resynced from Google Sheets' });
  } catch (err) {
    sendServerError(res, err);
  }
});

app.get('/api/user-photo/:id', requireAuth, async (req, res) => {
  try {
    const [[u]] = await db.query('SELECT profile_image FROM users WHERE id=?', [Number(req.params.id) || 0]);
    const m = /^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,(.+)$/.exec((u && u.profile_image) || '');
    if (!m) return res.status(404).end();
    res.set('Content-Type', m[1]);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, max-age=604800'); // the URL carries ?v=, so a new photo is a new URL
    res.send(Buffer.from(m[2], 'base64'));
  } catch (err) { sendServerError(res, err); }
});

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id,name,email,notification_email,role,phone,profile_image,department,week_off FROM users WHERE id=?', [req.session.userId]);
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    // extra_off fetch separately — safe if column not yet added
    try {
      const [ex] = await db.query('SELECT extra_off FROM users WHERE id=?', [req.session.userId]);
      rows[0].extra_off = ex[0]?.extra_off || '';
    } catch(e) { rows[0].extra_off = ''; }
    // page_access fetch separately — safe if column not yet added
    let rawAccess = null;
    try {
      const [pa] = await db.query('SELECT page_access FROM users WHERE id=?', [req.session.userId]);
      rawAccess = pa[0]?.page_access;
    } catch(e) { console.error('page_access read (me) failed:', e.message); }
    rows[0].page_access = parsePageAccess(rawAccess, rows[0].role);
    res.json(rows[0]);
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// DASHBOARD
// ══════════════════════════════════════════════════════
app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    const isAdmin = role === 'admin' || role === 'pc';
    const isHod = role === 'hod';
    const isPC = role === 'pc';
    const filterEmployee = req.query.employee;
    const hodDept = req.query.hodDept || '';
    // PC date range filter — default to today if not provided
    const dateFrom = req.query.dateFrom || '';
    const dateTo   = req.query.dateTo   || '';

    let userFilter, params;

    if (isAdmin && filterEmployee && filterEmployee !== 'all') {
      userFilter = 'AND t.assigned_to = ?'; params = [filterEmployee];
    } else if (isAdmin) {
      userFilter = ''; params = [];
    } else if (isHod) {
      // Fetch HOD's department + department-scoped user ids from DB — do not rely on query param
      let resolvedDept = hodDept;
      if (!resolvedDept) {
        const [meRow] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
        resolvedDept = meRow[0]?.department || '';
      }
      let deptUserIds = [uid];
      if (resolvedDept) {
        const [deptUsers] = await db.query('SELECT id FROM users WHERE department=? AND role NOT IN (?,?)', [resolvedDept, 'admin','hod']);
        deptUserIds = deptUsers.map(u => u.id);
        if (!deptUserIds.includes(uid)) deptUserIds.push(uid); // also include the HOD themselves
      }
      if (filterEmployee && filterEmployee !== 'all') {
        // Only honor an explicit employee filter if that employee is actually in this
        // HOD's own department — otherwise fall back to the full dept view, so an HOD
        // can't view another department's data just by passing a different id.
        const fid = parseInt(filterEmployee, 10);
        if (deptUserIds.includes(fid)) {
          userFilter = 'AND t.assigned_to = ?'; params = [fid];
        } else {
          userFilter = `AND t.assigned_to IN (${deptUserIds.map(()=>'?').join(',')})`; params = deptUserIds;
        }
      } else {
        userFilter = `AND t.assigned_to IN (${deptUserIds.map(()=>'?').join(',')})`; params = deptUserIds;
      }
    } else {
      userFilter = 'AND t.assigned_to = ?'; params = [uid];
    }

    // PC: date range filter applied to both types
    // Regular users: delegation = no date filter (revised-to-future tasks show); checklist = today & past only
    // NOTE: dateFrom/dateTo are user-supplied query params — always bound as ? placeholders below, never string-interpolated into SQL.
    const pcDateClause = isPC && dateFrom && dateTo ? `AND t.due_date BETWEEN ? AND ?` : '';
    const delDateClause = pcDateClause; // delegation: no date cap for non-PC
    const chkDateClause = pcDateClause || `AND t.due_date <= CURDATE()`; // checklist: always cap at today
    const dateClauseParams = pcDateClause ? [dateFrom, dateTo] : []; // shared: delDateClause/chkDateClause are either both pcDateClause (same params) or chkDateClause falls back to CURDATE() (no params)

    const taskType = req.query.taskType || 'both';
    let pending = 0, revised = 0, completed = 0;
    // Per-type counts too, so the Dashboard can ask once with taskType=both instead of
    // once per type (it needs delegation's revised count on its own — performance audit 2026-11-24).
    const byType = {};

    if (taskType === 'delegation' || taskType === 'both') {
      const [d] = await db.query(`SELECT SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN status='revised' THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed FROM delegation_tasks t WHERE 1=1 ${userFilter} ${delDateClause}`, [...params, ...dateClauseParams]);
      pending += parseInt(d[0].pending)||0; revised += parseInt(d[0].revised)||0; completed += parseInt(d[0].completed)||0;
      byType.delegation = { pending: parseInt(d[0].pending)||0, revised: parseInt(d[0].revised)||0, completed: parseInt(d[0].completed)||0 };
    }
    if (taskType === 'checklist' || taskType === 'both') {
      const [d] = await db.query(`SELECT SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending,SUM(CASE WHEN status='revised' THEN 1 ELSE 0 END) AS revised,SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed FROM checklist_tasks t WHERE 1=1 ${userFilter} ${chkDateClause}`, [...params, ...dateClauseParams]);
      pending += parseInt(d[0].pending)||0; revised += parseInt(d[0].revised)||0; completed += parseInt(d[0].completed)||0;
      byType.checklist = { pending: parseInt(d[0].pending)||0, revised: parseInt(d[0].revised)||0, completed: parseInt(d[0].completed)||0 };
    }

    // Load user names + departments once
    const [allUsers] = await db.query('SELECT id, name, department FROM users');
    const userMap = {};
    allUsers.forEach(u => { userMap[u.id] = { name: u.name||'', dept: u.department||'' }; });

    let delegationPending = [], checklistPending = [];
    // "All Delegations" grant (Priyanka, client 2026-10-07): the Dashboard's
    // Delegation list shows every employee's pending delegation tasks — the
    // ones Sir assigns included. Counts and checklist stay her own.
    const allDeleg = !isAdmin && !isHod && await hasPageGrant(req, 'all-delegations');
    if (taskType === 'delegation' || taskType === 'both') {
      const [rows] = await db.query(`SELECT t.id,COALESCE(t.title,'') AS title,t.description,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,COALESCE(t.approval,'no') AS approval,COALESCE(t.waiting_approval,0) AS waiting_approval,t.remarks,t.link,COALESCE(t.revision_status,'') AS revision_status,COALESCE(t.attachment_required,'no') AS attachment_required,t.attachment_link,t.photo_link,t.ref_file_link,t.ref_file_name,t.audio_link,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,DATE_FORMAT(t.start_date,'%Y-%m-%d') AS start_date,t.created_at FROM delegation_tasks t WHERE t.status IN ('pending','revised') ${delDateClause} ${allDeleg ? '' : userFilter} ORDER BY t.due_date ASC LIMIT 500`, [...dateClauseParams, ...(allDeleg ? [] : params)]);
      delegationPending = rows.map(t => ({ ...t, type: 'delegation', frequency: '', assignedToName: userMap[t.assigned_to]?.name||'', assignedToDept: userMap[t.assigned_to]?.dept||'', assignedByName: userMap[t.assigned_by]?.name||'' }));
    }
    if (taskType === 'checklist' || taskType === 'both') {
      const [rows] = await db.query(`SELECT t.id,COALESCE(t.title,'') AS title,t.description,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,COALESCE(t.frequency,'') AS frequency,t.remarks,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,DATE_FORMAT(t.start_date,'%Y-%m-%d') AS start_date,t.created_at FROM checklist_tasks t WHERE t.status IN ('pending','revised') ${chkDateClause} ${userFilter} ORDER BY t.due_date ASC LIMIT 500`, [...dateClauseParams, ...params]);
      checklistPending = rows.map(t => ({ ...t, type: 'checklist', approval: 'no', waiting_approval: 0, attachment_required: 'no', assignedToName: userMap[t.assigned_to]?.name||'', assignedToDept: userMap[t.assigned_to]?.dept||'', assignedByName: userMap[t.assigned_by]?.name||'' }));
    }
    res.json({ pending, revised, completed, todayPending: [...delegationPending, ...checklistPending], ...(taskType === 'both' ? { byType } : {}) });
  } catch (err) { sendServerError(res, err); }
});

// Delegation reminders (client 2026-10-19): Priyanka sees all of Sir's
// delegations and follows up with the doer — she logs each reminder here, so
// everyone sees how many times and when the doer was reminded.
let _taskRemReady = null;
function taskRemTable() {
  if (!_taskRemReady) _taskRemReady = db.query(`CREATE TABLE IF NOT EXISTS task_reminders (
      id INT AUTO_INCREMENT PRIMARY KEY, task_id INT NOT NULL, reminded_by INT, note VARCHAR(255),
      reminded_at DATETIME DEFAULT CURRENT_TIMESTAMP, INDEX idx_task (task_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`)
    .catch(e => { _taskRemReady = null; throw e; });
  return _taskRemReady;
}
app.post('/api/tasks/delegation/:id/remind', requireAuth, async (req, res) => {
  try {
    const [[t]] = await db.query('SELECT id, assigned_by, assigned_to, status FROM delegation_tasks WHERE id=?', [Number(req.params.id)]);
    if (!t) return res.status(404).json({ error: 'Task not found' });
    const ok = ['admin', 'hod', 'pc'].includes(req.session.role) || Number(t.assigned_by) === Number(req.session.userId) || await hasPageGrant(req, 'all-delegations');
    if (!ok) return res.status(403).json({ error: 'No access' });
    await taskRemTable();
    await db.query('INSERT INTO task_reminders (task_id, reminded_by, note) VALUES (?,?,?)', [t.id, req.session.userId, String((req.body || {}).note || '').trim().slice(0, 255) || null]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});
app.get('/api/task-reminders', requireAuth, async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(Number).filter(n => n > 0).slice(0, 600);
    if (!ids.length) return res.json({});
    await taskRemTable();
    const [rows] = await db.query(`SELECT r.task_id, DATE_FORMAT(r.reminded_at,'%Y-%m-%d %H:%i') AS at, r.note, u.name FROM task_reminders r
      LEFT JOIN users u ON u.id=r.reminded_by WHERE r.task_id IN (?) ORDER BY r.id`, [ids]);
    const out = {};
    rows.forEach(r => { (out[r.task_id] = out[r.task_id] || []).push({ at: r.at, by: r.name || '', note: r.note || '' }); });
    res.json(out);
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// TASKS
// ══════════════════════════════════════════════════════
function taskListCols(isDeleg, freqCol) {
  return `t.id,COALESCE(t.title,'') AS title,t.description,t.status,t.assigned_to,t.assigned_by,COALESCE(t.priority,'low') AS priority,${freqCol},${isDeleg?"COALESCE(t.approval,'no') AS approval,COALESCE(t.waiting_approval,0) AS waiting_approval,t.remarks,COALESCE(t.attachment_required,'no') AS attachment_required,t.attachment_link,t.photo_link,t.ref_file_link,t.ref_file_name,t.audio_link,":"'no' AS approval,0 AS waiting_approval,t.remarks,'no' AS attachment_required,NULL AS attachment_link,NULL AS photo_link,NULL AS ref_file_link,NULL AS ref_file_name,NULL AS audio_link,"}DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,DATE_FORMAT(t.start_date,'%Y-%m-%d') AS start_date,DATE_FORMAT(t.created_at,'%Y-%m-%d') AS assigned_on,t.created_at,DATE_FORMAT(t.completed_at,'%Y-%m-%d %H:%i:%s') AS completed_at,DATE_FORMAT(t.transferred_at,'%Y-%m-%d %H:%i:%s') AS transferred_at,t.transferred_from`;
}
function withTaskNames(t, type, uMap) {
  return { ...t, type, assignedToName: uMap[t.assigned_to]?.name||'', assignedToDept: uMap[t.assigned_to]?.dept||'', assignedByName: uMap[t.assigned_by]?.name||'', transferredFromName: t.transferred_from ? uMap[t.transferred_from]?.name||'' : '' };
}
// All Tasks with paging (2026-11-13). The plain list sent every checklist task
// up to 2028 (~38k rows, cut to the OLDEST 5000 — so anything after early
// December never showed, and Transfer / Bulk Delete found "no tasks" on later
// dates). Here the role scope from /api/tasks stays exactly as it is, and the
// page's own filters (status, search, employee, due-date range, frequency) run
// in SQL, so only one page of rows goes out.
//   view=groups → per-employee counts only (admin/HOD grouped view)
//   otherwise   → { tasks, total, page, size } ordered by due date
const TASK_PAGE_MAX = 2000;
async function sendPagedTasks(req, res, { table, isDeleg, type, where, params, uMap, freqCol }) {
  const q = req.query;
  let w = where;
  const p = [...params];
  const status = String(q.status || 'all');
  if (['pending', 'completed', 'revised'].includes(status)) { w += ' AND t.status=?'; p.push(status); }
  else if (status === 'open') w += " AND t.status IN ('pending','revised')";
  const user = parseInt(q.user, 10);
  if (Number.isFinite(user)) { w += ' AND t.assigned_to=?'; p.push(user); }
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  if (ymd.test(q.date || '')) { w += ' AND t.due_date=?'; p.push(q.date); }
  if (ymd.test(q.from || '')) { w += ' AND t.due_date>=?'; p.push(q.from); }
  if (ymd.test(q.to || '')) { w += ' AND t.due_date<=?'; p.push(q.to); }
  if (!isDeleg && q.freq && q.freq !== 'all') { w += " AND COALESCE(t.frequency,'')=?"; p.push(String(q.freq)); }
  const s = String(q.q || '').trim().slice(0, 100);
  if (s) {
    // Same fields the page searched before (+ title); doer name / department via the user list.
    const like = '%' + s.replace(/[\\%_]/g, m => '\\' + m) + '%';
    const low = s.toLowerCase();
    const ids = Object.keys(uMap).filter(id => uMap[id].name.toLowerCase().includes(low) || uMap[id].dept.toLowerCase().includes(low)).map(Number);
    const cols = ['t.description', "COALESCE(t.title,'')", 't.remarks', 't.status', "COALESCE(t.priority,'low')", "DATE_FORMAT(t.due_date,'%Y-%m-%d')"];
    if (!isDeleg) cols.push("COALESCE(t.frequency,'')");
    w += ` AND (${cols.map(c => `${c} LIKE ?`).join(' OR ')}${ids.length ? ' OR t.assigned_to IN (?)' : ''})`;
    p.push(...cols.map(() => like));
    if (ids.length) p.push(ids);
  }
  if (q.view === 'groups') {
    const [g] = await db.query(`SELECT t.assigned_to AS userId, COUNT(*) AS n FROM ${table} t ${w} GROUP BY t.assigned_to`, p);
    const groups = g.map(r => ({ userId: r.userId, name: uMap[r.userId]?.name || '', dept: uMap[r.userId]?.dept || '', count: Number(r.n) }));
    return res.json({ groups, total: groups.reduce((a, x) => a + x.count, 0) });
  }
  const size = Math.min(TASK_PAGE_MAX, Math.max(1, parseInt(q.size, 10) || 50));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const [[{ n }]] = await db.query(`SELECT COUNT(*) AS n FROM ${table} t ${w}`, p);
  const [rows] = await db.query(`SELECT ${taskListCols(isDeleg, freqCol)} FROM ${table} t ${w} ORDER BY t.due_date ASC, t.id ASC LIMIT ? OFFSET ?`, [...p, size, (page - 1) * size]);
  const out = { tasks: rows.map(t => withTaskNames(t, type, uMap)), total: Number(n), page, size };
  if (q.people === '1') {
    // Employee dropdown (PC): everyone with a task in this list, whatever the filters.
    const [pp] = await db.query(`SELECT DISTINCT t.assigned_to AS id FROM ${table} t ${where}`, params);
    out.people = pp.map(r => ({ id: r.id, name: uMap[r.id]?.name || '' })).filter(x => x.name);
  }
  res.json(out);
}

app.get('/api/tasks', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    const isAdmin = role === 'admin';
    const isHod = role === 'hod';
    const { type, mine } = req.query;
    const isMine = (mine === '1' || mine === 'true');
    const table = getTable(type || 'delegation');
    const isDeleg = (type || 'delegation') === 'delegation';
    let where = 'WHERE 1=1';
    const params = [];

    if (isMine) {
      // "Delegate by Me" mode — only tasks assigned BY the current user.
      // Role-based scoping is skipped — any role can view tasks they assigned.
      where += ' AND t.assigned_by = ?';
      params.push(uid);
    } else if (isAdmin || role === 'pc') {
      // Admin/PC — sees everything
    } else if (isDeleg && await hasPageGrant(req, 'all-delegations')) {
      // "All Delegations" grant (Users → Access) — every employee's delegation
      // tasks, flat list; Done/Revise stay limited to the doer server-side.
    } else if (isHod) {
      // HOD — tasks for users in their department
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      if (!deptUsers.length) {
        return res.json({ grouped: [] });
      }
      const ids = deptUsers.map(u=>u.id);
      where += ` AND t.assigned_to IN (${ids.map(()=>'?').join(',')})`;
      params.push(...ids);
    } else {
      // Regular user — only own tasks
      where += ' AND t.assigned_to = ?';
      params.push(uid);
    }

    // All Tasks — show upcoming/future delegation tasks so they're visible and transferable in advance.
    // Checklist: hide future tasks by default, BUT if includeFuture=1 query param is set (used by Transfer modal)
    // also show future checklist tasks so they can be transferred.
    const includeFuture = req.query.includeFuture === '1' || req.query.includeFuture === 'true';
    if (!isDeleg && !includeFuture) {
      where += ' AND t.due_date <= CURDATE()';
    }

    const [allUsers] = await db.query('SELECT id,name,department FROM users');
    const uMap = {};
    allUsers.forEach(u => { uMap[u.id] = { name: u.name||'', dept: u.department||'' }; });

    const freqCol = isDeleg ? "'' AS frequency" : "COALESCE(t.frequency,'') AS frequency";
    await ensureTaskTransferCols();
    if (req.query.paged === '1') return sendPagedTasks(req, res, { table, isDeleg, type: type || 'delegation', where, params, uMap, freqCol });
    // LIMIT is a safety ceiling (matches /api/dashboard's own cap), not a
    // real pagination UX — this endpoint's grouped-by-user response isn't
    // set up for paging without also changing the frontend's "All Tasks" view.
    const [rawTasks] = await db.query(`SELECT ${taskListCols(isDeleg, freqCol)} FROM ${table} t ${where} ORDER BY t.due_date ASC LIMIT 5000`, params);
    const tasks = rawTasks.map(t => withTaskNames(t, type || 'delegation', uMap));

    // mine=1 mode always returns flat tasks (not grouped)
    if (isMine) {
      return res.json({ tasks });
    }
    if (isAdmin || isHod || role === 'pc') {
      const grouped = {};
      tasks.forEach(t => {
        if (!grouped[t.assigned_to]) grouped[t.assigned_to] = { userId: t.assigned_to, name: t.assignedToName, tasks: [] };
        grouped[t.assigned_to].tasks.push(t);
      });
      return res.json({ grouped: Object.values(grouped) });
    }
    res.json({ tasks });
  } catch (err) { sendServerError(res, err); }
});

// Reference attachments for a delegated task (photo, any file, voice note) —
// stored privately on Drive, viewable by logged-in users via /api/drive-file.
const TASK_FILE_LINK_RE = /^(https?:\/\/[^/]+)?\/api\/drive-file\/[\w-]+$/;
const TASK_FILE_MAX_BYTES = 3 * 1024 * 1024;
app.post('/api/task-files', requireAuth, async (req, res) => {
  try {
    const { data, filename } = req.body;
    const m = /^data:([^;,]*)(;[^,]*)?;base64,(.+)$/.exec(data || '');
    if (!m) return res.status(400).json({ error: 'No file received' });
    const buf = Buffer.from(m[3], 'base64');
    if (buf.length > TASK_FILE_MAX_BYTES) return res.status(400).json({ error: 'File is too large — max 3 MB' });
    const name = String(filename || 'file').replace(/[^\w.\- ]+/g, '_').slice(0, 120);
    const url = await uploadBufferToDrive(buf, `task-${Date.now()}-${name}`, m[1] || 'application/octet-stream');
    res.json({ success: true, url });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please add the service account to the photos Shared Drive.' });
    sendServerError(res, err);
  }
});

app.post('/api/tasks', requireAuth, async (req, res) => {
  try {
    const { type, title, desc, assignedTo, approverEmail, startDate, date, priority, approval, attachmentRequired, remarks, link, photo, photoLink: photoLinkIn, fileLink, fileName, audioLink } = req.body;
    const isAdmin = req.session.role === 'admin';
    const isHod   = req.session.role === 'hod';
    const isUser  = req.session.role === 'user';
    // Admin, HOD and regular users can all assign to others; fallback to self if not specified.
    // A delegation can go to several doers at once (client, 2026-10-12) —
    // each gets their own copy of the task, marked done independently.
    // A delegation needs the 'delegate' grant (checked below), so it may always name other doers.
    const canAssign = isAdmin || isHod || isUser || type === 'delegation';
    const requested = Array.isArray(assignedTo) ? assignedTo : (assignedTo ? [assignedTo] : []);
    const targets = canAssign && requested.length ? [...new Set(requested.map(v => parseInt(v, 10)))] : [req.session.userId];
    if (!desc || !date) return res.status(400).json({ error: 'Description and date required' });
    if (targets.some(t => !Number.isFinite(t))) return res.status(400).json({ error: 'Invalid assignee' });
    if (targets.length > 30) return res.status(400).json({ error: 'Too many doers' });
    const others = targets.filter(t => t !== req.session.userId);
    if (others.length) {
      const [targetRows] = await db.query('SELECT id FROM users WHERE id IN (?)', [others]);
      if (targetRows.length !== others.length) return res.status(400).json({ error: 'Assignee not found' });
    }
    if ((type||'checklist') !== 'delegation' && targets.length > 1) return res.status(400).json({ error: 'A checklist task has one doer' });
    const targetUser = targets[0];
    if ((type||'checklist') === 'delegation') {
      if (!(await hasPageGrant(req, 'delegate'))) return res.status(403).json({ error: 'You do not have access to delegate tasks' });
      // Approver: if approverEmail is provided look up that user, otherwise use logged-in user
      let assignedBy = req.session.userId;
      if (approverEmail) {
        const [aprRows] = await db.query('SELECT id FROM users WHERE email=? LIMIT 1', [approverEmail]);
        if (aprRows.length) assignedBy = aprRows[0].id;
      }
      // Optional reference photo from whoever delegates the task (2026-10-03)
      // — separate from attachment_link, the doer's proof-of-completion photo.
      // Photo / file / voice note are uploaded first via POST /api/task-files
      // (each its own request — Vercel caps one body at ~4.5MB), so only
      // their app-proxy links arrive here. `photo` (a data URL) is the older form.
      const okLink = v => (typeof v === 'string' && TASK_FILE_LINK_RE.test(v)) ? v : null;
      const photoLink = okLink(photoLinkIn) || (photo ? await uploadPhotoToDrive(photo, `delegation-${Date.now()}.jpg`) : null);
      const refFileLink = okLink(fileLink);
      const rows = targets.map(t => [title||'', desc, t, assignedBy, startDate||'', date, 'pending', priority||'low', approval||'no', attachmentRequired||'no', remarks||'', link||'', photoLink, refFileLink, refFileLink ? String(fileName || 'File').slice(0, 255) : null, okLink(audioLink)]);
      await db.query(`INSERT INTO delegation_tasks (title,description,assigned_to,assigned_by,start_date,due_date,status,priority,approval,attachment_required,remarks,link,photo_link,ref_file_link,ref_file_name,audio_link) VALUES ?`, [rows]);
      // 📧 Send delegation email (non-blocking — fire and forget). Wrapped in
      // its own try/catch so a failure here (DB hiccup, mail error) can't
      // become an unhandled rejection — task creation itself already succeeded.
      targets.forEach(targetUser => (async () => {
        try {
          const target = await getNotifyTarget(targetUser);
          if (!target) return;
          const [aprRows] = await db.query('SELECT name FROM users WHERE id=? LIMIT 1', [assignedBy]);
          const assignerName = aprRows[0]?.name || 'Admin';
          await sendMail(
            target.email,
            `📋 New Task Assigned: ${(desc||'').slice(0,60)}`,
            delegationEmailHtml({
              assigneeName: target.name,
              assignerName,
              desc, dueDate: date,
              priority: priority||'low',
              approval: approval||'no',
              remarks: remarks||''
            })
          );
        } catch (e) { console.error('  ⚠️ Delegation email failed:', e.message); }
      })());
    } else {
      await db.query(`INSERT INTO checklist_tasks (title,description,assigned_to,assigned_by,start_date,due_date,status,priority,remarks) VALUES (?,?,?,?,?,?,?,?,?)`, [title||'', desc, targetUser, req.session.userId, startDate||'', date, 'pending', priority||'low', remarks||'']);
    }
    res.json({ success: true, count: targets.length });
  } catch (err) { sendServerError(res, err); }
});

// Checklist Master grant (client, 2026-10-14): the owner hands "manage everyone's
// checklists" to a user from Users → Access.
async function requireChecklistManager(req, res, next) {
  try {
    if (req.session.role === 'admin' || req.session.role === 'hod' || await hasPageGrant(req, 'checklist-master')) return next();
    res.status(403).json({ error: 'No access to manage checklists' });
  } catch (e) { sendServerError(res, e); }
}
app.post('/api/tasks/bulk-checklist', requireAuth, requireChecklistManager, async (req, res) => {
  try {
    const { title, desc, assignedTo, priority, remarks, dates, frequency, startDate } = req.body;
    if (!desc || !assignedTo || !dates || !dates.length) return res.status(400).json({ error: 'Missing fields' });
    const assignedToId = parseInt(assignedTo, 10);
    if (!Number.isFinite(assignedToId)) return res.status(400).json({ error: 'Invalid assignee' });
    const [assigneeRows] = await db.query('SELECT id FROM users WHERE id=?', [assignedToId]);
    if (!assigneeRows.length) return res.status(400).json({ error: 'Assignee not found' });
    const freq = (frequency || '').toLowerCase().trim();
    // Normalize & validate dates: accept YYYY-MM-DD and DD/MM/YYYY; reject NaN/invalid
    const normalizeDates = (dates || []).map(d => {
      if (!d || String(d).includes('NaN')) return null;
      const s = String(d).trim();
      // DD/MM/YYYY or D/M/YYYY → YYYY-MM-DD
      const mDMY = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      if (mDMY) return `${mDMY[3]}-${mDMY[2].padStart(2,'0')}-${mDMY[1].padStart(2,'0')}`;
      // Must be YYYY-MM-DD
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
    }).filter(Boolean);
    if (!normalizeDates.length) return res.status(400).json({ error: 'No valid dates generated — check start_date format (use DD/MM/YYYY or YYYY-MM-DD)' });
    // Office holidays are skipped like Sundays (client 2026-11-13).
    const [holRows] = await db.query("SELECT DATE_FORMAT(date,'%Y-%m-%d') AS d FROM holidays WHERE date IN (?)", [normalizeDates]);
    const holSet = new Set(holRows.map(h => h.d));
    const holSkipped = normalizeDates.filter(d => holSet.has(d)).length;
    if (holSkipped) for (let i = normalizeDates.length - 1; i >= 0; i--) if (holSet.has(normalizeDates[i])) normalizeDates.splice(i, 1);
    if (!normalizeDates.length) return res.json({ success: true, count: 0, skipped: 0, holidays: holSkipped });
    // Never create the same checklist task twice for a day — a double
    // Generate (or re-uploading a CSV) was leaving identical twins, so
    // marking one done left the other "pending" (2026-10-03).
    const [existingRows] = await db.query(
      `SELECT DATE_FORMAT(due_date,'%Y-%m-%d') AS d FROM checklist_tasks WHERE assigned_to=? AND description=? AND COALESCE(title,'')=? AND due_date IN (?)`,
      [assignedToId, desc, title || '', normalizeDates]);
    const already = new Set(existingRows.map(r => r.d));
    const freshDates = normalizeDates.filter((d, i) => !already.has(d) && normalizeDates.indexOf(d) === i);
    if (!freshDates.length) return res.json({ success: true, count: 0, skipped: normalizeDates.length });
    const values = freshDates.map((date, i) => [title||'', desc, assignedToId, req.session.userId, i===0 ? (startDate||date) : date, date, 'pending', priority||'low', remarks||'', freq]);
    await db.query(`INSERT INTO checklist_tasks (title,description,assigned_to,assigned_by,start_date,due_date,status,priority,remarks,frequency) VALUES ?`, [values]);
    res.json({ success: true, count: freshDates.length, skipped: normalizeDates.length - freshDates.length });
  } catch (err) { sendServerError(res, err); }
});

app.put('/api/tasks/:id/status', requireAuth, async (req, res) => {
  try {
    const { status, type, newDate, reason, attachmentPhoto } = req.body;
    const table = getTable(type||'delegation');
    const isAdmin = req.session.role === 'admin';
    const isPC = req.session.role === 'pc';
    const uid = req.session.userId;
    const taskId = parseInt(req.params.id, 10);
    const [rows] = await db.query(`SELECT * FROM ${table} WHERE id=?`, [taskId]);
    if (!rows[0]) return res.status(404).json({ error: 'Task not found' });
    const task = rows[0];
    if (!isAdmin && !isPC && task.assigned_to !== uid) return res.status(403).json({ error: 'Not allowed' });
    // Photo proof-of-completion — some delegated tasks require one (set via
    // the Delegate/Edit Task "Attachment Required" toggle). Checked before
    // any of the approval routing below, so a task that ALSO needs approval
    // still can't skip straight past this. Once uploaded it's on the row
    // for good, so re-completing after an un-complete doesn't ask again.
    if (status === 'completed' && type === 'delegation' && task.attachment_required === 'yes' && !task.attachment_link) {
      if (!attachmentPhoto) return res.status(400).json({ error: 'A photo attachment is required to mark this task done.' });
      const link = await uploadPhotoToDrive(attachmentPhoto, `task-${taskId}-proof.jpg`);
      await db.query(`UPDATE ${table} SET attachment_link=? WHERE id=?`, [link, taskId]);
      task.attachment_link = link;
    }
    // Timestamp: set to NOW() on completed; otherwise NULL (cleared on un-complete).
    const nowTs = new Date().toISOString().slice(0,19).replace('T',' ');
    const completedAt = status === 'completed' ? nowTs : null;
    if (status === 'completed' && task.waiting_approval) {
      await db.query(`DELETE FROM task_approvals WHERE task_id=? AND task_type=? AND status='pending'`, [taskId, type]);
      if (type === 'checklist') await db.query(`UPDATE ${table} SET status='completed',completed_at=? WHERE id=?`, [nowTs, taskId]);
      else await db.query(`UPDATE ${table} SET status='completed',waiting_approval=0,revision_status='',completed_at=? WHERE id=?`, [nowTs, taskId]);
      return res.json({ success: true, needsApproval: false });
    }
    // Revision request: always requires approval (task.approval field is only for completion)
    // Completion: requires approval only when task.approval='yes'
    const needsApproval = type === 'delegation' && !isAdmin && !isPC &&
      (status === 'revised' || task.approval === 'yes');
    if (needsApproval) {
      const [existing] = await db.query(`SELECT id FROM task_approvals WHERE task_id=? AND task_type=? AND status='pending'`, [taskId, type]);
      if (existing[0]) return res.status(400).json({ error: 'Approval already pending' });
      const [insertResult] = await db.query(`INSERT INTO task_approvals (task_id,task_type,requested_by,requested_to,action_type,status,note) VALUES (?,?,?,?,?,'pending',?)`, [taskId, type, uid, task.assigned_by, status, reason||'']);
      // Close the race: two near-simultaneous requests can both pass the
      // check above before either inserts. Re-check right after inserting —
      // if more than one pending row now exists, only the earliest (lowest
      // id) wins; this request backs out instead of leaving a duplicate.
      const [dupCheck] = await db.query(`SELECT id FROM task_approvals WHERE task_id=? AND task_type=? AND status='pending' ORDER BY id ASC`, [taskId, type]);
      if (dupCheck.length > 1 && dupCheck[0].id !== insertResult.insertId) {
        await db.query(`DELETE FROM task_approvals WHERE id=?`, [insertResult.insertId]);
        return res.status(400).json({ error: 'Approval already pending' });
      }
      if (newDate && status === 'revised') await db.query(`UPDATE ${table} SET waiting_approval=1,revision_status='pending',due_date=? WHERE id=?`, [newDate, taskId]);
      else await db.query(`UPDATE ${table} SET waiting_approval=1,revision_status='pending' WHERE id=?`, [taskId]);
      return res.json({ success: true, needsApproval: true });
    }
    if (newDate && status === 'revised') await db.query(`UPDATE ${table} SET status=?,waiting_approval=0,revision_status='pending',due_date=?,completed_at=? WHERE id=?`, [status, newDate, completedAt, taskId]);
    else {
      // checklist_tasks does not have a waiting_approval column
      if (type === 'checklist') await db.query(`UPDATE ${table} SET status=?,completed_at=? WHERE id=?`, [status, completedAt, taskId]);
      else await db.query(`UPDATE ${table} SET status=?,waiting_approval=0,revision_status='',completed_at=? WHERE id=?`, [status, completedAt, taskId]);
    }
    res.json({ success: true, needsApproval: false });
  } catch (err) { sendServerError(res, err); }
});

app.get('/api/tasks/:id/detail', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type } = req.query;
    const table = getTable(type||'delegation');
    const [rows] = await db.query(`SELECT t.*,DATE_FORMAT(t.due_date,'%Y-%m-%d') AS due_date,DATE_FORMAT(t.start_date,'%Y-%m-%d') AS start_date FROM ${table} t WHERE t.id=?`, [parseInt(req.params.id, 10)]);
    if (!rows[0]) return res.status(404).json({ error: 'Task not found' });
    res.json({ task: rows[0] });
  } catch (err) { sendServerError(res, err); }
});

app.put('/api/tasks/:id/edit', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type, title, desc, startDate, date, priority, approval, attachmentRequired, remarks } = req.body;
    const table = getTable(type||'delegation');
    const taskId = parseInt(req.params.id, 10);
    if (type === 'delegation') await db.query(`UPDATE ${table} SET title=?,description=?,start_date=?,due_date=?,priority=?,approval=?,attachment_required=?,remarks=? WHERE id=?`, [title||'', desc, startDate||'', date, priority||'low', approval||'no', attachmentRequired||'no', remarks||'', taskId]);
    else await db.query(`UPDATE ${table} SET title=?,description=?,start_date=?,due_date=?,remarks=? WHERE id=?`, [title||'', desc, startDate||'', date, remarks||'', taskId]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.delete('/api/tasks/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type, skipCompleted } = req.query;
    const table = getTable(type||'delegation');
    const taskId = parseInt(req.params.id, 10);
    if (isNaN(taskId)) return res.status(400).json({ error: 'Invalid task id' });
    // v16: bulk-delete flows pass skipCompleted=1 — refuse to delete completed tasks
    if (skipCompleted === '1' || skipCompleted === 'true') {
      const [rows] = await db.query(`SELECT status FROM ${table} WHERE id=?`, [taskId]);
      if (rows[0] && rows[0].status === 'completed') {
        return res.status(400).json({ error: 'Completed tasks cannot be deleted in bulk', skipped: true });
      }
    }
    await db.query(`DELETE FROM ${table} WHERE id=?`, [taskId]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Bulk delete by user — v16: completed tasks excluded
app.delete('/api/tasks/user/:userId', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { type } = req.query;
    const table = getTable(type || 'delegation');
    await db.query(`DELETE FROM ${table} WHERE assigned_to = ? AND status != 'completed'`, [req.params.userId]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Transfer pending tasks to today
app.put('/api/tasks/user/:userId/transfer-today', requireAuth, requireAdmin, async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const { type } = req.query;
    const table = getTable(type || 'delegation');
    await db.query(`UPDATE ${table} SET due_date=? WHERE assigned_to=? AND status='pending'`,
      [today, req.params.userId]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// HOLIDAYS  (stored in Google Sheets → holidays tab)
// ══════════════════════════════════════════════════════

// Helper: given a date string and Set of holiday dates, find next non-holiday day
function nextWorkingDay(dateStr, holidaySet) {
  let d = new Date(dateStr + 'T00:00:00');
  for (let i = 0; i < 365; i++) {
    d.setDate(d.getDate() + 1);
    const s = d.toISOString().slice(0, 10);
    if (!holidaySet.has(s)) return s;
  }
  return dateStr; // fallback (should never happen)
}

app.get('/api/holidays', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT id,date,name FROM holidays ORDER BY date ASC');
    res.json(rows);
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/holidays', requireAuth, requireAdmin, async (req, res) => {
  const conn = await db.getConnection();
  try {
    const { date, name } = req.body;
    if (!date || !name) { conn.release(); return res.status(400).json({ error: 'Date and name required' }); }

    await conn.beginTransaction();
    // Save holiday
    await conn.query('INSERT INTO holidays (date,name) VALUES (?,?)', [date, name]);

    // Build full holiday set for next-working-day calculation
    const [allH] = await conn.query('SELECT date FROM holidays');
    const holidaySet = new Set(allH.map(h => h.date));

    const target = nextWorkingDay(date, holidaySet);

    // Delegation tasks on this date move to the next working day. Checklist tasks of the day are removed — an office
    // holiday works like a Sunday, no checklist that day (client 2026-11-13; shifting them doubled the next day's list).
    // All in one transaction with the holiday insert above.
    const [dr] = await conn.query(
      "UPDATE delegation_tasks SET due_date=? WHERE due_date=? AND status IN ('pending','revised')",
      [target, date]
    );
    const [cr] = await conn.query(
      "DELETE FROM checklist_tasks WHERE due_date=? AND status IN ('pending','revised')",
      [date]
    );
    await conn.commit();

    res.json({ success: true, shifted: dr.affectedRows || 0, shiftedTo: target, removed: cr.affectedRows || 0 });
  } catch (err) { await conn.rollback(); sendServerError(res, err); } finally { conn.release(); }
});

app.delete('/api/holidays/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'Invalid id' });
    await db.query('DELETE FROM holidays WHERE id=?', [id]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});


// Leave / absent (client 2026-11-13: "jis din employee chhutti leta hai ya absent rahta hai to bad mein wo pending
// tasks ko ek sath remove kar sake bina sabhi task ko Done kiye") — the employee's pending / revised CHECKLIST tasks
// due in a date range are removed, as if those days were off. Done tasks and delegations are never touched.
function dayOffRange(q) {
  const ok = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
  const userId = parseInt(q.userId, 10), from = q.from, to = ok(q.to) ? q.to : q.from;
  if (!(userId > 0) || !ok(from)) return { error: 'Select an employee and a date' };
  if (from > to) return { error: 'From date must be before To date' };
  if ((new Date(to) - new Date(from)) / 86400000 > 62) return { error: 'Date range can be at most 2 months at a time' };
  return { userId, from, to };
}
app.get('/api/tasks/day-off-count', requireAuth, requireChecklistManager, async (req, res) => {
  try {
    const r = dayOffRange(req.query);
    if (r.error) return res.status(400).json({ error: r.error });
    const [[c]] = await db.query("SELECT COUNT(*) AS n FROM checklist_tasks WHERE assigned_to=? AND due_date BETWEEN ? AND ? AND status IN ('pending','revised')", [r.userId, r.from, r.to]);
    res.json({ count: Number(c.n) || 0 });
  } catch (err) { sendServerError(res, err); }
});
app.post('/api/tasks/day-off-clear', requireAuth, requireChecklistManager, async (req, res) => {
  try {
    const r = dayOffRange(req.body || {});
    if (r.error) return res.status(400).json({ error: r.error });
    const [d] = await db.query("DELETE FROM checklist_tasks WHERE assigned_to=? AND due_date BETWEEN ? AND ? AND status IN ('pending','revised')", [r.userId, r.from, r.to]);
    console.log(`[day-off-clear] by ${req.session.userId}: user ${r.userId} ${r.from}..${r.to} → ${d.affectedRows} checklist tasks removed`);
    res.json({ success: true, removed: d.affectedRows || 0 });
  } catch (err) { sendServerError(res, err); }
});

// kept for backward compat — now a no-op (tasks shift instead of delete)
app.delete('/api/tasks/delete-by-date', requireAuth, requireAdmin, async (req, res) => {
  res.json({ success: true, deleted: 0 });
});

// Count checklist tasks for a user (all time or by year, optionally filtered by frequency).
// v16: completed tasks are EXCLUDED — bulk delete only applies to pending/revised tasks.
app.get('/api/tasks/checklist-year-count', requireAuth, requireChecklistManager, async (req, res) => {
  try {
    const { userId, year, frequency } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const where = ['assigned_to=?', "status!='completed'"];
    const params = [userId];
    if (year && year !== 'all') { where.push('YEAR(due_date)=?'); params.push(year); }
    if (frequency && frequency !== 'all') { where.push('frequency=?'); params.push(frequency); }
    const [rows] = await db.query(
      `SELECT COUNT(*) AS count FROM checklist_tasks WHERE ${where.join(' AND ')}`, params);
    res.json({ count: rows[0].count });
  } catch (err) { sendServerError(res, err); }
});

// Delete checklist tasks for a user — optionally filtered by frequency.
// v16: completed tasks NEVER deleted in bulk; frequency filter respected.
app.post('/api/tasks/checklist-year-delete', requireAuth, requireChecklistManager, async (req, res) => {
  try {
    const { userId, frequency } = req.body;
    if (!userId) return res.status(400).json({ error: 'userId required' });
    const where = ['assigned_to=?', "status!='completed'"];
    const params = [userId];
    if (frequency && frequency !== 'all') { where.push('frequency=?'); params.push(frequency); }
    const [result] = await db.query(
      `DELETE FROM checklist_tasks WHERE ${where.join(' AND ')}`, params);
    res.json({ success: true, deleted: result.affectedRows });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// APPROVALS
// ══════════════════════════════════════════════════════
app.get('/api/approvals', requireAuth, async (req, res) => {
  try {
    const role = req.session.role;
    const isAdminOrPC = role === 'admin' || role === 'pc';
    // Admin/PC sees all pending approvals; others see only theirs
    const whereClause = isAdminOrPC
      ? `WHERE ta.status='pending'`
      : `WHERE ta.requested_to=? AND ta.status='pending'`;
    const params = isAdminOrPC ? [] : [req.session.userId];
    const [allUA] = await db.query('SELECT id,name FROM users');
    const uMapA = {};
    allUA.forEach(u => { uMapA[u.id] = u.name; });

    const [rawRows] = await db.query(`SELECT ta.*,dt.description,dt.approval AS taskApproval,DATE_FORMAT(dt.due_date,'%Y-%m-%d') AS new_due_date FROM task_approvals ta LEFT JOIN delegation_tasks dt ON ta.task_id=dt.id AND ta.task_type='delegation' ${whereClause} ORDER BY ta.created_at DESC`, params);
    const rows = rawRows.map(r => ({ ...r, requestedByName: uMapA[r.requested_by]||'', requestedToName: uMapA[r.requested_to]||'' }));
    res.json(rows);
  } catch (err) { sendServerError(res, err); }
});

app.get('/api/approvals/count', requireAuth, async (req, res) => {
  try {
    const role = req.session.role;
    const isAdminOrPC = role === 'admin' || role === 'pc';
    const [rows] = isAdminOrPC
      ? await db.query(`SELECT COUNT(*) AS count FROM task_approvals WHERE status='pending'`)
      : await db.query(`SELECT COUNT(*) AS count FROM task_approvals WHERE requested_to=? AND status='pending'`, [req.session.userId]);
    res.json({ count: Number(rows[0].count) });
  } catch (err) { sendServerError(res, err); }
});

app.put('/api/approvals/:id', requireAuth, async (req, res) => {
  try {
    const { action, note } = req.body;
    const role = req.session.role;
    const approvalId = parseInt(req.params.id, 10);
    const [rows] = await db.query('SELECT * FROM task_approvals WHERE id=?', [approvalId]);
    if (!rows[0]) return res.status(404).json({ error: 'Approval not found' });
    const appr = rows[0];
    // PC and admin can approve any; others only their own
    const canApprove = role === 'admin' || role === 'pc' || appr.requested_to === req.session.userId;
    if (!canApprove) return res.status(403).json({ error: 'Not allowed' });
    // Guard against double-processing (two rapid clicks, or a retried
    // request): only actually transition a row that's still 'pending' —
    // the WHERE clause is re-checked atomically by the UPDATE itself, not
    // against the possibly-stale `appr` read above.
    const [updateResult] = await db.query(`UPDATE task_approvals SET status=?,note=? WHERE id=? AND status='pending'`, [action, note||'', approvalId]);
    if (!updateResult.affectedRows) return res.status(400).json({ error: 'This approval has already been processed' });
    const table = getTable(appr.task_type);
    if (action === 'approved') {
      const completedAt = appr.action_type === 'completed' ? new Date().toISOString().slice(0,19).replace('T',' ') : null;
      if (appr.action_type === 'revised') {
        // Revision granted — task goes back to pending with new date, mark revision approved
        await db.query(`UPDATE ${table} SET status='pending',waiting_approval=0,revision_status='approved',completed_at=? WHERE id=?`, [completedAt, appr.task_id]);
      } else {
        await db.query(`UPDATE ${table} SET status=?,waiting_approval=0,revision_status='',completed_at=? WHERE id=?`, [appr.action_type, completedAt, appr.task_id]);
      }
    } else {
      // Rejected — task goes back to pending, mark revision rejected
      if (appr.action_type === 'revised') {
        await db.query(`UPDATE ${table} SET status='pending',waiting_approval=0,revision_status='rejected' WHERE id=?`, [appr.task_id]);
      } else {
        await db.query(`UPDATE ${table} SET waiting_approval=0 WHERE id=?`, [appr.task_id]);
      }
    }
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed ATTENDANCE, LEAVE & RIDES module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// ── Not-punched alert — posts the names of staff who haven't punched in


// ── Daily KM — Morning / Evening odometer reading (photo + typed number)


// ── Leave requests — admin-only sees everyone's; HOD/PC see only their own ──


// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed MIS module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════

// ── Weekly MIS (client format, 2026-10-05) ─────────────────────────────────


// ── Task Analytics (client spec, 2026-10-05) ─────────────────────────────

// ── PC Follow-up (client 2026-11-05: "ek page bnao for master PC jha pe pc ko FMS, Checklist,


// ── FMS Dashboard — row-level pending tasks (like delegation/checklist) ──


// ── All MIS — per employee combined score ──

// ── FMS MIS ──

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed EMPLOYEE RECORDS module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════

// ── PC: Users with pending tasks (for smart dropdown) ──
app.get('/api/users/with-pending-tasks', requireAuth, requireAdminOrPC, async (req, res) => {
  try {
    const { dateFrom, dateTo } = req.query;
    // dateFrom/dateTo are user-supplied query params — always bound as ? placeholders, never string-interpolated into SQL.
    let dateFilter = 'AND t.due_date <= CURDATE()';
    let dateParams = [];
    if (dateFrom && dateTo) { dateFilter = `AND t.due_date BETWEEN ? AND ?`; dateParams = [dateFrom, dateTo]; }
    const [rows] = await db.query(`
      SELECT DISTINCT u.id, u.name FROM users u
      WHERE u.id IN (
        SELECT DISTINCT assigned_to FROM delegation_tasks t WHERE status='pending' ${dateFilter}
        UNION
        SELECT DISTINCT assigned_to FROM checklist_tasks t WHERE status='pending' ${dateFilter}
      ) AND u.role NOT IN ('admin','pc')
      ORDER BY u.name ASC`, [...dateParams, ...dateParams]);
    res.json(rows);
  } catch(err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// USERS
// ══════════════════════════════════════════════════════
// Whole-page permission for the Users admin page (list/edit/deactivate/
// delete + the Access-grant tab) — same pattern as canAccessPriceCatalogue.
// Admins always have it; everyone else needs 'users' explicitly granted.
async function canAccessUsersPage(req) {
  if (req.session.role === 'admin') return true;
  const [rows] = await db.query('SELECT page_access FROM users WHERE id=?', [req.session.userId]);
  const pages = parsePageAccess(rows[0] ? rows[0].page_access : null, req.session.role);
  return pages.includes('users');
}

// Every employee needs SOME list of colleagues for ordinary things — a
// "Delegate to" dropdown, a checklist assignee, week-off lookups for date
// generation, department-scoped pickers — none of which need email/phone/
// notification settings/page access. That sensitive detail is reserved for
// the actual Users admin page (GET /api/users below), gated by
// canAccessUsersPage; this one is open to any logged-in user.
app.get('/api/users/roster', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query("SELECT id,name,email,department,role,week_off,extra_off,is_active FROM users WHERE role IS NULL OR role<>'vendor' ORDER BY role DESC,name ASC");
    res.json(rows.map(r => ({
      ...r,
      is_active: (r.is_active === '' || r.is_active === null || r.is_active === undefined) ? 1 : +r.is_active
    })));
  } catch (err) { sendServerError(res, err); }
});

app.get('/api/users', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessUsersPage(req))) return res.status(403).json({ error: 'You do not have access to the Users page' });
    const [rows] = await db.query("SELECT id,name,email,notification_email,role,phone,department,week_off,extra_off,is_active,track_km FROM users WHERE role IS NULL OR role<>'vendor' ORDER BY role DESC,name ASC");
    // page_access fetch separately — safe if column not yet added
    let accessById = {};
    try {
      const [pa] = await db.query('SELECT id, page_access FROM users');
      accessById = Object.fromEntries(pa.map(r => [r.id, r.page_access]));
    } catch(e) { console.error('page_access read (users) failed:', e.message); }
    // Treat null/empty string as active (1) — existing users before is_active column had '' in sheet
    res.json(rows.map(r => ({
      ...r,
      is_active: (r.is_active === '' || r.is_active === null || r.is_active === undefined) ? 1 : +r.is_active,
      page_access: parsePageAccess(accessById[r.id], r.role)
    })));
  } catch (err) { sendServerError(res, err); }
});

// Update a user's per-page access (admin only; admins always keep full access)
app.put('/api/users/:id/access', requireAuth, requireAdmin, async (req, res) => {
  try {
    // {add:[…], remove:[…]} changes only those keys on the CURRENT saved list — the old {pages} form sent the whole list
    // from the admin's screen, so a stale screen wiped changes made since (client 2026-11-19: CRM got + New Lead,
    // lost + New Order). {pages} still works.
    const { pages, add, remove } = req.body || {};
    const delta = Array.isArray(add) || Array.isArray(remove);
    if (!delta && !Array.isArray(pages)) return res.status(400).json({ error: 'pages must be an array' });
    const [rows] = await db.query('SELECT role, page_access FROM users WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'User not found' });
    if (rows[0].role === 'admin') return res.status(400).json({ error: 'Admins always have full access' });
    let list = pages;
    if (delta) {
      const cur = new Set(parsePageAccess(rows[0].page_access, rows[0].role));
      (Array.isArray(add) ? add : []).forEach(k => cur.add(k));
      (Array.isArray(remove) ? remove : []).forEach(k => cur.delete(k));
      list = [...cur];
    }
    const cleaned = list.filter(p => RESTRICTABLE_PAGES.includes(p) || DENY_KEYS.includes(p));
    await db.query('UPDATE users SET page_access=? WHERE id=?', [JSON.stringify(cleaned), req.params.id]);
    res.json({ success: true, page_access: cleaned });
  } catch (err) { sendServerError(res, err); }
});

// Only real app roles go in users.role — the CSV import used to store a job
// title there ("Accountant"), which hid the Delegate / Checklist buttons.
const USER_ROLES = ['admin', 'hod', 'pc', 'user'];
const cleanRole = r => USER_ROLES.includes(String(r || '').trim().toLowerCase()) ? String(r).trim().toLowerCase() : 'user';
app.post('/api/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, email, notification_email, password, role, phone, department, week_off, extra_off, track_km } = req.body;
    if (!name || !email || !password) return res.status(400).json({ error: 'All fields required' });
    const [ex] = await db.query('SELECT id FROM users WHERE email=?', [email]);
    if (ex[0]) return res.status(400).json({ error: 'Email already exists' });
    await db.query('INSERT INTO users (name,email,notification_email,password,role,phone,department,week_off,extra_off,track_km) VALUES (?,?,?,?,?,?,?,?,?,?)',
      [name, email, notification_email||'', hashPassword(password), cleanRole(role), phone||null, department||'', week_off||'', extra_off||'', track_km ? 1 : 0]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.put('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { name, email, notification_email, role, password, phone, department, week_off, extra_off, track_km } = req.body;
    if (password) await db.query('UPDATE users SET name=?,email=?,notification_email=?,role=?,password=?,phone=?,department=?,week_off=?,extra_off=?,track_km=? WHERE id=?',
      [name,email,notification_email||'',cleanRole(role),hashPassword(password),phone||null,department||'',week_off||'',extra_off||'',track_km?1:0,req.params.id]);
    else await db.query('UPDATE users SET name=?,email=?,notification_email=?,role=?,phone=?,department=?,week_off=?,extra_off=?,track_km=? WHERE id=?',
      [name,email,notification_email||'',cleanRole(role),phone||null,department||'',week_off||'',extra_off||'',track_km?1:0,req.params.id]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.delete('/api/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    if (parseInt(req.params.id) === req.session.userId) return res.status(400).json({ error: 'Cannot delete yourself' });
    await db.query('DELETE FROM users WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Check pending checklist tasks before deactivating
app.get('/api/users/:id/pending-checklist', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [tasks] = await db.query(
      `SELECT id, COALESCE(title,'') AS title, description, DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date FROM checklist_tasks WHERE assigned_to=? AND status IN ('pending','revised')`,
      [req.params.id]
    );
    res.json(tasks);
  } catch (err) { sendServerError(res, err); }
});

// Deactivate user (with per-task checklist reassignment)
app.put('/api/users/:id/deactivate', requireAuth, requireAdmin, async (req, res) => {
  const conn = await db.getConnection();
  try {
    const uid = req.params.id;
    if (parseInt(uid) === req.session.userId) { conn.release(); return res.status(400).json({ error: 'Cannot deactivate yourself' }); }
    const { taskAssignments } = req.body;
    await conn.beginTransaction();
    // Reassignment + deactivation commit together — a failure partway
    // through shouldn't leave some tasks reassigned but the user still active
    // (or vice versa).
    if (Array.isArray(taskAssignments) && taskAssignments.length) {
      for (const { taskIds, assignTo } of taskAssignments) {
        if (Array.isArray(taskIds) && taskIds.length && assignTo) {
          await conn.query(`UPDATE checklist_tasks SET assigned_to=? WHERE id IN (${taskIds.map(()=>'?').join(',')})`, [assignTo, ...taskIds]);
        }
      }
    }
    await conn.query('UPDATE users SET is_active=0 WHERE id=?', [uid]);
    await conn.commit();
    res.json({ success: true });
  } catch (err) { await conn.rollback(); sendServerError(res, err); } finally { conn.release(); }
});

// Reactivate user
app.put('/api/users/:id/activate', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.query('UPDATE users SET is_active=1 WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Force sign-out — invalidates this one user's current session(s) immediately,
// without deactivating the account. They just get bounced to login on their next request.
app.put('/api/users/:id/signout', requireAuth, requireAdmin, async (req, res) => {
  try {
    await db.query('UPDATE users SET force_logout_at=NOW() WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Force sign-out every user at once (including the admin issuing this)
app.post('/api/users/signout-all', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [result] = await db.query('UPDATE users SET force_logout_at=NOW()');
    res.json({ success: true, count: result.affectedRows });
  } catch (err) { sendServerError(res, err); }
});

// One-time migration: set is_active=1 for all users where it is null/empty
app.post('/api/users/fix-active', requireAuth, requireAdmin, async (req, res) => {
  try {
    const [result] = await db.query(`UPDATE users SET is_active=1 WHERE is_active='' OR is_active IS NULL`);
    res.json({ success: true, fixed: result.affectedRows });
  } catch (err) { sendServerError(res, err); }
});

// Bulk add users via CSV
app.post('/api/users/bulk', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { users } = req.body;
    if (!users || !users.length) return res.status(400).json({ error: 'No users provided' });
    let added = 0, skipped = 0, errors = [];
    for (const u of users) {
      if (!u.name || !u.email || !u.password) { errors.push(`${u.email||'?'}: missing fields`); continue; }
      const [ex] = await db.query('SELECT id FROM users WHERE email=?', [u.email]);
      if (ex[0]) { skipped++; continue; }
      await db.query('INSERT INTO users (name,email,password,role,phone,department,week_off,extra_off) VALUES (?,?,?,?,?,?,?,?)',
        [u.name, u.email, hashPassword(u.password), cleanRole(u.role), u.phone||null, u.department||'', u.week_off||'', u.extra_off||'']);
      added++;
    }
    res.json({ success: true, added, skipped, errors });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// PROFILE
// ══════════════════════════════════════════════════════
app.put('/api/profile', requireAuth, async (req, res) => {
  try {
    const uid = req.session.userId;
    const { name, email, notification_email, phone, currentPassword, newPassword, profileImage } = req.body;
    if (currentPassword) {
      const [rows] = await db.query('SELECT password FROM users WHERE id=?', [uid]);
      const check = rows[0] ? checkPassword(currentPassword, rows[0].password) : { ok: false };
      if (!check.ok) return res.status(400).json({ error: 'Current password is incorrect' });
      if (newPassword) await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=?,password=? WHERE id=?', [name,email,notification_email||'',phone||null,hashPassword(newPassword),uid]);
      else await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=? WHERE id=?', [name,email,notification_email||'',phone||null,uid]);
    } else {
      await db.query('UPDATE users SET name=?,email=?,notification_email=?,phone=? WHERE id=?', [name,email,notification_email||'',phone||null,uid]);
    }
    if (profileImage !== undefined) {
      if (profileImage && !PROFILE_IMAGE_RE.test(profileImage)) return res.status(400).json({ error: 'Profile photo must be JPG / PNG / WebP' });
      await db.query('UPDATE users SET profile_image=? WHERE id=?', [profileImage||null, uid]);
    }
    req.session.name = name;
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Profile photos are served back from the app's own origin (/api/user-photo),
// so only plain raster images are stored — an SVG could carry script.
const PROFILE_IMAGE_RE = /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=\s]+$/;
app.post('/api/profile/image', requireAuth, async (req, res) => {
  try {
    if (req.body.image && !PROFILE_IMAGE_RE.test(req.body.image)) return res.status(400).json({ error: 'Profile photo must be JPG / PNG / WebP' });
    await db.query('UPDATE users SET profile_image=? WHERE id=?', [req.body.image||null, req.session.userId]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// COMMENTS
// ══════════════════════════════════════════════════════
// A user may read/post comments on a task only if they're the assignee, the
// assigner, an admin/PC (already broadly-visible roles elsewhere in the
// app), or an HOD over the assignee's own department — not just any
// logged-in employee guessing/incrementing a task id.
async function canAccessTaskComments(req, taskId, taskType) {
  if (req.session.role === 'admin' || req.session.role === 'pc') return true;
  const table = getTable(taskType);
  const [rows] = await db.query(`SELECT assigned_to, assigned_by FROM ${table} WHERE id=?`, [taskId]);
  const task = rows[0];
  if (!task) return false;
  if (task.assigned_to === req.session.userId || task.assigned_by === req.session.userId) return true;
  if (getTable(taskType) === 'delegation_tasks' && await hasPageGrant(req, 'all-delegations')) return true;
  if (req.session.role === 'hod') {
    const [[me], [assignee]] = await Promise.all([
      db.query('SELECT department FROM users WHERE id=?', [req.session.userId]),
      db.query('SELECT department FROM users WHERE id=?', [task.assigned_to])
    ]);
    const myDept = me[0]?.department || '';
    if (myDept && myDept === (assignee[0]?.department || '')) return true;
  }
  return false;
}

app.get('/api/comments/:type/:taskId', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessTaskComments(req, req.params.taskId, req.params.type))) {
      return res.status(403).json({ error: 'You do not have access to this task' });
    }
    const [rows] = await db.query(`SELECT tc.id,tc.comment,tc.created_at,u.name AS userName FROM task_comments tc JOIN users u ON tc.user_id=u.id WHERE tc.task_id=? AND tc.task_type=? ORDER BY tc.created_at ASC`, [req.params.taskId, req.params.type]);
    res.json(rows);
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/comments', requireAuth, async (req, res) => {
  try {
    const { taskId, taskType, comment } = req.body;
    if (!comment || !taskId || !taskType) return res.status(400).json({ error: 'All fields required' });
    if (!(await canAccessTaskComments(req, taskId, taskType))) {
      return res.status(403).json({ error: 'You do not have access to this task' });
    }
    await db.query('INSERT INTO task_comments (task_id,task_type,user_id,comment) VALUES (?,?,?,?)', [taskId, taskType, req.session.userId, comment]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.delete('/api/comments/:id', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query('SELECT * FROM task_comments WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Not found' });
    if (rows[0].user_id !== req.session.userId && req.session.role !== 'admin') return res.status(403).json({ error: 'Not allowed' });
    await db.query('DELETE FROM task_comments WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed FMS ADMIN APIs module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// ── Fetch headers ONLY (fast — just one row from sheet) ──

// ── Sync data (full) — FIX: now uses sheet.sheet_name as tab name ──

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed SERVICE FMS module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// ── Service FMS step doers — who's actually assigned to each fixed step. SFMS_STEPS' own `doer` field is just a static role label


function sfmsSerialToDate(n) {
  if (n === '' || n === null || n === undefined) return '';
  if (typeof n !== 'number') return String(n);
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(n * 86400000));
  return d.toISOString().slice(0, 19).replace('T', ' ');
}
// Inverse of sfmsSerialToDate — write real numeric date-serial values (matching
// how every existing row already stores dates), never date-like strings. A
// plain string here can silently break the sheet's own TIMEVALUE()-based
// automation for "Planned" dates if its format doesn't match the sheet locale.
//
// The sheet has no timezone tag on its numbers — a serial's fractional part
// is just whatever wall-clock hour the business reads it as, which for this
// app is IST. date.getTime() is a UTC instant, so without shifting it first
// every serial we wrote came out 5:30 fast of real IST time (a 4:06pm punch
// recorded as if it were 10:36am) — visibly wrong to anyone reading the
// sheet, and silently wrong for the sheet's own business-hours formulas
// (WORKDAY.INTL/HOUR() checks), which were judging "before 10am"/"after
// 6pm" against the UTC hour instead of the real IST one.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
function sfmsDateToSerial(date) {
  return (date.getTime() + IST_OFFSET_MS - Date.UTC(1899, 11, 30)) / 86400000;
}

const SFMS_GOOGLE_REVIEW_URL = (process.env.GOOGLE_REVIEW_URL || '').trim(); // optional — blank = no review line in messages

function sfmsNormalizeMobile(mobile) {
  const digits = String(mobile || '').replace(/\D/g, '');
  const last10 = digits.slice(-10);
  return last10.length === 10 ? `91${last10}` : null;
}

// The gateway's session id is NOT stable — it gets a brand-new id every
// time the linked phone reconnects (confirmed live: the same company
// number came back as a different session id after a routine disconnect/
// reconnect). A fixed MYAPI_SESSION_ID env var would silently go stale and
// break every send until someone noticed, so the connected session is
// looked up live instead, cached briefly to avoid hitting /api/sessions on
// every single message.
let _myapiSessionCache = null; // { id, ts }
const MYAPI_SESSION_CACHE_TTL_MS = 60 * 1000;
// A hard ceiling on every MYAPI call — a plain fetch() has no default
// timeout, and a slow/overloaded gateway (e.g. rate-limited) hanging here
// used to hang the WHOLE request it was called from, including things like
// "Save Order" that only send a WhatsApp alert as a best-effort side
// effect. That surfaced as an HTTP 504 on New Order, not a WhatsApp error.
const MYAPI_TIMEOUT_MS = 10000;
async function myapiConfig() {
  const baseUrl = process.env.MYAPI_BASE_URL;
  const apiKey = process.env.MYAPI_API_KEY;
  if (!baseUrl || !apiKey) throw new Error('WhatsApp (MYAPI) is not configured (missing base URL or API key)');
  const base = baseUrl.replace(/\/$/, '');
  if (!_myapiSessionCache || (Date.now() - _myapiSessionCache.ts) > MYAPI_SESSION_CACHE_TTL_MS) {
    let r;
    try {
      r = await fetch(`${base}/api/sessions`, { headers: { 'X-API-Key': apiKey }, signal: AbortSignal.timeout(MYAPI_TIMEOUT_MS) });
    } catch (e) {
      throw new Error(e.name === 'TimeoutError' || e.name === 'AbortError' ? 'WhatsApp (MYAPI) did not respond in time — the gateway may be overloaded or rate-limited.' : `WhatsApp (MYAPI) unreachable: ${e.message}`);
    }
    const list = await r.json().catch(() => []);
    const sessions = Array.isArray(list) ? list : [];
    const connected = sessions.find(s => s.status === 'connected') || sessions[0];
    if (!connected) throw new Error('WhatsApp (MYAPI) has no session — connect a number in MYAPI first.');
    _myapiSessionCache = { id: connected.id, ts: Date.now() };
  }
  return { base: `${base}/api/sessions/${encodeURIComponent(_myapiSessionCache.id)}`, apiKey };
}

// `mobile` can also be a WhatsApp group id ("1203...@g.us") — MYAPI's
// /send passes those straight through to the group. `media` (optional) is
// MYAPI's own shape: { type: 'image'|'document', url, mimetype?, fileName? }
// — the url must be publicly fetchable by the gateway (e.g. a public Drive
// uc?export=view link from uploadPhotoToDrive(..., { public: true })).
// MYAPI's anti-ban pacing holds a message to a number it hasn't messaged
// before (i.e. almost every customer) for ~4-8s before sending — on purpose —
// so the send itself gets a longer ceiling than the gateway's other calls.
const MYAPI_SEND_TIMEOUT_MS = 30000;
// opts.otp: MYAPI sends it at once; every other message waits its 30–50s pacing slot
// in MYAPI's queue (reply status 'queued', 2026-11-04).
async function sendWhatsApp(mobile, text, media, timeoutMs = MYAPI_SEND_TIMEOUT_MS, opts = {}) {
  const { base, apiKey } = await myapiConfig();
  const raw = String(mobile || '').trim();
  const to = raw.endsWith('@g.us') ? raw : sfmsNormalizeMobile(raw);
  if (!to) throw new Error('Invalid mobile number on file');

  const body = { to, message: text };
  if (media) body.media = media;
  if (opts.otp) body.otp = true;
  let res;
  try {
    res = await fetch(`${base}/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    _myapiSessionCache = null;
    const err = new Error(e.name === 'TimeoutError' || e.name === 'AbortError'
      ? 'WhatsApp (MYAPI) did not respond in time — the gateway may be overloaded or rate-limited.'
      : `WhatsApp (MYAPI) unreachable: ${e.message}`);
    err.isWhatsApp = true;
    throw err;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === 'error') {
    // Cached session id may just have gone stale (a reconnect since the
    // last lookup) — drop it so the very next send re-resolves fresh
    // instead of failing for up to a minute.
    _myapiSessionCache = null;
    const msg = (data.message || data.error) || `WhatsApp send failed (HTTP ${res.status})`;
    // The gateway's own wording for a dropped linked-device session is
    // cryptic ("Session ... not connected") — say what actually fixes it.
    const err = new Error(/not connected|not active|offline/i.test(msg)
      ? 'WhatsApp is disconnected — re-scan the QR code in MYAPI to reconnect the company number.'
      : `WhatsApp: ${msg}`);
    err.isWhatsApp = true; // safe to show the user as-is (see sendWhatsAppError)
    throw err;
  }
  return data;
}

// Best-effort WhatsApp alerts are deliberately not awaited (a slow gateway
// mustn't turn Save Order into a 504) — but on Vercel, work still running
// after the response is sent can be frozen mid-flight, silently dropping
// the message. waitUntil keeps the function alive until it settles. This is
// the same lookup @vercel/functions' waitUntil() does; outside Vercel the
// promise simply runs as normal.
function vercelWaitUntil(promise) {
  const ctx = globalThis[Symbol.for('@vercel/request-context')];
  const waitUntil = ctx && typeof ctx.get === 'function' && (ctx.get() || {}).waitUntil;
  if (typeof waitUntil === 'function') waitUntil(promise);
}
// One retry ~8s later: the gateway's linked-device session drops and
// reconnects roughly hourly, and a send landing in that gap used to be lost
// (only ~3 in 10 complaint confirmations arrived). Bad numbers aren't retried.
function sendWhatsAppInBackground(mobile, text, media, label) {
  const p = sendWhatsApp(mobile, text, media)
    .catch(async e => {
      if (/Invalid mobile/i.test(e.message)) throw e;
      console.warn(`WhatsApp (${label}) failed, retrying:`, e.message);
      await new Promise(r => setTimeout(r, 8000));
      return sendWhatsApp(mobile, text, media);
    })
    .catch(e => console.error(`WhatsApp (${label}) failed:`, e.message));
  vercelWaitUntil(p);
  return p;
}

// For sends a person is waiting on (Send OTP, mechanic list): wait only
// briefly. Resolves 'sent' if the gateway finishes within ~3.5s, otherwise
// 'pending' — the send keeps going in the background (waitUntil) instead of
// a spinner sitting through MYAPI's deliberate new-number pacing. A failure
// that comes back quickly (disconnected, bad number) is still thrown.
async function sendWhatsAppQuick(mobile, text, media, label, opts = {}) {
  const p = sendWhatsApp(mobile, text, media, MYAPI_SEND_TIMEOUT_MS, opts);
  vercelWaitUntil(p.catch(e => console.error(`WhatsApp (${label}) failed:`, e.message)));
  const sent = p.then(() => 'sent');
  sent.catch(() => {}); // a failure after the cut-off is logged above, not an unhandled rejection
  const pending = new Promise(resolve => setTimeout(() => resolve('pending'), 3500));
  return Promise.race([sent, pending]);
}

// Like sendServerError, but a failed WhatsApp send's own message is shown
// (it's our own wording, not an internal exception) so staff know to
// reconnect the gateway instead of seeing a generic "Something went wrong".
function sendWhatsAppError(res, err) {
  if (err && (err.isWhatsApp || /MYAPI|mobile number/i.test(err.message || ''))) {
    console.error(err.message);
    return res.status(502).json({ error: err.message });
  }
  sendServerError(res, err);
}

// Best guess at a WhatsApp media type for an uploaded file link — O2D's
// invoice field accepts either a photo or a PDF.
function whatsappMediaFor(url, fileName) {
  const isPdf = /\.pdf$/i.test(fileName || '');
  return isPdf
    ? { type: 'document', url, mimetype: 'application/pdf', fileName }
    : { type: 'image', url };
}

// ── App-wide key/value settings (e.g. the O2D team WhatsApp group id).
// Lazily created on first use, same self-healing pattern as o2d_dealers. ──
async function ensureAppSettingsTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS app_settings (
      setting_key VARCHAR(100) PRIMARY KEY,
      setting_value TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
}
async function getAppSetting(key) {
  try {
    const [rows] = await db.query('SELECT setting_value FROM app_settings WHERE setting_key=?', [key]);
    return rows[0] ? rows[0].setting_value : null;
  } catch (e) {
    if (e.code === 'ER_NO_SUCH_TABLE') return null;
    throw e;
  }
}
async function setAppSetting(key, value) {
  await ensureAppSettingsTable();
  await db.query(
    'INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)',
    [key, value]
  );
}

// WhatsApp gateway status + the groups the linked number is in — backs the
// admin "Team WhatsApp Group" picker on the O2D page.
app.get('/api/whatsapp/status', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { base, apiKey } = await myapiConfig();
    const r = await fetch(base, { headers: { 'X-API-Key': apiKey }, signal: AbortSignal.timeout(MYAPI_TIMEOUT_MS) });
    const data = await r.json().catch(() => ({}));
    res.json({ status: data.status || 'unknown', message: data.message || '' });
  } catch (err) { sendServerError(res, err); }
});
app.get('/api/whatsapp/groups', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { base, apiKey } = await myapiConfig();
    const r = await fetch(`${base}/groups`, { headers: { 'X-API-Key': apiKey }, signal: AbortSignal.timeout(MYAPI_TIMEOUT_MS) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = data.error || `HTTP ${r.status}`;
      return res.status(400).json({ error: /not connected/i.test(msg) ? 'WhatsApp is disconnected — re-scan the QR code in MYAPI first, then pick the group.' : msg });
    }
    const list = Array.isArray(data) ? data : (data.groups || []);
    res.json(list.map(g => ({ id: g.id || g.jid, name: g.subject || g.name || g.id })).filter(g => g.id));
  } catch (err) { sendServerError(res, err); }
});

const O2D_TEAM_GROUP_SETTING = 'o2d_team_whatsapp_group';
app.get('/api/o2d-fms/team-group', requireAuth, requireAdmin, async (req, res) => {
  try {
    const raw = await getAppSetting(O2D_TEAM_GROUP_SETTING);
    res.json(raw ? JSON.parse(raw) : { id: '', name: '' });
  } catch (err) { sendServerError(res, err); }
});
app.put('/api/o2d-fms/team-group', requireAuth, requireAdmin, async (req, res) => {
  try {
    const id = String(req.body.id || '').trim();
    const name = String(req.body.name || '').trim();
    if (id && !id.endsWith('@g.us')) return res.status(400).json({ error: 'That is not a WhatsApp group id' });
    await setAppSetting(O2D_TEAM_GROUP_SETTING, JSON.stringify({ id, name }));
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});
app.post('/api/o2d-fms/team-group/test', requireAuth, requireAdmin, async (req, res) => {
  try {
    const raw = await getAppSetting(O2D_TEAM_GROUP_SETTING);
    const group = raw ? JSON.parse(raw) : null;
    if (!group || !group.id) return res.status(400).json({ error: 'No team group selected yet' });
    await sendWhatsApp(group.id, '✅ AB INFOTECH Task Manager: new-order alerts will be posted in this group.');
    res.json({ success: true });
  } catch (err) { sendWhatsAppError(res, err); }
});


// Dashboard (?open=1): closed records only as a key stub — it lists open ones and
// just counts the closed. The O2D list was 735 KB, 229 of 246 orders closed, on
// every 5-min Dashboard refresh (Vercel CPU at 90%, 2026-10-27).
function fmsOpenOnly(list, stub) {
  return list.map(x => x.closed ? { ...stub(x), closed: true, stub: true } : x);
}


// NOTE (point 7): a "Spare In/Out Table" + "Item-Wise" report already exist
// in the frontend Reports tab (public/app.html, buildReportSpareTable /
// buildReportItemWise), built the same way — reshaping Step 3/Step 6 data
// already returned by GET /api/service-fms — so no separate endpoint is
// needed here.


// ── Check In/Out (step SFMS_N.inout) + cash approval for short pieces ──


// ══════════════════════════════════════════════════════
// O2D FMS — live-connected to the real "Order To Dispatch Fms" Google
// Sheet (tab "Master." — trailing dot; this is the customer's own
// production sheet, not our app's Google Sheet DB). The sheet also has a
// "Master" tab (no dot) with a fuller 21-step layout, but its data shows
// ~92% of orders never progressing past step 1 — it's a stalled/unused
// redesign. "Master." is the one actually driving the business: 77% of
// its orders (1803/2341) run all the way through step 9.
//
// Columns were verified two ways: reading the header row directly, and
// (because the header disagreed with itself for step 9 — its own labels
// call BE "Status" and BF "Loader Name") sampling hundreds of real data
// rows per column to see which one actually holds Yes/No values versus
// names. BF holds "Yes"/"No" and BE holds names — the header is wrong,
// the mapping below follows the data.
// ══════════════════════════════════════════════════════
// "Order To Dispatch Fms Erp" — this replaced the old '1pWxyrbDF...' workbook.
// Master. used to be a QUERY(IMPORTRANGE(...)) pulling live from a separate
// intake spreadsheet; that formula has been flattened to static values so
// this sheet is now self-contained (New Order appends straight into it, no
// other spreadsheet involved).
const O2D_SHEET_ID = (process.env.O2D_SHEET_ID || '').trim();
const o2dSheetId = () => O2D_SHEET_ID || O2D_MYSQL_SHEET; // no O2D_SHEET_ID → O2D lives in MySQL
const O2D_TAB = 'Master.';
const O2D_DATA_START_ROW = 7;
const O2D_LAST_COL = 'BM';

// doer + tat (the "Who"/"When" rows in Master.'s own header, rows 3 & 5)
const O2D_STEPS = [
  { n: 1, label: 'Accounts is ok or not', doer: 'Accountant', tat: '10 min', planned: 'T', actual: 'U', status: 'V',
    extra: [ { key: 'reason', col: 'W', label: 'Reason' } ] },
  { n: 2, label: 'Good Check', doer: 'Niranjan (Warehouse Manager)', tat: '10 min', planned: 'X', actual: 'Y', status: 'Z', timeDelay: 'AA', extra: [] },
  { n: 3, label: 'Call Made By CRM When Add More Order', doer: 'Kavita', tat: '10 min', planned: 'AB', actual: 'AC', status: 'AD', timeDelay: 'AE', extra: [] },
  { n: 4, label: 'Make Bill', doer: 'Accountant', tat: '10 min', planned: 'AF', actual: 'AG', status: 'AH', timeDelay: 'AI',
    // Bill detail columns live far from this step's own Planned/Actual/Status
    // block, at the very end of the sheet (BJ:BM) — everything else here
    // reads BJ/BK for display already; this is what actually WRITES them.
    extra: [
      { key: 'billNo', col: 'BJ', label: 'Bill No' },
      { key: 'billAmount', col: 'BK', label: 'Bill Amount' },
      { key: 'photoLink', col: 'BL', label: 'Invoice Photo' },
      { key: 'billDate', col: 'BM', label: 'Bill Date', isDate: true }
    ] },
  { n: 5, label: 'Goods Takeout and Photo', doer: 'Niranjan (Warehouse Manager)', tat: '30 min', planned: 'AJ', actual: 'AK', status: 'AL', timeDelay: 'AO',
    extra: [
      { key: 'doerName', col: 'AM', label: 'Doer Name' },
      { key: 'photo', col: 'AN', label: 'Photo (link)' }
    ] },
  { n: 6, label: 'Check physical stock with bill', doer: 'Aziz', tat: '10 min', planned: 'AP', actual: 'AQ', status: 'AR', timeDelay: 'AT',
    extra: [ { key: 'doerName', col: 'AS', label: 'Doer Name' } ] },
  { n: 7, label: 'Arrange Loader', doer: 'Kavita', tat: '10 min', planned: 'AU', actual: 'AV', status: 'AW', timeDelay: 'AX', extra: [] },
  { n: 8, label: 'In/ Out Entry', doer: 'Priyanka (SCCRR)', tat: '10 min', planned: 'AY', actual: 'AZ', status: 'BA', timeDelay: 'BB', extra: [] },
  { n: 9, label: 'Load Goods', doer: 'Niranjan (Warehouse Manager)', tat: '30 min', planned: 'BC', actual: 'BD', status: 'BE', timeDelay: 'BG',
    extra: [
      { key: 'loaderName', col: 'BF', label: 'Doer Name' },
      { key: 'deliveryBy', col: 'BI', label: 'Delivery By' }
    ] }
];

// ── O2D step doers — who's actually assigned to each of the 9 fixed steps.
// O2D_STEPS' own `doer` field is just a static role label ("Accountant",
// "Kavita"...); this layers real user assignments on top, same shape as the
// generic FMS system's fms_step_doers table.
async function ensureO2dStepDoersTable() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS o2d_step_doers (
      step_n INT NOT NULL,
      user_id INT NOT NULL,
      PRIMARY KEY (step_n, user_id)
    )
  `);
}
async function withO2dStepDoersTable(fn) {
  try { return await fn(); }
  catch (e) { if (e.code !== 'ER_NO_SUCH_TABLE') throw e; await ensureO2dStepDoersTable(); return await fn(); }
}

let _o2dStepDoersCache = null; // { map, ts } — step_n -> [{id,name}]
const O2D_STEP_DOERS_CACHE_TTL_MS = 60 * 1000;
async function getO2dStepDoersMap() {
  if (_o2dStepDoersCache && (Date.now() - _o2dStepDoersCache.ts) < O2D_STEP_DOERS_CACHE_TTL_MS) return _o2dStepDoersCache.map;
  const [rows] = await withO2dStepDoersTable(() => db.query(
    `SELECT osd.step_n, u.id, u.name FROM o2d_step_doers osd JOIN users u ON osd.user_id=u.id ORDER BY u.name`
  ));
  const map = {};
  rows.forEach(r => { (map[r.step_n] = map[r.step_n] || []).push({ id: r.id, name: r.name }); });
  _o2dStepDoersCache = { map, ts: Date.now() };
  return map;
}

// ── O2D step settings: name, role label and TAT per step, set by the admin in
// O2D → ⚙ → Steps & Doers (stored as JSON in app_settings 'o2d_step_cfg').
// Until an admin saves them once, the Google Sheet's own Planned columns are
// used as before; after that the app computes Planned itself:
//   step 1 = order time + TAT, step N = actual of step N-1 + TAT (clock time).
const O2D_STEP_CFG_KEY = 'o2d_step_cfg';
const O2D_TAT_MAX_MIN = 60 * 24 * 60; // 60 days
function tatTextToMin(t) {
  const m = /(\d+(?:\.\d+)?)\s*(min|minute|hr|hour|h|day|d)/i.exec(String(t || ''));
  if (!m) return null;
  const v = Number(m[1]), u = m[2].toLowerCase();
  return Math.round(u.startsWith('min') ? v : u.startsWith('h') ? v * 60 : v * 1440);
}
function tatMinToText(min) {
  if (min === null || min === undefined || min === '') return '';
  if (min > 0 && min % 1440 === 0) return `${min / 1440} day${min === 1440 ? '' : 's'}`;
  if (min > 0 && min % 60 === 0) return `${min / 60} hr`;
  return `${min} min`;
}
// 'YYYY-MM-DD HH:MM:SS' (the sheet's naive local time) + minutes → same format.
function addMinutesToSheetTime(s, min) {
  const t = Date.parse(String(s).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return '';
  return new Date(t + min * 60000).toISOString().slice(0, 19).replace('T', ' ');
}
let _o2dStepCfg = null; // { at, value }
async function getO2dStepCfg() {
  if (_o2dStepCfg && Date.now() - _o2dStepCfg.at < 60000) return _o2dStepCfg.value;
  let saved = null;
  try { const raw = await getAppSetting(O2D_STEP_CFG_KEY); saved = raw ? JSON.parse(raw) : null; } catch (e) { saved = null; }
  const steps = O2D_STEPS.map(sd => {
    const c = (saved && saved[sd.n]) || {};
    const tatMin = Number.isInteger(c.tatMin) ? c.tatMin : tatTextToMin(sd.tat);
    return {
      n: sd.n,
      label: (typeof c.label === 'string' && c.label.trim()) || sd.label,
      doer: typeof c.doer === 'string' ? c.doer : sd.doer,
      tatMin, tat: tatMinToText(tatMin), defaultLabel: sd.label
    };
  });
  const value = { custom: !!saved, steps };
  _o2dStepCfg = { at: Date.now(), value };
  return value;
}

app.get('/api/o2d-fms/step-doers', requireAuth, async (req, res) => {
  try {
    const [map, cfg] = await Promise.all([getO2dStepDoersMap(), getO2dStepCfg()]);
    const assignments = {};
    O2D_STEPS.forEach(s => { assignments[s.n] = map[s.n] || []; });
    res.json({ assignments, steps: cfg.steps, custom: cfg.custom });
  } catch (err) { sendServerError(res, err); }
});

app.put('/api/o2d-fms/step-doers', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { assignments, steps } = req.body; // assignments: { "1": [userId,...] }; steps: { "1": { label, doer, tatMin } }
    if (steps !== undefined) {
      if (!steps || typeof steps !== 'object') return res.status(400).json({ error: 'Invalid step settings' });
      const clean = {};
      for (const sd of O2D_STEPS) {
        const c = steps[sd.n];
        if (!c) continue;
        const tatMin = Number(c.tatMin);
        if (!Number.isInteger(tatMin) || tatMin < 1 || tatMin > O2D_TAT_MAX_MIN) {
          return res.status(400).json({ error: `Step ${sd.n}: TAT must be between 1 minute and 60 days` });
        }
        const label = String(c.label || '').trim().slice(0, 120);
        if (!label) return res.status(400).json({ error: `Step ${sd.n}: name is required` });
        clean[sd.n] = { label, doer: String(c.doer || '').trim().slice(0, 120), tatMin };
      }
      await setAppSetting(O2D_STEP_CFG_KEY, JSON.stringify(clean));
      _o2dStepCfg = null;
    }
    await ensureO2dStepDoersTable();
    await db.query('DELETE FROM o2d_step_doers');
    const rows = [];
    Object.entries(assignments || {}).forEach(([stepN, userIds]) => {
      (userIds || []).forEach(uid => rows.push([Number(stepN), Number(uid)]));
    });
    if (rows.length) await db.query('INSERT INTO o2d_step_doers (step_n, user_id) VALUES ?', [rows]);
    _o2dStepDoersCache = null;
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Sheet read is cached by version (see cachedBySheetVer near the top) — every
// write under /api/o2d-fms bumps it. Cloned: callers and the extras below
// mutate orders.
async function getO2dOrders() {
  const orders = await cachedBySheetVer('o2d', readO2dOrdersFromSheet, true);

  // Hold / app-side Cancel / dispatch videos (o2d_order_flags, o2d_media).
  let extras = { flagBy: {}, mediaBy: {} };
  try { extras = await getO2dOrderExtras(); } catch (e) { console.error('O2D extras:', e.message); }
  orders.forEach(o => {
    const f = extras.flagBy[o.orderNo];
    o.videos = extras.mediaBy[o.orderNo] || [];
    if (!f) return;
    if (Number(f.discount_pct) > 0) o.discountPct = Number(f.discount_pct);
    o.restartCount = f.restart_count || 0;
    // Shown on the Dashboard row — a restarted order comes back to every step's doer (client list 10-26 #4).
    if (o.restartCount && f.restarted_at) Object.assign(o, { restartedBy: f.restarted_by || '', restartedAt: f.restarted_at });
    if (f.carried_by) Object.assign(o, { carriedBy: f.carried_by, carriedSetBy: f.carried_set_by || '' });
    if (f.cancelled && !o.closed) { o.cancelled = true; o.closed = true; o.cancelledStepLabel = o.cancelledStepLabel || 'Cancelled'; }
    if (f.cancelled) Object.assign(o, { cancelReason: f.cancel_reason || '', cancelledBy: f.cancelled_by || '', cancelledAt: f.cancelled_at || '' });
    if (f.on_hold && !o.closed) Object.assign(o, { onHold: true, holdType: f.hold_type || 'other', holdReason: f.hold_reason || '', holdBy: f.hold_by || '', holdAt: f.hold_at || '' });
  });

  orders.reverse(); // newest first
  return orders;
}

async function readO2dOrdersFromSheet() {
  {
    const stepDoersMap = await getO2dStepDoersMap();
    const stepCfg = await getO2dStepCfg();
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    let result;
    for (let attempt = 0; ; attempt++) {
      try {
        result = await sheetsApi.spreadsheets.values.get({
          spreadsheetId: o2dSheetId(),
          range: `'${O2D_TAB}'!A${O2D_DATA_START_ROW}:${O2D_LAST_COL}`,
          valueRenderOption: 'UNFORMATTED_VALUE'
        });
        break;
      } catch (e) {
        const isRateLimit = e.code === 429 || (e.message || '').includes('Quota exceeded');
        if (!isRateLimit || attempt >= 2) throw e;
        await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
    const sheetRows = result.data.values || [];
    const lines = sheetRows.map((r, i) => {
      const rowNum = O2D_DATA_START_ROW + i;
      const get = col => r[colToIdx(col)];
      if (!get('R')) return null; // skip blank rows (Order Id is the unique key column)
      const line = {
        row: rowNum,
        timestamp: sfmsSerialToDate(get('A')),
        counterType: get('B') || '',
        counterName: get('C') || '',
        area: get('D') || '',
        dateToSend: get('E') ? sfmsSerialToDate(get('E')).split(' ')[0] : '',
        whenToSend: get('F') || '',
        channel: get('G') || '',
        deliverByTransport: get('H') || '',
        makePerformaInvoice: get('I') || '',
        orderBy: get('J') || '',
        paymentTerms: get('K') || '',
        remark: get('L') || '',
        productName: get('M') || '',
        rate: get('N') || '',
        qty: get('O') || '',
        isSample: get('P') || '',
        orderNo: get('Q') || '',
        orderId: get('R') || '',
        billNo: get('BJ') || '',
        amount: get('BK') || ''
      };
      line.steps = O2D_STEPS.map(sd => {
        const step = {
          planned: sd.planned ? sfmsSerialToDate(get(sd.planned)) : '',
          actual: sd.actual ? sfmsSerialToDate(get(sd.actual)) : '',
          status: get(sd.status) || ''
        };
        sd.extra.forEach(e => {
          const val = get(e.col);
          step[e.key] = e.isDate && typeof val === 'number' ? sfmsSerialToDate(val).split(' ')[0] : (val || '');
        });
        return step;
      });
      // TATs set in the app (⚙ → Steps & Doers) decide Planned once an admin has saved them —
      // always for the MySQL O2D sheet, which has no sheet formulas.
      if (stepCfg.custom || !O2D_SHEET_ID) {
        let base = line.timestamp;
        line.steps.forEach((st, idx) => {
          const tat = stepCfg.steps[idx] && stepCfg.steps[idx].tatMin;
          st.planned = base && tat ? addMinutesToSheetTime(base, tat) : '';
          base = st.actual || '';
        });
      }
      // A "No" answer (e.g. Accounts not ok, item Not Available) ends the
      // line right there — it doesn't count as clearing the step, and
      // nothing past it is expected to happen (see o.cancelled below).
      // cancelledStepLabel is exposed per-line (not just per-order) so
      // reports can say WHY a specific item was lost — Good Check for a
      // per-item "Not Available", or whichever order-level step actually
      // failed.
      let lineCurrentStep = 0, lineCancelled = false, lineCancelledStepLabel = '';
      for (let i = 0; i < line.steps.length; i++) {
        const s = line.steps[i];
        if (s.status === 'No') { lineCancelled = true; lineCancelledStepLabel = stepCfg.steps[i].label; break; }
        if (s.status) lineCurrentStep++; else break;
      }
      line.currentStep = lineCurrentStep;
      line.cancelled = lineCancelled;
      line.cancelledStepLabel = lineCancelledStepLabel;
      return line;
    }).filter(Boolean);

    // One order = one Order No., not one product row. A step is only
    // "done" for the order once every one of its product lines has it, and
    // the order's currentStep is bottlenecked by whichever line is furthest
    // behind — so a freshly added item (Add Order, step 3) correctly drags
    // the whole order back to "pending" on the steps it hasn't cleared,
    // while lines that already finished those steps keep their own data.
    const orderNos = [];
    const byOrderNo = {};
    lines.forEach(line => {
      if (!byOrderNo[line.orderNo]) { byOrderNo[line.orderNo] = []; orderNos.push(line.orderNo); }
      byOrderNo[line.orderNo].push(line);
    });

    const orders = orderNos.map(orderNo => {
      const group = byOrderNo[orderNo];
      const first = group[0];
      const o = {
        orderNo,
        rows: group.map(l => l.row),
        timestamp: group.map(l => l.timestamp).sort()[0],
        counterType: first.counterType,
        counterName: first.counterName,
        area: first.area,
        dateToSend: first.dateToSend,
        whenToSend: first.whenToSend,
        channel: first.channel,
        deliverByTransport: first.deliverByTransport,
        makePerformaInvoice: first.makePerformaInvoice,
        orderBy: first.orderBy,
        paymentTerms: first.paymentTerms,
        remark: first.remark,
        billNo: first.billNo,
        // Bill Amount is an order-level value the Accountant enters once (see
        // writeO2dStepForOrder) but gets written identically onto every
        // product-line row sharing this Order No — summing it across the
        // group was multiplying a 2-product order's real amount by 2x, a
        // 3-product order by 3x, etc. Every row in the group has the same
        // value, so just take one.
        amount: Number(first.amount) || 0,
        productName: group.length > 1 ? `${first.productName} +${group.length - 1} more` : first.productName,
        qty: group.reduce((sum, l) => sum + (Number(l.qty) || 0), 0),
        // availability = the raw Good Check (step 2) status for this line —
        // 'Yes'/'No'/'' — kept per product so other steps can show what was
        // picked instead of asking the per-item question again. cancelled
        // mirrors line.cancelled — this ONE item is done/excluded, not the
        // whole order (see the order-level cancel logic below).
        products: group.map(l => ({ row: l.row, orderId: l.orderId, productName: l.productName, rate: l.rate, qty: l.qty, isSample: l.isSample, currentStep: l.currentStep, cancelled: l.cancelled, cancelledStepLabel: l.cancelledStepLabel, availability: (l.steps[1] && l.steps[1].status) || '' }))
      };
      o.steps = O2D_STEPS.map((sd, idx) => {
        const lineSteps = group.map(l => l.steps[idx]);
        const allDone = lineSteps.every(s => s.status);
        const actuals = lineSteps.map(s => s.actual).filter(Boolean).sort();
        const step = {
          n: sd.n, label: stepCfg.steps[idx].label, doer: stepCfg.steps[idx].doer, tat: stepCfg.steps[idx].tat, doers: stepDoersMap[sd.n] || [],
          planned: lineSteps[0].planned,
          actual: allDone ? (actuals[actuals.length - 1] || '') : '',
          // Order-level steps (e.g. Accounts Yes/No) write the SAME status
          // to every line, so this preserves the real answer. Only Good
          // Check (per-item) can legitimately have lines that disagree —
          // some items available, some not, which is normal, not a whole-
          // order "No" — so a mix there just shows "Yes" (done); the real
          // per-item picture lives in each product's own `availability`,
          // and the cancel/continue decision below is made from each
          // line's own data, not this aggregate.
          status: allDone ? (lineSteps.every(s => s.status === lineSteps[0].status) ? lineSteps[0].status : 'Yes') : ''
        };
        sd.extra.forEach(e => {
          const withVal = lineSteps.find(s => s[e.key]);
          step[e.key] = withVal ? withVal[e.key] : '';
        });
        return step;
      });
      // The order's progress is bottlenecked by whichever of its STILL-
      // ACTIVE lines is furthest behind — a line "Not Available" at Good
      // Check (per-item, step index 1) is finished on its own and
      // shouldn't hold back other items that ARE available. Only when
      // every line ends up cancelled (nothing left to deliver at all)
      // does the whole order count as cancelled. A "No" on any OTHER step
      // still ends the whole order immediately — those write one shared
      // answer for every line (not a per-item one), so if any line
      // stopped there, they all did.
      const GOOD_CHECK_IDX = 1;
      const activeLines = group.filter(l => !l.cancelled);
      const orderLevelCancel = group.find(l => l.cancelled && l.currentStep !== GOOD_CHECK_IDX);
      let currentStep, cancelled = false, cancelledStepLabel = '';
      if (orderLevelCancel) {
        cancelled = true;
        currentStep = orderLevelCancel.currentStep;
        cancelledStepLabel = stepCfg.steps[currentStep].label;
      } else if (!activeLines.length) {
        cancelled = true;
        currentStep = GOOD_CHECK_IDX;
        cancelledStepLabel = stepCfg.steps[GOOD_CHECK_IDX].label;
      } else {
        currentStep = Math.min(...activeLines.map(l => l.currentStep));
      }
      o.currentStep = currentStep;
      o.cancelled = cancelled;
      o.cancelledStepLabel = cancelledStepLabel;
      o.closed = cancelled || currentStep === O2D_STEPS.length;
      return o;
    });

    return orders;
  }
}

app.get('/api/dash-ver', requireAuth, async (req, res) => {
  try { res.json({ v: await sheetVer('dash') }); } catch (err) { sendServerError(res, err); }
});

app.get('/api/o2d-fms', requireAuth, async (req, res) => {
  try {
    const open = req.query.open === '1';
    await sendCachedJson(res, open ? 'o2d:open' : 'o2d:all', 'o2d', async () => {
      const orders = await getO2dOrders();
      return open ? fmsOpenOnly(orders, o => ({ orderNo: o.orderNo })) : orders;
    });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the sheet with the service account.' });
    sendServerError(res, err);
  }
});

// ── New Order ── used to append to a separate intake spreadsheet that fed
// Master. via IMPORTRANGE; that formula is now flattened to static values
// (see O2D_SHEET_ID comment above), so new orders append straight into
// Master. itself — no other spreadsheet involved, and no import lag.

// ── Customer outstanding lookup (Tally debtors report sheet) ──
// Sheet has just [Party Name, Debit/Outstanding] rows — no credit limit column.
const O2D_DEBTORS_SHEET_ID = (process.env.O2D_DEBTORS_SHEET_ID || '').trim();
const O2D_DEBTORS_TAB = 'Sheet1';
let _debtorsCache = null; // { map, ts }
const DEBTORS_CACHE_TTL_MS = 10 * 60 * 1000; // sheet is a daily Tally export, no need to re-read often

async function getDebtorsMap() {
  if (!O2D_DEBTORS_SHEET_ID) return {};
  if (_debtorsCache && (Date.now() - _debtorsCache.ts) < DEBTORS_CACHE_TTL_MS) return _debtorsCache.map;
  try {
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
    let resp;
    for (let attempt = 0; ; attempt++) {
      try {
        resp = await sheetsApi.spreadsheets.values.get({
          spreadsheetId: O2D_DEBTORS_SHEET_ID,
          range: `${O2D_DEBTORS_TAB}!A1:B1000`
        });
        break;
      } catch (e) {
        const isRateLimit = e.code === 429 || (e.message || '').includes('Quota exceeded');
        if (!isRateLimit || attempt >= 2) throw e;
        await new Promise(r => setTimeout(r, 2000 * (attempt + 1)));
      }
    }
    const rows = resp.data.values || [];
    const map = {};
    let started = false; // rows before the ["", "Debit", "Credit"] header are report title/metadata, not data
    for (const row of rows) {
      if (!started) {
        if (row[1] === 'Debit') started = true;
        continue;
      }
      const name = (row[0] || '').trim();
      if (!name || name === 'Grand Total') continue;
      const num = parseFloat(String(row[1] || '').replace(/,/g, ''));
      if (!isNaN(num)) map[name.toLowerCase()] = { name, outstanding: num };
    }
    _debtorsCache = { map, ts: Date.now() };
    return map;
  } catch (e) {
    // Sheets API hiccup (rate limit etc.) — serve stale cache rather than failing outright, if we have one
    if (_debtorsCache) return _debtorsCache.map;
    throw e;
  }
}


// Order form dealer list: Tally debtors sheet + the ERP Dealer Master (not hidden).
// Either one alone is enough — a Sheets hiccup on a cold instance used to send an
// empty list and the form kept it all session (client 2026-11-04: "kai baar dealers ke naam nahi aate").
async function o2dCustomerNames() {
    const [deb, dm] = await Promise.allSettled([
      getDebtorsMap(),
      withDealerTables(() => db.query('SELECT counter_name FROM o2d_dealers WHERE hidden_at IS NULL')).then(([r]) => r)
    ]);
    if (deb.status === 'rejected' && dm.status === 'rejected') throw deb.reason;
    const byKey = new Map();
    if (deb.status === 'fulfilled') Object.values(deb.value).forEach(v => byKey.set(v.name.trim().toLowerCase(), v.name.trim()));
    if (dm.status === 'fulfilled') dm.value.forEach(r => { const n = String(r.counter_name || '').trim(); if (n && !byKey.has(n.toLowerCase())) byKey.set(n.toLowerCase(), n); });
    if (deb.status === 'rejected') console.error('customer-names: debtors sheet failed, Dealer Master only —', deb.reason && deb.reason.message);
    return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}
app.get('/api/o2d-fms/customer-names', requireAuth, async (req, res) => {
  try { res.json({ names: await o2dCustomerNames() }); } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// O2D DEALERS — profile (city/phone/credit limit/location/KYC) +
// payment-history rating, layered on top of the debtors sheet and
// the live order data. Both tables are lazily created on first write
// (mirrors the week_plans/app_settings self-healing pattern).
// ══════════════════════════════════════════════════════
async function ensureDealerTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS o2d_dealers (
      id INT AUTO_INCREMENT PRIMARY KEY,
      counter_name VARCHAR(255) NOT NULL UNIQUE,
      city VARCHAR(255),
      phone VARCHAR(50),
      credit_limit DECIMAL(12,2),
      location_lat DECIMAL(10,7),
      location_lng DECIMAL(10,7),
      location_address VARCHAR(500),
      kyc_aadhar_url VARCHAR(1000),
      kyc_pan_url VARCHAR(1000),
      kyc_gst_url VARCHAR(1000),
      kyc_shop_url VARCHAR(1000),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS o2d_dealer_payments (
      id INT AUTO_INCREMENT PRIMARY KEY,
      counter_name VARCHAR(255) NOT NULL,
      amount DECIMAL(12,2),
      due_date DATE,
      paid_date DATE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_counter (counter_name)
    )
  `);
}

async function withDealerTables(fn) {
  try {
    if (!_dealerDetailColsOk) await ensureDealerDetailCols();
    return await fn();
  } catch (e) {
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    await ensureDealerTables();
    await ensureDealerDetailCols();
    return await fn();
  }
}
// Dealer's own details, kept up to date by the salesman on each market visit
// (client, 2026-10-09: "jaisa employees ka banaya hai, aisa hi dealer ka" —
// owner, date of birth, address, location…). Same one dealer list, O2D → Dealers.
const DEALER_DETAIL_COLS = [['owner_name', 'VARCHAR(255)'], ['alt_phone', 'VARCHAR(50)'], ['area', 'VARCHAR(255)'], ['address', 'VARCHAR(1000)'],
  ['dob', 'DATE'], ['anniversary', 'DATE'], ['gst_no', 'VARCHAR(30)'], ['notes', 'VARCHAR(1000)'], ['details_updated_by', 'INT'], ['details_updated_at', 'DATETIME'],
  // credit_days: payment terms; tally_name: the party's name in Tally when it is written differently
  ['credit_days', 'INT'], ['tally_name', 'VARCHAR(255)'],
  // bilty: a sample bilty photo of an outstation dealer, so everyone knows which transport his goods go by (client 2026-10-24)
  ['bilty_url', 'VARCHAR(1000)'], ['bilty_transport', 'VARCHAR(255)'], ['bilty_updated_at', 'DATETIME'],
  // hidden_at: admin deleted the dealer from the list (client list 2026-10-26 #3) — a later O2D order brings him back
  ['hidden_at', 'DATETIME'], ['hidden_by', 'INT'],
  // owners_json: up to 4 owners [{name, relation, dob, anniversary}] — papa + bete, bhai-bhai partners (client video 2026-11-19).
  // owner_name / dob / anniversary keep owner #1 so greetings and old screens work as before.
  ['owners_json', 'TEXT']];
// Owners of a dealer row: the saved list, or owner #1 from the old columns.
function dealerOwners(row) {
  try { const a = JSON.parse(row.owners_json || 'null'); if (Array.isArray(a) && a.length) return a; } catch (e) { /* old row */ }
  return row.owner_name || row.dob || row.anniversary ? [{ name: row.owner_name || '', relation: '', dob: row.dob || '', anniversary: row.anniversary || '' }] : [];
}
let _dealerDetailColsOk = false;
async function ensureDealerDetailCols() {
  await addMissingColumns('o2d_dealers', DEALER_DETAIL_COLS);
  _dealerDetailColsOk = true;
}

// Tally dates come back as "DD-Mon-YY" / "DD-Mon-YYYY" (e.g. "29-Mar-16") —
// convert to a real Date so it can be compared/subtracted properly.
const TALLY_MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
function parseTallyDate(str) {
  const m = String(str || '').trim().match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (!m) return null;
  const month = TALLY_MONTHS[m[2].toLowerCase()];
  if (month === undefined) return null;
  let year = parseInt(m[3], 10);
  if (year < 100) year += year < 50 ? 2000 : 1900;
  const d = new Date(year, month, parseInt(m[1], 10));
  return isNaN(d.getTime()) ? null : d;
}
function toIsoDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
// A handful of older synced rows can still carry a plain "YYYY-MM-DD" date
// instead of Tally's own "DD-Mon-YY" — leftover from before the sync
// switched its sheet writes from USER_ENTERED to RAW (USER_ENTERED let
// Sheets auto-convert some date-shaped strings but not others, inconsistently).
function parseAnyDate(str) {
  const tally = parseTallyDate(str);
  if (tally) return tally;
  const m = String(str || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const d = new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  return isNaN(d.getTime()) ? null : d;
}

function computeDealerRating(payments) {
  if (!payments.length) return { stars: 0, label: null, total: 0, late: 0, avgLateDays: 0 };
  let late = 0, lateDaysSum = 0;
  for (const p of payments) {
    if (p.due_date && p.paid_date && p.paid_date > p.due_date) {
      late++;
      lateDaysSum += Math.round((new Date(p.paid_date) - new Date(p.due_date)) / 86400000);
    }
  }
  const total = payments.length;
  const onTimeRatio = (total - late) / total;
  const stars = Math.max(1, Math.round(onTimeRatio * 5));
  const label = stars >= 4 ? 'Good' : stars === 3 ? 'OK' : 'Risky';
  return { stars, label, total, late, avgLateDays: late > 0 ? Math.round(lateDaysSum / late) : 0 };
}

// Dealer directory lives under the same page as O2D FMS in the UI — admins
// always have it, everyone else needs 'o2d-fms' explicitly granted, same
// gate the Dealers tab itself lives behind. Previously these routes only
// checked the caller was logged in at all, exposing every dealer's credit
// limit, payment ledger and KYC document links to any employee.
async function canAccessDealers(req) {
  if (req.session.role === 'admin') return true;
  const [rows] = await db.query('SELECT page_access FROM users WHERE id=?', [req.session.userId]);
  const pages = parsePageAccess(rows[0] ? rows[0].page_access : null, req.session.role);
  // 'dealers' = Dealer Master page grant; O2D FMS still reads dealer data for its own screens.
  return pages.includes('dealers') || pages.includes('o2d-fms');
}
// Credit limit and payment history directly feed the automated credit-tier
// rating (computeCreditTier/computeDealerRating) — restrict those to admin
// only, distinct from the more permissive view/KYC/location actions above.
function canEditDealers(req) {
  return req.session.role === 'admin';
}

// Admin fixes a wrongly typed dealer name. Old orders in the sheet keep the old
// name, so it is kept as an alias that folds into the new one everywhere the
// Dealer list merges by name; the app's own tables move to the new name.
async function getDealerAliasMap() {
  try {
    const [rows] = await db.query('SELECT alias_key, counter_name FROM o2d_dealer_aliases');
    return Object.fromEntries(rows.map(r => [r.alias_key, r.counter_name]));
  } catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return {}; throw e; }
}
app.put('/api/o2d-fms/dealers/:name/rename', requireAuth, async (req, res) => {
  try {
    if (!canEditDealers(req)) return res.status(403).json({ error: 'Only Admin can change a dealer name' });
    const oldName = String(req.params.name || '').trim();
    const newName = String((req.body || {}).newName || '').trim().slice(0, 255);
    if (!oldName || !newName) return res.status(400).json({ error: 'Enter the new name' });
    if (oldName === newName) return res.json({ success: true });
    await db.query(`CREATE TABLE IF NOT EXISTS o2d_dealer_aliases (alias_key VARCHAR(191) PRIMARY KEY, counter_name VARCHAR(255) NOT NULL,
      created_by INT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    const [[clash]] = await withDealerTables(() => db.query('SELECT counter_name FROM o2d_dealers WHERE LOWER(counter_name)=LOWER(?) AND LOWER(counter_name)<>LOWER(?)', [newName, oldName]));
    if (clash) return res.status(400).json({ error: `A dealer named "${clash.counter_name}" already exists` });
    // One transaction: a failure half-way must not leave the dealer renamed
    // in some tables and not others.
    await withTx(async conn => {
      const [[row]] = await conn.query('SELECT counter_name FROM o2d_dealers WHERE LOWER(counter_name)=LOWER(?)', [oldName]);
      if (row) await conn.query('UPDATE o2d_dealers SET counter_name=? WHERE counter_name=?', [newName, row.counter_name]);
      else await conn.query('INSERT INTO o2d_dealers (counter_name) VALUES (?)', [newName]);
      const move = async (sql, params) => { try { await conn.query(sql, params); } catch (e) { if (e.code !== 'ER_NO_SUCH_TABLE') throw e; } };
      await move('UPDATE o2d_dealer_payments SET counter_name=? WHERE LOWER(counter_name)=LOWER(?)', [newName, oldName]);
      await move('UPDATE sales_counters SET counter_name=? WHERE LOWER(counter_name)=LOWER(?)', [newName, oldName]);
      await move('UPDATE sales_schedule SET dealer_name=? WHERE LOWER(dealer_name)=LOWER(?)', [newName, oldName]);
      await move('UPDATE dealer_onboardings SET shop_name=? WHERE LOWER(shop_name)=LOWER(?)', [newName, oldName]);
      // Old name (and anything that already pointed to it) now means the new one.
      await conn.query('UPDATE o2d_dealer_aliases SET counter_name=? WHERE LOWER(counter_name)=LOWER(?)', [newName, oldName]);
      await conn.query('DELETE FROM o2d_dealer_aliases WHERE alias_key=?', [newName.toLowerCase()]);
      await conn.query('INSERT INTO o2d_dealer_aliases (alias_key, counter_name, created_by) VALUES (?,?,?) ON DUPLICATE KEY UPDATE counter_name=VALUES(counter_name)',
        [oldName.toLowerCase().slice(0, 191), newName, req.session.userId]);
    });
    res.json({ success: true, name: newName });
  } catch (err) { sendServerError(res, err); }
});

app.get('/api/o2d-fms/dealers', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const [debtorsMap, dealerRows, paymentRows, orders, billsAgingByParty, tallyPaymentsByParty, tallyRatingByParty, ledgerBalancesByParty, vouchers] = await Promise.all([
      getDebtorsMap().catch(() => ({})), // dealer directory shouldn't 500 just because the debtors sheet hiccups — Outstanding just shows blank
      withDealerTables(() => db.query("SELECT d.*, DATE_FORMAT(d.hidden_at,'%Y-%m-%d %H:%i:%s') AS hidden_at_s, u.name AS details_by_name FROM o2d_dealers d LEFT JOIN users u ON u.id=d.details_updated_by")).then(([r]) => r),
      withDealerTables(() => db.query('SELECT * FROM o2d_dealer_payments ORDER BY due_date')).then(([r]) => r),
      getO2dOrders().catch(() => []), // dealer directory shouldn't 500 just because the orders sheet hiccups
      getBillsReceivableAgingByDealer().catch(() => ({})), // same — Tally sync sheet hiccup shouldn't break the whole page
      getTallyPaymentsByDealer().catch(() => ({})),
      getTallyPaymentPerformanceByDealer().catch(() => ({})),
      getLedgerBalancesByDealer().catch(() => ({})),
      getLedgerVouchers().catch(() => ({ byKey: {}, legIndex: {} }))
    ]);

    const byKey = {}; // lowercased counter name -> merged dealer record
    const aliasOf = await getDealerAliasMap();
    const dfl = (v, def) => v !== null && v !== undefined ? Number(v) : def;
    const ensure = (name) => {
      let key = name.trim().toLowerCase();
      if (!key) return null;
      if (aliasOf[key]) { name = aliasOf[key]; key = name.trim().toLowerCase(); }
      if (!byKey[key]) byKey[key] = { name: name.trim(), city: '', phone: '', creditLimit: DEALER_DEFAULT_CREDIT_LIMIT, creditDays: DEALER_DEFAULT_CREDIT_DAYS, outstanding: null,
        locationLat: null, locationLng: null, locationAddress: '', kyc: { aadhar: null, pan: null, gst: null, shop: null },
        lastOrder: null, payments: [] };
      return byKey[key];
    };

    Object.values(debtorsMap).forEach(v => { const d = ensure(v.name); if (d) d.outstanding = v.outstanding; });

    dealerRows.forEach(row => {
      const d = ensure(row.counter_name);
      if (!d) return;
      d.name = row.counter_name; // profile row is the authoritative display name/casing
      d.city = row.city || '';
      d.phone = row.phone || '';
      d.creditLimit = dfl(row.credit_limit, DEALER_DEFAULT_CREDIT_LIMIT);
      d.creditDays = dfl(row.credit_days, DEALER_DEFAULT_CREDIT_DAYS);
      d.tallyName = row.tally_name || '';
      d.locationLat = row.location_lat !== null ? Number(row.location_lat) : null;
      d.locationLng = row.location_lng !== null ? Number(row.location_lng) : null;
      d.locationAddress = row.location_address || '';
      d.kyc = { aadhar: row.kyc_aadhar_url || null, pan: row.kyc_pan_url || null, gst: row.kyc_gst_url || null, shop: row.kyc_shop_url || null };
      d.details = { ownerName: row.owner_name || '', altPhone: row.alt_phone || '', area: row.area || '', address: row.address || '',
        dob: row.dob || '', anniversary: row.anniversary || '', gstNo: row.gst_no || '', notes: row.notes || '',
        owners: dealerOwners(row), updatedAt: row.details_updated_at || '', updatedBy: row.details_by_name || '' };
      d.hiddenAt = row.hidden_at_s || '';
      d.bilty = row.bilty_url || row.bilty_transport ? { url: row.bilty_url || '', transport: row.bilty_transport || '', updatedAt: row.bilty_updated_at || '' } : null;
    });

    paymentRows.forEach(p => { const d = ensure(p.counter_name); if (d) d.payments.push(p); });

    // getO2dOrders() already groups by Order No. — just take each dealer's most recent
    orders.forEach(o => {
      if (!o.counterName) return;
      const d = ensure(o.counterName);
      if (!d) return;
      if (!d.lastOrder || o.timestamp > d.lastOrder.timestamp) {
        d.lastOrder = { timestamp: o.timestamp, orderNo: o.orderNo, qty: o.qty, amount: o.amount, area: o.area };
      }
    });

    // Only attaches aging to dealers we already know about (via debtors/
    // dealer profile/orders) — doesn't create new dealer rows just because
    // Tally has a party by that name; most Tally parties aren't O2D dealers.
    // Outstanding provisionally takes this (bill-wise, synced daily) over
    // the older Group Summary debtors sheet — but only provisionally: a
    // dealer whose invoices aren't tracked bill-by-bill in Tally has real
    // dues that never appear here at all, so the real Ledger Closing
    // Balance below (when available) overrides this with the true total.
    // The bucket breakdown itself stays as-is either way — it can only ever
    // reflect whatever portion was bill-tracked.
    // Tally party name -> dealers: the dealer's own name, or the Tally name
    // linked to it ("🔗 Tally naam jodo" on the Statement) when Tally spells it
    // differently. A linked name also matches a duplicate row with that name.
    const byTally = {};
    Object.values(byKey).forEach(d => { d.tallyKey = (d.tallyName || d.name).trim().toLowerCase(); (byTally[d.tallyKey] = byTally[d.tallyKey] || []).push(d); });
    const tallyDealers = key => byTally[key] || [];
    Object.values(billsAgingByParty).forEach(agg => {
      const key = agg.name.trim().toLowerCase();
      for (const d of tallyDealers(key)) { d.aging = { buckets: agg.buckets, total: agg.total, billCount: agg.count }; d.outstanding = agg.total; }
    });

    // Real ledger balance — the source of truth for Outstanding whenever
    // Tally has it, since it reflects the party's actual running account
    // regardless of bill-wise tracking. Wins over both the bill-wise total
    // above and the legacy debtors-sheet fallback.
    Object.values(ledgerBalancesByParty).forEach(lb => {
      const key = lb.name.trim().toLowerCase();
      for (const d of tallyDealers(key)) d.outstanding = lb.closingBalance;
    });

    // Tally's own "Bills Receivable" bill-wise matching turned out
    // unreliable both ways — some dealers carry years-old invoices that
    // were actually settled but never left the report (some 8+ years
    // overdue on a real sync), while others have genuinely-unpaid older
    // invoices that quietly drop OUT of the report even though the real
    // Ledger Closing Balance is well above the bill-wise total (confirmed
    // case: bill-wise showed one ₹17,500 invoice, real balance was
    // ₹29,221 — ₹11,721 of real debt Bills Receivable just didn't list).
    // Wherever this FY's actual vouchers are available for a dealer, our
    // own FIFO aging (computeFifoAging) replaces the bill-wise buckets
    // entirely instead of trying to patch or merely distrust them.
    Object.values(byKey).forEach(d => {
      const key = d.tallyKey;
      const ledger = ledgerBalancesByParty[key];
      const fifo = vouchers.legIndex[key] ? computeFifoAging(key, vouchers, ledger || null) : null;
      if (fifo && fifo.billCount) {
        d.aging = fifo;
      } else if (fifo) {
        d.aging = null; // vouchers exist this FY but nothing's actually open — trust that over stale bill-wise data
      }
      // else: no FY voucher data for this dealer at all — leave whatever bill-wise aging was set above as a fallback
    });

    // Outstanding = only bills past the dealer's credit days (client
    // 2026-10-24: "billed date ke 30 din baad hi outstanding mai aayega").
    // The full balance stays as outstandingAll. Needs bill-level (FIFO) data;
    // without it the full balance is shown as before.
    Object.values(byKey).forEach(d => {
      const open = d.aging && d.aging.openBills;
      if (d.outstanding == null || !open || d.outstanding <= 0) return;
      d.outstandingAll = d.outstanding;
      d.outstanding = Math.min(d.outstandingAll, Math.round(open.filter(b => b.daysOverdue > d.creditDays).reduce((s, b) => s + b.remaining, 0)));
    });

    // Same matching rule — only for dealers we already know, most recent 5.
    Object.entries(tallyPaymentsByParty).forEach(([key, list]) => {
      for (const d of tallyDealers(key)) d.tallyPayments = list.slice(-5).reverse();
    });

    const dealers = Object.values(byKey).map(d => {
      // Real Tally-derived on-time/late (bill-by-bill payments joined
      // against BillRegistry due dates) wins when there's enough of it to
      // mean something; otherwise falls back to manually logged payments.
      const tallyRating = tallyRatingByParty[d.tallyKey];
      const manualRating = computeDealerRating(d.payments);
      const rating = (tallyRating && tallyRating.total > 0) ? { ...tallyRating, source: 'tally' } : { ...manualRating, source: 'manual' };
      const creditTier = computeCreditTier(d.aging ? d.aging.buckets : {}, d.aging ? d.aging.total : 0, rating.source === 'tally' ? rating : null);
      const kycCount = Object.values(d.kyc).filter(Boolean).length;
      delete d.payments; delete d.tallyKey;
      // Bill-by-bill list was only needed for Outstanding above; the page never
      // reads it (~96 KB of the ~1.1 MB list, 2026-11-13). Statement has its own.
      if (d.aging && d.aging.openBills) { const { openBills, ...rest } = d.aging; d.aging = rest; }
      return { ...d, kycCount, rating, creditTier };
    }).filter(d => !d.hiddenAt || (d.lastOrder && String(d.lastOrder.timestamp) > d.hiddenAt)).sort((a, b) => a.name.localeCompare(b.name));

    res.json({ dealers });
  } catch (err) { sendServerError(res, err); }
});

// Command palette (UI Phase B): a few dealers by name / city / phone, straight
// from MySQL — no sheet reads, so typing in Ctrl+K stays cheap.
app.get('/api/quick-search', requireAuth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 60);
    if (q.length < 2 || !(await canAccessDealers(req))) return res.json({ dealers: [] });
    const safe = q.replace(/[\\%_]/g, '\\$&'); // LIKE wildcards typed by the user match literally
    const like = `%${safe}%`;
    const [rows] = await withDealerTables(() => db.query(
      'SELECT counter_name, city, phone FROM o2d_dealers WHERE counter_name LIKE ? OR city LIKE ? OR phone LIKE ? ORDER BY (counter_name LIKE ?) DESC, counter_name LIMIT 8',
      [like, like, like, `${safe}%`]));
    res.json({ dealers: rows.map(r => ({ name: r.counter_name, city: r.city || '', phone: r.phone || '' })) });
  } catch (err) { sendServerError(res, err); }
});

// One mobile = one dealer (client list 2026-10-26 #18: "duplicate dealer na bane, mobile number
// unique hai, vahan se check kar lo"). Returns the other dealer already holding this number
// (last 10 digits, phone or alt phone), or null. `except` = the dealer being saved.
async function dealerWithPhone(phone, except) {
  const n = sfmsNormalizeMobile(String(phone || '').trim());
  if (!n) return null;
  const last10 = n.slice(-10);
  const [rows] = await withDealerTables(() => db.query(
    `SELECT counter_name FROM o2d_dealers WHERE (RIGHT(REGEXP_REPLACE(COALESCE(phone,''),'[^0-9]',''),10)=? OR RIGHT(REGEXP_REPLACE(COALESCE(alt_phone,''),'[^0-9]',''),10)=?)
       AND hidden_at IS NULL AND LOWER(TRIM(counter_name))<>? LIMIT 1`, [last10, last10, String(except || '').trim().toLowerCase()]));
  return rows[0] ? rows[0].counter_name : null;
}
const dupPhoneMsg = (phone, other) => `This mobile (${phone}) already belongs to dealer "${other}" — do not create a new dealer, use that one (if it is wrong, correct that dealer's number first)`;
app.post('/api/o2d-fms/dealers', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const { name, city, phone } = req.body;
    if (!name || !name.trim()) return res.status(400).json({ error: 'Dealer name is required' });
    const other = phone ? await dealerWithPhone(phone, name) : null;
    if (other) return res.status(409).json({ error: dupPhoneMsg(phone, other) });
    await withDealerTables(() => db.query(
      'INSERT INTO o2d_dealers (counter_name, city, phone) VALUES (?,?,?) ON DUPLICATE KEY UPDATE city=VALUES(city), phone=VALUES(phone)',
      [name.trim(), city || null, phone || null]
    ));
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.put('/api/o2d-fms/dealers/:name', requireAuth, async (req, res) => {
  try {
    if (!canEditDealers(req)) return res.status(403).json({ error: 'Only admins can set a dealer\'s credit limit' });
    const name = req.params.name.trim();
    const { city, phone, creditLimit, creditDays } = req.body;
    if (creditLimit !== '' && creditLimit !== undefined && creditLimit !== null && !(Number(creditLimit) >= 0)) {
      return res.status(400).json({ error: 'Credit limit must be a non-negative number' });
    }
    if (creditDays !== undefined) {
      const cd = creditDays === '' || creditDays === null ? null : Number(creditDays);
      if (cd !== null && !(Number.isInteger(cd) && cd >= 0 && cd <= 365)) return res.status(400).json({ error: 'Credit days must be between 0 and 365' });
      await withDealerTables(async () => { await ensureDealerDetailCols(); await db.query('INSERT INTO o2d_dealers (counter_name, credit_days) VALUES (?,?) ON DUPLICATE KEY UPDATE credit_days=VALUES(credit_days)', [name, cd]); });
      if (creditLimit === undefined && city === undefined && phone === undefined) return res.json({ success: true });
    }
    await withDealerTables(() => db.query(
      `INSERT INTO o2d_dealers (counter_name, city, phone, credit_limit) VALUES (?,?,?,?)
       ON DUPLICATE KEY UPDATE
         city = COALESCE(VALUES(city), city),
         phone = COALESCE(VALUES(phone), phone),
         credit_limit = IF(?, VALUES(credit_limit), credit_limit)`,
      // creditLimit omitted entirely (e.g. the Statement's phone-only save)
      // keeps the existing limit; an explicit '' / null still clears it.
      [name, city || null, phone || null, (creditLimit === '' || creditLimit === undefined || creditLimit === null) ? null : Number(creditLimit), creditLimit !== undefined ? 1 : 0]
    ));
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.put('/api/o2d-fms/dealers/:name/details', requireAuth, async (req, res) => {
  try {
    // Client, 2026-10-16: only Admin edits a dealer's details; 2026-11-20: or the 'dealers-edit' Access tick (CRM).
    if (!canEditDealers(req) && !(await hasPageGrant(req, 'dealers-edit'))) return res.status(403).json({ error: 'Only Admin (or a user with "Dealer details edit" in Users → Access) can change dealer details' });
    const name = req.params.name.trim();
    const b = req.body || {};
    const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n) || null;
    const ymd = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? v : null;
    for (const k of ['dob', 'anniversary']) if (b[k] && !ymd(b[k])) return res.status(400).json({ error: 'Invalid date' });
    // Several owners (client video 2026-11-19) — owner #1 also goes to the old owner_name / dob / anniversary columns.
    let owners = null;
    if (Array.isArray(b.owners)) {
      owners = [];
      for (const o of b.owners.slice(0, 4)) {
        if (!o) continue;
        const ow = { name: str(o.name, 120) || '', relation: str(o.relation, 60) || '', dob: o.dob || '', anniversary: o.anniversary || '' };
        if ((ow.dob && !ymd(ow.dob)) || (ow.anniversary && !ymd(ow.anniversary))) return res.status(400).json({ error: `Invalid date${ow.name ? ' — ' + ow.name : ''}` });
        if (!ow.name && (ow.relation || ow.dob || ow.anniversary)) return res.status(400).json({ error: 'Enter a name for each owner' });
        if (ow.name) owners.push(ow);
      }
      const o1 = owners[0] || {};
      b.ownerName = o1.name || ''; b.dob = o1.dob || ''; b.anniversary = o1.anniversary || '';
    }
    const phone = str(b.phone, 50), alt = str(b.altPhone, 50);
    for (const p of [phone, alt]) if (p && !sfmsNormalizeMobile(p)) return res.status(400).json({ error: `Mobile number looks invalid: ${p}` });
    // Only a number that changed is checked — old duplicates (same phone under spelling variants) can still save their details.
    const [[cur]] = await withDealerTables(() => db.query('SELECT phone, alt_phone FROM o2d_dealers WHERE counter_name=?', [name]));
    const ten = v => String(v || '').replace(/\D/g, '').slice(-10);
    const had = new Set([cur && cur.phone, cur && cur.alt_phone].map(ten).filter(Boolean));
    for (const p of [phone, alt]) { const other = p && !had.has(ten(p)) ? await dealerWithPhone(p, name) : null; if (other) return res.status(409).json({ error: dupPhoneMsg(p, other) }); }
    const lat = Number(b.locationLat), lng = Number(b.locationLng);
    const hasLoc = b.locationLat != null && b.locationLat !== '' && isFinite(lat) && isFinite(lng) && (lat || lng);
    const vals = [str(b.ownerName, 255), phone, alt, str(b.city, 255), str(b.area, 255), str(b.address, 1000), ymd(b.dob), ymd(b.anniversary),
      str(b.gstNo, 30) && str(b.gstNo, 30).toUpperCase(), str(b.notes, 1000)];
    if (owners) await ensureDealerDetailCols();
    await withDealerTables(() => db.query(
      `INSERT INTO o2d_dealers (counter_name, owner_name, phone, alt_phone, city, area, address, dob, anniversary, gst_no, notes, details_updated_by, details_updated_at${owners ? ', owners_json' : ''}${hasLoc ? ', location_lat, location_lng' : ''})
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NOW()${owners ? ',?' : ''}${hasLoc ? ',?,?' : ''})
       ON DUPLICATE KEY UPDATE owner_name=VALUES(owner_name), phone=VALUES(phone), alt_phone=VALUES(alt_phone), city=VALUES(city), area=VALUES(area),
         address=VALUES(address), dob=VALUES(dob), anniversary=VALUES(anniversary), gst_no=VALUES(gst_no), notes=VALUES(notes),
         details_updated_by=VALUES(details_updated_by), details_updated_at=NOW()${owners ? ', owners_json=VALUES(owners_json)' : ''}${hasLoc ? ', location_lat=VALUES(location_lat), location_lng=VALUES(location_lng)' : ''}`,
      [name, ...vals, req.session.userId, ...(owners ? [JSON.stringify(owners)] : []), ...(hasLoc ? [lat, lng] : [])]));
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/o2d-fms/dealers/:name/kyc', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const name = req.params.name.trim();
    const { docType, image } = req.body;
    const colMap = { aadhar: 'kyc_aadhar_url', pan: 'kyc_pan_url', gst: 'kyc_gst_url', shop: 'kyc_shop_url' };
    const col = colMap[docType];
    if (!col) return res.status(400).json({ error: 'Invalid KYC document type' });
    if (!image) return res.status(400).json({ error: 'No image provided' });
    const link = await uploadPhotoToDrive(image, `${name}-kyc-${docType}-${Date.now()}.jpg`);
    await withDealerTables(() => db.query(
      `INSERT INTO o2d_dealers (counter_name, ${col}) VALUES (?,?) ON DUPLICATE KEY UPDATE ${col}=VALUES(${col})`,
      [name, link]
    ));
    res.json({ success: true, link });
  } catch (err) { sendServerError(res, err); }
});

// Admin "delete" from Dealer Master: the name also comes from Tally, O2D orders and
// onboarding, so the row is only hidden (hidden_at); a new O2D order after that shows him again.
app.delete('/api/o2d-fms/dealers/:name', requireAuth, async (req, res) => {
  try {
    if (!canEditDealers(req)) return res.status(403).json({ error: 'Only Admin can delete a dealer' });
    const name = req.params.name.trim();
    if (!name) return res.status(400).json({ error: 'Name is missing' });
    await withDealerTables(() => db.query('INSERT INTO o2d_dealers (counter_name, hidden_at, hidden_by) VALUES (?,NOW(),?) ON DUPLICATE KEY UPDATE hidden_at=NOW(), hidden_by=VALUES(hidden_by)', [name, req.session.userId]));
    console.log(`dealer "${name}" hidden by user ${req.session.userId}`);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// Bilty photo + transport name of an outstation dealer — same access as KYC.
// image is optional (only the transport name can be changed).
app.post('/api/o2d-fms/dealers/:name/bilty', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const name = req.params.name.trim();
    const { image } = req.body || {};
    const transport = String((req.body || {}).transport || '').trim().slice(0, 255) || null;
    if (!image && !transport) return res.status(400).json({ error: 'Add a bilty photo or the transport name' });
    const link = image ? await uploadPhotoToDrive(image, `${name}-bilty-${Date.now()}.jpg`) : null;
    await withDealerTables(() => db.query(
      `INSERT INTO o2d_dealers (counter_name, bilty_url, bilty_transport, bilty_updated_at) VALUES (?,?,?,NOW())
       ON DUPLICATE KEY UPDATE bilty_url=COALESCE(VALUES(bilty_url), bilty_url), bilty_transport=VALUES(bilty_transport), bilty_updated_at=NOW()`,
      [name, link, transport]
    ));
    res.json({ success: true, link });
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/o2d-fms/dealers/:name/location', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const name = req.params.name.trim();
    const { lat, lng, address } = req.body;
    await withDealerTables(() => db.query(
      `INSERT INTO o2d_dealers (counter_name, location_lat, location_lng, location_address) VALUES (?,?,?,?)
       ON DUPLICATE KEY UPDATE location_lat=VALUES(location_lat), location_lng=VALUES(location_lng), location_address=VALUES(location_address)`,
      [name, lat ?? null, lng ?? null, address || null]
    ));
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});


// Dealer statement as a PDF on WhatsApp (client, 2026-10-03). The browser
// builds the PDF (jsPDF) and posts it here; it's stored on Drive with a
// public link only so the WhatsApp gateway can fetch it, then sent as a
// document attachment.
app.post('/api/o2d-fms/dealers/:name/statement-whatsapp', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const name = req.params.name.trim();
    const { mobile, pdf, caption } = req.body;
    if (!mobile) return res.status(400).json({ error: 'Dealer WhatsApp number is required' });
    if (!/^data:application\/pdf;base64,/.test(pdf || '')) return res.status(400).json({ error: 'Statement PDF missing' });
    const safe = name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'Dealer';
    const fileName = `Statement-${safe}.pdf`;
    const url = await uploadPhotoToDrive(pdf, `${safe}-statement-${Date.now()}.pdf`, { public: true });
    const delivery = await sendWhatsAppQuick(mobile, String(caption || '').slice(0, 1000),
      { type: 'document', url, mimetype: 'application/pdf', fileName }, `statement ${name}`);
    res.json({ success: true, pending: delivery === 'pending' });
  } catch (err) {
    if (err.isWhatsApp) return sendWhatsAppError(res, err);
    sendServerError(res, err);
  }
});

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed PRICE LIST & CATALOGUE module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// Ajay (ajaykumarparwani@gmail.com, user id 9) + admins, per their request —
// not the generic page_access permission below since it's just these two.
function canEditPriceList(req) {
  return req.session.role === 'admin' || req.session.userId === 9;
}

// Whole-page viewing permission — admins and Ajay always have it (they can
// edit, so they can obviously view); everyone else needs 'price-catalogue'
// explicitly granted on the Access page.
async function canAccessPriceCatalogue(req) {
  if (canEditPriceList(req)) return true;
  const [rows] = await db.query('SELECT page_access FROM users WHERE id=?', [req.session.userId]);
  const pages = parsePageAccess(rows[0] ? rows[0].page_access : null, req.session.role);
  return pages.includes('price-catalogue');
}


// ── Stock (company appliance stock — fans, blenders etc.) ─────────────────




// ── FMS product name → stock item, fully automatic (client, 2026-10-03:


// ══════════════════════════════════════════════════════
// BILLS RECEIVABLE — read-only view of whatever the local Tally-sync
// script (tally-sync/) last wrote into its Google Sheet. This app can't
// reach Tally directly (it's on a different, local-only network), so
// this just displays the latest synced snapshot — same viewing
// permission as Price List & Catalogue.
// ══════════════════════════════════════════════════════
const BILLS_RECEIVABLE_SHEET_ID = (process.env.BILLS_RECEIVABLE_SHEET_ID || '').trim();
// ── Tally data straight from the Tally PC (client, 2026-10-17: "bina sheet ke
// direct"). tally-sync.js pushes every tab (same rows it used to write to the
// Google Sheet, header first) to /api/tally/push in parts; readers below go
// through tallyValuesGet(), which serves the latest pushed copy and falls
// back to the old sheet until the first push arrives. Auth = a key whose
// sha256 is in app_settings 'tally_push_key_hash' (no user login on that PC).
const TALLY_TABS = ['Sheet1', 'Payments', 'BillRegistry', 'LedgerBalances', 'SalesItems', 'PurchaseItems', 'LedgerVouchers', 'LedgerGroups'];
let _tallyTblOk = false;
async function tallyTables() {
  if (_tallyTblOk) return;
  await db.query(`CREATE TABLE IF NOT EXISTS tally_tabs (tab VARCHAR(40) PRIMARY KEY, batch_id BIGINT NOT NULL, row_count INT NOT NULL DEFAULT 0,
    synced_at DATETIME) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await db.query(`CREATE TABLE IF NOT EXISTS tally_rows (tab VARCHAR(40) NOT NULL, batch_id BIGINT NOT NULL, idx INT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (tab, batch_id, idx)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  await db.query(`CREATE TABLE IF NOT EXISTS tally_runs (id INT AUTO_INCREMENT PRIMARY KEY, ok TINYINT NOT NULL, message VARCHAR(2000),
    at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  _tallyTblOk = true;
}
async function tallyKeyOk(req) {
  const key = String(req.headers['x-tally-key'] || '');
  if (key.length < 20) return false;
  const want = await getAppSetting('tally_push_key_hash');
  return !!want && crypto.createHash('sha256').update(key).digest('hex') === want;
}
async function tallyValuesGet(range) {
  const m = /^'([^']+)'!A(\d+):/.exec(range);
  if (m && TALLY_TABS.includes(m[1])) {
    try {
      const [[t]] = await db.query('SELECT batch_id FROM tally_tabs WHERE tab=?', [m[1]]);
      if (t) {
        const [rows] = await db.query('SELECT data FROM tally_rows WHERE tab=? AND batch_id=? AND idx>=? ORDER BY idx', [m[1], t.batch_id, Number(m[2]) - 1]);
        return { data: { values: rows.map(r => JSON.parse(r.data)) } };
      }
    } catch (e) { if (e.code !== 'ER_NO_SUCH_TABLE') throw e; }
  }
  if (!BILLS_RECEIVABLE_SHEET_ID) return { data: { values: [] } };
  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  return sheetsApi.spreadsheets.values.get({ spreadsheetId: BILLS_RECEIVABLE_SHEET_ID, range });
}
// Tally answers from whatever company / period is open on that PC — on
// 2026-10-29 someone opened FY 25-26 and every bill came in 90+ days old
// (client: "last year ka data fetch kare hi nahi"). A dated tab whose newest
// row is over 45 days old is last year's books: refused, old data kept.
// Sheet1 goes first, so the run stops there and nothing else is replaced.
const TALLY_DATE_COL = { Sheet1: 2, Payments: 1, SalesItems: 2, LedgerVouchers: 1 };
async function tallyOldPeriodReject(tab, batch) {
  const [rows] = await db.query('SELECT data FROM tally_rows WHERE tab=? AND batch_id=? AND idx>0', [tab, batch]);
  let newest = 0;
  rows.forEach(r => { const d = parseAnyDate(JSON.parse(r.data)[TALLY_DATE_COL[tab]]); if (d && d.getTime() > newest) newest = d.getTime(); });
  if (!newest || Date.now() - newest <= 45 * 86400000) return '';
  return `Tally has an old year's data open (latest ${toIsoDate(new Date(newest))}) — open the current year (1-Apr to today) in Tally`;
}
// One part of a tab: { tab, batch, part, parts, offset, rows } — rows are arrays, row 0 of part 0 is the header.
app.post('/api/tally/push', async (req, res) => {
  try {
    if (!(await tallyKeyOk(req))) return res.status(401).json({ error: 'Wrong Tally key' });
    await tallyTables();
    const b = req.body || {};
    const tab = String(b.tab || ''), batch = Number(b.batch), part = Number(b.part), parts = Number(b.parts), offset = Number(b.offset) || 0;
    if (!TALLY_TABS.includes(tab) || !(batch > 0) || !(parts >= 1) || !(part >= 0 && part < parts) || !Array.isArray(b.rows)) return res.status(400).json({ error: 'Bad push' });
    const rows = b.rows.slice(0, 5000).map((r, i) => [tab, batch, offset + i, JSON.stringify((Array.isArray(r) ? r : []).map(v => v == null ? '' : String(v)))]);
    if (rows.length) await db.query('INSERT INTO tally_rows (tab, batch_id, idx, data) VALUES ? ON DUPLICATE KEY UPDATE data=VALUES(data)', [rows]);
    if (part === parts - 1) {
      // Only switch to the new copy when it is complete and looks sane — a
      // half-sent or broken export must not replace good data. Parts arrive
      // in order, so the last part's offset + length is the full row count.
      const expected = offset + rows.length;
      const [[c]] = await db.query('SELECT COUNT(*) AS n FROM tally_rows WHERE tab=? AND batch_id=?', [tab, batch]);
      const got = Number(c.n) || 0;
      const [[head]] = await db.query('SELECT data FROM tally_rows WHERE tab=? AND batch_id=? AND idx=0', [tab, batch]);
      const [[prev]] = await db.query('SELECT row_count FROM tally_tabs WHERE tab=?', [tab]);
      let reject = '';
      if (got !== expected) reject = `incomplete push (${got} of ${expected} rows arrived)`;
      else if (!head || !JSON.parse(head.data).some(v => String(v).trim())) reject = 'header row is empty';
      else if (prev && prev.row_count > 50 && got < prev.row_count * 0.1 && !b.allowShrink) reject = `only ${got} rows (last time ${prev.row_count}) — looks like a broken export`;
      else if (TALLY_DATE_COL[tab] !== undefined) reject = await tallyOldPeriodReject(tab, batch);
      if (reject) {
        await db.query('DELETE FROM tally_rows WHERE tab=? AND batch_id=?', [tab, batch]);
        console.error(`Tally push ${tab} rejected:`, reject);
        return res.status(409).json({ error: `${tab}: ${reject} — old data kept` });
      }
      await withTx(async conn => {
        await conn.query('INSERT INTO tally_tabs (tab, batch_id, row_count, synced_at) VALUES (?,?,?,NOW()) ON DUPLICATE KEY UPDATE batch_id=VALUES(batch_id), row_count=VALUES(row_count), synced_at=NOW()', [tab, batch, got]);
        await conn.query('DELETE FROM tally_rows WHERE tab=? AND batch_id<>?', [tab, batch]);
      });
      if (tab === 'Sheet1') _billsReceivableCache = null;
    }
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});
// Current copy of one tab (the Tally PC merges BillRegistry with it).
app.get('/api/tally/tab/:tab', async (req, res) => {
  try {
    if (!(await tallyKeyOk(req))) return res.status(401).json({ error: 'Wrong Tally key' });
    if (!TALLY_TABS.includes(req.params.tab)) return res.status(400).json({ error: 'Unknown tab' });
    const r = await tallyValuesGet(`'${req.params.tab}'!A1:Z200000`).catch(() => ({ data: { values: [] } }));
    res.json({ values: r.data.values || [] });
  } catch (err) { sendServerError(res, err); }
});
// Every run reports how it went — even a failed one (Tally closed etc.).
app.post('/api/tally/log', async (req, res) => {
  try {
    if (!(await tallyKeyOk(req))) return res.status(401).json({ error: 'Wrong Tally key' });
    await tallyTables();
    const b = req.body || {};
    await db.query('INSERT INTO tally_runs (ok, message) VALUES (?,?)', [b.ok ? 1 : 0, String(b.message || '').slice(0, 2000)]);
    await db.query('DELETE FROM tally_runs WHERE id < (SELECT m FROM (SELECT MAX(id) - 200 AS m FROM tally_runs) x)');
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});
// For the app: when each tab last arrived and how the last runs went.
app.get('/api/tally/status', requireAuth, async (req, res) => {
  try {
    await tallyTables();
    const [tabs] = await db.query("SELECT tab, row_count, DATE_FORMAT(synced_at,'%Y-%m-%d %H:%i:%s') AS synced_at, TIMESTAMPDIFF(MINUTE, synced_at, NOW()) AS mins FROM tally_tabs ORDER BY tab");
    const [runs] = await db.query("SELECT ok, message, DATE_FORMAT(at,'%Y-%m-%d %H:%i:%s') AS at, TIMESTAMPDIFF(MINUTE, at, NOW()) AS mins FROM tally_runs ORDER BY id DESC LIMIT 10");
    res.json({ tabs, runs });
  } catch (err) { sendServerError(res, err); }
});

let _billsReceivableCache = null; // { bills, lastSynced, ts }
const BILLS_RECEIVABLE_CACHE_TTL_MS = 5 * 60 * 1000; // the local sync only writes at most a few times a day

async function getBillsReceivable() {
  if (_billsReceivableCache && (Date.now() - _billsReceivableCache.ts) < BILLS_RECEIVABLE_CACHE_TTL_MS) return _billsReceivableCache;
  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const r = await tallyValuesGet(`'Sheet1'!A2:H10000`);
  const rows = (r.data.values || []).filter(row => row[0]);
  const bills = rows.map(row => ({
    party: row[0] || '', billRef: row[1] || '', billDate: row[2] || '', dueDate: row[3] || '',
    amount: row[4] || '', daysOverdue: row[5] || '', bucket: row[6] || '', syncedAt: row[7] || ''
  }));
  const lastSynced = bills.reduce((max, b) => b.syncedAt > max ? b.syncedAt : max, '');
  _billsReceivableCache = { bills, lastSynced, ts: Date.now() };
  return _billsReceivableCache;
}

// Party names in Tally rarely match our counter names 100% — same
// case-insensitive-then-fuzzy approach used everywhere else dealer names
// get matched (debtors sheet, order history).
const BILLS_BUCKET_KEYS = ['<30', '30-45', '45-60', '60-90', '90+', 'Unknown'];

// Credit tier — prefers real bill-by-bill payment performance (on-time
// ratio, once there's enough of it) since that's a better trust signal
// than just "how old is what they currently owe"; falls back to the
// aging split (buckets/total) when there isn't enough payment history yet.
function computeCreditTier(buckets, total, tallyRating) {
  if (tallyRating && tallyRating.total >= 2) {
    const onTimeRatio = (tallyRating.total - tallyRating.late) / tallyRating.total;
    if (onTimeRatio === 1) return { tier: 'Diamond', icon: '💎', color: '#2563eb' };
    if (onTimeRatio >= 0.8) return { tier: 'Gold', icon: '🥇', color: '#d97706' };
    if (onTimeRatio >= 0.5) return { tier: 'Silver', icon: '🥈', color: '#6b7280' };
    return { tier: 'At Risk', icon: '⚠️', color: '#dc2626' };
  }
  if (!total) return null;
  const badShare = ((buckets['90+'] || 0) + (buckets['60-90'] || 0)) / total;
  if (badShare === 0) return { tier: 'Diamond', icon: '💎', color: '#2563eb' };
  if (badShare < 0.2) return { tier: 'Gold', icon: '🥇', color: '#d97706' };
  if (badShare < 0.5) return { tier: 'Silver', icon: '🥈', color: '#6b7280' };
  return { tier: 'At Risk', icon: '⚠️', color: '#dc2626' };
}

async function getBillsReceivableAgingByDealer() {
  const { bills } = await getBillsReceivable();
  const byParty = {}; // lowercased party name -> { buckets, total, count }
  bills.forEach(b => {
    const key = b.party.trim().toLowerCase();
    if (!key) return;
    if (!byParty[key]) byParty[key] = { name: b.party.trim(), buckets: {}, total: 0, count: 0 };
    const bucket = BILLS_BUCKET_KEYS.includes(b.bucket) ? b.bucket : 'Unknown';
    const amt = Number(b.amount) || 0;
    byParty[key].buckets[bucket] = (byParty[key].buckets[bucket] || 0) + amt;
    byParty[key].total += amt;
    byParty[key].count += 1;
  });
  return byParty;
}

// Ledger Closing Balance — the party's real running account balance,
// straight from Tally, independent of whether entries were ever tracked
// bill-by-bill. Bills Receivable only lists bills that WERE entered
// bill-wise; a dealer with older "on account" invoices has real dues that
// never show up there, which used to leave Outstanding silently stuck on
// a stale manual number for exactly those dealers. This is the source of
// truth for the total; Bills Receivable is still used for the aging-bucket
// breakdown (best-effort, only covers whatever portion was bill-tracked).
let _ledgerBalancesCache = null; // { byParty, ts }
const LEDGER_BALANCES_CACHE_TTL_MS = 5 * 60 * 1000;
async function getLedgerBalancesByDealer() {
  if (_ledgerBalancesCache && (Date.now() - _ledgerBalancesCache.ts) < LEDGER_BALANCES_CACHE_TTL_MS) return _ledgerBalancesCache.byParty;
  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const r = await tallyValuesGet(`'LedgerBalances'!A2:D10000`).catch(() => ({ data: { values: [] } })); // tab may not exist yet on an older sync
  const byParty = {}; // lowercased party name -> { name, closingBalance, syncedAt, drCr }
  (r.data.values || []).forEach(row => {
    const name = (row[0] || '').trim();
    if (!name) return;
    // drCr is '' on syncs older than the column — treated as Dr (the normal case for a debtor)
    byParty[name.toLowerCase()] = { name, closingBalance: Number(row[1]) || 0, syncedAt: row[2] || '', drCr: (row[3] || '').trim() };
  });
  _ledgerBalancesCache = { byParty, ts: Date.now() };
  return byParty;
}

// Item-wise breakup of each Sales invoice — synced alongside Payments (same
// Day Book response, just the Sales vouchers instead of Receipts). Keyed by
// party+billRef so the Statement modal can show what's actually in a bill
// when it's clicked. Bill Ref here is the Sales voucher's own number, which
// is what Bills Receivable's Bill Ref defaults to unless a bill was given a
// separate manual reference — most won't be, but a bill with no matching
// items just means that one wasn't found under this assumption.
let _salesItemsCache = null; // { byKey, ts }
const SALES_ITEMS_CACHE_TTL_MS = 5 * 60 * 1000;
async function getSalesItemsByBillKey() {
  if (_salesItemsCache && (Date.now() - _salesItemsCache.ts) < SALES_ITEMS_CACHE_TTL_MS) return _salesItemsCache.byKey;
  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const r = await tallyValuesGet(`'SalesItems'!A2:H100000`).catch(() => ({ data: { values: [] } })); // tab may not exist yet on an older sync
  const byKey = {}; // "party|||billref" (lowercased party) -> [{itemName, qty, rate, amount}]
  (r.data.values || []).forEach(row => {
    const party = (row[0] || '').trim(), billRef = (row[1] || '').trim();
    if (!party || !billRef) return;
    const key = `${party.toLowerCase()}|||${billRef}`;
    if (!byKey[key]) byKey[key] = [];
    byKey[key].push({ itemName: row[3] || '', qty: row[4] || '', rate: row[5] || '', amount: Number(row[6]) || 0 });
  });
  _salesItemsCache = { byKey, ts: Date.now() };
  return byKey;
}

// Every ledger leg of every voucher in the current financial year (the
// sync's "LedgerVouchers" tab, from a date-bound Voucher Collection).
// Grouped by voucher, plus an index from party name → the vouchers that
// party appears in, so one dealer's ledger can be rebuilt Tally-style.
let _ledgerVouchersCache = null; // { byKey, legIndex, ts }
const LEDGER_VOUCHERS_CACHE_TTL_MS = 5 * 60 * 1000;
async function getLedgerVouchers() {
  if (_ledgerVouchersCache && (Date.now() - _ledgerVouchersCache.ts) < LEDGER_VOUCHERS_CACHE_TTL_MS) return _ledgerVouchersCache;
  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const r = await tallyValuesGet(`'LedgerVouchers'!A2:G200000`).catch(() => ({ data: { values: [] } })); // tab may not exist yet on an older sync
  const byKey = {};    // voucher key -> { date, vchType, vchNo, legs: [{ ledgerName, ledgerKey, amount }] }
  const legIndex = {}; // lowercased ledger name -> Set of voucher keys
  (r.data.values || []).forEach(row => {
    const key = (row[0] || '').trim(), ledgerName = (row[4] || '').trim();
    const amount = Number(row[5]);
    if (!key || !ledgerName || !amount) return;
    if (!byKey[key]) byKey[key] = { date: row[1] || '', vchType: row[2] || '', vchNo: row[3] || '', legs: [] };
    const ledgerKey = ledgerName.toLowerCase();
    byKey[key].legs.push({ ledgerName, ledgerKey, amount });
    if (!legIndex[ledgerKey]) legIndex[ledgerKey] = new Set();
    legIndex[ledgerKey].add(key);
  });
  _ledgerVouchersCache = { byKey, legIndex, ts: Date.now() };
  return _ledgerVouchersCache;
}

function financialYearStartLabel(today) {
  const y = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  return `1-Apr-${String(y).slice(2)}`;
}
function financialYearStartDate(today) {
  const y = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  return new Date(y, 3, 1);
}

// One row per ledger leg of every voucher the party appears in this FY,
// date-sorted — the shared basis for both the Statement's running ledger
// and the FIFO aging below. Debit/Credit from the party's own leg (Tally
// export sign: negative = Dr, positive = Cr); Particulars = the biggest
// opposite leg of the same voucher (Sales A/c, Cash, a bank…).
function buildDealerFyRows(dealerKey, vouchers) {
  const keys = vouchers.legIndex[dealerKey] ? [...vouchers.legIndex[dealerKey]] : [];
  const rows = [];
  keys.forEach(k => {
    const v = vouchers.byKey[k];
    const partyLegs = v.legs.filter(l => l.ledgerKey === dealerKey);
    const others = v.legs.filter(l => l.ledgerKey !== dealerKey).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
    partyLegs.forEach(pl => {
      rows.push({
        date: v.date, vchType: v.vchType, vchNo: v.vchNo,
        particulars: others[0] ? others[0].ledgerName : v.vchType,
        debit: pl.amount < 0 ? -pl.amount : 0,
        credit: pl.amount > 0 ? pl.amount : 0
      });
    });
  });
  rows.sort((a, b) => {
    const da = parseAnyDate(a.date), db = parseAnyDate(b.date);
    if (da && db && da - db !== 0) return da - db;
    return (parseInt(a.vchNo, 10) || 0) - (parseInt(b.vchNo, 10) || 0);
  });
  return rows;
}

// A party's FY ledger the way Tally's "Ledger Vouchers" screen shows it:
// running balance from an opening balance derived as closing − FY net.
function buildDealerFyLedger(dealerKey, vouchers, ledgerBalance) {
  const rows = buildDealerFyRows(dealerKey, vouchers);
  const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
  const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
  // Our convention here: positive balance = Dr (dealer owes us), negative = Cr (advance).
  const closing = ledgerBalance
    ? (ledgerBalance.drCr === 'Cr' ? -ledgerBalance.closingBalance : ledgerBalance.closingBalance)
    : null;
  const openingKnown = closing !== null;
  const opening = openingKnown ? closing - (totalDebit - totalCredit) : 0;
  let bal = opening;
  rows.forEach(r => { bal += r.debit - r.credit; r.balance = bal; });
  return { fyLabel: `${financialYearStartLabel(new Date())} to today`, opening, openingKnown, closing, totalDebit, totalCredit, rows };
}

function bucketForDays(days) {
  if (days < 30) return '<30';
  if (days < 45) return '30-45';
  if (days < 60) return '45-60';
  if (days < 90) return '60-90';
  return '90+';
}

// FIFO-based aging — replaces trusting Tally's own "Bills Receivable"
// bill-wise matching, which turned out unreliable in a very concrete way:
// a dealer's older Sales invoices can drop out of that report through
// Tally's own internal allocation without actually being paid off, while
// newer ones that ARE settled still show. Real example that surfaced this:
// a dealer's Bills Receivable showed only their latest ₹17,500 invoice as
// outstanding, but their real Ledger Closing Balance was ₹29,221 — ₹11,721
// of genuinely unpaid older invoices were simply missing from that report.
// This instead walks every Sales (debit) and Receipt (credit) for the
// party this FY in date order and applies each payment against the
// OLDEST still-open invoice first — the exact manual method used to
// hand-verify that mismatch. The FY's derived opening balance (if
// positive) is treated as the very first, oldest "bill" so it's the
// first thing paid down, same as it would be in reality.
function computeFifoAging(dealerKey, vouchers, ledgerBalance) {
  const rows = buildDealerFyRows(dealerKey, vouchers);
  const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
  const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
  const closing = ledgerBalance
    ? (ledgerBalance.drCr === 'Cr' ? -ledgerBalance.closingBalance : ledgerBalance.closingBalance)
    : null;
  const opening = closing !== null ? closing - (totalDebit - totalCredit) : 0;

  // rawDate/vchNo/vchType kept alongside the parsed Date so the caller can
  // show WHICH bill is still open (Statement's "Open Bills" list), not just
  // the aggregate bucket totals.
  const openBills = [];
  if (opening > 0.5) {
    openBills.push({ date: financialYearStartDate(new Date()), rawDate: financialYearStartLabel(new Date()), remaining: opening, vchNo: '', vchType: 'Opening Balance' });
  }
  // A payment with no open bill left (an advance, a negative opening, or a
  // receipt Tally lists before the same-day invoice) is carried forward onto
  // the next bills — dropping it showed fully paid dealers as owing (A.S
  // Electricals, 2026-10-24: ₹7,350 paid with bill 186 on 29-Apr reappeared
  // as bills 717/920/1180 "open").
  let advance = opening < -0.5 ? -opening : 0;
  rows.forEach(r => {
    if (r.debit > 0.5) {
      const applied = Math.min(advance, r.debit);
      advance -= applied;
      openBills.push({ date: parseAnyDate(r.date) || financialYearStartDate(new Date()), rawDate: r.date, remaining: r.debit - applied, vchNo: r.vchNo, vchType: r.vchType });
    } else if (r.credit > 0.5) {
      let toApply = r.credit;
      for (const bill of openBills) {
        if (toApply <= 0.5) break;
        if (bill.remaining <= 0.5) continue;
        const applied = Math.min(bill.remaining, toApply);
        bill.remaining -= applied;
        toApply -= applied;
      }
      advance += toApply;
    }
  });

  const today = new Date();
  const buckets = {};
  let total = 0, billCount = 0;
  const openBillsList = [];
  openBills.forEach(b => {
    if (b.remaining <= 0.5) return;
    const days = Math.max(0, Math.floor((today - b.date) / 86400000));
    const bucket = bucketForDays(days);
    buckets[bucket] = (buckets[bucket] || 0) + b.remaining;
    total += b.remaining;
    billCount++;
    openBillsList.push({ date: b.rawDate, vchNo: b.vchNo, vchType: b.vchType, remaining: b.remaining, daysOverdue: days, bucket });
  });
  return { buckets, total, billCount, openBills: openBillsList };
}

app.get('/api/o2d-fms/bills-receivable', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessPriceCatalogue(req))) return res.status(403).json({ error: 'You do not have access to this page' });
    const { bills, lastSynced } = await getBillsReceivable();
    res.json({ bills, lastSynced });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the Bills Receivable sheet with the service account.' });
    sendServerError(res, err);
  }
});

// Payment history — from the same Tally sync's "Payments" tab (Receipt
// vouchers, bill-wise allocated).
let _tallyPaymentsCache = null; // { byParty, ts }
const TALLY_PAYMENTS_CACHE_TTL_MS = 5 * 60 * 1000;
async function getTallyPaymentsByDealer() {
  if (_tallyPaymentsCache && (Date.now() - _tallyPaymentsCache.ts) < TALLY_PAYMENTS_CACHE_TTL_MS) return _tallyPaymentsCache.byParty;
  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const r = await tallyValuesGet(`'Payments'!A2:E20000`).catch(() => ({ data: { values: [] } })); // tab may not exist yet on an older sync
  const rows = (r.data.values || []).filter(row => row[0]);
  const byParty = {};
  rows.forEach(row => {
    const key = (row[0] || '').trim().toLowerCase();
    if (!key) return;
    if (!byParty[key]) byParty[key] = [];
    byParty[key].push({ paidDate: row[1] || '', billRef: row[2] || '', amount: Number(row[3]) || 0 });
  });
  _tallyPaymentsCache = { byParty, ts: Date.now() };
  return byParty;
}

// Dealer statement — every currently-outstanding bill plus every synced
// payment for one party, merged and date-sorted (most recent first), with
// the real Ledger Closing Balance as the header total. Not a byte-for-byte
// replica of Tally's own ledger screen (a bill that's already fully paid
// off drops out of Bills Receivable and we don't keep its amount anywhere
// once that happens) — it's everything the sync actually has on hand.
async function dealerTallyName(name) {
  try {
    await ensureDealerDetailCols();
    const [[r]] = await db.query('SELECT tally_name FROM o2d_dealers WHERE LOWER(counter_name)=LOWER(?)', [name]);
    return r && r.tally_name ? r.tally_name.trim() : '';
  } catch (e) { if (e.code === 'ER_NO_SUCH_TABLE') return ''; throw e; }
}
// "Bhagwati Electricals & Sainitary" vs Tally's "BHAGWATI SANITARY AND
// ELECTRICALS": same words in another order, a typo, "&" for "and". Compare
// the sorted words letter-pair by letter-pair (Dice score).
function tallyNameScore(a, b) {
  const norm = v => String(v || '').toLowerCase().replace(/&/g, ' and ').replace(/^\s*m\s*\/\s*s\.?\s*/, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter(w => w && !['and', 'the', 'ms', 'shri', 'shree', 'sri'].includes(w)).sort().join('');
  const x = norm(a), y = norm(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const pairs = t => { const m = new Map(); for (let i = 0; i < t.length - 1; i++) { const p = t.slice(i, i + 2); m.set(p, (m.get(p) || 0) + 1); } return m; };
  const px = pairs(x), py = pairs(y);
  let both = 0;
  px.forEach((n, p) => { both += Math.min(n, py.get(p) || 0); });
  return (2 * both) / (x.length + y.length - 2);
}
function tallyPartySuggestions(name, parties, n) {
  return parties.map(p => ({ name: p, score: tallyNameScore(name, p) })).filter(p => p.score >= 0.45)
    .sort((a, b) => b.score - a.score).slice(0, n).map(p => p.name);
}
// All Tally party names, for the link picker (search box).
app.get('/api/o2d-fms/tally-parties', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const ledger = await getLedgerBalancesByDealer();
    res.json({ parties: Object.values(ledger).map(l => l.name).sort((a, b) => a.localeCompare(b)) });
  } catch (err) { sendServerError(res, err); }
});
// Link a dealer to its Tally party name (empty = unlink).
app.put('/api/o2d-fms/dealers/:name/tally-name', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const name = String(req.params.name || '').trim();
    const tallyName = String((req.body || {}).tallyName || '').trim().slice(0, 255);
    if (!name) return res.status(400).json({ error: 'Dealer name missing' });
    if (tallyName) {
      const ledger = await getLedgerBalancesByDealer();
      if (!ledger[tallyName.toLowerCase()]) return res.status(400).json({ error: 'This name was not found in Tally — select it from the list' });
    }
    await withDealerTables(async () => {
      await ensureDealerDetailCols();
      await db.query('INSERT INTO o2d_dealers (counter_name, tally_name) VALUES (?,?) ON DUPLICATE KEY UPDATE tally_name=VALUES(tally_name)', [name, tallyName || null]);
    });
    _billsReceivableCache = null;
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.get('/api/o2d-fms/dealer-ledger', requireAuth, async (req, res) => {
  try {
    if (!(await canAccessDealers(req))) return res.status(403).json({ error: 'You do not have access to Dealers' });
    const name = (req.query.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    const tallyName = await dealerTallyName(name);
    // Due date = bill date + the dealer's Credit Days (client 2026-10-21); without
    // credit days set, the bill date as before.
    const [[cdRow]] = await withDealerTables(() => db.query('SELECT credit_days FROM o2d_dealers WHERE LOWER(counter_name)=LOWER(?)', [name]));
    const creditDays = cdRow && cdRow.credit_days != null ? Number(cdRow.credit_days) : DEALER_DEFAULT_CREDIT_DAYS;
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const dueByTerms = (billDate, sinceBill) => {
      const d = parseAnyDate(billDate);
      if (!d || creditDays == null) return { dueDate: billDate, daysOverdue: sinceBill };
      const due = new Date(d.getFullYear(), d.getMonth(), d.getDate() + creditDays);
      const today = new Date(Date.now() + 5.5 * 3600 * 1000);
      const late = Math.floor((Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()) - Date.UTC(due.getFullYear(), due.getMonth(), due.getDate())) / 86400000);
      return { dueDate: `${due.getDate()}-${MON[due.getMonth()]}-${String(due.getFullYear()).slice(2)}`, daysOverdue: Math.max(0, late) };
    };
    const key = (tallyName || name).toLowerCase();
    const [{ bills }, paymentsByParty, ledgerByParty, itemsByKey, vouchers] = await Promise.all([
      getBillsReceivable(),
      getTallyPaymentsByDealer(),
      getLedgerBalancesByDealer(),
      getSalesItemsByBillKey(),
      getLedgerVouchers().catch(() => ({ byKey: {}, legIndex: {} }))
    ]);
    // Bills Receivable is a running list of everything Tally still calls
    // "outstanding" — including invoices from before bill-by-bill tracking
    // started, which were settled without ever being matched back to a
    // specific bill in Tally and so never actually left the report (some
    // sit there 8+ years overdue, confirmed on a real sync). Those also
    // predate the current-FY Voucher Collection, so they never have item
    // data either. Scoping "open bills" to the current financial year
    // keeps this list to invoices the sync can actually back up, and lines
    // it up with the Ledger section above (same FY window).
    const fyStart = financialYearStartDate(new Date());
    const dealerBills = bills.filter(b => {
      if (b.party.trim().toLowerCase() !== key) return false;
      const d = parseAnyDate(b.billDate);
      return d && d >= fyStart;
    });
    const payments = paymentsByParty[key] || [];
    const ledger = ledgerByParty[key] || null;
    const fyLedger = buildDealerFyLedger(key, vouchers, ledger);

    // Open Bills: FIFO-derived (same engine as the dealers-list aging), not
    // Tally's own Bills Receivable — that report has proven unreliable bill-
    // wise (see computeFifoAging's comment: real invoices silently drop out
    // of it without actually being paid). Falls back to Bills Receivable only
    // when this dealer has no FY voucher data synced yet at all.
    const fifo = vouchers.legIndex[key] ? computeFifoAging(key, vouchers, ledger) : null;
    const openBillEntries = fifo
      ? fifo.openBills.map(b => ({ type: 'bill', date: b.date, ref: b.vchNo, amount: b.remaining, ...dueByTerms(b.date, b.daysOverdue), bucket: b.bucket, items: itemsByKey[`${key}|||${b.vchNo}`] || null }))
      : dealerBills.map(b => ({ type: 'bill', date: b.billDate, ref: b.billRef, amount: Number(b.amount) || 0, ...(creditDays != null ? dueByTerms(b.billDate, b.daysOverdue) : { dueDate: b.dueDate, daysOverdue: b.daysOverdue }), bucket: b.bucket, items: itemsByKey[`${key}|||${b.billRef}`] || null }));

    const entries = [
      ...openBillEntries,
      ...payments.map(p => ({ type: 'payment', date: p.paidDate, ref: p.billRef, amount: p.amount }))
    ];
    entries.sort((a, b) => {
      const da = parseAnyDate(a.date), db = parseAnyDate(b.date);
      if (da && db) return db - da;
      if (da) return -1;
      if (db) return 1;
      return 0;
    });

    const matched = !!(ledger || vouchers.legIndex[key] || dealerBills.length || payments.length);
    res.json({
      name,
      tallyName: tallyName || '',
      creditDays,
      // nothing in Tally under this name: suggest the closest Tally parties to link
      tallySuggestions: matched ? [] : tallyPartySuggestions(name, Object.values(ledgerByParty).map(l => l.name), 6),
      outstanding: ledger ? ledger.closingBalance : null,
      // past-due part (bill date + credit days gone) of the open bills
      dueOutstanding: Math.round(openBillEntries.filter(b => b.daysOverdue > 0).reduce((s, b) => s + b.amount, 0)),
      syncedAt: ledger ? ledger.syncedAt : (dealerBills[0] ? dealerBills[0].syncedAt : null),
      billCount: openBillEntries.length,
      paymentCount: payments.length,
      entries,
      ledger: fyLedger
    });
  } catch (err) {
    sendServerError(res, err);
  }
});

// Real on-time/late rating from Tally — joins each payment (Payments tab,
// bill-by-bill now that billing is done that way) against the bill's due
// date (BillRegistry tab, which keeps remembering it even after the bill
// is paid off and drops out of Bills Receivable). Reuses
// computeDealerRating() with the same {due_date, paid_date} shape the
// manual Log Payment feature already produces.
let _tallyRatingCache = null; // { byParty, ts }
async function getTallyPaymentPerformanceByDealer() {
  if (_tallyRatingCache && (Date.now() - _tallyRatingCache.ts) < TALLY_PAYMENTS_CACHE_TTL_MS) return _tallyRatingCache.byParty;
  const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets.readonly']);
  const [registryResp, paymentsResp] = await Promise.all([
    tallyValuesGet(`'BillRegistry'!A2:D100000`).catch(() => ({ data: { values: [] } })),
    tallyValuesGet(`'Payments'!A2:E100000`).catch(() => ({ data: { values: [] } }))
  ]);
  const dueDateByBill = new Map(); // "party|||billref" -> due date string
  (registryResp.data.values || []).forEach(row => {
    if (!row[0] || !row[1]) return;
    dueDateByBill.set(`${row[0].trim().toLowerCase()}|||${row[1].trim()}`, row[3] || '');
  });

  const paymentsByParty = {};
  (paymentsResp.data.values || []).forEach(row => {
    const party = (row[0] || '').trim();
    const billRef = (row[2] || '').trim();
    if (!party || !billRef) return;
    const dueDateStr = dueDateByBill.get(`${party.toLowerCase()}|||${billRef}`);
    if (!dueDateStr) return; // this bill was never seen in Bills Receivable — can't tell if it was late
    const due = parseTallyDate(dueDateStr);
    const paid = parseTallyDate(row[1]);
    if (!due || !paid) return;
    const key = party.toLowerCase();
    if (!paymentsByParty[key]) paymentsByParty[key] = [];
    paymentsByParty[key].push({ due_date: toIsoDate(due), paid_date: toIsoDate(paid) });
  });

  const byParty = {};
  Object.entries(paymentsByParty).forEach(([key, payments]) => { byParty[key] = computeDealerRating(payments); });
  _tallyRatingCache = { byParty, ts: Date.now() };
  return byParty;
}

app.post('/api/o2d-fms/new-order', requireAuth, async (req, res) => {
  try {
    if (await hasPageDeny(req, 'form-o2d-order')) return res.status(403).json(FORM_DENIED);
    let {
      counterType, counterName, area, orderBy, paymentTerms, channel, remark,
      deliverByTransport, makePerformaInvoice, whenToSend, dateToSend, products
    } = req.body;
    if (!counterName || !Array.isArray(products) || !products.length) {
      return res.status(400).json({ error: 'Counter name and at least one product are required' });
    }
    const discountPct = parseO2dDiscountPct(req.body.discountPct);
    if (discountPct === null) return res.status(400).json({ error: 'CD / Discount % must be between 0 and 50' });
    // Dealer must come from the list (client 2026-11-04: "type kar sake, dropdown se select mandatory").
    // A new dealer is added in Dealer Master / Onboarding first — it then shows in the list.
    const known = (await o2dCustomerNames()).find(n => n.toLowerCase() === String(counterName).trim().replace(/\s+/g, ' ').toLowerCase());
    if (!known) return res.status(400).json({ error: `"${String(counterName).trim()}" is not in the dealer list — select a dealer from the list. For a new dealer, add it to Dealer Master first.` });
    counterName = known; // the list's own spelling
    for (const p of products) {
      if (!p.productName || !p.qty) return res.status(400).json({ error: 'Each product needs a name and quantity' });
      if (!(Number(p.qty) > 0)) return res.status(400).json({ error: 'Quantity must be a positive number' });
      if (p.rate !== undefined && p.rate !== null && p.rate !== '' && !(Number(p.rate) >= 0)) return res.status(400).json({ error: 'Rate must be a non-negative number' });
    }

    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    // One New Order at a time: the free row is found by reading the sheet, so two
    // orders saved together would otherwise both pick it.
    const lockConn = await db.getConnection();
    let orderNo, rows;
    try {
    const [[lk]] = await lockConn.query("SELECT GET_LOCK('o2d_new_order', 20) AS ok");
    if (!lk || lk.ok !== 1) return res.status(503).json({ error: 'Another order is being saved right now — please click Save again in 1 minute' });

    // Order No. and Order Id are sequential ("Ord-1435", "Order-3074") —
    // read the sheet once, take the current max of each. The whole width (A:BM)
    // also gives the last row that holds ANYTHING: a row whose A:R was cleared
    // by hand still has the old order's step cells, and append() used to drop a
    // new order there — it then showed as already billed / at In-Out with the
    // old bill no. (Ord-0297 / 0298 on 2026-11-02).
    const allCols = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!A${O2D_DATA_START_ROW}:${O2D_LAST_COL}`, valueRenderOption: 'UNFORMATTED_VALUE'
    });
    const allRows = allCols.data.values || [];
    let maxOrderNo = 0, maxOrderId = 0, lastUsed = O2D_DATA_START_ROW - 1;
    allRows.forEach((r, i) => {
      const mNo = String(r[colToIdx('Q')] || '').match(/Ord-(\d+)/);
      const mId = String(r[colToIdx('R')] || '').match(/Order-(\d+)/);
      if (mNo) maxOrderNo = Math.max(maxOrderNo, parseInt(mNo[1], 10));
      if (mId) maxOrderId = Math.max(maxOrderId, parseInt(mId[1], 10));
      if (r.some(v => v !== '' && v != null)) lastUsed = O2D_DATA_START_ROW + i;
    });
    // Same dealer ordered in the last 30 min → ask before a second order (client 2026-11-04:
    // the list showed a new order late, so people filled the form again → duplicates).
    if (!req.body.allowDuplicate) {
      const nowS = sfmsDateToSerial(new Date()), key = String(counterName).trim().toLowerCase();
      const recent = allRows.filter(r => String(r[colToIdx('C')] || '').trim().toLowerCase() === key && typeof r[0] === 'number' && nowS - r[0] >= 0 && nowS - r[0] < 30 / 1440);
      if (recent.length) {
        const last = recent[recent.length - 1], mins = Math.max(1, Math.round((nowS - last[0]) * 1440));
        const items = recent.filter(r => r[colToIdx('Q')] === last[colToIdx('Q')]).map(r => r[colToIdx('M')]).filter(Boolean);
        return res.status(409).json({ needsConfirm: true, duplicateOf: last[colToIdx('Q')],
          error: `Order ${last[colToIdx('Q')]} for ${counterName} was created just ${mins} min ago (${items.slice(0, 3).join(', ')}${items.length > 3 ? '…' : ''}). Create a new order anyway?` });
      }
    }
    orderNo = `Ord-${String(await claimNextSeqValue('o2d_order_no', maxOrderNo + 1)).padStart(4, '0')}`;
    // Each product line needs its own unique "Order-N" id — claim one
    // sequential value per line rather than assuming maxOrderId+1+i is free.
    const orderIds = [];
    let nextOrderIdCandidate = maxOrderId + 1;
    for (let i = 0; i < products.length; i++) {
      const claimed = await claimNextSeqValue('o2d_order_id', nextOrderIdCandidate);
      orderIds.push(claimed);
      nextOrderIdCandidate = claimed + 1;
    }

    // Admin may back-date the order (client 2026-11-13: an old bill entered late) — that day, at the current time.
    let nowSerial = sfmsDateToSerial(new Date());
    const backDate = String(req.body.orderDate || '');
    if (backDate) {
      if (req.session.role !== 'admin') return res.status(403).json({ error: 'Only Admin can enter a back-dated order' });
      const todayIst = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(backDate) || backDate > todayIst) return res.status(400).json({ error: 'Invalid order date (future dates are not allowed)' });
      if (backDate < todayIst) nowSerial = nowSerial - Math.round((new Date(todayIst) - new Date(backDate)) / 86400000);
    }
    const dateToSendSerial = dateToSend ? sfmsDateToSerial(new Date(dateToSend + 'T00:00:00')) : '';

    rows = products.map((p, i) => [
      nowSerial, counterType || '', counterName, area || '', dateToSendSerial, whenToSend || '',
      channel || '', deliverByTransport || 'No', makePerformaInvoice || 'No', orderBy || '',
      paymentTerms || '', remark || '', p.productName, p.rate || '', p.qty,
      p.isSample || 'No', orderNo, `Order-${orderIds[i]}`
    ]);

    // Written into fully blank rows below lastUsed — never inserted (inserting
    // shifts the sheet's rows and corrupts the Planned ARRAYFORMULA, which spills
    // down live from row 6).
    // The sheet's grid ends where its rows end — append() used to grow it; here
    // blank rows are added at the very end first when the order doesn't fit
    // (nothing shifts, the ARRAYFORMULA just spills into them). 2026-11-03: grid
    // was exactly full at 602 rows → "exceeds grid limits" on every New Order.
    const meta = await sheetsApi.spreadsheets.get({ spreadsheetId: o2dSheetId(), fields: 'sheets.properties(sheetId,title,gridProperties.rowCount)' });
    const tab = meta.data.sheets.find(t => t.properties.title === O2D_TAB);
    const gridRows = tab.properties.gridProperties.rowCount;
    if (lastUsed + rows.length > gridRows) {
      await sheetsApi.spreadsheets.batchUpdate({ spreadsheetId: o2dSheetId(), requestBody: { requests: [
        { appendDimension: { sheetId: tab.properties.sheetId, dimension: 'ROWS', length: lastUsed + rows.length - gridRows + 200 } }] } });
    }
    await sheetsApi.spreadsheets.values.update({
      spreadsheetId: o2dSheetId(),
      range: `'${O2D_TAB}'!A${lastUsed + 1}:R${lastUsed + rows.length}`,
      valueInputOption: 'RAW',
      requestBody: { values: rows }
    });
    } finally {
      await lockConn.query("SELECT RELEASE_LOCK('o2d_new_order')").catch(() => {});
      lockConn.release();
    }
    if (discountPct > 0) await setO2dDiscountPct(orderNo, discountPct);

    // Team-group heads-up so everyone knows to check the dashboard. Fire-
    // and-forget: the order is already safely saved by this point, and
    // MYAPI (the WhatsApp gateway) can be slow enough — a plain network
    // hiccup, or its own rate-limit check — to blow past the platform's
    // request timeout if awaited here, turning a routine Save Order into
    // an HTTP 504 for something that's genuinely optional. `teamNotified`
    // below means "an attempt was started", not "confirmed delivered" —
    // any actual send failure is only logged server-side now.
    let teamNotified = false, teamNotifySkippedReason = null;
    try {
      const raw = await getAppSetting(O2D_TEAM_GROUP_SETTING);
      const group = raw ? JSON.parse(raw) : null;
      if (group && group.id) {
        // Amount per line + order total (client, 2026-10-07); a line with no rate shows qty only.
        const inr = v => `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
        let total = 0;
        const productLines = products.map((p, i) => {
          const rate = Number(p.rate) || 0, amt = rate * (Number(p.qty) || 0);
          total += amt;
          return `📦 Product ${i + 1}: ${p.productName} × ${p.qty}${rate ? ` @ ${inr(rate)} = *${inr(amt)}*` : ''}`;
        }).join('\n') + (total ? (discountPct
          ? `\n\nTotal: ${inr(total)}\nCD ${discountPct}%: −${inr(total * discountPct / 100)}\n💰 *Net Amount: ${inr(total * (1 - discountPct / 100))}*`
          : `\n\n💰 *Total Amount: ${inr(total)}*`) : '');
        sendWhatsAppInBackground(group.id,
          `New order received\nPlease check the order.\n\n` +
          `Order ID: ${orderNo}\nDealer / Customer Name: ${counterName}\n\n${productLines}\n\n` +
          `Order By : ${orderBy || '—'}\nOrder Form Filled By: ${req.session.name || '—'}\n\n` +
          `Please check the order and complete the next steps right away.`,
          undefined, `team-group new order ${orderNo}`);
        teamNotified = true;
      } else {
        teamNotifySkippedReason = 'Team WhatsApp group not set — pick it from O2D FMS → ⚙ WhatsApp Group.';
      }
    } catch (e) { teamNotifySkippedReason = e.message; }

    res.json({ success: true, orderNo, orderIds: rows.map(r => r[17]), teamNotified, teamNotifySkippedReason });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the O2D sheet with the service account.' });
    sendServerError(res, err);
  }
});

// Marks a step done for every product row under an Order No. whose next
// pending step genuinely IS this one — every earlier step already done,
// this one not yet. This is how "mark done" applies to a whole order in one
// action, and how a step re-opens for just a newly added item without
// touching lines that were already through it. Rows that are further
// behind (e.g. a brand new line still on step 1) are correctly skipped
// rather than having a later step's Actual/Status written out of order.
// Returns how many rows got written (0 = nothing to do — either the order
// doesn't exist or no line has this as its next step right now).
async function writeO2dStepForOrder(sheetsApi, orderNo, stepNum, body) {
  const stepDef = O2D_STEPS.find(s => s.n === stepNum);
  if (!stepDef) return { rowsUpdated: -1 };
  const priorStatusCols = O2D_STEPS.filter(s => s.n < stepNum).map(s => s.status);

  // Reads from C (Counter Name) instead of Q so the counter name is
  // available for post-write side effects (e.g. WhatsApp-ing the dealer
  // when the bill is uploaded) without a second round trip.
  const keyCols = await sheetsApi.spreadsheets.values.get({
    spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!C${O2D_DATA_START_ROW}:${stepDef.status}`, valueRenderOption: 'UNFORMATTED_VALUE'
  });
  const keyRows = keyCols.data.values || [];
  const cOffset = colToIdx('C');
  const qOffset = colToIdx('Q') - cOffset;
  const targetRows = [];
  let counterName = '';
  keyRows.forEach((r, i) => {
    if ((r[qOffset] || '') !== orderNo) return;
    if (r[colToIdx(stepDef.status) - cOffset]) return; // already has this step
    // A "No" on any prior step already ended the order (see getO2dOrders) —
    // never let a later step get written for a row that's really cancelled.
    const priorDone = priorStatusCols.every(col => {
      const v = r[colToIdx(col) - cOffset];
      return v && v !== 'No';
    });
    if (priorDone) { targetRows.push(O2D_DATA_START_ROW + i); if (!counterName) counterName = r[0] || ''; }
  });
  if (!targetRows.length) return { rowsUpdated: 0 };

  const now = sfmsDateToSerial(new Date());
  const defaultStatus = body.status || 'Yes';
  const perRowStatus = body.perRowStatus || {}; // { rowNum: 'Yes'|'No' } — per-item Available/Not Available
  const partialQty = body.partialQty || {}; // { rowNum: availableQty } — Good Check only, point 1: partial dispatch
  const batchData = [];
  const splitRows = [];
  targetRows.forEach(rowNum => {
    const status = perRowStatus[rowNum] || defaultStatus;
    batchData.push({ range: `'${O2D_TAB}'!${stepDef.actual}${rowNum}`, values: [[now]] });
    batchData.push({ range: `'${O2D_TAB}'!${stepDef.status}${rowNum}`, values: [[status]] });
    stepDef.extra.forEach(f => {
      const val = body[f.key];
      if (val !== undefined && val !== '') batchData.push({ range: `'${O2D_TAB}'!${f.col}${rowNum}`, values: [[val]] });
    });
    if (stepNum === 2 && status === 'Yes' && partialQty[rowNum] !== undefined) {
      splitRows.push({ origRow: rowNum, availableQty: Number(partialQty[rowNum]) });
    }
  });

  await sheetsApi.spreadsheets.values.batchUpdate({
    spreadsheetId: o2dSheetId(),
    requestBody: { valueInputOption: 'RAW', data: batchData }
  });

  // Point 1 — partial dispatch: fewer pieces were available than ordered.
  // Shrink this row's own qty to what's actually available (it proceeds
  // through the remaining steps normally) and clone the shortfall into a
  // brand-new Order No. — order-wide progress is bottlenecked by its
  // worst-off line (see getO2dOrders), so leaving a still-pending line under
  // the SAME Order No. would freeze the part that's ready to ship. The
  // clone starts at Good Check (Accounts copied as done — the parent already passed it), and its
  // Remark points back at the original order so the split is traceable.
  if (splitRows.length) {
    const rowNums = splitRows.map(s => s.origRow);
    const minRow = Math.min(...rowNums), maxRow = Math.max(...rowNums);
    const wide = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!B${minRow}:R${maxRow}`, valueRenderOption: 'UNFORMATTED_VALUE'
    });
    const wideRows = wide.data.values || [];
    const bOffset = colToIdx('B');
    const cloneRows = [];
    const shrinkData = [];
    for (const { origRow, availableQty } of splitRows) {
      const wr = wideRows[origRow - minRow] || [];
      const g = col => wr[colToIdx(col) - bOffset];
      const orderedQty = Number(g('O')) || 0;
      if (!(availableQty > 0) || availableQty >= orderedQty) continue; // nothing short — normal full availability
      const shortfall = orderedQty - availableQty;
      shrinkData.push({ range: `'${O2D_TAB}'!O${origRow}`, values: [[availableQty]] });
      cloneRows.push([
        now, g('B') || '', g('C') || '', g('D') || '', g('E') || '', g('F') || '',
        g('G') || '', g('H') || 'No', g('I') || 'No', g('J') || '', g('K') || '',
        `Pending stock — split from ${orderNo} (${shortfall} short)`,
        g('M') || '', g('N') || '', shortfall, g('P') || 'No', '', '' // Q/R (orderNo/orderId) filled below
      ]);
    }
    if (cloneRows.length) {
      if (shrinkData.length) {
        await sheetsApi.spreadsheets.values.batchUpdate({
          spreadsheetId: o2dSheetId(), requestBody: { valueInputOption: 'RAW', data: shrinkData }
        });
      }
      // The short pcs are NOT made into an order any more (client 2026-11-17: "iska order nahi banana chahta, ye
      // kahin aur store ho ... ek button dabaye aur order flow me aa jaye, step 1 se") - they wait in
      // o2d_short_items until someone presses Order banao (POST /api/o2d-fms/short-items/process).
      await ensureO2dShortItems();
      for (const row of cloneRows) {
        await db.query('INSERT INTO o2d_short_items (parent_order_no, party, product, qty, rate, row_json, created_by) VALUES (?,?,?,?,?,?,?)',
          [orderNo, String(row[2] || '').slice(0, 255), String(row[12] || '').slice(0, 255), Number(row[14]) || 0, Number(row[13]) || 0,
            JSON.stringify(row.slice(1, 16)), body._userId || null]);
      }
      cloneRows.length = 0;
    }
    if (cloneRows.length) {
      // Next unused "-P{n}" suffix for this Order No. (more than one product
      // on the same order can each fall short, each getting its own suffix)
      // and the next Order Id, same claiming scheme as add-order-items.
      const existing = await sheetsApi.spreadsheets.values.get({
        spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!Q${O2D_DATA_START_ROW}:R`, valueRenderOption: 'UNFORMATTED_VALUE'
      });
      const existingRows = existing.data.values || [];
      const splitPrefix = `${orderNo}-P`;
      let maxSplitN = 0, maxOrderId = 0;
      existingRows.forEach(r => {
        const on = String(r[0] || '');
        if (on.startsWith(splitPrefix)) { const n = parseInt(on.slice(splitPrefix.length), 10); if (n) maxSplitN = Math.max(maxSplitN, n); }
        const m = String(r[1] || '').match(/Order-(\d+)/);
        if (m) maxOrderId = Math.max(maxOrderId, parseInt(m[1], 10));
      });
      let nextSplitN = maxSplitN + 1, nextOrderIdCandidate = maxOrderId + 1;
      for (const row of cloneRows) {
        row[16] = `${splitPrefix}${nextSplitN++}`;
        const claimedId = await claimNextSeqValue('o2d_order_id', nextOrderIdCandidate);
        nextOrderIdCandidate = claimedId + 1;
        row[17] = `Order-${claimedId}`;
      }
      const firstClone = await o2dWriteRowsAtEnd(sheetsApi, cloneRows);
      // Accounts already passed the parent order — the split waits at Good Check (stock), not Accounts again
      // (client 2026-11-17, Ord-0450-P1: "account to already ok hai, tabhi to aage gaya").
      if (firstClone) {
        const acc = O2D_STEPS[0];
        await sheetsApi.spreadsheets.values.batchUpdate({ spreadsheetId: o2dSheetId(), requestBody: { valueInputOption: 'RAW',
          data: cloneRows.flatMap((_, i) => [{ range: `'${O2D_TAB}'!${acc.actual}${firstClone + i}`, values: [[now]] }, { range: `'${O2D_TAB}'!${acc.status}${firstClone + i}`, values: [['Yes']] }]) } });
      }
    }
  }

  return { rowsUpdated: targetRows.length, counterName };
}

// Step 3 ("Call Made By CRM When Add More Order") — CRM calls the dealer to
// ask if they want to add anything before the order proceeds. Adds more
// product lines under the SAME Order No, reusing the dealer/order metadata
// from an existing row instead of asking for it again. Optionally resolves
// a step (normally step 3 itself) in the same request, so "add items" and
// "mark this step done" are one submit instead of two.
// New O2D rows (Make Bill "+ Add Item", CRM "+ Add Order", pending-stock split) go into fully blank
// rows below the last row holding ANYTHING (A:BM) — same as New Order. values.append() picked the
// first blank A:R block instead: a row whose A:R had been cleared by hand but still held an old
// order's step cells, or a gap the GP / OWS reports never reached (client 2026-11-05: "Make invoice
// mai item add krne pe sheet mai entry nhi hoti … GP sheet kharab"). Returns the first row written.
async function o2dWriteRowsAtEnd(sheetsApi, rows) {
  if (!rows.length) return null;
  const lockConn = await db.getConnection();
  try {
    const [[lk]] = await lockConn.query("SELECT GET_LOCK('o2d_new_order', 20) AS ok");
    if (!lk || lk.ok !== 1) { const e = new Error('Another order is being saved right now — please try again in 1 minute'); e.status = 503; throw e; }
    const all = await sheetsApi.spreadsheets.values.get({
      spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!A${O2D_DATA_START_ROW}:${O2D_LAST_COL}`, valueRenderOption: 'UNFORMATTED_VALUE' });
    let lastUsed = O2D_DATA_START_ROW - 1;
    (all.data.values || []).forEach((r, i) => { if (r.some(v => v !== '' && v != null)) lastUsed = O2D_DATA_START_ROW + i; });
    const meta = await sheetsApi.spreadsheets.get({ spreadsheetId: o2dSheetId(), fields: 'sheets.properties(sheetId,title,gridProperties.rowCount)' });
    const tab = meta.data.sheets.find(t => t.properties.title === O2D_TAB);
    const gridRows = tab.properties.gridProperties.rowCount;
    if (lastUsed + rows.length > gridRows) {
      await sheetsApi.spreadsheets.batchUpdate({ spreadsheetId: o2dSheetId(), requestBody: { requests: [
        { appendDimension: { sheetId: tab.properties.sheetId, dimension: 'ROWS', length: lastUsed + rows.length - gridRows + 200 } }] } });
    }
    await sheetsApi.spreadsheets.values.update({ spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!A${lastUsed + 1}:R${lastUsed + rows.length}`,
      valueInputOption: 'RAW', requestBody: { values: rows } });
    return lastUsed + 1;
  } finally {
    await lockConn.query("SELECT RELEASE_LOCK('o2d_new_order')").catch(() => {});
    lockConn.release();
  }
}

app.post('/api/o2d-fms/add-order-items', requireAuth, async (req, res) => {
  try {
    const { orderNo, products, alsoCompleteStep } = req.body;
    if (!orderNo) return res.status(400).json({ error: 'orderNo is required' });
    const hasProducts = Array.isArray(products) && products.length;
    if (!hasProducts && !alsoCompleteStep) {
      return res.status(400).json({ error: 'At least one product is required' });
    }
    if (hasProducts) {
      for (const p of products) {
        if (!p.productName || !p.qty) return res.status(400).json({ error: 'Each product needs a name and quantity' });
      if (!(Number(p.qty) > 0)) return res.status(400).json({ error: 'Quantity must be a positive number' });
      if (p.rate !== undefined && p.rate !== null && p.rate !== '' && !(Number(p.rate) >= 0)) return res.status(400).json({ error: 'Rate must be a non-negative number' });
      }
    }

    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    let orderIds = [];

    if (hasProducts) {
      const existing = await sheetsApi.spreadsheets.values.get({
        spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!A${O2D_DATA_START_ROW}:R`, valueRenderOption: 'UNFORMATTED_VALUE'
      });
      const existingRows = existing.data.values || [];
      const template = existingRows.find(r => (r[16] || '') === orderNo); // Q = Order No.
      if (!template) return res.status(404).json({ error: `Order ${orderNo} not found` });

      let maxOrderId = 0;
      existingRows.forEach(r => {
        const m = String(r[17] || '').match(/Order-(\d+)/);
        if (m) maxOrderId = Math.max(maxOrderId, parseInt(m[1], 10));
      });
      // Claim one sequential value per new line — same collision risk/fix as
      // the new-order route above.
      const newOrderIds = [];
      let nextOrderIdCandidate = maxOrderId + 1;
      for (let i = 0; i < products.length; i++) {
        const claimed = await claimNextSeqValue('o2d_order_id', nextOrderIdCandidate);
        newOrderIds.push(claimed);
        nextOrderIdCandidate = claimed + 1;
      }

      const nowSerial = sfmsDateToSerial(new Date());
      // Same item + qty added to this order a moment ago = a double tap (client video 2026-11-18: Ord-0447 Tube Lights
      // 40 pcs went in twice, 23 s apart, both billed 1544 → GP showed 80). Refuse within 3 minutes.
      if (!req.body.confirmDuplicate) {
        const key = x => String(x || '').trim().toLowerCase();
        const dup = products.find(p => existingRows.some(r => (r[16] || '') === orderNo && key(r[12]) === key(p.productName)
          && Number(r[14]) === Number(p.qty) && Number(r[0]) > 0 && nowSerial - Number(r[0]) < 3 / 1440));
        if (dup) return res.status(409).json({ duplicate: true, error: `"${dup.productName}" × ${dup.qty} was just added to this order — it was not added again. Please refresh and check.` });
      }
      const rows = products.map((p, i) => [
        nowSerial, template[1] || '', template[2] || '', template[3] || '', template[4] || '', template[5] || '',
        template[6] || '', template[7] || 'No', template[8] || 'No', template[9] || '',
        template[10] || '', template[11] || '', p.productName, p.rate || '', p.qty,
        p.isSample || 'No', orderNo, `Order-${newOrderIds[i]}`
      ]);

      await o2dWriteRowsAtEnd(sheetsApi, rows);
      orderIds = rows.map(r => r[17]);
    }

    let rowsUpdated = 0;
    if (alsoCompleteStep && alsoCompleteStep.stepNum) {
      ({ rowsUpdated } = await writeO2dStepForOrder(sheetsApi, orderNo, alsoCompleteStep.stepNum, alsoCompleteStep));
    }

    res.json({ success: true, orderIds, rowsUpdated });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the O2D sheet with the service account.' });
    sendServerError(res, err);
  }
});

app.put('/api/o2d-fms/order/:orderNo/step/:stepNum', requireAuth, async (req, res) => {
  try {
    const orderNo = req.params.orderNo;
    const stepNum = parseInt(req.params.stepNum, 10);
    if (!(await assertIsStepDoer(res, 'o2d_step_doers', stepNum, req.session.userId, req.session.role))) return;
    if (await o2dOrderOnHold(orderNo)) return res.status(409).json({ error: 'Order is on Hold — resume it first' });
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    const { rowsUpdated, counterName } = await writeO2dStepForOrder(sheetsApi, orderNo, stepNum, { ...req.body, _userId: req.session.userId });
    if (rowsUpdated === -1) return res.status(400).json({ error: 'Invalid step number' });
    if (rowsUpdated === 0) return res.status(404).json({ error: `No pending rows for this step under order ${orderNo}` });

    // Make Bill (step 4) — WhatsApp the dealer as soon as the invoice is
    // uploaded. Only fires when there's actually a phone number on file
    // (Dealers tab) and an invoice was attached; a missing phone shouldn't
    // block the bill itself from being recorded. Fire-and-forget, same
    // reasoning as the new-order team-group alert above — the bill is
    // already saved by this point, so a slow/rate-limited WhatsApp gateway
    // must never turn this into an HTTP 504 on the step submit itself.
    // `whatsappSent` means "an attempt was started"; a real send failure is
    // only logged server-side now.
    let whatsappSent = false, whatsappSkippedReason = null;
    if (stepNum === 4 && req.body.photoLink && counterName) {
      try {
        const [dealerRows] = await withDealerTables(() => db.query('SELECT phone FROM o2d_dealers WHERE counter_name = ?', [counterName]));
        const phone = dealerRows[0] && dealerRows[0].phone;
        if (phone) {
          // Client's English format (2026-10-07); the bill itself rides along as the attached PDF.
          const text = `Dear Customer,\n\nYour order *${orderNo}* has been successfully processed and is now ready for dispatch.\n\n` +
            `Your bill has also been generated successfully.\n\nOrder No.: ${orderNo}\nBill No.: ${req.body.billNo || '—'}\n\n` +
            `View / Download Bill: 📄 attached\n\n` +
            `Your order will be dispatched shortly. We will share the dispatch and delivery details once the order is shipped.\n\n` +
            (SFMS_GOOGLE_REVIEW_URL ? `⭐ We value your feedback!\nPlease take a moment to rate our service and share your experience on Google.\n\n` +
            `👉 Rate Us on Google : ${SFMS_GOOGLE_REVIEW_URL}\n\n` : '') + `Thank you for choosing *AB INFOTECH*`;
          // Invoice goes as a PDF document attachment only — no link in the
          // text (client, 2026-10-03). The Make Bill upload converts a photo
          // to PDF in the browser; an older non-PDF upload still goes as an image.
          const isPdf = /\.pdf$/i.test(req.body.photoFileName || '') || /\.pdf(\?|$)/i.test(req.body.photoLink) || req.body.photoIsPdf === true;
          sendWhatsAppInBackground(phone, text,
            whatsappMediaFor(req.body.photoLink, isPdf ? `Invoice-${orderNo}.pdf` : `Invoice-${orderNo}.jpg`),
            `invoice ${orderNo}`);
          whatsappSent = true;
        } else {
          whatsappSkippedReason = 'Dealer phone number not set — add it from the Dealers tab to enable WhatsApp bill alerts.';
        }
      } catch (e) { whatsappSkippedReason = e.message; }
    }

    res.json({ success: true, rowsUpdated, whatsappSent, whatsappSkippedReason });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the sheet with the service account.' });
    sendServerError(res, err);
  }
});

// ── O2D order controls (client, 2026-10-12): Hold / Cancel / Restart from
// step 1, edit items at Make Bill, and dispatch videos. Hold, the cancel
// reason and videos live in MySQL; Cancel also writes "No" on the pending
// step in the sheet so GP / stock / MIS (which read the sheet) see it too. ──
async function ensureO2dOrderTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS o2d_order_flags (
      order_no VARCHAR(64) PRIMARY KEY,
      on_hold TINYINT(1) NOT NULL DEFAULT 0,
      hold_reason VARCHAR(500), hold_by VARCHAR(255), hold_at DATETIME,
      cancelled TINYINT(1) NOT NULL DEFAULT 0,
      cancel_reason VARCHAR(500), cancelled_by VARCHAR(255), cancelled_at DATETIME,
      restart_count INT NOT NULL DEFAULT 0, restarted_by VARCHAR(255), restarted_at DATETIME,
      carried_by VARCHAR(255), carried_set_by VARCHAR(255), carried_at DATETIME,
      hold_type VARCHAR(20), discount_pct DECIMAL(5,2), order_type VARCHAR(20)
    )`);
  await db.query(`
    CREATE TABLE IF NOT EXISTS o2d_media (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_no VARCHAR(64) NOT NULL,
      step_n INT NOT NULL,
      url VARCHAR(500) NOT NULL,
      kind VARCHAR(20) NOT NULL DEFAULT 'video',
      seconds INT,
      created_by VARCHAR(255),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX (order_no)
    )`);
}
// Customer delivery (client, 2026-10-17: "order kab diya, kab dispatch hua,
// customer ko kab mila — poora record"). Order and dispatch dates come from
// the O2D sheet; the delivered date is recorded here.
let _o2dDelivOk = false;
async function o2dDeliveryTable() {
  if (_o2dDelivOk) return;
  await db.query(`CREATE TABLE IF NOT EXISTS o2d_deliveries (
    order_no VARCHAR(60) PRIMARY KEY, delivered_on DATE NOT NULL, received_by VARCHAR(255), remark VARCHAR(500),
    marked_by INT, marked_at DATETIME DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  _o2dDelivOk = true;
}
app.get('/api/o2d-fms/deliveries', requireAuth, async (req, res) => {
  try {
    await o2dDeliveryTable();
    const [rows] = await db.query(`SELECT d.order_no, DATE_FORMAT(d.delivered_on,'%Y-%m-%d') AS delivered_on, d.received_by, d.remark,
      DATE_FORMAT(d.marked_at,'%Y-%m-%d %H:%i:%s') AS marked_at, u.name AS marked_by FROM o2d_deliveries d LEFT JOIN users u ON u.id=d.marked_by`);
    res.json({ items: rows });
  } catch (err) { sendServerError(res, err); }
});
app.put('/api/o2d-fms/order/:orderNo/delivered', requireAuth, async (req, res) => {
  try {
    if (!(await hasPageGrant(req, 'o2d-fms'))) return res.status(403).json({ error: 'No access to O2D FMS' });
    await o2dDeliveryTable();
    const b = req.body || {};
    if (b.undo) {
      if (req.session.role !== 'admin') return res.status(403).json({ error: 'Only Admin can remove a delivery' });
      await db.query('DELETE FROM o2d_deliveries WHERE order_no=?', [req.params.orderNo]);
      return res.json({ success: true });
    }
    const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : null;
    if (!date) return res.status(400).json({ error: 'Select the delivery date' });
    if (date > new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10)) return res.status(400).json({ error: 'Date cannot be in the future' });
    await db.query(`INSERT INTO o2d_deliveries (order_no, delivered_on, received_by, remark, marked_by) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE delivered_on=VALUES(delivered_on), received_by=VALUES(received_by), remark=VALUES(remark), marked_by=VALUES(marked_by), marked_at=NOW()`,
      [String(req.params.orderNo).slice(0, 60), date, String(b.receivedBy || '').trim().slice(0, 255) || null, String(b.remark || '').trim().slice(0, 500) || null, req.session.userId]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

async function withO2dOrderTables(fn) {
  try { return await fn(); }
  catch (e) {
    if (e.code === 'ER_BAD_FIELD_ERROR') {
      // carried_by* came after the table (client, 2026-10-13) — add them once.
      // discount_pct = CD % on the order (client video 2026-10-29) — order value net of it matches the Tally bill.
      for (const col of ['carried_by VARCHAR(255)', 'carried_set_by VARCHAR(255)', 'carried_at DATETIME', 'hold_type VARCHAR(20)', 'discount_pct DECIMAL(5,2)', 'order_type VARCHAR(20)']) {
        await db.query(`ALTER TABLE o2d_order_flags ADD COLUMN ${col}`).catch(err => { if (err.code !== 'ER_DUP_FIELDNAME') throw err; });
      }
      return await fn();
    }
    if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    await ensureO2dOrderTables(); return await fn();
  }
}
async function o2dOrderOnHold(orderNo) {
  const [rows] = await withO2dOrderTables(() => db.query('SELECT on_hold FROM o2d_order_flags WHERE order_no=?', [orderNo]));
  return !!(rows[0] && rows[0].on_hold);
}
// Both tables are tiny — one query each per O2D read is cheaper than any cache.
async function getO2dOrderExtras() {
  const [[flags], [media]] = await withO2dOrderTables(() => Promise.all([
    db.query(`SELECT order_no, on_hold, hold_reason, hold_type, hold_by, DATE_FORMAT(hold_at,'%Y-%m-%d %H:%i') AS hold_at,
                cancelled, cancel_reason, cancelled_by, DATE_FORMAT(cancelled_at,'%Y-%m-%d %H:%i') AS cancelled_at, restart_count,
                restarted_by, DATE_FORMAT(restarted_at,'%Y-%m-%d %H:%i') AS restarted_at, carried_by, carried_set_by, discount_pct, order_type
              FROM o2d_order_flags`),
    db.query(`SELECT id, order_no, step_n, url, kind, seconds, created_by, DATE_FORMAT(created_at,'%Y-%m-%d %H:%i') AS created_at
              FROM o2d_media ORDER BY id`)
  ]));
  const flagBy = Object.fromEntries(flags.map(f => [f.order_no, f]));
  const mediaBy = {};
  media.forEach(m => (mediaBy[m.order_no] = mediaBy[m.order_no] || []).push(m));
  return { flagBy, mediaBy };
}

// Who may Hold an order (client 2026-11-13: "hold ka option only account ke pass ho"): admin, the Accounts
// department, or the "Accounts is ok or not" (step 1) doer. Cancel is admin only (canCancelO2dOrder).
async function canControlO2dOrder(req) {
  if (req.session.role === 'admin') return true;
  const [[u]] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
  if (u && /^accounts?$/i.test(String(u.department || '').trim())) return true;
  const [rows] = await withO2dStepDoersTable(() => db.query('SELECT 1 FROM o2d_step_doers WHERE user_id=? AND step_n=1 LIMIT 1', [req.session.userId]));
  return rows.length > 0;
}
// CD % / remove one item: admin, HOD/PC, or anyone assigned to an O2D step (unchanged since 2026-10-12).
async function canEditO2dOrder(req) {
  if (['admin', 'hod', 'pc'].includes(req.session.role)) return true;
  const [rows] = await withO2dStepDoersTable(() => db.query('SELECT 1 FROM o2d_step_doers WHERE user_id=? LIMIT 1', [req.session.userId]));
  return rows.length > 0;
}

async function readO2dOrderRows(sheetsApi, orderNo, lastCol) {
  const resp = await sheetsApi.spreadsheets.values.get({
    spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!A${O2D_DATA_START_ROW}:${lastCol}`, valueRenderOption: 'UNFORMATTED_VALUE'
  });
  const out = [];
  (resp.data.values || []).forEach((r, i) => { if ((r[colToIdx('Q')] || '') === orderNo && r[colToIdx('R')]) out.push({ row: O2D_DATA_START_ROW + i, r }); });
  return out;
}

app.post('/api/o2d-fms/order/:orderNo/hold', requireAuth, async (req, res) => {
  try {
    if (!(await canControlO2dOrder(req))) return res.status(403).json({ error: 'Only Accounts or Admin can hold / resume' });
    const orderNo = req.params.orderNo;
    const hold = !!req.body.hold;
    // Two kinds (client video, 2026-10-17): "Stock not available" is counted
    // separately as sale held for stock; "other" needs a reason.
    const holdType = req.body.holdType === 'stock' ? 'stock' : 'other';
    let reason = String(req.body.reason || '').trim().slice(0, 500);
    // The 2nd kind is "Outstanding" (client video 2026-11-16: "do hi kaaran hain — stock nahi aur hold"); reason optional.
    if (hold && holdType === 'other' && !reason) reason = 'Outstanding';
    if (hold && holdType === 'stock' && !reason) reason = 'Stock not available';
    await withO2dOrderTables(() => db.query(
      `INSERT INTO o2d_order_flags (order_no, on_hold, hold_reason, hold_type, hold_by, hold_at) VALUES (?,?,?,?,?,NOW())
       ON DUPLICATE KEY UPDATE on_hold=VALUES(on_hold), hold_reason=VALUES(hold_reason), hold_type=VALUES(hold_type), hold_by=VALUES(hold_by), hold_at=VALUES(hold_at)`,
      [orderNo, hold ? 1 : 0, hold ? reason : null, hold ? holdType : null, req.session.name || '']));
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/o2d-fms/order/:orderNo/cancel', requireAuth, async (req, res) => {
  try {
    // Client 2026-11-13: "cancel order ka option ... only for admin".
    if (req.session.role !== 'admin') return res.status(403).json({ error: 'Only Admin can cancel an order' });
    const orderNo = req.params.orderNo;
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    if (!reason) return res.status(400).json({ error: 'Enter a reason for cancelling' });
    const orders = await getO2dOrders();
    const o = orders.find(x => x.orderNo === orderNo);
    if (!o) return res.status(404).json({ error: `Order ${orderNo} not found` });
    if (o.closed && !o.cancelled) return res.status(400).json({ error: 'Order is already dispatched — it cannot be cancelled' });
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    // "No" on each still-active line's own pending step — the sheet's
    // existing meaning of a cancelled line, read by GP / stock / MIS.
    const steps = [...new Set(o.products.filter(p => !p.cancelled && p.currentStep < O2D_STEPS.length).map(p => p.currentStep + 1))];
    for (const n of steps.sort((a, b) => a - b)) {
      await writeO2dStepForOrder(sheetsApi, orderNo, n, { status: 'No', reason: n === 1 ? `Cancelled: ${reason}` : undefined });
    }
    await withO2dOrderTables(() => db.query(
      `INSERT INTO o2d_order_flags (order_no, cancelled, cancel_reason, cancelled_by, cancelled_at, on_hold) VALUES (?,1,?,?,NOW(),0)
       ON DUPLICATE KEY UPDATE cancelled=1, cancel_reason=VALUES(cancel_reason), cancelled_by=VALUES(cancelled_by), cancelled_at=VALUES(cancelled_at), on_hold=0`,
      [orderNo, reason, req.session.name || '']));
    res.json({ success: true });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the O2D sheet with the service account.' });
    sendServerError(res, err);
  }
});

// Restart: clears every step's Actual / Status / detail cells on all of the
// order's lines, so it begins again at step 1. Planned and Time Delay columns
// are sheet formulas and are left alone. Admin / PC only.
app.post('/api/o2d-fms/order/:orderNo/restart', requireAuth, async (req, res) => {
  try {
    if (!['admin', 'pc'].includes(req.session.role)) return res.status(403).json({ error: 'Only admin / PC can restart an order' });
    const orderNo = req.params.orderNo;
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    const lines = await readO2dOrderRows(sheetsApi, orderNo, 'R');
    if (!lines.length) return res.status(404).json({ error: `Order ${orderNo} not found` });
    const cols = O2D_STEPS.flatMap(s => [s.actual, s.status, ...s.extra.map(e => e.col)]);
    const ranges = lines.flatMap(l => cols.map(c => `'${O2D_TAB}'!${c}${l.row}`));
    await sheetsApi.spreadsheets.values.batchClear({ spreadsheetId: o2dSheetId(), requestBody: { ranges } });
    await withO2dOrderTables(async () => {
      await db.query(
        `INSERT INTO o2d_order_flags (order_no, restart_count, restarted_by, restarted_at) VALUES (?,1,?,NOW())
         ON DUPLICATE KEY UPDATE on_hold=0, hold_reason=NULL, cancelled=0, cancel_reason=NULL,
           restart_count=restart_count+1, restarted_by=VALUES(restarted_by), restarted_at=VALUES(restarted_at)`,
        [orderNo, req.session.name || '']);
      await db.query('DELETE FROM o2d_media WHERE order_no=?', [orderNo]);
    });
    res.json({ success: true, rows: lines.length });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the O2D sheet with the service account.' });
    sendServerError(res, err);
  }
});

// Accountant marks that a salesman is taking the party's goods himself
// (client, 2026-10-13). salesman '' clears it. Make Bill doer or admin / PC.
// ── 📦 Stock kam items (short pcs from a Good Check partial dispatch) — waiting, not an order ──
async function ensureO2dShortItems() {
  await db.query(`CREATE TABLE IF NOT EXISTS o2d_short_items (
    id INT AUTO_INCREMENT PRIMARY KEY,
    parent_order_no VARCHAR(50) NOT NULL, party VARCHAR(255), product VARCHAR(255), qty DECIMAL(12,2), rate DECIMAL(12,2),
    row_json TEXT NOT NULL, status VARCHAR(12) NOT NULL DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP, created_by INT,
    new_order_no VARCHAR(60), done_at DATETIME, done_by INT, drop_reason VARCHAR(255),
    INDEX (status), INDEX (parent_order_no))`);
}
app.get('/api/o2d-fms/short-items', requireAuth, async (req, res) => {
  try {
    await ensureO2dShortItems();
    const [rows] = await db.query(`SELECT s.id, s.parent_order_no, s.party, s.product, s.qty, s.rate, s.status, s.new_order_no, s.drop_reason,
        DATE_FORMAT(s.created_at,'%Y-%m-%d %H:%i:%s') AS created_at, DATE_FORMAT(s.done_at,'%Y-%m-%d %H:%i:%s') AS done_at, u.name AS done_by_name
      FROM o2d_short_items s LEFT JOIN users u ON u.id=s.done_by
      WHERE s.status IN ('pending','processing') OR s.done_at >= NOW() - INTERVAL 30 DAY ORDER BY s.status='pending' DESC, s.created_at DESC`);
    res.json({ rows, canAct: await canEditO2dOrder(req) });
  } catch (err) { sendServerError(res, err); }
});
// ▶ Order banao: the picked short items (same parent order → one new order) go into the O2D sheet as a
// fresh order at step 1 (Accounts), all details copied from the parent — nothing to fill.
app.post('/api/o2d-fms/short-items/process', requireAuth, async (req, res) => {
  try {
    if (!(await canEditO2dOrder(req))) return res.status(403).json({ error: 'Only the O2D team / Admin can create an order' });
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(Number).filter(n => n > 0);
    if (!ids.length) return res.status(400).json({ error: 'No item selected' });
    await ensureO2dShortItems();
    const conn = await db.getConnection();
    let items;
    try {
      await conn.beginTransaction();
      [items] = await conn.query("SELECT * FROM o2d_short_items WHERE id IN (?) AND status='pending' FOR UPDATE", [ids]);
      if (!items.length) { await conn.rollback(); return res.status(409).json({ error: 'These items were already processed / removed — please refresh' }); }
      await conn.query("UPDATE o2d_short_items SET status='processing' WHERE id IN (?)", [items.map(i => i.id)]);
      await conn.commit();
    } catch (e) { await conn.rollback().catch(() => {}); throw e; } finally { conn.release(); }
    const made = [];
    try {
      const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
      const existing = await sheetsApi.spreadsheets.values.get({
        spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!Q${O2D_DATA_START_ROW}:R`, valueRenderOption: 'UNFORMATTED_VALUE' });
      const existingRows = existing.data.values || [];
      let maxOrderId = 0;
      existingRows.forEach(r => { const m = String(r[1] || '').match(/Order-(\d+)/); if (m) maxOrderId = Math.max(maxOrderId, parseInt(m[1], 10)); });
      const byParent = {};
      items.forEach(i => (byParent[i.parent_order_no] = byParent[i.parent_order_no] || []).push(i));
      const now = sfmsDateToSerial(new Date());
      let nextOrderIdCandidate = maxOrderId + 1;
      for (const [parent, list] of Object.entries(byParent)) {
        const prefix = `${parent}-P`;
        let maxN = 0;
        existingRows.forEach(r => { const on = String(r[0] || ''); if (on.startsWith(prefix)) { const n = parseInt(on.slice(prefix.length), 10); if (n) maxN = Math.max(maxN, n); } });
        const newNo = `${prefix}${maxN + 1}`;
        const rows = [];
        for (const it of list) {
          const b2p = JSON.parse(it.row_json); // B..P of the parent line, qty (O) already = the short pcs
          b2p[10] = `Pending stock — from ${parent} (${Number(it.qty)} short)`; // L = remark
          const claimedId = await claimNextSeqValue('o2d_order_id', nextOrderIdCandidate);
          nextOrderIdCandidate = claimedId + 1;
          rows.push([now, ...b2p, newNo, `Order-${claimedId}`]);
        }
        await o2dWriteRowsAtEnd(sheetsApi, rows); // no step written → the order starts at step 1 (Accounts)
        await db.query("UPDATE o2d_short_items SET status='processed', new_order_no=?, done_at=NOW(), done_by=? WHERE id IN (?)",
          [newNo, req.session.userId, list.map(i => i.id)]);
        existingRows.push([newNo, '']);
        made.push(newNo);
      }
      res.json({ success: true, orders: made });
    } catch (e) {
      await db.query("UPDATE o2d_short_items SET status='pending' WHERE id IN (?) AND status='processing'", [items.map(i => i.id)]).catch(() => {});
      throw e;
    }
  } catch (err) { sendServerError(res, err); }
});
// ✕ Hatao: not needed any more (dealer doesn't want it) — kept in the 30-day history.
app.post('/api/o2d-fms/short-items/:id/drop', requireAuth, async (req, res) => {
  try {
    if (!(await canEditO2dOrder(req))) return res.status(403).json({ error: 'O2D team / Admin only' });
    await ensureO2dShortItems();
    const [r] = await db.query("UPDATE o2d_short_items SET status='dropped', drop_reason=?, done_at=NOW(), done_by=? WHERE id=? AND status='pending'",
      [String(req.body.reason || '').trim().slice(0, 255) || null, req.session.userId, Number(req.params.id)]);
    if (!r.affectedRows) return res.status(409).json({ error: 'Item was already processed / removed' });
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

app.post('/api/o2d-fms/order/:orderNo/carry', requireAuth, async (req, res) => {
  try {
    if (!['admin', 'pc'].includes(req.session.role) && !(await assertIsStepDoer(res, 'o2d_step_doers', 4, req.session.userId, req.session.role))) return;
    const orderNo = req.params.orderNo;
    const salesman = String(req.body.salesman || '').trim().slice(0, 255);
    await withO2dOrderTables(() => db.query(
      `INSERT INTO o2d_order_flags (order_no, carried_by, carried_set_by, carried_at) VALUES (?,?,?,NOW())
       ON DUPLICATE KEY UPDATE carried_by=VALUES(carried_by), carried_set_by=VALUES(carried_set_by), carried_at=VALUES(carried_at)`,
      [orderNo, salesman || null, salesman ? req.session.name || '' : null]));
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// CD / discount % on an order (client video 2026-10-29: "order form me hi CD
// 3% / 4% ka option, neeche total discount ke baad"). The sheet keeps gross
// rates; order value, Daily Register sale value and the team alert use the net.
// '' / 0 = none; null = invalid.
function parseO2dDiscountPct(v) {
  if (v === undefined || v === null || String(v).trim() === '') return 0;
  const n = Number(v);
  return n >= 0 && n <= 50 ? Math.round(n * 100) / 100 : null;
}
async function setO2dDiscountPct(orderNo, pct) {
  await withO2dOrderTables(() => db.query(
    `INSERT INTO o2d_order_flags (order_no, discount_pct) VALUES (?,?) ON DUPLICATE KEY UPDATE discount_pct=VALUES(discount_pct)`,
    [orderNo, pct || null]));
}
// Set / change it later (older orders, or forgotten on the form): anyone who may control the order.
app.post('/api/o2d-fms/order/:orderNo/discount', requireAuth, async (req, res) => {
  try {
    if (!(await canEditO2dOrder(req))) return res.status(403).json({ error: 'Only Admin / PC / O2D step doer can change the discount' });
    const pct = parseO2dDiscountPct(req.body.discountPct);
    if (pct === null) return res.status(400).json({ error: 'CD / Discount % must be between 0 and 50' });
    await setO2dDiscountPct(String(req.params.orderNo).slice(0, 64), pct);
    res.json({ success: true, discountPct: pct });
  } catch (err) { sendServerError(res, err); }
});

// Remove one product line (e.g. added twice — client, 2026-10-13) while it is
// not billed yet: its cells are cleared, so the row is skipped everywhere
// (orders, GP, stock all need column R). Planned / Time Delay formula columns
// are left alone. The order must keep at least one line.
app.post('/api/o2d-fms/order/:orderNo/remove-item', requireAuth, async (req, res) => {
  try {
    if (!(await canEditO2dOrder(req))) return res.status(403).json({ error: 'Only O2D step doers / admin can remove an item' });
    const orderNo = req.params.orderNo, row = Number(req.body.row);
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    const billStep = O2D_STEPS.find(s => s.n === 4);
    const lines = await readO2dOrderRows(sheetsApi, orderNo, billStep.status);
    const line = lines.find(l => l.row === row);
    if (!line) return res.status(404).json({ error: 'Item not found in this order — refresh and try again' });
    if (line.r[colToIdx(billStep.status)]) return res.status(400).json({ error: 'The bill is already made — items can no longer be removed' });
    if (lines.length < 2) return res.status(400).json({ error: 'This is the only item in the order — cancel the whole order instead' });
    const cols = ['A:R', ...O2D_STEPS.flatMap(s => [s.actual, s.status, ...s.extra.map(e => e.col)])];
    await sheetsApi.spreadsheets.values.batchClear({ spreadsheetId: o2dSheetId(), requestBody: { ranges: cols.map(c => c.includes(':') ? `'${O2D_TAB}'!A${row}:R${row}` : `'${O2D_TAB}'!${c}${row}`) } });
    res.json({ success: true });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the O2D sheet with the service account.' });
    sendServerError(res, err);
  }
});

// Make Bill (step 4): the accountant can change an item's name / rate / qty
// (qty 0 = item dropped) and add items before billing. Added lines are
// written with steps 1-3 already done so the order stays at Make Bill.
app.put('/api/o2d-fms/order/:orderNo/items', requireAuth, async (req, res) => {
  try {
    const BILL_STEP = 4;
    if (!(await assertIsStepDoer(res, 'o2d_step_doers', BILL_STEP, req.session.userId, req.session.role))) return;
    const orderNo = req.params.orderNo;
    const edits = Array.isArray(req.body.edits) ? req.body.edits : [];
    const adds = Array.isArray(req.body.adds) ? req.body.adds : [];
    if (!edits.length && !adds.length) return res.status(400).json({ error: 'Nothing to save' });
    const num = v => (v === '' || v === null || v === undefined) ? NaN : Number(v);
    for (const p of [...edits, ...adds]) {
      if (!String(p.productName || '').trim()) return res.status(400).json({ error: 'Every item needs a product name' });
      if (!(num(p.qty) >= 0)) return res.status(400).json({ error: 'Qty must be 0 or more' });
      if (p.rate !== '' && p.rate !== undefined && !(num(p.rate) >= 0)) return res.status(400).json({ error: 'Rate must be 0 or more' });
    }
    if (adds.some(p => !(num(p.qty) > 0))) return res.status(400).json({ error: 'A new item needs qty more than 0' });

    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    const billStep = O2D_STEPS.find(s => s.n === BILL_STEP);
    const lines = await readO2dOrderRows(sheetsApi, orderNo, billStep.status);
    if (!lines.length) return res.status(404).json({ error: `Order ${orderNo} not found` });
    const prior = O2D_STEPS.filter(s => s.n < BILL_STEP);
    const atBill = l => !l.r[colToIdx(billStep.status)] && prior.every(s => { const v = l.r[colToIdx(s.status)]; return v && v !== 'No'; });
    const byRow = Object.fromEntries(lines.map(l => [l.row, l]));
    const data = [];
    for (const e of edits) {
      const l = byRow[Number(e.row)];
      if (!l) return res.status(400).json({ error: `Row ${e.row} is not part of ${orderNo}` });
      if (!atBill(l)) return res.status(400).json({ error: `"${l.r[colToIdx('M')]}" is not at Make Bill — it can't be changed now` });
      data.push({ range: `'${O2D_TAB}'!M${l.row}:O${l.row}`, values: [[String(e.productName).trim(), e.rate === '' || e.rate === undefined ? '' : num(e.rate), num(e.qty)]] });
    }
    if (adds.length && !lines.some(atBill)) return res.status(400).json({ error: 'Items can only be added while the order is at Make Bill' });
    if (data.length) await sheetsApi.spreadsheets.values.batchUpdate({ spreadsheetId: o2dSheetId(), requestBody: { valueInputOption: 'RAW', data } });

    if (adds.length) {
      const t = lines[0].r;
      const ids = await sheetsApi.spreadsheets.values.get({ spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!R${O2D_DATA_START_ROW}:R`, valueRenderOption: 'UNFORMATTED_VALUE' });
      let maxOrderId = 0;
      (ids.data.values || []).forEach(r => { const m = String(r[0] || '').match(/Order-(\d+)/); if (m) maxOrderId = Math.max(maxOrderId, parseInt(m[1], 10)); });
      const now = sfmsDateToSerial(new Date());
      const rows = [];
      let next = maxOrderId + 1;
      for (const p of adds) {
        const id = await claimNextSeqValue('o2d_order_id', next);
        next = id + 1;
        rows.push([now, t[1] || '', t[2] || '', t[3] || '', t[4] || '', t[5] || '', t[6] || '', t[7] || 'No', t[8] || 'No', t[9] || '',
          t[10] || '', t[11] || '', String(p.productName).trim(), p.rate === '' || p.rate === undefined ? '' : num(p.rate), num(p.qty), 'No', orderNo, `Order-${id}`]);
      }
      const first = await o2dWriteRowsAtEnd(sheetsApi, rows);
      if (first) {
        const stepData = [];
        rows.forEach((_, i) => prior.forEach(s => {
          stepData.push({ range: `'${O2D_TAB}'!${s.actual}${first + i}`, values: [[now]] });
          stepData.push({ range: `'${O2D_TAB}'!${s.status}${first + i}`, values: [['Yes']] });
        }));
        await sheetsApi.spreadsheets.values.batchUpdate({ spreadsheetId: o2dSheetId(), requestBody: { valueInputOption: 'RAW', data: stepData } });
      }
    }
    res.json({ success: true });
  } catch (err) {
    if (err.status === 503) return res.status(503).json({ error: err.message });
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the O2D sheet with the service account.' });
    sendServerError(res, err);
  }
});

// Admin: edit a whole order at any step (client 2026-11-27: "order edit karne ka option do, front end se hi, only
// admin"). Header (counter, area, order by, payment terms, remark) on every line; each item's product / rate / qty
// (qty 0 = item dropped, its row cleared like remove-item); new items join at the order's current stage (the steps
// of its first line are copied). Steps already done, bill no., photos and videos stay as they are.
app.put('/api/o2d-fms/order/:orderNo/admin-edit', requireAuth, requireAdmin, async (req, res) => {
  try {
    const orderNo = req.params.orderNo, b = req.body || {}, h = b.header || {};
    const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
    const counterName = s(h.counterName, 255);
    if (!counterName) return res.status(400).json({ error: 'Counter name is required' });
    const edits = Array.isArray(b.edits) ? b.edits : [], adds = Array.isArray(b.adds) ? b.adds : [];
    const num = v => (v === '' || v === null || v === undefined) ? NaN : Number(v);
    for (const p of [...edits, ...adds]) {
      if (!String(p.productName || '').trim()) return res.status(400).json({ error: 'Every item needs a product name' });
      if (!(num(p.qty) >= 0)) return res.status(400).json({ error: 'Qty must be 0 or more' });
      if (p.rate !== '' && p.rate !== undefined && !(num(p.rate) >= 0)) return res.status(400).json({ error: 'Rate must be 0 or more' });
    }
    if (adds.some(p => !(num(p.qty) > 0))) return res.status(400).json({ error: 'A new item needs qty more than 0' });
    const stepCols = O2D_STEPS.flatMap(st => [st.actual, st.status, ...st.extra.map(e => e.col)]);
    const lastCol = idxToCol(Math.max(...stepCols.map(colToIdx), colToIdx('R')));
    const sheetsApi = await getSheetsClient(['https://www.googleapis.com/auth/spreadsheets']);
    const lines = await readO2dOrderRows(sheetsApi, orderNo, lastCol);
    if (!lines.length) return res.status(404).json({ error: `Order ${orderNo} not found` });
    const byRow = Object.fromEntries(lines.map(l => [l.row, l]));
    const drop = new Set();
    const data = [];
    for (const e of edits) {
      const l = byRow[Number(e.row)];
      if (!l) return res.status(400).json({ error: `Row ${e.row} is not part of ${orderNo} — please refresh` });
      if (num(e.qty) === 0) { drop.add(l.row); continue; }
      data.push({ range: `'${O2D_TAB}'!M${l.row}:O${l.row}`, values: [[String(e.productName).trim(), e.rate === '' || e.rate === undefined ? '' : num(e.rate), num(e.qty)]] });
    }
    const kept = lines.filter(l => !drop.has(l.row));
    if (!kept.length && !adds.length) return res.status(400).json({ error: 'All items would be removed — cancel the whole order instead' });
    const header = [counterName, s(h.area, 255)], tail = [s(h.orderBy, 120), s(h.paymentTerms, 120), s(h.remark, 1000)];
    kept.forEach(l => {
      data.push({ range: `'${O2D_TAB}'!C${l.row}:D${l.row}`, values: [header] });
      data.push({ range: `'${O2D_TAB}'!J${l.row}:L${l.row}`, values: [tail] });
    });
    if (data.length) await sheetsApi.spreadsheets.values.batchUpdate({ spreadsheetId: o2dSheetId(), requestBody: { valueInputOption: 'RAW', data } });
    if (drop.size) {
      const cols = ['A:R', ...stepCols];
      const ranges = [...drop].flatMap(row => cols.map(c => c.includes(':') ? `'${O2D_TAB}'!A${row}:R${row}` : `'${O2D_TAB}'!${c}${row}`));
      await sheetsApi.spreadsheets.values.batchClear({ spreadsheetId: o2dSheetId(), requestBody: { ranges } });
    }
    if (adds.length) {
      const t = (kept[0] || lines[0]).r;
      const ids = await sheetsApi.spreadsheets.values.get({ spreadsheetId: o2dSheetId(), range: `'${O2D_TAB}'!R${O2D_DATA_START_ROW}:R`, valueRenderOption: 'UNFORMATTED_VALUE' });
      let next = 1;
      (ids.data.values || []).forEach(r => { const m = String(r[0] || '').match(/Order-(\d+)/); if (m) next = Math.max(next, parseInt(m[1], 10) + 1); });
      const rows = [];
      for (const p of adds) {
        const id = await claimNextSeqValue('o2d_order_id', next);
        next = id + 1;
        rows.push([t[0] || sfmsDateToSerial(new Date()), t[1] || '', counterName, s(h.area, 255), t[4] || '', t[5] || '', t[6] || '', t[7] || 'No', t[8] || 'No', ...tail,
          String(p.productName).trim(), p.rate === '' || p.rate === undefined ? '' : num(p.rate), num(p.qty), 'No', orderNo, `Order-${id}`]);
      }
      const first = await o2dWriteRowsAtEnd(sheetsApi, rows);
      if (first) {
        const stepData = [];
        rows.forEach((_, i) => stepCols.forEach(c => {
          const v = t[colToIdx(c)];
          if (v !== undefined && v !== '') stepData.push({ range: `'${O2D_TAB}'!${c}${first + i}`, values: [[v]] });
        }));
        if (stepData.length) await sheetsApi.spreadsheets.values.batchUpdate({ spreadsheetId: o2dSheetId(), requestBody: { valueInputOption: 'RAW', data: stepData } });
      }
    }
    console.log(`O2D admin edit ${orderNo} by ${req.session.name}: ${data.length} ranges, ${drop.size} dropped, ${adds.length} added`);
    res.json({ success: true, dropped: drop.size, added: adds.length });
  } catch (err) {
    if (err.status === 503) return res.status(503).json({ error: err.message });
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please share the O2D sheet with the service account.' });
    sendServerError(res, err);
  }
});

// Dispatch videos (Load Goods). Recorded in the app at low quality (so only
// fresh videos, never an old one from the gallery) and posted as raw bytes —
// no base64 — to stay well under Vercel's 4.5 MB request limit.
app.post('/api/o2d-fms/order/:orderNo/video', requireAuth,
  express.raw({ type: ['video/*', 'application/octet-stream'], limit: '4mb' }), async (req, res) => {
  try {
    const orderNo = req.params.orderNo;
    const stepN = parseInt(req.query.step, 10) || 5; // Goods Takeout & Photo (moved from Load Goods, client 2026-10-13)
    if (!(await assertIsStepDoer(res, 'o2d_step_doers', stepN, req.session.userId, req.session.role))) return;
    if (!Buffer.isBuffer(req.body) || req.body.length < 1000) return res.status(400).json({ error: 'Video is empty — record again' });
    const mime = String(req.headers['content-type'] || 'video/webm').split(';')[0];
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';
    const safeNo = orderNo.replace(/[^\w-]/g, '');
    const link = await uploadBufferToDrive(req.body, `${safeNo}-dispatch-${Date.now()}.${ext}`, mime, { public: true });
    const id = /drive\.google\.com/.test(link) ? (link.match(/[?&]id=([\w-]+)/) || [])[1] : null;
    const url = id ? `https://drive.google.com/file/d/${id}/view` : link;
    const seconds = parseInt(req.query.seconds, 10) || null;
    const [ins] = await withO2dOrderTables(() => db.query(
      'INSERT INTO o2d_media (order_no, step_n, url, kind, seconds, created_by) VALUES (?,?,?,?,?,?)',
      [orderNo, stepN, url, 'video', seconds, req.session.name || '']));
    res.json({ success: true, id: ins.insertId, url });
  } catch (err) {
    if (err.code === 403) return res.status(400).json({ error: 'Access denied — please add the service account to the photos Shared Drive.' });
    sendServerError(res, err);
  }
});

app.delete('/api/o2d-fms/media/:id', requireAuth, async (req, res) => {
  try {
    const [rows] = await withO2dOrderTables(() => db.query('SELECT step_n, created_by FROM o2d_media WHERE id=?', [req.params.id]));
    if (!rows.length) return res.status(404).json({ error: 'Not found' });
    if (req.session.role !== 'admin' && rows[0].created_by !== (req.session.name || '')) return res.status(403).json({ error: 'Only the person who recorded it can remove it' });
    await db.query('DELETE FROM o2d_media WHERE id=?', [req.params.id]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed PURCHASE FMS module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// ── Purchase step doers — same shape/pattern as o2d_step_doers above. ──


// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed CUSTOMER REPLACEMENT FMS module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// ── Vendor Bin (client 2026-11-05): not-usable goods from Replacement "To Check Goods", plus


// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed CALL REPORTS module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// ── Upload from the ERP (client, 2026-10-18: no third-party sync app) ──

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed GROSS PROFIT module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// ── Net Profit (client, 2026-10-12: "GP ke baad NP nikalna hai, office exp


// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed SALESMAN PROFIT CENTER module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════

async function ensurePlTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS salesman_profiles (
      user_id INT PRIMARY KEY,
      monthly_salary DECIMAL(12,2),
      km_rate DECIMAL(8,2),
      o2d_names VARCHAR(500),
      updated_by INT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS tour_expenses (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      tour_date DATE NOT NULL,
      from_place VARCHAR(255),
      places VARCHAR(500) NOT NULL,
      travel_mode VARCHAR(30),
      fare DECIMAL(10,2) DEFAULT 0,
      stay DECIMAL(10,2) DEFAULT 0,
      food DECIMAL(10,2) DEFAULT 0,
      local DECIMAL(10,2) DEFAULT 0,
      other DECIMAL(10,2) DEFAULT 0,
      total DECIMAL(10,2) DEFAULT 0,
      remark VARCHAR(1000),
      bill_photo VARCHAR(1000),
      status VARCHAR(20) DEFAULT 'pending',
      decided_by INT,
      decided_at DATETIME,
      decision_remark VARCHAR(500),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user_date (user_id, tour_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  // Client voice notes 2026-10-09: a tour has several legs (Jaipur → Niwai →
  // Tonk → Jaipur), each with its own fare and ticket; extra bills (parking…);
  // what "Other" was for; and the day's total order value.
  await addMissingColumns('tour_expenses', [['legs', 'TEXT'], ['bill_photos', 'TEXT'], ['other_note', 'VARCHAR(255)'], ['order_value', 'DECIMAL(12,2)']]);
}


// ── Tour expenses: the salesman enters each outstation day; Vishal / Ajay approve. ──


// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed LEAD FMS module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════

async function addMissingColumns(table, defs) {
  const [cols] = await db.query(`SHOW COLUMNS FROM ${table}`);
  const have = new Set(cols.map(c => c.Field));
  for (const [name, def] of defs) {
    if (have.has(name)) continue;
    try { await db.query(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`); }
    catch (e) { if (e.code !== 'ER_DUP_FIELDNAME') throw e; } // another request added it first
  }
}


// ── WhatsApp settings: catalogue + new-dealer welcome kit ──

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed NEW DEALER ONBOARDING module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════
// Every dealer without its own terms (client 2026-10-24): ₹25,000 limit, 30 days.
const DEALER_DEFAULT_CREDIT_LIMIT = 25000;
const DEALER_DEFAULT_CREDIT_DAYS = 30;


// ══════════════════════════════════════════════════════
// TASK TRANSFERS
// ══════════════════════════════════════════════════════

// POST — Create transfer request (user/hod/admin)
app.post('/api/transfers', requireAuth, async (req, res) => {
  try {
    const { tasks, toUserId } = req.body;
    // A checklist is one row per day; 'future' moves this day and every later
    // not-done day of the same checklist on approval (client list 2026-10-27 #15).
    const allFuture = req.body.checklistScope === 'day' ? 0 : 1;
    // tasks = [{taskId, taskType}]
    if (!tasks || !tasks.length || !toUserId)
      return res.status(400).json({ error: 'Tasks and target user required' });

    const uid = req.session.userId;
    const role = req.session.role;

    // All tasks are read in one query per task type, the pending check is one
    // query and the inserts go 500 rows at a time — this used to be 4–6
    // queries PER task, so a bulk transfer of a few hundred checklist days
    // could run past Vercel's 60 s limit (performance audit 2026-11-24).
    const taskKey = t => `${getTable(t.taskType)}|${t.taskId}`;
    const idsByTable = {};
    for (const t of tasks) (idsByTable[getTable(t.taskType)] = idsByTable[getTable(t.taskType)] || new Set()).add(t.taskId);
    const assignedOf = new Map();   // taskKey -> assigned_to
    for (const [table, ids] of Object.entries(idsByTable)) {
      const [rows] = await db.query(`SELECT id, assigned_to FROM ${table} WHERE id IN (?)`, [[...ids]]);
      rows.forEach(r => assignedOf.set(`${table}|${r.id}`, r.assigned_to));
    }
    let deptOf = null;   // HOD only: user id -> department
    if (role === 'hod') {
      const ids = [...new Set([uid, ...assignedOf.values()].filter(x => x != null).map(Number))];
      const [us] = await db.query('SELECT id, department FROM users WHERE id IN (?)', [ids]);
      deptOf = new Map(us.map(u => [Number(u.id), u.department]));
    }

    // Validate each task — user can only transfer their own, HOD dept, admin any
    for (const t of tasks) {
      if (!assignedOf.has(taskKey(t))) return res.status(404).json({ error: `Task ${t.taskId} not found` });
      const assignedTo = assignedOf.get(taskKey(t));

      if (role === 'user' && assignedTo !== uid)
        return res.status(403).json({ error: 'You can only transfer your own tasks' });

      if (role === 'hod' && deptOf.get(Number(assignedTo)) !== deptOf.get(Number(uid)))
        return res.status(403).json({ error: 'HOD can only transfer tasks of their department' });
    }

    // Insert transfer requests — skip if already pending (or listed twice in this request)
    const [pend] = await db.query(`SELECT task_id, task_type FROM task_transfers WHERE status='pending' AND task_id IN (?)`,
      [[...new Set(tasks.map(t => t.taskId))]]);
    const pendKey = (id, type) => `${String(type || '').toLowerCase()}|${id}`;
    const pending = new Set(pend.map(p => pendKey(p.task_id, p.task_type)));
    const values = [];
    let skipped = 0;
    for (const t of tasks) {
      const k = pendKey(t.taskId, t.taskType);
      if (pending.has(k)) { skipped++; continue; }
      pending.add(k);
      values.push([t.taskId, t.taskType, assignedOf.get(taskKey(t)), toUserId, uid, 'pending', t.taskType === 'checklist' ? allFuture : 0]);
    }
    if (values.length) {
      await ensureTaskTransferCols();
      for (let i = 0; i < values.length; i += 500)
        await db.query('INSERT INTO task_transfers (task_id, task_type, from_user, to_user, requested_by, status, all_future) VALUES ?', [values.slice(i, i + 500)]);
    }

    res.json({ success: true, count: values.length, skipped });
  } catch (err) { sendServerError(res, err); }
});

// GET — Task IDs that already have a pending transfer (for current user's tasks)
app.get('/api/transfers/pending-tasks', requireAuth, async (req, res) => {
  try {
    const [rows] = await db.query(
      `SELECT task_id, task_type FROM task_transfers WHERE status='pending' AND requested_by=?`,
      [req.session.userId]
    );
    res.json(rows);
  } catch (err) { sendServerError(res, err); }
});

// GET — Pending transfers for approval (admin sees all, HOD sees dept)
app.get('/api/transfers', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    let deptFilter = '';
    let params = [];

    if (role === 'hod') {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      // HOD sees transfers of users in their department
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      if (!deptUsers.length) return res.json([]);
      const ids = deptUsers.map(u=>u.id);
      deptFilter = `AND (tt.from_user IN (${ids.map(()=>'?').join(',')}) OR tt.to_user IN (${ids.map(()=>'?').join(',')}))`;
      params = [...ids, ...ids];
    }

    const [allUT] = await db.query('SELECT id,name,department FROM users');
    const uMapT = {};
    allUT.forEach(u => { uMapT[u.id] = u; });

    const [rawTr] = await db.query(`SELECT tt.* FROM task_transfers tt WHERE tt.status = 'pending' ${deptFilter} ORDER BY tt.created_at DESC`, params);
    const rows = rawTr.map(tt => ({
      ...tt,
      fromUserName: uMapT[tt.from_user]?.name || '',
      toUserName: uMapT[tt.to_user]?.name || '',
      requestedByName: uMapT[tt.requested_by]?.name || '',
      fromDept: uMapT[tt.from_user]?.department || ''
    }));

    // Attach task description
    await attachTransferTaskInfo(rows, true);

    res.json(rows);
  } catch (err) { sendServerError(res, err); }
});

// GET — Transfer count for badge
app.get('/api/transfers/count', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const uid = req.session.userId;
    const role = req.session.role;
    let count = 0;
    if (role === 'admin') {
      const [r] = await db.query(`SELECT COUNT(*) AS c FROM task_transfers WHERE status='pending'`);
      count = r[0].c;
    } else {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [uid]);
      const dept = me[0]?.department || '';
      const [deptUsers] = await db.query('SELECT id FROM users WHERE department=?', [dept]);
      if (deptUsers.length) {
        const ids = deptUsers.map(u=>u.id);
        const [r] = await db.query(`SELECT COUNT(*) AS c FROM task_transfers WHERE status='pending' AND (from_user IN (${ids.map(()=>'?').join(',')}) OR to_user IN (${ids.map(()=>'?').join(',')}))`, [...ids,...ids]);
        count = r[0].c;
      }
    }
    res.json({ count });
  } catch (err) { sendServerError(res, err); }
});

// PUT — Approve or reject transfer
app.put('/api/transfers/:id', requireAuth, requireAdminOrHod, async (req, res) => {
  try {
    const { action, note } = req.body; // action: 'approved' | 'rejected'
    const [rows] = await db.query('SELECT * FROM task_transfers WHERE id=?', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'Transfer not found' });
    const tr = rows[0];

    // HOD can only act on transfers involving their own department (GET /api/transfers
    // already scopes visibility the same way — this closes the gap where the write
    // endpoint didn't re-check it, letting an HOD approve/reject any department's transfer).
    if (req.session.role === 'hod') {
      const [me] = await db.query('SELECT department FROM users WHERE id=?', [req.session.userId]);
      const dept = me[0]?.department || '';
      const [involved] = await db.query('SELECT department FROM users WHERE id IN (?,?)', [tr.from_user, tr.to_user]);
      if (!involved.some(u => u.department === dept)) {
        return res.status(403).json({ error: 'Not authorized for this department\'s transfers' });
      }
    }

    await ensureTaskTransferCols();
    await db.query('UPDATE task_transfers SET status=?, note=?, decided_at=NOW(), decided_by=? WHERE id=?', [action, note||'', req.session.userId, req.params.id]);

    if (action === 'approved') {
      const table = getTable(tr.task_type);
      if (table === 'checklist_tasks' && Number(tr.all_future) === 1) {
        // This day and every later not-done day of the same checklist (same key as Checklist Master).
        const [[t]] = await db.query('SELECT assigned_to, title, description, frequency, due_date FROM checklist_tasks WHERE id=?', [tr.task_id]);
        if (t) {
          await db.query(`UPDATE checklist_tasks SET assigned_to=?, transferred_at=NOW(), transferred_from=?
            WHERE (id=? OR (${CL_KEY_WHERE} AND status<>'completed' AND due_date >= ?))`,
            [tr.to_user, tr.from_user, tr.task_id, ...clKeyParams({ assignedTo: t.assigned_to, title: t.title, description: t.description, frequency: t.frequency }), t.due_date]);
        }
      } else {
        await db.query(`UPDATE ${table} SET assigned_to=?, transferred_at=NOW(), transferred_from=? WHERE id=?`, [tr.to_user, tr.from_user, tr.task_id]);
      }
    }
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});

// When a task changed hands (client, 2026-10-17: "kab transfer hua ye show
// karna chahiye") — the approval time on the transfer and on the task itself.
let _taskTransferColsOk = false;
// Task description (+ due date) for transfer rows: one query per task type
// instead of one per row (performance audit 2026-11-24).
async function attachTransferTaskInfo(rows, withDue) {
  const idsByTable = {};
  rows.forEach(r => { if (r.task_id != null) (idsByTable[getTable(r.task_type)] = idsByTable[getTable(r.task_type)] || new Set()).add(r.task_id); });
  const info = new Map();
  for (const [table, ids] of Object.entries(idsByTable)) {
    const [list] = await db.query(`SELECT id, description, DATE_FORMAT(due_date,'%Y-%m-%d') AS due_date FROM ${table} WHERE id IN (?)`, [[...ids]]);
    list.forEach(t => info.set(`${table}|${t.id}`, t));
  }
  rows.forEach(r => {
    const t = info.get(`${getTable(r.task_type)}|${r.task_id}`);
    r.description = t?.description || '—';
    if (withDue) r.due_date = t?.due_date || '—';
  });
}
async function ensureTaskTransferCols() {
  if (_taskTransferColsOk) return;
  await addMissingColumns('task_transfers', [['decided_at', 'DATETIME NULL'], ['decided_by', 'INT NULL'], ['all_future', 'TINYINT NOT NULL DEFAULT 0']]);
  for (const t of ['delegation_tasks', 'checklist_tasks']) await addMissingColumns(t, [['transferred_at', 'DATETIME NULL'], ['transferred_from', 'INT NULL']]);
  _taskTransferColsOk = true;
}

// GET — My sent transfer requests (for users to track)
app.get('/api/transfers/my', requireAuth, async (req, res) => {
  try {
    const [allUMy] = await db.query('SELECT id,name FROM users');
    const uMapMy = {};
    allUMy.forEach(u => { uMapMy[u.id] = u.name; });

    const [rawMy] = await db.query(`SELECT tt.* FROM task_transfers tt WHERE tt.requested_by=? ORDER BY tt.created_at DESC LIMIT 20`, [req.session.userId]);
    const rows = rawMy.map(tt => ({ ...tt, fromUserName: uMapMy[tt.from_user]||'', toUserName: uMapMy[tt.to_user]||'' }));
    await attachTransferTaskInfo(rows, false);
    res.json(rows);
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed EMPLOYEES module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════
const EMP_FIELDS = {
  designation: 100, joining_date: 'date', dob: 'date', gender: 20, blood_group: 10, father_name: 150,
  alt_phone: 30, personal_email: 150, emergency_name: 150, emergency_relation: 50, emergency_phone: 30,
  current_address: 500, permanent_address: 500, aadhaar_no: 20, pan_no: 20,
  bank_name: 100, bank_account: 40, bank_ifsc: 20, uan_no: 30, esic_no: 30, notes: 1000
};

async function ensureEmployeeTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS employee_profiles (
      user_id INT PRIMARY KEY,
      ${Object.entries(EMP_FIELDS).map(([k, v]) => `${k} ${v === 'date' ? 'DATE' : v > 255 ? 'TEXT' : `VARCHAR(${v})`}`).join(',\n      ')},
      updated_by INT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS employee_documents (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      doc_type VARCHAR(60) NOT NULL,
      file_name VARCHAR(255),
      drive_file_id VARCHAR(100) NOT NULL,
      mime_type VARCHAR(100),
      uploaded_by INT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS employee_salary_history (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NOT NULL,
      old_salary DECIMAL(12,2),
      new_salary DECIMAL(12,2),
      changed_by INT,
      changed_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_user (user_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  `);
}
let _empTablesOk = false;
async function withEmpTables(fn) {
  if (!_empTablesOk) { await ensureEmployeeTables(); await ensurePlTables(); _empTablesOk = true; }
  return fn();
}
async function canSeeEmployees(req) {
  return req.session.role === 'admin' || (await hasPageGrant(req, 'employees'));
}


// Home location (client 2026-10-29): every employee saves their own from the Profile
// page with the phone's GPS; shown on their Employees record as a map link.
let _empHomeOk = false;
async function ensureEmpHomeCols() {
  if (_empHomeOk) return;
  await withEmpTables(() => db.query('SELECT 1 FROM employee_profiles LIMIT 1'));
  await addMissingColumns('employee_profiles', [['home_lat', 'DECIMAL(10,7) NULL'], ['home_lng', 'DECIMAL(10,7) NULL'], ['home_accuracy', 'INT NULL'], ['home_saved_at', 'DATETIME NULL']]);
  _empHomeOk = true;
}
app.get('/api/my-home-location', requireAuth, async (req, res) => {
  try {
    await ensureEmpHomeCols();
    const [[p]] = await db.query("SELECT home_lat, home_lng, home_accuracy, DATE_FORMAT(home_saved_at,'%Y-%m-%d %H:%i') AS at FROM employee_profiles WHERE user_id=?", [req.session.userId]);
    res.json(p && p.home_lat != null ? { lat: Number(p.home_lat), lng: Number(p.home_lng), accuracy: p.home_accuracy, at: p.at } : {});
  } catch (err) { sendServerError(res, err); }
});
app.put('/api/my-home-location', requireAuth, async (req, res) => {
  try {
    const lat = Number((req.body || {}).lat), lng = Number((req.body || {}).lng), acc = Math.round(Number((req.body || {}).accuracy) || 0) || null;
    if (!(lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) || (lat === 0 && lng === 0)) return res.status(400).json({ error: 'Could not get a valid location — turn on GPS and try again' });
    await ensureEmpHomeCols();
    await db.query(`INSERT INTO employee_profiles (user_id, home_lat, home_lng, home_accuracy, home_saved_at, updated_by) VALUES (?,?,?,?,NOW(),?)
      ON DUPLICATE KEY UPDATE home_lat=VALUES(home_lat), home_lng=VALUES(home_lng), home_accuracy=VALUES(home_accuracy), home_saved_at=NOW(), updated_by=VALUES(updated_by)`,
      [req.session.userId, lat, lng, acc, req.session.userId]);
    res.json({ success: true });
  } catch (err) { sendServerError(res, err); }
});


// ══════════════════════════════════════════════════════
// PAGES
// ══════════════════════════════════════════════════════
app.get('/', (req, res) => { res.set('Cache-Control', CDN_CACHE); res.type('html').send(versionedHtml('index.html')); });
// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed CHECKLIST MASTER module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════
const CL_KEY_WHERE = 'assigned_to=? AND COALESCE(title,\'\')=? AND COALESCE(description,\'\')=? AND COALESCE(frequency,\'\')=?';
const clKeyParams = k => [Number(k.assignedTo), String(k.title || ''), String(k.description || ''), String(k.frequency || '')];
// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed DROPDOWN MASTER module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════
let _ddListOk = false;
async function ddListTable() {
  if (_ddListOk) return;
  await db.query(`CREATE TABLE IF NOT EXISTS dd_lists (list_key VARCHAR(40) PRIMARY KEY, items TEXT NOT NULL, updated_by INT,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
  _ddListOk = true;
}
const DD_STATIC = {
  uom: ['PCS', 'SET', 'BOX', 'PKT', 'KG', 'LTR', 'MTR', 'ROLL', 'DOZEN', 'PAIR'],
  gst: ['0%', '5%', '12%', '18%', '28%'],
  brought_by: ['Salesman', 'Courier', 'Transport', 'Customer khud', 'Dealer khud'],
  repl_defect: ['Not working', 'Tuta hua (broken)', 'Noise / awaaz', 'Motor jal gaya', 'Speed kam', 'Body damage', 'Wiring problem'],
  repl_not_ours: ['Other company product', 'Warranty expired', 'Customer damage', 'No bill'],
  ow_reason: ['Bill older than 1 year', 'No bill', 'Water damage', 'Burnt', 'Physical damage', 'Opened by customer'],
  hold_reason: ['Out of stock', 'Payment pending', 'Stopped by party', 'Credit limit exceeded', 'Rate not confirmed'],
  delay_reason: ['Out of stock', 'Party not available', 'No transport', 'Payment pending', 'Staff on leave'],
  inout_reason: ['Fewer spares received', 'Old piece not returned', 'Left with customer'],
  received_by: ['Dukaan malik', 'Staff', 'Transport', 'Counter boy'],
  staff: []
};
async function ddSeed(key) {
  const q = (sql, p) => db.query(sql, p).then(([r]) => r.map(x => String(x.v || '').trim()).filter(Boolean)).catch(() => []);
  if (key === 'department') return q("SELECT DISTINCT department AS v FROM users WHERE is_active=1 AND department<>'' ORDER BY v");
  if (key === 'city') return q("SELECT city AS v FROM o2d_dealers WHERE city<>'' GROUP BY city ORDER BY COUNT(*) DESC LIMIT 150");
  if (key === 'area') return q("SELECT v FROM (SELECT area AS v FROM o2d_dealers WHERE area<>'' UNION ALL SELECT area FROM leads WHERE area<>'') a GROUP BY v ORDER BY COUNT(*) DESC LIMIT 200");
  if (key === 'transport') return q("SELECT transport_name AS v FROM dealer_onboardings WHERE transport_name<>'' GROUP BY v ORDER BY COUNT(*) DESC LIMIT 100");
  if (key === 'vehicle') return q("SELECT vehicle AS v FROM petty_cash WHERE vehicle<>'' GROUP BY v ORDER BY COUNT(*) DESC LIMIT 60");
  if (key === 'payee') return q("SELECT payee AS v FROM petty_cash WHERE payee<>'' GROUP BY v ORDER BY COUNT(*) DESC LIMIT 80");
  return DD_STATIC[key] ? DD_STATIC[key].slice() : [];
}
const DD_KEYS = ['city', 'area', 'transport', 'vehicle', 'payee', 'department', ...Object.keys(DD_STATIC)];
app.get('/api/dd-lists', requireAuth, async (req, res) => {
  try {
    await ddListTable();
    const [rows] = await db.query('SELECT list_key, items FROM dd_lists');
    const saved = {};
    rows.forEach(r => { try { saved[r.list_key] = JSON.parse(r.items); } catch (e) { /* bad row — reseed */ } });
    const out = {};
    for (const k of DD_KEYS) out[k] = { items: Array.isArray(saved[k]) ? saved[k] : await ddSeed(k), saved: Array.isArray(saved[k]) };
    res.json({ lists: out });
  } catch (err) { sendServerError(res, err); }
});

// ══════════════════════════════════════════════════════
// SHARED HELPERS — kept from the removed DELIVERY → COLLECTION module (used by O2D / tasks / users)
// ══════════════════════════════════════════════════════


// X-App-Ver = this deploy's app.html: a tab left open shows/loads the new version
// instead of running old code for days (client video 2026-11-12 — PC Follow-up
// looked "wapas waisa" on a tab opened before the 11-07 change). Vercel gives
// every file the same mtime, so the plain ETag only changes with the file size.
// Asset links in the pages carry a content hash (/theme.js?v=3f2a91c0e1b4).
// Hostinger's CDN serves files from public/ itself with a 7-day cache and never
// sees our Cache-Control, so a plain /theme.js could stay old in browsers for a
// week after a deploy (2026-11-28: new app.html ran with an old theme.js). The
// hash changes only when that file changes, so unchanged files stay cached.
const _assetVer = new Map();
function assetVer(rel) {
  if (!_assetVer.has(rel)) {
    let v = '';
    try { v = crypto.createHash('sha1').update(require('fs').readFileSync(path.join(__dirname, 'public', rel))).digest('hex').slice(0, 12); }
    catch (e) { v = ''; } // not a file in public/ — leave the link as it is
    _assetVer.set(rel, v);
  }
  return _assetVer.get(rel);
}
const _versionedHtml = new Map();
function versionedHtml(file) {
  if (!_versionedHtml.has(file)) {
    const html = require('fs').readFileSync(path.join(__dirname, 'public', file), 'utf8');
    _versionedHtml.set(file, html.replace(/(\b(?:src|href)=")\/([\w./-]+\.(?:css|js|png|svg|webp|jpg|jpeg|ico|json))"/g,
      (m, attr, rel) => { const v = assetVer(rel); return v ? `${attr}/${rel}?v=${v}"` : m; })
      // scripts that load a file themselves: '/fms-flows.js?v=4' → '/fms-flows.js?v=<hash>'
      .replace(/(['"])\/([\w./-]+\.(?:js|css))\?v=[\w.-]+\1/g, (m, q, rel) => { const v = assetVer(rel); return v ? `${q}/${rel}?v=${v}${q}` : m; }));
  }
  return _versionedHtml.get(file);
}
// The page's version covers every asset it links, so any changed file makes open tabs offer a reload.
let _appHtmlVer = null;
function appHtmlVer() {
  if (!_appHtmlVer) { try { _appHtmlVer = crypto.createHash('sha1').update(versionedHtml('app.html')).digest('hex').slice(0, 12); } catch (e) { _appHtmlVer = 'x'; } }
  return _appHtmlVer;
}
app.get('/app', (req, res) => {
  res.set('Cache-Control', CDN_CACHE);
  res.set('X-App-Ver', appHtmlVer());
  res.type('html').send(versionedHtml('app.html'));
});

if (process.env.VERCEL) {
  module.exports = async (req, res) => {
    await _dbReady;
    return app(req, res);
  };
} else {
  _dbReady.finally(() => app.listen(PORT, () => {
    console.log(`\n  ✦ Task Manager: http://localhost:${PORT}`);
  }));
}