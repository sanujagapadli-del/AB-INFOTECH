// ══════════════════════════════════════════════════════
// LEADS CRM (2026-12-03) — leads from IndiaMART (CRM Pull API) and Meta
// Lead Ads (Graph API), worked NeoDove-style: campaigns with stages, an
// agent per lead, click-to-call with the call result logged, follow-ups,
// dashboard and call reports.
//
// Access: page 'crm' = own (assigned) leads; 'crm-all' = every lead +
// assigning; admin = everything + Settings (API keys, campaigns, sync).
// All times are IST 'YYYY-MM-DD HH:MM:SS' strings made here in JS, so the
// server's / database's own time zone never matters.
// ══════════════════════════════════════════════════════
const crypto = require('crypto');

module.exports = function mountCrm(app, { db, requireAuth, sendServerError, getAppSetting, setAppSetting, sessionPageAccessRaw, parsePageAccess }) {
  // ── time (IST) ───────────────────────────────────────
  const IST_MS = 5.5 * 3600 * 1000;
  const pad = n => String(n).padStart(2, '0');
  const istParts = (ms = Date.now()) => { const d = new Date(ms + IST_MS); return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() }; };
  const istStr = (ms = Date.now()) => { const p = istParts(ms); return `${p.y}-${pad(p.mo + 1)}-${pad(p.d)} ${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`; };
  const istDay = (ms = Date.now()) => istStr(ms).slice(0, 10);
  const istToMs = s => { const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(s || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) - IST_MS : NaN; };
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // IndiaMART wants "03-Dec-202610:30:00" (IST, no space between date and time)
  const imTime = ms => { const p = istParts(ms); return `${pad(p.d)}-${MON[p.mo]}-${p.y}${pad(p.h)}:${pad(p.mi)}:${pad(p.s)}`; };
  const isYmd = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  const dtOrNull = s => { const v = String(s || '').trim().replace('T', ' '); if (!v) return null; if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(v)) return v + ':00'; return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? v : undefined; };

  // ── small helpers ────────────────────────────────────
  const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
  const phoneKey = p => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : (d || null); };
  const userError = (status, message) => Object.assign(new Error(message), { status, userFacing: true });
  const sendErr = (res, err) => err && err.userFacing ? res.status(err.status).json({ error: err.message }) : sendServerError(res, err);
  const SOURCES = ['INDIAMART', 'META', 'MANUAL', 'FILE_UPLOAD', 'WALK_IN', 'REFERENCE', 'WEBSITE', 'OTHER'];
  const CALL_STATUSES = ['connected', 'not_picked', 'busy', 'switched_off', 'not_reachable', 'wrong_number', 'call_back'];

  // ── API keys at rest: AES-256-GCM with a key from SESSION_SECRET ──
  const encKey = () => crypto.createHash('sha256').update(String(process.env.SESSION_SECRET || 'genosub') + ':crm-keys').digest();
  function seal(plain) {
    if (!plain) return '';
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', encKey(), iv);
    const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return 'v1:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }
  function unseal(blob) {
    if (!blob || !String(blob).startsWith('v1:')) return '';
    try {
      const b = Buffer.from(String(blob).slice(3), 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', encKey(), b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    } catch (e) { return ''; } // SESSION_SECRET changed → key must be entered again
  }
  const mask = s => (s ? `••••${String(s).slice(-4)}` : '');

  // ── tables ───────────────────────────────────────────
  let _tablesOk = false;
  async function ensureTables() {
    if (_tablesOk) return;
    await db.query(`CREATE TABLE IF NOT EXISTS crm_campaigns (
      id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(120) NOT NULL, sort INT NOT NULL DEFAULT 0,
      is_active TINYINT NOT NULL DEFAULT 1, created_at DATETIME NULL, UNIQUE KEY uq_name (name)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.query(`CREATE TABLE IF NOT EXISTS crm_stages (
      id INT AUTO_INCREMENT PRIMARY KEY, campaign_id INT NOT NULL, name VARCHAR(80) NOT NULL,
      kind VARCHAR(10) NOT NULL DEFAULT 'open', color VARCHAR(16) NULL, sort INT NOT NULL DEFAULT 0, INDEX idx_campaign (campaign_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.query(`CREATE TABLE IF NOT EXISTS crm_leads (
      id INT AUTO_INCREMENT PRIMARY KEY, campaign_id INT NOT NULL, stage_id INT NOT NULL,
      name VARCHAR(200) NOT NULL DEFAULT '', phone VARCHAR(30) NOT NULL DEFAULT '', phone_key VARCHAR(10) NULL, alt_phone VARCHAR(30) NULL,
      email VARCHAR(200) NULL, company VARCHAR(200) NULL, city VARCHAR(120) NULL, state VARCHAR(120) NULL, address VARCHAR(500) NULL, pincode VARCHAR(12) NULL,
      source VARCHAR(20) NOT NULL DEFAULT 'MANUAL', source_detail VARCHAR(200) NULL, product VARCHAR(300) NULL, message TEXT NULL,
      category VARCHAR(120) NULL, tag VARCHAR(120) NULL, remark VARCHAR(1000) NULL,
      assigned_to INT NULL, next_followup_at DATETIME NULL, last_call_at DATETIME NULL, last_call_status VARCHAR(20) NULL,
      calls_count INT NOT NULL DEFAULT 0, enquiries INT NOT NULL DEFAULT 1,
      lead_at DATETIME NOT NULL, created_at DATETIME NOT NULL, updated_at DATETIME NOT NULL, created_by INT NULL,
      INDEX idx_phone (phone_key), INDEX idx_assigned (assigned_to), INDEX idx_stage (stage_id), INDEX idx_campaign (campaign_id),
      INDEX idx_followup (next_followup_at), INDEX idx_lead_at (lead_at), INDEX idx_updated (updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.query(`CREATE TABLE IF NOT EXISTS crm_activities (
      id INT AUTO_INCREMENT PRIMARY KEY, lead_id INT NOT NULL, user_id INT NULL, type VARCHAR(20) NOT NULL,
      call_status VARCHAR(20) NULL, note TEXT NULL, meta VARCHAR(1000) NULL, created_at DATETIME NOT NULL,
      INDEX idx_lead (lead_id), INDEX idx_type_time (type, created_at), INDEX idx_user_time (user_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    // one row per enquiry id (IndiaMART UNIQUE_QUERY_ID / Meta leadgen id) — a re-fetch never doubles a lead
    await db.query(`CREATE TABLE IF NOT EXISTS crm_lead_refs (
      source VARCHAR(20) NOT NULL, ref VARCHAR(80) NOT NULL, lead_id INT NOT NULL, created_at DATETIME NULL, PRIMARY KEY (source, ref)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    await db.query(`CREATE TABLE IF NOT EXISTS crm_sync_log (
      id INT AUTO_INCREMENT PRIMARY KEY, source VARCHAR(20) NOT NULL, ok TINYINT NOT NULL, fetched INT NOT NULL DEFAULT 0,
      added INT NOT NULL DEFAULT 0, repeats INT NOT NULL DEFAULT 0, message VARCHAR(1000) NULL, at DATETIME NOT NULL, INDEX idx_at (at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
    const [[c]] = await db.query('SELECT COUNT(*) AS n FROM crm_campaigns');
    if (!Number(c.n)) await createCampaign('Sales', DEFAULT_STAGES, { ifMissing: true });
    _tablesOk = true;
  }
  const DEFAULT_STAGES = [
    { name: 'Fresh', kind: 'open', color: '#2554E8' }, { name: 'Interested', kind: 'open', color: '#14B8A6' },
    { name: 'Follow-up', kind: 'open', color: '#F59E0B' }, { name: 'Customer', kind: 'won', color: '#168A4A' },
    { name: 'Lost', kind: 'lost', color: '#C0262D' }
  ];
  async function createCampaign(name, stages, { ifMissing = false } = {}) {
    const [r] = await db.query(`INSERT${ifMissing ? ' IGNORE' : ''} INTO crm_campaigns (name, sort, created_at) VALUES (?,?,?)`, [name, 0, istStr()]);
    if (!r.affectedRows) return null; // another request made it first
    for (let i = 0; i < stages.length; i++) {
      const s = stages[i];
      await db.query('INSERT INTO crm_stages (campaign_id, name, kind, color, sort) VALUES (?,?,?,?,?)', [r.insertId, s.name, s.kind, s.color || null, i]);
    }
    return r.insertId;
  }
  const crm = fn => async (req, res) => { try { await ensureTables(); await fn(req, res); } catch (err) { sendErr(res, err); } };

  // ── access ───────────────────────────────────────────
  async function perm(req) {
    if (req.session.role === 'admin') return { can: true, all: true, admin: true };
    const pages = parsePageAccess(await sessionPageAccessRaw(req), req.session.role);
    const all = pages.includes('crm-all');
    return { can: all || pages.includes('crm'), all, admin: false };
  }
  async function needCrm(req) { const p = await perm(req); if (!p.can) throw userError(403, 'You do not have access to the CRM'); return p; }
  async function needAll(req) { const p = await needCrm(req); if (!p.all) throw userError(403, 'Only a CRM manager can do this'); return p; }
  async function needAdmin(req) { const p = await perm(req); if (!p.admin) throw userError(403, 'Only Admin can change CRM settings'); return p; }
  async function leadFor(req, p, id) {
    const [[l]] = await db.query('SELECT * FROM crm_leads WHERE id=?', [Number(id) || 0]);
    if (!l) throw userError(404, 'Lead not found');
    if (!p.all && Number(l.assigned_to) !== Number(req.session.userId)) throw userError(403, 'This lead is not assigned to you');
    return l;
  }
  async function crmUsers() {
    const [rows] = await db.query("SELECT id, name, role, page_access FROM users WHERE is_active IS NULL OR is_active=1 ORDER BY name");
    return rows.filter(u => u.role === 'admin' || /"crm(-all)?"/.test(String(u.page_access || ''))).map(u => ({ id: u.id, name: u.name }));
  }

  // ── settings ─────────────────────────────────────────
  const CFG_KEY = 'crm_cfg';
  async function getCfg() {
    let c = {};
    try { c = JSON.parse((await getAppSetting(CFG_KEY)) || '{}') || {}; } catch (e) { c = {}; }
    c.indiamart = c.indiamart || {}; c.meta = c.meta || {}; c.assign = c.assign || {};
    c.autoSyncMin = [0, 5, 10, 15, 30, 60].includes(Number(c.autoSyncMin)) ? Number(c.autoSyncMin) : 10;
    return c;
  }
  const saveCfg = c => setAppSetting(CFG_KEY, JSON.stringify(c));
  async function stagesOf(campaignId) {
    const [rows] = await db.query('SELECT * FROM crm_stages WHERE campaign_id=? ORDER BY sort, id', [campaignId]);
    return rows;
  }
  async function defaultCampaignId(preferred) {
    if (preferred) { const [[c]] = await db.query('SELECT id FROM crm_campaigns WHERE id=? AND is_active=1', [preferred]); if (c) return c.id; }
    const [[c]] = await db.query('SELECT id FROM crm_campaigns WHERE is_active=1 ORDER BY sort, id LIMIT 1');
    if (!c) throw userError(400, 'Create a campaign first (CRM → Settings)');
    return c.id;
  }
  async function firstStage(campaignId) {
    const st = await stagesOf(campaignId);
    const open = st.find(s => s.kind === 'open') || st[0];
    if (!open) throw userError(400, 'This campaign has no stages');
    return open.id;
  }

  // ── activity log ─────────────────────────────────────
  async function logAct(leadId, userId, type, { status = null, note = null, meta = null, at = null } = {}) {
    await db.query('INSERT INTO crm_activities (lead_id, user_id, type, call_status, note, meta, created_at) VALUES (?,?,?,?,?,?,?)',
      [leadId, userId || null, type, status, note ? String(note).slice(0, 5000) : null, meta ? JSON.stringify(meta).slice(0, 1000) : null, at || istStr()]);
  }

  // ── lead intake (sync, manual, file) ─────────────────
  // Returns { id, repeat: bool, skipped: bool }. Same enquiry id → skipped;
  // same phone already in the CRM → that lead gets "enquired again".
  async function nextAssignee(cfg) {
    const ids = Array.isArray(cfg.assign.userIds) ? cfg.assign.userIds.map(Number).filter(Boolean) : [];
    if (cfg.assign.mode !== 'round_robin' || !ids.length) return null;
    const [act] = await db.query(`SELECT id FROM users WHERE id IN (${ids.map(() => '?').join(',')}) AND (is_active IS NULL OR is_active=1)`, ids);
    const live = ids.filter(id => act.some(u => Number(u.id) === id));
    if (!live.length) return null;
    const cur = Number(cfg.assign.cursor) || 0;
    cfg.assign.cursor = (cur + 1) % live.length;
    return live[cur % live.length];
  }
  async function intake(lead, { source, ref, userId = null, campaignId = null, assignTo, cfg }) {
    if (ref) {
      const [[seen]] = await db.query('SELECT lead_id FROM crm_lead_refs WHERE source=? AND ref=?', [source, ref]);
      if (seen) return { id: seen.lead_id, skipped: true };
    }
    const key = phoneKey(lead.phone);
    const now = istStr();
    const at = dtOrNull(lead.lead_at) || now;
    if (key && key.length === 10) {
      const [[old]] = await db.query('SELECT id FROM crm_leads WHERE phone_key=? ORDER BY id DESC LIMIT 1', [key]);
      if (old) {
        await db.query('UPDATE crm_leads SET enquiries=enquiries+1, updated_at=?, product=COALESCE(NULLIF(?,\'\'), product) WHERE id=?', [now, str(lead.product, 300), old.id]);
        await logAct(old.id, userId, 'enquiry', { note: [lead.product, lead.message].filter(Boolean).join(' — ').slice(0, 2000) || null, meta: { source, detail: lead.source_detail || '' }, at });
        if (ref) await db.query('INSERT IGNORE INTO crm_lead_refs (source, ref, lead_id, created_at) VALUES (?,?,?,?)', [source, ref, old.id, now]);
        return { id: old.id, repeat: true };
      }
    }
    const camp = await defaultCampaignId(campaignId);
    const stage = await firstStage(camp);
    const assignee = assignTo !== undefined ? assignTo : await nextAssignee(cfg);
    const [r] = await db.query(`INSERT INTO crm_leads (campaign_id, stage_id, name, phone, phone_key, alt_phone, email, company, city, state, address, pincode,
      source, source_detail, product, message, category, tag, remark, assigned_to, next_followup_at, lead_at, created_at, updated_at, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [camp, stage, str(lead.name, 200), str(lead.phone, 30), key, str(lead.alt_phone, 30) || null, str(lead.email, 200) || null, str(lead.company, 200) || null,
        str(lead.city, 120) || null, str(lead.state, 120) || null, str(lead.address, 500) || null, str(lead.pincode, 12) || null,
        source, str(lead.source_detail, 200) || null, str(lead.product, 300) || null, lead.message ? String(lead.message).slice(0, 8000) : null,
        str(lead.category, 120) || null, str(lead.tag, 120) || null, str(lead.remark, 1000) || null, assignee || null, dtOrNull(lead.next_followup_at) || null,
        at, now, now, userId]);
    if (ref) await db.query('INSERT IGNORE INTO crm_lead_refs (source, ref, lead_id, created_at) VALUES (?,?,?,?)', [source, ref, r.insertId, now]);
    await logAct(r.insertId, userId, 'created', { meta: { source, assignedTo: assignee || null } });
    return { id: r.insertId, repeat: false };
  }

  // ── IndiaMART CRM Pull API ───────────────────────────
  // One call per 5 minutes and at most 7 days per call (IndiaMART's own rules).
  const IM_URL = 'https://mapi.indiamart.com/wservce/crm/crmListing/v2/';
  const IM_MIN_GAP_MS = 5 * 60 * 1000, IM_MAX_SPAN_MS = 7 * 24 * 3600 * 1000 - 60 * 1000;
  const IM_TYPES = { W: 'Direct enquiry', B: 'Buy-lead', P: 'Call (PNS)', BIZ: 'Catalog enquiry', WA: 'WhatsApp enquiry', V: 'Call', U: 'Enquiry' };
  async function imCall(key, startMs, endMs) {
    const url = `${IM_URL}?glusr_crm_key=${encodeURIComponent(key)}&start_time=${encodeURIComponent(imTime(startMs))}&end_time=${encodeURIComponent(imTime(endMs))}`;
    let r, text;
    try { r = await fetch(url, { signal: AbortSignal.timeout(30000) }); text = await r.text(); } catch (e) { throw userError(502, 'Could not reach IndiaMART — ' + (e.name === 'TimeoutError' ? 'no answer in 30 s' : e.message)); }
    let j; try { j = JSON.parse(text); } catch (e) { throw userError(502, `IndiaMART answered something unexpected (HTTP ${r.status})`); }
    const code = Number(j.CODE);
    // what IndiaMART said, for the fetch log (never the key)
    const info = `IndiaMART said ${j.CODE}${j.STATUS ? ' ' + j.STATUS : ''}${j.TOTAL_RECORDS != null ? ', ' + j.TOTAL_RECORDS + ' records' : ''}${j.MESSAGE ? ' — ' + String(j.MESSAGE).slice(0, 200) : ''} · asked ${imTime(startMs)} → ${imTime(endMs)} IST`;
    if (code === 200) { const rows = Array.isArray(j.RESPONSE) ? j.RESPONSE : []; rows.info = info; return rows; }
    if (code === 204) { const rows = []; rows.info = info; return rows; } // no leads in that time
    if (code === 429) throw userError(429, 'IndiaMART: this key was already used in the last 5 minutes. If NeoDove or another CRM pulls leads with the same key, IndiaMART lets only one of them fetch every 5 minutes — the next automatic fetch will try again.');
    if (code === 401) throw userError(400, `IndiaMART: ${j.MESSAGE || 'wrong CRM key'} (IndiaMART seller panel → Lead Manager → CRM key)`);
    throw userError(400, `IndiaMART: ${j.MESSAGE || 'error ' + (j.CODE || r.status)}`);
  }
  const clean = s => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').trim();
  function imLead(x) {
    const alt = [x.SENDER_MOBILE_ALT, x.SENDER_PHONE, x.SENDER_PHONE_ALT].map(v => String(v || '').trim()).find(Boolean) || '';
    const msg = [x.SUBJECT && `Subject: ${clean(x.SUBJECT)}`, clean(x.QUERY_MESSAGE)].filter(Boolean).join('\n');
    return {
      name: clean(x.SENDER_NAME) || 'IndiaMART buyer', phone: String(x.SENDER_MOBILE || '').trim(), alt_phone: alt, email: String(x.SENDER_EMAIL || x.SENDER_EMAIL_ALT || '').trim(),
      company: clean(x.SENDER_COMPANY), address: clean(x.SENDER_ADDRESS), city: clean(x.SENDER_CITY), state: clean(x.SENDER_STATE), pincode: String(x.SENDER_PINCODE || '').trim(),
      product: clean(x.QUERY_PRODUCT_NAME), message: msg, category: clean(x.QUERY_MCAT_NAME), source_detail: IM_TYPES[x.QUERY_TYPE] || (x.QUERY_TYPE ? 'Type ' + x.QUERY_TYPE : 'Enquiry'),
      lead_at: String(x.QUERY_TIME || '').trim()
    };
  }
  async function syncIndiamart(cfg, { manual } = {}) {
    const key = unseal(cfg.indiamart.key);
    if (!key) throw userError(400, 'IndiaMART key is not set (CRM → Settings)');
    const now = Date.now(), last = Number(cfg.indiamart.lastCallAt) || 0;
    if (now - last < IM_MIN_GAP_MS) {
      const wait = Math.ceil((IM_MIN_GAP_MS - (now - last)) / 60000);
      if (manual) throw userError(429, `IndiaMART allows one fetch every 5 minutes — try again in ${wait} min`);
      return null;
    }
    const lastEnd = Number(cfg.indiamart.lastEndMs) || 0;
    const start = Math.max(lastEnd ? lastEnd - 10 * 60 * 1000 : now - IM_MAX_SPAN_MS, now - IM_MAX_SPAN_MS); // 10 min overlap; ids stop doubles
    cfg.indiamart.lastCallAt = now;
    await saveCfg(cfg);
    const rows = await imCall(key, start, now);
    let added = 0, repeats = 0;
    for (const x of rows) {
      const ref = String(x.UNIQUE_QUERY_ID || '').trim() || null;
      const r = await intake(imLead(x), { source: 'INDIAMART', ref, campaignId: cfg.indiamart.campaignId, cfg });
      if (r.skipped) continue;
      if (r.repeat) repeats++; else added++;
    }
    cfg.indiamart.lastEndMs = now;
    await saveCfg(cfg);
    return { fetched: rows.length, added, repeats, gapNote: [lastEnd && now - lastEnd > IM_MAX_SPAN_MS ? 'More than 7 days since the last fetch — older enquiries are not available from IndiaMART' : '', rows.info].filter(Boolean).join(' · ') };
  }

  // ── Meta Lead Ads (Graph API) ────────────────────────
  const GRAPH = 'https://graph.facebook.com/v21.0';
  async function graph(path, token, params = {}) {
    const q = new URLSearchParams({ ...params, access_token: token });
    let r, j;
    try { r = await fetch(`${GRAPH}/${path}?${q}`, { signal: AbortSignal.timeout(30000) }); j = await r.json(); } catch (e) { throw userError(502, 'Could not reach Meta — ' + (e.name === 'TimeoutError' ? 'no answer in 30 s' : e.message)); }
    if (j && j.error) throw userError(400, `Meta: ${j.error.message || 'error'}${j.error.code === 190 ? ' (the token has expired or is wrong — make a new Page access token)' : ''}`);
    return j;
  }
  async function graphNext(url) {
    // paging links carry the token — only ever follow them back to Meta itself
    if (!/^https:\/\/graph\.facebook\.com\//.test(String(url))) throw userError(502, 'Meta sent an unexpected next-page link');
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const j = await r.json();
    if (j && j.error) throw userError(400, `Meta: ${j.error.message || 'error'}`);
    return j;
  }
  async function metaForms(pageId, token) {
    const j = await graph(`${encodeURIComponent(pageId)}/leadgen_forms`, token, { fields: 'id,name,status,leads_count', limit: '100' });
    return (j.data || []).map(f => ({ id: f.id, name: f.name, status: f.status, leads: f.leads_count }));
  }
  function metaLead(x, formName) {
    const f = {};
    (x.field_data || []).forEach(d => { f[String(d.name || '').toLowerCase()] = (d.values || []).join(', '); });
    const pick = (...ks) => { for (const k of ks) if (f[k]) return f[k]; return ''; };
    const used = new Set(['full_name', 'name', 'first_name', 'last_name', 'phone_number', 'phone', 'mobile', 'mobile_number', 'email', 'city', 'state', 'province', 'zip', 'post_code', 'zip_code', 'company_name', 'company', 'street_address', 'address']);
    const extra = Object.entries(f).filter(([k]) => !used.has(k)).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`);
    const t = Date.parse(String(x.created_time || '').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
    return {
      name: pick('full_name', 'name') || [f.first_name, f.last_name].filter(Boolean).join(' ') || 'Meta lead',
      phone: pick('phone_number', 'phone', 'mobile', 'mobile_number'), email: pick('email'), city: pick('city'), state: pick('state', 'province'),
      pincode: pick('zip', 'post_code', 'zip_code'), company: pick('company_name', 'company'), address: pick('street_address', 'address'),
      product: formName || '', message: extra.join('\n'), lead_at: Number.isFinite(t) ? istStr(t) : '',
      source_detail: [formName, x.ad_name, x.platform && String(x.platform).toUpperCase()].filter(Boolean).join(' · ')
    };
  }
  async function syncMeta(cfg) {
    const token = unseal(cfg.meta.token), pageId = str(cfg.meta.pageId, 40);
    if (!token || !pageId) throw userError(400, 'Meta Page ID / access token is not set (CRM → Settings)');
    const now = Date.now();
    const since = Math.floor(((Number(cfg.meta.lastMs) || now - 30 * 24 * 3600 * 1000) - 10 * 60 * 1000) / 1000); // first time: last 30 days
    let forms = await metaForms(pageId, token);
    const chosen = Array.isArray(cfg.meta.formIds) && cfg.meta.formIds.length ? new Set(cfg.meta.formIds.map(String)) : null;
    forms = forms.filter(f => (chosen ? chosen.has(String(f.id)) : f.status !== 'ARCHIVED'));
    let fetched = 0, added = 0, repeats = 0;
    for (const form of forms) {
      let j = await graph(`${form.id}/leads`, token, {
        fields: 'id,created_time,field_data,ad_name,campaign_name,platform', limit: '100',
        filtering: JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: since }])
      });
      for (let page = 0; page < 50; page++) {
        for (const x of j.data || []) {
          fetched++;
          const r = await intake(metaLead(x, form.name), { source: 'META', ref: String(x.id), campaignId: cfg.meta.campaignId, cfg });
          if (r.skipped) continue;
          if (r.repeat) repeats++; else added++;
        }
        if (!(j.paging && j.paging.next)) break;
        j = await graphNext(j.paging.next);
      }
    }
    cfg.meta.lastMs = now;
    await saveCfg(cfg);
    return { fetched, added, repeats, forms: forms.length };
  }

  // ── sync runner (button + timer), one at a time across instances ──
  let _syncing = false;
  async function runSync(which, { manual = false, userId = null } = {}) {
    if (_syncing) throw userError(409, 'A fetch is already running — try again in a minute');
    _syncing = true;
    let lock = false, conn = null;
    try {
      conn = await db.getConnection(); // GET_LOCK belongs to one connection — take and free it on the same one
      const [[l]] = await conn.query("SELECT GET_LOCK('crm_sync', 0) AS ok");
      lock = Number(l && l.ok) === 1;
      if (!lock) throw userError(409, 'A fetch is already running — try again in a minute');
      const out = {};
      for (const src of which) {
        const cfg = await getCfg(); // fresh: the other source may have moved the assign cursor
        const conf = src === 'indiamart' ? cfg.indiamart : cfg.meta;
        if (!manual && !conf.enabled) continue;
        try {
          const r = src === 'indiamart' ? await syncIndiamart(cfg, { manual }) : await syncMeta(cfg);
          if (!r) { out[src] = { skipped: 'Waiting for IndiaMART’s 5-minute gap' }; continue; }
          out[src] = r;
          await db.query('INSERT INTO crm_sync_log (source, ok, fetched, added, repeats, message, at) VALUES (?,?,?,?,?,?,?)',
            [src.toUpperCase(), 1, r.fetched, r.added, r.repeats, [manual ? 'Fetch now' : 'Auto', r.gapNote].filter(Boolean).join(' · ').slice(0, 1000), istStr()]);
        } catch (e) {
          out[src] = { error: e.userFacing ? e.message : 'Fetch failed' };
          if (!e.userFacing) console.error('CRM sync', src, e);
          if (!(e.status === 429 && !/already used/.test(e.message))) await db.query('INSERT INTO crm_sync_log (source, ok, message, at) VALUES (?,?,?,?)', [src.toUpperCase(), 0, String(e.userFacing ? e.message : e.message || e).slice(0, 1000), istStr()]);
        }
      }
      if (userId) out.by = userId;
      return out;
    } finally {
      if (lock) { try { await conn.query("SELECT RELEASE_LOCK('crm_sync')"); } catch (e) { /* connection gone */ } }
      if (conn) conn.release();
      _syncing = false;
    }
  }
  let _lastKick = 0;
  async function kickIfDue() {
    if (Date.now() - _lastKick < 60 * 1000 || _syncing) return; // at most one fetch-on-open a minute
    const cfg = await getCfg();
    if (!cfg.autoSyncMin) return;
    const gap = cfg.autoSyncMin * 60 * 1000;
    const due = (cfg.indiamart.enabled && Date.now() - (Number(cfg.indiamart.lastCallAt) || 0) >= Math.max(gap, IM_MIN_GAP_MS))
      || (cfg.meta.enabled && Date.now() - (Number(cfg.meta.lastMs) || 0) >= gap);
    if (!due) return;
    _lastKick = Date.now();
    runSync(['indiamart', 'meta']).catch(e => { if (!e.userFacing) console.error('CRM fetch on open:', e.message); });
  }
  function startAutoSync() {
    let lastRun = 0;
    setInterval(async () => {
      try {
        await ensureTables();
        const cfg = await getCfg();
        if (!cfg.autoSyncMin || (!cfg.indiamart.enabled && !cfg.meta.enabled)) return;
        if (Date.now() - lastRun < cfg.autoSyncMin * 60 * 1000 - 5000) return;
        lastRun = Date.now();
        await runSync(['indiamart', 'meta']);
      } catch (e) { if (!e.userFacing && e.code !== 'NO_DB') console.error('CRM auto-sync:', e.message); }
    }, 60 * 1000).unref();
  }

  // ══════════════ ROUTES ══════════════
  // Everything the screens need once: campaigns + stages, agents, my rights.
  app.get('/api/crm/meta', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    kickIfDue().catch(() => {}); // runs in the background; the screen does not wait for it
    const [camps] = await db.query('SELECT id, name, is_active FROM crm_campaigns ORDER BY sort, id');
    const [stages] = await db.query('SELECT id, campaign_id, name, kind, color, sort FROM crm_stages ORDER BY sort, id');
    const cfg = await getCfg();
    res.json({
      perm: p, me: req.session.userId, sources: SOURCES, callStatuses: CALL_STATUSES,
      campaigns: camps.map(c => ({ ...c, stages: stages.filter(s => s.campaign_id === c.id) })),
      users: await crmUsers(),
      sync: { indiamart: !!cfg.indiamart.key && !!cfg.indiamart.enabled, meta: !!cfg.meta.token && !!cfg.meta.enabled }
    });
  }));

  // Lead list with filters; agents only ever see their own leads.
  const SORTS = { recent: 'l.lead_at DESC, l.id DESC', updated: 'l.updated_at DESC, l.id DESC', followup: 'l.next_followup_at IS NULL, l.next_followup_at ASC', name: 'l.name ASC', oldest: 'l.lead_at ASC, l.id ASC' };
  function leadWhere(req, p, q) {
    const w = [], a = [];
    if (!p.all) { w.push('l.assigned_to=?'); a.push(req.session.userId); }
    else if (q.assigned === 'none') w.push('l.assigned_to IS NULL');
    else if (Number(q.assigned)) { w.push('l.assigned_to=?'); a.push(Number(q.assigned)); }
    if (Number(q.campaign)) { w.push('l.campaign_id=?'); a.push(Number(q.campaign)); }
    if (Number(q.stage)) { w.push('l.stage_id=?'); a.push(Number(q.stage)); }
    else if (['open', 'won', 'lost'].includes(q.kind)) { w.push('s.kind=?'); a.push(q.kind); }
    if (SOURCES.includes(q.source)) { w.push('l.source=?'); a.push(q.source); }
    if (isYmd(q.from)) { w.push('l.lead_at>=?'); a.push(q.from + ' 00:00:00'); }
    if (isYmd(q.to)) { w.push('l.lead_at<=?'); a.push(q.to + ' 23:59:59'); }
    const today = istDay(), now = istStr();
    if (q.followup === 'today') { w.push("l.next_followup_at BETWEEN ? AND ? AND s.kind='open'"); a.push(today + ' 00:00:00', today + ' 23:59:59'); }
    else if (q.followup === 'overdue') { w.push("l.next_followup_at < ? AND s.kind='open'"); a.push(now); }
    else if (q.followup === 'upcoming') { w.push("l.next_followup_at > ? AND s.kind='open'"); a.push(today + ' 23:59:59'); }
    else if (q.followup === 'due') { w.push("l.next_followup_at <= ? AND s.kind='open'"); a.push(today + ' 23:59:59'); }
    else if (q.followup === 'none') { w.push("l.next_followup_at IS NULL AND s.kind='open'"); }
    if (q.calls === 'never') w.push('l.calls_count=0');
    const s = str(q.q, 100);
    if (s) {
      const k = phoneKey(s);
      if (k && k.length >= 5 && /^[\d\s+()-]+$/.test(s)) { w.push('(l.phone_key LIKE ? OR l.alt_phone LIKE ?)'); a.push('%' + k + '%', '%' + k + '%'); }
      else { w.push('(l.name LIKE ? OR l.company LIKE ? OR l.email LIKE ? OR l.city LIKE ? OR l.product LIKE ? OR l.tag LIKE ?)'); const v = '%' + s + '%'; a.push(v, v, v, v, v, v); }
    }
    return { sql: w.length ? 'WHERE ' + w.join(' AND ') : '', args: a };
  }
  const LEAD_COLS = `l.id, l.campaign_id, l.stage_id, l.name, l.phone, l.alt_phone, l.email, l.company, l.city, l.state, l.source, l.source_detail, l.product,
    l.category, l.tag, l.remark, l.assigned_to, DATE_FORMAT(l.next_followup_at,'%Y-%m-%d %H:%i') AS next_followup_at, DATE_FORMAT(l.last_call_at,'%Y-%m-%d %H:%i') AS last_call_at,
    l.last_call_status, l.calls_count, l.enquiries, DATE_FORMAT(l.lead_at,'%Y-%m-%d %H:%i') AS lead_at, DATE_FORMAT(l.updated_at,'%Y-%m-%d %H:%i') AS updated_at,
    s.name AS stage_name, s.kind AS stage_kind, s.color AS stage_color, u.name AS assigned_name`;
  app.get('/api/crm/leads', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const { sql, args } = leadWhere(req, p, req.query);
    const size = Math.min(200, Math.max(10, Number(req.query.size) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const from = 'FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id LEFT JOIN users u ON u.id=l.assigned_to';
    const [[t]] = await db.query(`SELECT COUNT(*) AS n ${from} ${sql}`, args);
    const [rows] = await db.query(`SELECT ${LEAD_COLS} ${from} ${sql} ORDER BY ${SORTS[req.query.sort] || SORTS.recent} LIMIT ? OFFSET ?`, [...args, size, (page - 1) * size]);
    res.json({ rows, total: Number(t.n), page, size });
  }));
  // CSV of the same filtered list (max 20 000 rows)
  app.get('/api/crm/leads.csv', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const { sql, args } = leadWhere(req, p, req.query);
    const [rows] = await db.query(`SELECT ${LEAD_COLS}, l.address, l.pincode, l.message, c.name AS campaign_name FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id
      JOIN crm_campaigns c ON c.id=l.campaign_id LEFT JOIN users u ON u.id=l.assigned_to ${sql} ORDER BY ${SORTS[req.query.sort] || SORTS.recent} LIMIT 20000`, args);
    const cols = [['Lead date', 'lead_at'], ['Name', 'name'], ['Phone', 'phone'], ['Alt phone', 'alt_phone'], ['Email', 'email'], ['Company', 'company'], ['City', 'city'], ['State', 'state'],
      ['Address', 'address'], ['Pincode', 'pincode'], ['Source', 'source'], ['Source detail', 'source_detail'], ['Product', 'product'], ['Requirement', 'message'],
      ['Campaign', 'campaign_name'], ['Stage', 'stage_name'], ['Assigned to', 'assigned_name'], ['Next follow-up', 'next_followup_at'], ['Calls', 'calls_count'],
      ['Last call', 'last_call_at'], ['Last call result', 'last_call_status'], ['Category', 'category'], ['Tag', 'tag'], ['Remark', 'remark']];
    const cell = v => { const s = String(v == null ? '' : v).replace(/\r?\n/g, ' '); return /[",]|^[=+\-@]/.test(s) ? '"' + (/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"' : s; };
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="crm-leads-${istDay()}.csv"`);
    res.send('﻿' + [cols.map(c => c[0]).join(','), ...rows.map(r => cols.map(c => cell(r[c[1]])).join(','))].join('\r\n'));
  }));

  app.get('/api/crm/leads/:id', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const l = await leadFor(req, p, req.params.id);
    const [[row]] = await db.query(`SELECT ${LEAD_COLS}, l.address, l.pincode, l.message, DATE_FORMAT(l.created_at,'%Y-%m-%d %H:%i') AS created_at
      FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id LEFT JOIN users u ON u.id=l.assigned_to WHERE l.id=?`, [l.id]);
    const [acts] = await db.query(`SELECT a.id, a.type, a.call_status, a.note, a.meta, DATE_FORMAT(a.created_at,'%Y-%m-%d %H:%i') AS at, u.name AS user_name
      FROM crm_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.lead_id=? ORDER BY a.created_at DESC, a.id DESC LIMIT 300`, [l.id]);
    res.json({ lead: row, activities: acts.map(a => ({ ...a, meta: (() => { try { return JSON.parse(a.meta || 'null'); } catch (e) { return null; } })() })) });
  }));

  function leadInput(b) {
    return {
      name: str(b.name, 200), phone: str(b.phone, 30), alt_phone: str(b.alt_phone, 30), email: str(b.email, 200), company: str(b.company, 200),
      city: str(b.city, 120), state: str(b.state, 120), address: str(b.address, 500), pincode: str(b.pincode, 12), product: str(b.product, 300),
      message: b.message ? String(b.message).slice(0, 8000) : '', category: str(b.category, 120), tag: str(b.tag, 120), remark: str(b.remark, 1000)
    };
  }
  async function checkStage(campaignId, stageId) {
    const [[s]] = await db.query('SELECT id, kind, name FROM crm_stages WHERE id=? AND campaign_id=?', [Number(stageId) || 0, Number(campaignId) || 0]);
    if (!s) throw userError(400, 'That stage does not belong to the campaign');
    return s;
  }
  async function checkUser(id) {
    if (id == null || id === '') return null;
    const [[u]] = await db.query('SELECT id FROM users WHERE id=? AND (is_active IS NULL OR is_active=1)', [Number(id) || 0]);
    if (!u) throw userError(400, 'That user is not active');
    return u.id;
  }

  // Add one lead by hand. Same phone already there → 409 with that lead (unless force).
  app.post('/api/crm/leads', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const b = req.body || {}, L = leadInput(b);
    if (!L.name && !L.phone) throw userError(400, 'Enter a name or a phone number');
    if (L.phone && phoneKey(L.phone).length < 10) throw userError(400, 'Phone number needs at least 10 digits');
    if (L.phone && !b.force) {
      const [[dup]] = await db.query('SELECT id, name FROM crm_leads WHERE phone_key=? LIMIT 1', [phoneKey(L.phone)]);
      if (dup) return res.status(409).json({ error: `This number is already in the CRM (${dup.name || 'lead #' + dup.id})`, existingId: dup.id });
    }
    const src = SOURCES.includes(b.source) && !['INDIAMART', 'META'].includes(b.source) ? b.source : 'MANUAL';
    const fu = dtOrNull(b.next_followup_at);
    if (fu === undefined) throw userError(400, 'Follow-up date/time is not valid');
    const assignTo = p.all ? await checkUser(b.assigned_to) : req.session.userId;
    const cfg = await getCfg();
    const campaignId = Number(b.campaign_id) || null;
    if (b.force && L.phone) { // explicitly a separate lead for a known number
      const camp = await defaultCampaignId(campaignId), stage = await firstStage(camp), now = istStr();
      const [r] = await db.query(`INSERT INTO crm_leads (campaign_id, stage_id, name, phone, phone_key, alt_phone, email, company, city, state, address, pincode, source, product, message,
        category, tag, remark, assigned_to, next_followup_at, lead_at, created_at, updated_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [camp, stage, L.name, L.phone, phoneKey(L.phone), L.alt_phone || null, L.email || null, L.company || null, L.city || null, L.state || null, L.address || null, L.pincode || null,
          src, L.product || null, L.message || null, L.category || null, L.tag || null, L.remark || null, assignTo, fu || null, now, now, now, req.session.userId]);
      await logAct(r.insertId, req.session.userId, 'created', { meta: { source: src, assignedTo: assignTo } });
      return res.json({ success: true, id: r.insertId });
    }
    const r = await intake({ ...L, next_followup_at: fu || '' }, { source: src, userId: req.session.userId, campaignId, assignTo, cfg });
    await saveCfg(cfg);
    res.json({ success: true, id: r.id, repeat: !!r.repeat });
  }));

  // Edit a lead: details, campaign/stage, assignee (managers), follow-up. Each change is logged.
  app.put('/api/crm/leads/:id', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const l = await leadFor(req, p, req.params.id);
    const b = req.body || {}, now = istStr(), uid = req.session.userId;
    const sets = [], args = [];
    const fields = leadInput({ ...l, ...b });
    if ('phone' in b && fields.phone && phoneKey(fields.phone).length < 10) throw userError(400, 'Phone number needs at least 10 digits');
    ['name', 'phone', 'alt_phone', 'email', 'company', 'city', 'state', 'address', 'pincode', 'product', 'message', 'category', 'tag', 'remark'].forEach(k => {
      if (!(k in b)) return;
      sets.push(`${k}=?`); args.push(fields[k] || (k === 'name' || k === 'phone' ? '' : null));
      if (k === 'phone') { sets.push('phone_key=?'); args.push(phoneKey(fields.phone)); }
    });
    let campaignId = l.campaign_id, stageId = l.stage_id;
    if ('campaign_id' in b && Number(b.campaign_id) !== l.campaign_id) {
      campaignId = (await defaultCampaignId(Number(b.campaign_id)));
      if (campaignId !== Number(b.campaign_id)) throw userError(400, 'That campaign is not active');
      stageId = 'stage_id' in b ? Number(b.stage_id) : await firstStage(campaignId);
    } else if ('stage_id' in b) stageId = Number(b.stage_id);
    let closed = false;
    if (campaignId !== l.campaign_id || stageId !== l.stage_id) {
      const ns = await checkStage(campaignId, stageId);
      const [[os]] = await db.query('SELECT name FROM crm_stages WHERE id=?', [l.stage_id]);
      sets.push('campaign_id=?', 'stage_id=?'); args.push(campaignId, stageId);
      closed = ns.kind !== 'open';
      if (closed) sets.push('next_followup_at=NULL'); // Customer / Lost: nothing left to follow up
      await logAct(l.id, uid, 'stage', { meta: { from: os ? os.name : '', to: ns.name, toKind: ns.kind } });
    }
    if ('assigned_to' in b) {
      if (!p.all) throw userError(403, 'Only a CRM manager can assign leads');
      const to = await checkUser(b.assigned_to);
      if ((to || null) !== (l.assigned_to || null)) {
        sets.push('assigned_to=?'); args.push(to);
        const [[u]] = to ? await db.query('SELECT name FROM users WHERE id=?', [to]) : [[null]];
        await logAct(l.id, uid, 'assign', { meta: { to: u ? u.name : 'Nobody' } });
      }
    }
    if ('next_followup_at' in b && !closed) {
      const fu = dtOrNull(b.next_followup_at);
      if (fu === undefined) throw userError(400, 'Follow-up date/time is not valid');
      const was = l.next_followup_at ? String(l.next_followup_at).slice(0, 19) : null; // dateStrings: 'YYYY-MM-DD HH:MM:SS'
      sets.push('next_followup_at=?'); args.push(fu);
      if (fu !== was) await logAct(l.id, uid, 'followup', { meta: { at: fu } });
    }
    if (!sets.length) return res.json({ success: true });
    sets.push('updated_at=?'); args.push(now);
    await db.query(`UPDATE crm_leads SET ${sets.join(', ')} WHERE id=?`, [...args, l.id]);
    res.json({ success: true });
  }));

  // After a call: result, note, next follow-up, optional stage move — all in one save.
  app.post('/api/crm/leads/:id/call', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const l = await leadFor(req, p, req.params.id);
    const b = req.body || {}, now = istStr(), uid = req.session.userId;
    if (!CALL_STATUSES.includes(b.status)) throw userError(400, 'Pick the call result');
    const fu = dtOrNull(b.next_followup_at);
    if (fu === undefined) throw userError(400, 'Follow-up date/time is not valid');
    if (fu && fu < now.slice(0, 16)) throw userError(400, 'Next follow-up cannot be in the past');
    await logAct(l.id, uid, 'call', { status: b.status, note: str(b.note, 2000) || null, meta: fu ? { followup: fu } : null, at: now });
    const sets = ['calls_count=calls_count+1', 'last_call_at=?', 'last_call_status=?', 'updated_at=?'], args = [now, b.status, now];
    let closed = false;
    if (b.stage_id && Number(b.stage_id) !== l.stage_id) {
      const ns = await checkStage(l.campaign_id, b.stage_id);
      const [[os]] = await db.query('SELECT name FROM crm_stages WHERE id=?', [l.stage_id]);
      sets.push('stage_id=?'); args.push(ns.id);
      closed = ns.kind !== 'open';
      await logAct(l.id, uid, 'stage', { meta: { from: os ? os.name : '', to: ns.name, toKind: ns.kind } });
    }
    if (closed) sets.push('next_followup_at=NULL');
    else if ('next_followup_at' in b) { sets.push('next_followup_at=?'); args.push(fu || null); }
    await db.query(`UPDATE crm_leads SET ${sets.join(', ')} WHERE id=?`, [...args, l.id]);
    res.json({ success: true });
  }));

  app.post('/api/crm/leads/:id/note', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const l = await leadFor(req, p, req.params.id);
    const note = str((req.body || {}).note, 2000);
    if (!note) throw userError(400, 'Write the note first');
    await logAct(l.id, req.session.userId, 'note', { note });
    await db.query('UPDATE crm_leads SET updated_at=? WHERE id=?', [istStr(), l.id]);
    res.json({ success: true });
  }));

  // Managers: assign / move many leads at once.
  app.post('/api/crm/leads/bulk', requireAuth, crm(async (req, res) => {
    await needAll(req);
    const b = req.body || {}, uid = req.session.userId;
    const ids = [...new Set((Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean))].slice(0, 2000);
    if (!ids.length) throw userError(400, 'Select leads first');
    const [leads] = await db.query(`SELECT id, campaign_id, stage_id, assigned_to FROM crm_leads WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    let changed = 0;
    if ('assigned_to' in b) {
      const to = await checkUser(b.assigned_to);
      const [[u]] = to ? await db.query('SELECT name FROM users WHERE id=?', [to]) : [[null]];
      for (const l of leads) {
        if ((l.assigned_to || null) === (to || null)) continue;
        await db.query('UPDATE crm_leads SET assigned_to=?, updated_at=? WHERE id=?', [to, istStr(), l.id]);
        await logAct(l.id, uid, 'assign', { meta: { to: u ? u.name : 'Nobody' } });
        changed++;
      }
    } else if (b.stage_id) {
      const [[ns]] = await db.query('SELECT id, campaign_id, name, kind FROM crm_stages WHERE id=?', [Number(b.stage_id)]);
      if (!ns) throw userError(400, 'Stage not found');
      const [names] = await db.query('SELECT id, name FROM crm_stages');
      const nameOf = id => (names.find(s => s.id === id) || {}).name || '';
      for (const l of leads) {
        if (l.stage_id === ns.id) continue;
        await db.query(`UPDATE crm_leads SET campaign_id=?, stage_id=?, updated_at=?${ns.kind !== 'open' ? ', next_followup_at=NULL' : ''} WHERE id=?`, [ns.campaign_id, ns.id, istStr(), l.id]);
        await logAct(l.id, uid, 'stage', { meta: { from: nameOf(l.stage_id), to: ns.name, toKind: ns.kind } });
        changed++;
      }
    } else throw userError(400, 'Nothing to change');
    res.json({ success: true, changed });
  }));

  app.delete('/api/crm/leads/:id', requireAuth, crm(async (req, res) => {
    await needAdmin(req);
    const id = Number(req.params.id) || 0;
    await db.query('DELETE FROM crm_activities WHERE lead_id=?', [id]);
    await db.query('DELETE FROM crm_lead_refs WHERE lead_id=?', [id]);
    const [r] = await db.query('DELETE FROM crm_leads WHERE id=?', [id]);
    if (!r.affectedRows) throw userError(404, 'Lead not found');
    res.json({ success: true });
  }));

  // Excel / CSV upload (parsed in the browser): up to 5 000 rows per go.
  app.post('/api/crm/import', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const b = req.body || {};
    const rows = Array.isArray(b.rows) ? b.rows.slice(0, 5000) : [];
    if (!rows.length) throw userError(400, 'The file has no rows');
    const cfg = await getCfg();
    const assignTo = p.all ? (b.assigned_to === 'auto' ? undefined : await checkUser(b.assigned_to)) : req.session.userId;
    let added = 0, repeats = 0, skipped = 0;
    for (const raw of rows) {
      const L = leadInput(raw || {});
      if (!L.name && !L.phone) { skipped++; continue; }
      if (L.phone && phoneKey(L.phone).length < 10) { skipped++; continue; }
      const r = await intake(L, { source: 'FILE_UPLOAD', userId: req.session.userId, campaignId: Number(b.campaign_id) || null, assignTo, cfg });
      if (r.repeat) repeats++; else added++;
    }
    await saveCfg(cfg);
    res.json({ success: true, added, repeats, skipped });
  }));

  // ── dashboard + reports ──────────────────────────────
  function rangeOf(q) {
    const to = isYmd(q.to) ? q.to : istDay();
    const from = isYmd(q.from) ? q.from : istDay(Date.now() - 6 * 86400000);
    return from <= to ? [from, to] : [to, from];
  }
  app.get('/api/crm/dashboard', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const [from, to] = rangeOf(req.query), a = from + ' 00:00:00', z = to + ' 23:59:59';
    const today = istDay(), now = istStr();
    const mine = p.all ? '' : ' AND l.assigned_to=' + Number(req.session.userId);
    const mineA = p.all ? '' : ' AND a.user_id=' + Number(req.session.userId);
    const camp = Number(req.query.campaign) || null;
    const campL = camp ? ' AND l.campaign_id=' + camp : '';
    const one = async (sql, args) => Number((await db.query(sql, args))[0][0].n) || 0;
    const base = `FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id WHERE 1=1${mine}${campL}`;
    const [byStage] = await db.query(`SELECT s.id, s.name, s.kind, s.color, s.campaign_id, COUNT(l.id) AS n FROM crm_stages s LEFT JOIN crm_leads l ON l.stage_id=s.id${mine}
      ${camp ? 'WHERE s.campaign_id=' + camp : ''} GROUP BY s.id ORDER BY s.campaign_id, s.sort, s.id`);
    const [perDay] = await db.query(`SELECT DATE_FORMAT(l.lead_at,'%Y-%m-%d') AS d, COUNT(*) AS n ${base} AND l.lead_at BETWEEN ? AND ? GROUP BY d ORDER BY d`, [a, z]);
    const [bySource] = await db.query(`SELECT l.source, COUNT(*) AS n ${base} AND l.lead_at BETWEEN ? AND ? GROUP BY l.source ORDER BY n DESC`, [a, z]);
    const [calls] = await db.query(`SELECT COUNT(*) AS total, SUM(a.call_status='connected') AS connected FROM crm_activities a JOIN crm_leads l ON l.id=a.lead_id
      WHERE a.type='call' AND a.created_at BETWEEN ? AND ?${mineA}${campL}`, [a, z]);
    const [agents] = await db.query(`SELECT u.id, u.name, COUNT(a.id) AS calls, SUM(a.call_status='connected') AS connected, COUNT(DISTINCT a.lead_id) AS leads
      FROM crm_activities a JOIN users u ON u.id=a.user_id JOIN crm_leads l ON l.id=a.lead_id WHERE a.type='call' AND a.created_at BETWEEN ? AND ?${mineA}${campL}
      GROUP BY u.id ORDER BY calls DESC`, [a, z]);
    const [won] = await db.query(`SELECT COUNT(DISTINCT a.lead_id) AS n FROM crm_activities a JOIN crm_leads l ON l.id=a.lead_id
      WHERE a.type='stage' AND a.meta LIKE '%"toKind":"won"%' AND a.created_at BETWEEN ? AND ?${mine}${campL}`, [a, z]);
    res.json({
      from, to,
      kpis: {
        added: await one(`SELECT COUNT(*) AS n ${base} AND l.lead_at BETWEEN ? AND ?`, [a, z]),
        newToday: await one(`SELECT COUNT(*) AS n ${base} AND l.lead_at BETWEEN ? AND ?`, [today + ' 00:00:00', today + ' 23:59:59']),
        followToday: await one(`SELECT COUNT(*) AS n ${base} AND s.kind='open' AND l.next_followup_at BETWEEN ? AND ?`, [today + ' 00:00:00', today + ' 23:59:59']),
        overdue: await one(`SELECT COUNT(*) AS n ${base} AND s.kind='open' AND l.next_followup_at < ?`, [now]),
        neverCalled: await one(`SELECT COUNT(*) AS n ${base} AND s.kind='open' AND l.calls_count=0`, []),
        calls: Number(calls[0].total) || 0, connected: Number(calls[0].connected) || 0, won: Number(won[0].n) || 0
      },
      byStage: byStage.map(r => ({ ...r, n: Number(r.n) })), perDay: perDay.map(r => ({ d: r.d, n: Number(r.n) })),
      bySource: bySource.map(r => ({ source: r.source, n: Number(r.n) })),
      agents: agents.map(r => ({ id: r.id, name: r.name, calls: Number(r.calls), connected: Number(r.connected) || 0, leads: Number(r.leads) }))
    });
  }));

  // Call analysis, grouped by day × agent (NeoDove "Call Analysis") + lead funnel.
  app.get('/api/crm/reports', requireAuth, crm(async (req, res) => {
    const p = await needCrm(req);
    const [from, to] = rangeOf(req.query), a = from + ' 00:00:00', z = to + ' 23:59:59';
    const mineA = p.all ? '' : ' AND a.user_id=' + Number(req.session.userId);
    const mine = p.all ? '' : ' AND l.assigned_to=' + Number(req.session.userId);
    const by = req.query.group === 'agent' ? 'agent' : req.query.group === 'day' ? 'day' : 'day_agent';
    const keyCols = by === 'agent' ? "'' AS d, u.id AS uid, u.name AS agent" : by === 'day' ? "DATE_FORMAT(a.created_at,'%Y-%m-%d') AS d, 0 AS uid, '' AS agent" : "DATE_FORMAT(a.created_at,'%Y-%m-%d') AS d, u.id AS uid, u.name AS agent";
    const groupBy = by === 'agent' ? 'u.id' : by === 'day' ? 'd' : 'd, u.id';
    const [calls] = await db.query(`SELECT ${keyCols}, COUNT(*) AS calls, SUM(a.call_status='connected') AS connected, COUNT(DISTINCT a.lead_id) AS leads,
      SUM(a.call_status IN ('not_picked','busy','switched_off','not_reachable')) AS missed
      FROM crm_activities a LEFT JOIN users u ON u.id=a.user_id WHERE a.type='call' AND a.created_at BETWEEN ? AND ?${mineA}
      GROUP BY ${groupBy} ORDER BY ${by === 'agent' ? 'calls DESC' : 'd DESC, calls DESC'}`, [a, z]);
    const [status] = await db.query(`SELECT a.call_status AS status, COUNT(*) AS n FROM crm_activities a WHERE a.type='call' AND a.created_at BETWEEN ? AND ?${mineA} GROUP BY a.call_status ORDER BY n DESC`, [a, z]);
    const [funnel] = await db.query(`SELECT c.name AS campaign, s.name AS stage, s.kind, s.color, COUNT(l.id) AS n FROM crm_stages s JOIN crm_campaigns c ON c.id=s.campaign_id
      LEFT JOIN crm_leads l ON l.stage_id=s.id AND l.lead_at BETWEEN ? AND ?${mine} GROUP BY s.id ORDER BY c.sort, c.id, s.sort, s.id`, [a, z]);
    const [sources] = await db.query(`SELECT l.source, COUNT(*) AS n, SUM(s.kind='won') AS won, SUM(s.kind='lost') AS lost FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id
      WHERE l.lead_at BETWEEN ? AND ?${mine} GROUP BY l.source ORDER BY n DESC`, [a, z]);
    const [missed] = await db.query(`SELECT l.id, l.name, l.phone, DATE_FORMAT(l.next_followup_at,'%Y-%m-%d %H:%i') AS next_followup_at, u.name AS assigned_name, s.name AS stage_name
      FROM crm_leads l JOIN crm_stages s ON s.id=l.stage_id LEFT JOIN users u ON u.id=l.assigned_to
      WHERE s.kind='open' AND l.next_followup_at < ? AND l.next_followup_at >= ?${mine} ORDER BY l.next_followup_at LIMIT 500`, [istStr(), a]);
    const num = r => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, ['d', 'agent', 'campaign', 'stage', 'kind', 'color', 'source', 'status', 'name', 'phone', 'next_followup_at', 'assigned_name', 'stage_name'].includes(k) ? v : Number(v) || 0]));
    res.json({ from, to, group: by, calls: calls.map(num), status: status.map(num), funnel: funnel.map(num), sources: sources.map(num), missed: missed.map(num) });
  }));

  // ── settings (admin) ─────────────────────────────────
  function cfgView(c) {
    return {
      indiamart: { keySet: !!unseal(c.indiamart.key), keyHint: mask(unseal(c.indiamart.key)), enabled: !!c.indiamart.enabled, campaignId: c.indiamart.campaignId || null,
        lastFetch: c.indiamart.lastEndMs ? istStr(c.indiamart.lastEndMs).slice(0, 16) : null, keyLost: !!c.indiamart.key && !unseal(c.indiamart.key) },
      meta: { pageId: c.meta.pageId || '', tokenSet: !!unseal(c.meta.token), tokenHint: mask(unseal(c.meta.token)), enabled: !!c.meta.enabled, campaignId: c.meta.campaignId || null,
        formIds: Array.isArray(c.meta.formIds) ? c.meta.formIds : [], lastFetch: c.meta.lastMs ? istStr(c.meta.lastMs).slice(0, 16) : null, tokenLost: !!c.meta.token && !unseal(c.meta.token) },
      assign: { mode: c.assign.mode === 'round_robin' ? 'round_robin' : 'none', userIds: Array.isArray(c.assign.userIds) ? c.assign.userIds : [] },
      autoSyncMin: c.autoSyncMin
    };
  }
  app.get('/api/crm/settings', requireAuth, crm(async (req, res) => {
    await needAdmin(req);
    const [log] = await db.query("SELECT source, ok, fetched, added, repeats, message, DATE_FORMAT(at,'%Y-%m-%d %H:%i') AS at FROM crm_sync_log ORDER BY id DESC LIMIT 30");
    const last = src => log.find(x => x.source === src) || null;
    res.json({ ...cfgView(await getCfg()), log, lastIndiamart: last('INDIAMART'), lastMeta: last('META'), users: await crmUsers() });
  }));
  // Keys are only replaced when a new one is typed (empty = keep; "clear": true = remove).
  app.put('/api/crm/settings', requireAuth, crm(async (req, res) => {
    await needAdmin(req);
    const b = req.body || {}, c = await getCfg();
    const campOk = async id => { if (!id) return null; const [[x]] = await db.query('SELECT id FROM crm_campaigns WHERE id=?', [Number(id)]); if (!x) throw userError(400, 'Campaign not found'); return x.id; };
    if (b.indiamart) {
      const i = b.indiamart;
      if (i.clearKey) { c.indiamart.key = ''; c.indiamart.enabled = false; }
      else if (str(i.key, 200)) { c.indiamart.key = seal(str(i.key, 200)); c.indiamart.lastEndMs = 0; }
      if ('enabled' in i) c.indiamart.enabled = !!i.enabled && !!unseal(c.indiamart.key);
      if ('campaignId' in i) c.indiamart.campaignId = await campOk(i.campaignId);
    }
    if (b.meta) {
      const m = b.meta;
      if ('pageId' in m) { const pid = str(m.pageId, 40); if (pid && !/^\d+$/.test(pid)) throw userError(400, 'Page ID is a number (Facebook Page → About → Page ID)'); if (pid !== c.meta.pageId) c.meta.lastMs = 0; c.meta.pageId = pid; }
      if (m.clearToken) { c.meta.token = ''; c.meta.enabled = false; }
      else if (str(m.token, 1000)) c.meta.token = seal(str(m.token, 1000));
      if ('enabled' in m) c.meta.enabled = !!m.enabled && !!unseal(c.meta.token) && !!c.meta.pageId;
      if ('campaignId' in m) c.meta.campaignId = await campOk(m.campaignId);
      if (Array.isArray(m.formIds)) c.meta.formIds = m.formIds.map(x => str(x, 40)).filter(x => /^\d+$/.test(x)).slice(0, 100);
    }
    if (b.assign) {
      c.assign.mode = b.assign.mode === 'round_robin' ? 'round_robin' : 'none';
      if (Array.isArray(b.assign.userIds)) c.assign.userIds = [...new Set(b.assign.userIds.map(Number).filter(Boolean))].slice(0, 200);
      if (c.assign.mode === 'round_robin' && !c.assign.userIds.length) throw userError(400, 'Pick at least one person for auto-assign');
    }
    if ('autoSyncMin' in b) c.autoSyncMin = [0, 5, 10, 15, 30, 60].includes(Number(b.autoSyncMin)) ? Number(b.autoSyncMin) : 10;
    await saveCfg(c);
    res.json({ success: true, ...cfgView(c) });
  }));
  // Test a key without saving it (or the saved one when none is typed).
  app.post('/api/crm/settings/test', requireAuth, crm(async (req, res) => {
    await needAdmin(req);
    const b = req.body || {}, c = await getCfg();
    if (b.source === 'indiamart') {
      const key = str(b.key, 200) || unseal(c.indiamart.key);
      if (!key) throw userError(400, 'Enter the IndiaMART CRM key');
      const now = Date.now(), last = Number(c.indiamart.lastCallAt) || 0;
      if (now - last < IM_MIN_GAP_MS) throw userError(429, `IndiaMART allows one call every 5 minutes — try again in ${Math.ceil((IM_MIN_GAP_MS - (now - last)) / 60000)} min`);
      c.indiamart.lastCallAt = now; await saveCfg(c);
      const rows = await imCall(key, now - 24 * 3600 * 1000, now);
      return res.json({ success: true, message: `Key works — ${rows.length} enquir${rows.length === 1 ? 'y' : 'ies'} in the last 24 hours` });
    }
    if (b.source === 'meta') {
      const token = str(b.token, 1000) || unseal(c.meta.token), pageId = str(b.pageId, 40) || c.meta.pageId;
      if (!token || !pageId) throw userError(400, 'Enter the Page ID and the Page access token');
      const forms = await metaForms(pageId, token);
      return res.json({ success: true, forms, message: forms.length ? `Connected — ${forms.length} lead form${forms.length === 1 ? '' : 's'} found` : 'Connected, but this Page has no lead forms yet' });
    }
    throw userError(400, 'Unknown source');
  }));
  app.post('/api/crm/sync', requireAuth, crm(async (req, res) => {
    const pr = await needAll(req);
    const s = (req.body || {}).source;
    // Admin: fetch the last N days of IndiaMART again (enquiries already in the CRM are skipped by their id)
    const days = Number((req.body || {}).days);
    if (days) {
      if (!pr.admin) throw userError(403, 'Only Admin can fetch older days again');
      if (!(days >= 1 && days <= 7)) throw userError(400, 'IndiaMART gives at most the last 7 days');
      const c = await getCfg();
      c.indiamart.lastEndMs = Date.now() - days * 86400000 + 10 * 60 * 1000;
      await saveCfg(c);
    }
    const which = s === 'indiamart' || s === 'meta' ? [s] : ['indiamart', 'meta'];
    const cfg = await getCfg();
    const ready = which.filter(x => (x === 'indiamart' ? unseal(cfg.indiamart.key) : unseal(cfg.meta.token) && cfg.meta.pageId));
    if (!ready.length) throw userError(400, 'Add the IndiaMART / Meta API details first (CRM → Settings)');
    res.json({ success: true, result: await runSync(ready, { manual: true, userId: req.session.userId }) });
  }));

  // Campaigns and their stages (admin). A stage that still has leads cannot be removed.
  function cleanStages(list) {
    const out = (Array.isArray(list) ? list : []).map(s => ({ id: Number(s.id) || null, name: str(s.name, 80), kind: ['open', 'won', 'lost'].includes(s.kind) ? s.kind : 'open', color: /^#[0-9a-f]{6}$/i.test(s.color || '') ? s.color : null })).filter(s => s.name);
    if (!out.some(s => s.kind === 'open')) throw userError(400, 'Keep at least one open stage (where new leads start)');
    if (new Set(out.map(s => s.name.toLowerCase())).size !== out.length) throw userError(400, 'Two stages have the same name');
    return out;
  }
  app.post('/api/crm/campaigns', requireAuth, crm(async (req, res) => {
    await needAdmin(req);
    const name = str((req.body || {}).name, 120);
    if (!name) throw userError(400, 'Enter the campaign name');
    const [[dup]] = await db.query('SELECT id FROM crm_campaigns WHERE name=?', [name]);
    if (dup) throw userError(400, 'A campaign with this name already exists');
    const stages = (req.body || {}).stages ? cleanStages(req.body.stages) : DEFAULT_STAGES;
    res.json({ success: true, id: await createCampaign(name, stages) });
  }));
  app.put('/api/crm/campaigns/:id', requireAuth, crm(async (req, res) => {
    await needAdmin(req);
    const id = Number(req.params.id) || 0, b = req.body || {};
    const [[c]] = await db.query('SELECT id FROM crm_campaigns WHERE id=?', [id]);
    if (!c) throw userError(404, 'Campaign not found');
    if ('name' in b) {
      const name = str(b.name, 120);
      if (!name) throw userError(400, 'Enter the campaign name');
      const [[dup]] = await db.query('SELECT id FROM crm_campaigns WHERE name=? AND id<>?', [name, id]);
      if (dup) throw userError(400, 'A campaign with this name already exists');
      await db.query('UPDATE crm_campaigns SET name=? WHERE id=?', [name, id]);
    }
    if ('is_active' in b) await db.query('UPDATE crm_campaigns SET is_active=? WHERE id=?', [b.is_active ? 1 : 0, id]);
    if ('stages' in b) {
      const want = cleanStages(b.stages), have = await stagesOf(id);
      const keep = new Set(want.filter(s => s.id).map(s => s.id));
      for (const s of have.filter(h => !keep.has(h.id))) {
        const [[n]] = await db.query('SELECT COUNT(*) AS n FROM crm_leads WHERE stage_id=?', [s.id]);
        if (Number(n.n)) throw userError(400, `"${s.name}" still has ${n.n} lead${Number(n.n) === 1 ? '' : 's'} — move them to another stage first`);
      }
      await db.query(`DELETE FROM crm_stages WHERE campaign_id=? AND id NOT IN (${[0, ...keep].map(() => '?').join(',')})`, [id, 0, ...keep]);
      for (let i = 0; i < want.length; i++) {
        const s = want[i];
        if (s.id && have.some(h => h.id === s.id)) await db.query('UPDATE crm_stages SET name=?, kind=?, color=?, sort=? WHERE id=? AND campaign_id=?', [s.name, s.kind, s.color, i, s.id, id]);
        else await db.query('INSERT INTO crm_stages (campaign_id, name, kind, color, sort) VALUES (?,?,?,?,?)', [id, s.name, s.kind, s.color, i]);
      }
    }
    res.json({ success: true });
  }));
  app.delete('/api/crm/campaigns/:id', requireAuth, crm(async (req, res) => {
    await needAdmin(req);
    const id = Number(req.params.id) || 0;
    const [[n]] = await db.query('SELECT COUNT(*) AS n FROM crm_leads WHERE campaign_id=?', [id]);
    if (Number(n.n)) throw userError(400, `This campaign has ${n.n} lead${Number(n.n) === 1 ? '' : 's'} — move them first, or turn the campaign off instead`);
    const [[left]] = await db.query('SELECT COUNT(*) AS n FROM crm_campaigns WHERE id<>?', [id]);
    if (!Number(left.n)) throw userError(400, 'Keep at least one campaign');
    await db.query('DELETE FROM crm_stages WHERE campaign_id=?', [id]);
    await db.query('DELETE FROM crm_campaigns WHERE id=?', [id]);
    res.json({ success: true });
  }));

  return { startAutoSync, _test: { imTime, istStr, istToMs, phoneKey, imLead, metaLead, seal, unseal } };
};
