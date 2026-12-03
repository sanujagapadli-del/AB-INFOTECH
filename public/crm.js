/* Genosub — Leads CRM (2026-12-03). IndiaMART + Meta leads, NeoDove-style:
   Dashboard · Leads · Follow-ups · Reports · Settings. Server side: crm.js.
   Uses the app's own helpers (api, esc, jsArg, showToast, uiConfirm, ME). */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const H = s => (typeof esc === 'function' ? esc(s) : String(s == null ? '' : s));
  const A = s => (typeof jsArg === 'function' ? jsArg(s) : String(s));
  const toast = (m, t) => (typeof showToast === 'function' ? showToast(m, t) : alert(m));
  const pad = n => String(n).padStart(2, '0');
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = () => ymd(new Date());
  const daysAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return ymd(d); };
  const nowLocal = () => { const d = new Date(); return `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function when(s, withYear) {
    const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(s || '');
    if (!m) return '';
    const day = `${+m[3]} ${MON[+m[2] - 1]}${withYear || m[1] !== String(new Date().getFullYear()) ? ' ' + m[1] : ''}`;
    if (!m[4]) return day;
    const h = +m[4], ap = h >= 12 ? 'PM' : 'AM';
    return `${day}, ${(h % 12) || 12}:${m[5]} ${ap}`;
  }
  const SOURCE_LABEL = { INDIAMART: 'IndiaMART', META: 'Meta Ads', MANUAL: 'Manual', FILE_UPLOAD: 'File upload', WALK_IN: 'Walk-in', REFERENCE: 'Reference', WEBSITE: 'Website', OTHER: 'Other' };
  const CALL_LABEL = { connected: 'Connected', not_picked: 'Not picked', busy: 'Busy', switched_off: 'Switched off', not_reachable: 'Not reachable', wrong_number: 'Wrong number', call_back: 'Call back later' };
  const ICON = {
    phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
    wa: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 21l1.65-3.8a9 9 0 1 1 3.4 2.9L3 21"/><path d="M9 10a.5.5 0 0 0 1 0V9a.5.5 0 0 0-1 0v1a5 5 0 0 0 5 5h1a.5.5 0 0 0 0-1h-1a.5.5 0 0 0 0 1"/></svg>',
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    upload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5"/><path d="M12 3v12"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>',
    sync: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M3 21v-5h5"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>'
  };

  const S = {
    meta: null, view: 'dash', built: false,
    leads: { q: '', campaign: '', stage: '', kind: '', source: '', assigned: '', followup: '', calls: '', sort: 'recent', page: 1, size: 50, from: '', to: '' },
    fu: 'due', rep: { group: 'day_agent', tab: 'calls' }, sel: new Set(), rows: [], charts: {}, settings: null, lead: null
  };
  const perm = () => (S.meta && S.meta.perm) || {};
  const camps = () => (S.meta ? S.meta.campaigns : []);
  const stageById = id => { for (const c of camps()) { const s = c.stages.find(x => x.id === Number(id)); if (s) return s; } return null; };
  const userName = id => { const u = S.meta && S.meta.users.find(x => x.id === Number(id)); return u ? u.name : ''; };
  const telOf = p => String(p || '').replace(/[^\d+]/g, '');
  const waOf = p => { const d = String(p || '').replace(/\D/g, ''); return d.length === 10 ? '91' + d : d; };
  const opt = (v, label, cur) => `<option value="${H(v)}"${String(cur) === String(v) ? ' selected' : ''}>${H(label)}</option>`;
  const stagePill = (name, color, kind) => `<span class="crm-stage" style="--sc:${H(color || (kind === 'won' ? '#168A4A' : kind === 'lost' ? '#C0262D' : '#2554E8'))}">${H(name || '—')}</span>`;
  const srcPill = s => `<span class="crm-src crm-src-${H(String(s || '').toLowerCase())}">${H(SOURCE_LABEL[s] || s || '—')}</span>`;
  const loading = () => '<div class="crm-empty ui-skel" aria-busy="true">Loading…</div>';
  const busy = (btn, on) => { if (!btn) return; btn.disabled = on; btn.classList.toggle('crm-busy', on); };

  // Date pairs → the app's range picker (ui-kit.js reads DATE_PRESET_PAIRS on every DOM change).
  try {
    DATE_PRESET_PAIRS.push(['crmDashFrom', 'crmDashTo', 'crmDashRange'], ['crmLeadsFrom', 'crmLeadsTo', 'crmLeadsRange'], ['crmRepFrom', 'crmRepTo', 'crmRepRange']);
  } catch (e) { /* app script not loaded */ }

  // ── shell ─────────────────────────────────────────────
  const VIEWS = [['dash', 'Dashboard'], ['leads', 'Leads'], ['followups', 'Follow-ups'], ['reports', 'Reports'], ['settings', 'Settings']];
  function buildShell() {
    const root = $('crmRoot');
    root.innerHTML = `
      <div class="th-tabrow"><div class="tab-group" id="crmTabs">${VIEWS.map(([k, l]) => `<div class="tab${k === S.view ? ' active' : ''}" data-v="${k}" id="crmTab_${k}" onclick="crmGo('${k}')"${k === 'settings' && !perm().admin ? ' hidden' : ''}>${l}</div>`).join('')}</div></div>
      <div id="crmView"></div>`;
    document.querySelectorAll('#crmSub .th-subitem').forEach(el => { if (el.dataset.view === 'settings') el.hidden = !perm().admin; });
    S.built = true;
  }
  function syncSub() {
    const sub = $('crmSub'), page = $('page-crm');
    if (!sub) return;
    sub.hidden = !(page && page.classList.contains('active'));
    sub.querySelectorAll('.th-subitem').forEach(s => s.classList.toggle('on', s.dataset.view === S.view));
  }
  window.crmOpen = async function () {
    if (!S.meta || !S.built) {
      $('crmRoot').innerHTML = loading();
      const r = await api('/api/crm/meta');
      if (r.error) { $('crmRoot').innerHTML = `<div class="crm-empty">${H(r.error)}</div>`; return; }
      S.meta = r;
      buildShell();
    }
    crmGo(S.view, true);
  };
  window.crmGo = function (view, keepScroll) {
    if (!$('page-crm').classList.contains('active')) {
      S.view = view;
      navigate('crm', $('nav-crm'));
      return;
    }
    if (!S.meta) { S.view = view; return crmOpen(); }
    if (view === 'settings' && !perm().admin) view = 'dash';
    S.view = view;
    document.querySelectorAll('#crmTabs .tab').forEach(t => t.classList.toggle('active', t.dataset.v === view));
    syncSub();
    Object.values(S.charts).forEach(c => { try { c.destroy(); } catch (e) {} });
    S.charts = {};
    ({ dash: renderDash, leads: renderLeads, followups: renderFollowups, reports: renderReports, settings: renderSettings })[view]();
    if (!keepScroll) window.scrollTo(0, 0);
  };
  setInterval(syncSub, 800);
  async function reloadMeta() { const r = await api('/api/crm/meta'); if (!r.error) S.meta = r; }

  // ── fetch now (IndiaMART / Meta) ──────────────────────
  function syncBtnHtml() {
    if (!perm().all) return '';
    return `<button class="btn btn-outline" id="crmSyncBtn" onclick="crmSyncNow(this)" title="Fetch new leads from IndiaMART and Meta now">${ICON.sync}<span>Fetch leads</span></button>`;
  }
  window.crmSyncNow = async function (btn) {
    busy(btn, true);
    const r = await api('/api/crm/sync', 'POST', {});
    busy(btn, false);
    if (r.error) { toast(r.error, 'error'); return; }
    const parts = [], errs = [];
    Object.entries(r.result || {}).forEach(([k, v]) => {
      if (k === 'by') return;
      const name = k === 'indiamart' ? 'IndiaMART' : 'Meta';
      if (v.error) errs.push(`${name}: ${v.error.replace(/^(IndiaMART|Meta):\s*/, '')}`);
      else if (v.skipped) errs.push(`${name}: ${v.skipped}`);
      else parts.push(`${name} ${v.added} new${v.repeats ? `, ${v.repeats} repeat` : ''}`);
    });
    if (parts.length) toast(parts.join(' · '));
    if (errs.length) toast(errs.join(' · '), 'error');
    crmGo(S.view, true);
  };

  // ══════════════ DASHBOARD ══════════════
  function renderDash() {
    const v = $('crmView');
    v.innerHTML = `
      <div class="crm-bar">
        <select id="crmDashCamp" onchange="crmDashRange()">${opt('', 'All campaigns', '')}${camps().map(c => opt(c.id, c.name, '')).join('')}</select>
        <input type="date" id="crmDashFrom" value="${daysAgo(6)}"><input type="date" id="crmDashTo" value="${today()}">
        <span class="crm-spacer"></span>${syncBtnHtml()}
      </div>
      <div id="crmDashBody">${loading()}</div>`;
    crmDashRange();
  }
  window.crmDashRange = async function () {
    const body = $('crmDashBody');
    if (!body) return;
    const q = new URLSearchParams({ from: $('crmDashFrom').value, to: $('crmDashTo').value, campaign: $('crmDashCamp').value });
    const r = await api('/api/crm/dashboard?' + q);
    if (!$('crmDashBody')) return;
    if (r.error) { body.innerHTML = `<div class="crm-empty">${H(r.error)}</div>`; return; }
    const k = r.kpis, rate = k.calls ? Math.round(k.connected * 100 / k.calls) : 0;
    const kpi = (label, val, sub, go, alert) => `<div class="th-kpi${go ? ' th-click' : ''}${alert && val ? ' alert' : ''}"${go ? ` onclick="${go}"` : ''}><span class="k-label">${label}</span><span class="k-value">${val}</span><span class="k-sub">${sub}</span></div>`;
    const range = `${when(r.from)} – ${when(r.to)}`;
    const camp = $('crmDashCamp').value;
    const stages = r.byStage.filter(s => !camp || String(s.campaign_id) === camp);
    const showCampName = !camp && camps().length > 1;
    body.innerHTML = `
      <div class="th-kpis crm-kpis">
        ${kpi('Leads added', k.added, range, `crmLeadsWith({from:'${r.from}',to:'${r.to}'})`)}
        ${kpi('New today', k.newToday, 'Fresh enquiries', `crmLeadsWith({from:'${today()}',to:'${today()}'})`)}
        ${kpi('Follow-ups today', k.followToday, 'Due today', "crmFollowups('today')")}
        ${kpi('Overdue follow-ups', k.overdue, 'Past their time', "crmFollowups('overdue')", true)}
        ${kpi('Never called', k.neverCalled, 'Open leads, 0 calls', "crmLeadsWith({calls:'never',kind:'open'})")}
        ${kpi('Calls', k.calls, `${k.connected} connected · ${rate}%`, "crmGo('reports')")}
        ${kpi('Converted', k.won, 'Moved to a won stage', '')}
      </div>
      <div class="crm-dash">
        <div class="crm-dash-main">
          <div class="th-card crm-card"><div class="crm-card-h"><b>Leads added</b><span>${range}</span></div><div class="crm-chart"><canvas id="crmChDay"></canvas></div></div>
          <div class="crm-2col">
            <div class="th-card crm-card"><div class="crm-card-h"><b>Lead sources</b><span>${range}</span></div>${r.bySource.length ? '<div class="crm-chart crm-chart-sm"><canvas id="crmChSrc"></canvas></div>' : '<div class="crm-empty">No leads in this range</div>'}</div>
            <div class="th-card crm-card"><div class="crm-card-h"><b>Agent activity</b><span>Calls · ${range}</span></div>
              ${r.agents.length ? `<table class="crm-table crm-table-sm no-mcards"><thead><tr><th>Agent</th><th class="n">Calls</th><th class="n">Connected</th><th class="n">Leads</th></tr></thead><tbody>
              ${r.agents.map(a => `<tr><td>${H(a.name)}</td><td class="n">${a.calls}</td><td class="n">${a.connected}</td><td class="n">${a.leads}</td></tr>`).join('')}</tbody></table>` : '<div class="crm-empty">No calls logged in this range</div>'}
            </div>
          </div>
        </div>
        <div class="th-card crm-card crm-stages">
          <div class="crm-card-h"><b>Leads by stage</b><span>All time</span></div>
          ${stages.length ? stages.map(s => `<div class="crm-stage-row" style="--sc:${H(s.color || '#2554E8')}" onclick="crmLeadsWith({campaign:'${s.campaign_id}',stage:'${s.id}'})">
            <b>${s.n}</b><span>${H(s.name)}${showCampName ? ` <i>${H((camps().find(c => c.id === s.campaign_id) || {}).name || '')}</i>` : ''}</span></div>`).join('') : '<div class="crm-empty">No stages</div>'}
        </div>
      </div>`;
    drawDashCharts(r);
  };
  function chartReady(fn) { if (window.Chart) fn(); else setTimeout(() => chartReady(fn), 200); }
  function drawDashCharts(r) {
    chartReady(() => {
      const c1 = $('crmChDay');
      if (c1) {
        const days = [], map = Object.fromEntries(r.perDay.map(x => [x.d, x.n]));
        for (let d = new Date(r.from + 'T00:00:00'); ymd(d) <= r.to && days.length < 400; d.setDate(d.getDate() + 1)) days.push(ymd(d));
        S.charts.day = new Chart(c1, {
          type: 'bar', data: { labels: days.map(d => when(d)), datasets: [{ label: 'Leads added', data: days.map(d => map[d] || 0), backgroundColor: '#4F6EF7', borderRadius: 4, maxBarThickness: 28 }] },
          options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } }, x: { grid: { display: false } } } }
        });
      }
      const c2 = $('crmChSrc');
      if (c2) {
        const cols = ['#4F6EF7', '#20B2A0', '#EC4899', '#F5B82E', '#8B5CF6', '#3CC8E0', '#94A3B8', '#F97316'];
        S.charts.src = new Chart(c2, {
          type: 'doughnut', data: { labels: r.bySource.map(s => SOURCE_LABEL[s.source] || s.source), datasets: [{ data: r.bySource.map(s => s.n), backgroundColor: cols, borderWidth: 0 }] },
          options: { responsive: true, maintainAspectRatio: false, cutout: '64%', plugins: { legend: { position: 'right', labels: { boxWidth: 10, padding: 10 } } } }
        });
      }
    });
  }
  window.crmLeadsWith = function (f) {
    S.leads = { ...S.leads, q: '', campaign: '', stage: '', kind: '', source: '', assigned: '', followup: '', calls: '', from: '', to: '', page: 1, ...f };
    crmGo('leads');
  };
  window.crmFollowups = function (k) { S.fu = k; crmGo('followups'); };

  // ══════════════ LEADS ══════════════
  function leadFilters() {
    const f = S.leads, p = perm();
    const campStages = f.campaign ? (camps().find(c => String(c.id) === String(f.campaign)) || { stages: [] }).stages : camps().flatMap(c => c.stages.map(s => ({ ...s, name: camps().length > 1 ? `${s.name} (${c.name})` : s.name })));
    const active = ['campaign', 'source', 'assigned', 'followup', 'calls', 'from', 'to'].filter(k => f[k]).length + (f.stage || f.kind ? 1 : 0) - (f.from && f.to ? 1 : 0);
    return `
      <div class="crm-bar crm-filters${S.fOpen ? ' open' : ''}" id="crmFilters">
        <div class="crm-fsearch"><input type="search" id="crmQ" placeholder="Search name, phone, product…" value="${H(f.q)}" oninput="crmLeadsSearch()">
          <button type="button" class="crm-ftoggle" onclick="crmToggleFilters()" aria-expanded="${S.fOpen ? 'true' : 'false'}">Filters${active ? ` <b>${active}</b>` : ''}</button></div>
        <div class="crm-fmore">
        <select id="crmFCamp" onchange="crmLeadsFilter('campaign',this.value)">${opt('', 'All campaigns', f.campaign)}${camps().map(c => opt(c.id, c.name, f.campaign)).join('')}</select>
        <select id="crmFStage" onchange="crmLeadsFilter('stage',this.value)">${opt('', 'All stages', f.stage)}${['open', 'won', 'lost'].map(k => opt('kind:' + k, k === 'open' ? 'All open' : k === 'won' ? 'All won' : 'All lost', f.kind ? 'kind:' + f.kind : '')).join('')}${campStages.map(s => opt(s.id, s.name, f.stage)).join('')}</select>
        <select id="crmFSrc" onchange="crmLeadsFilter('source',this.value)">${opt('', 'All sources', f.source)}${S.meta.sources.map(s => opt(s, SOURCE_LABEL[s] || s, f.source)).join('')}</select>
        ${p.all ? `<select id="crmFUser" onchange="crmLeadsFilter('assigned',this.value)">${opt('', 'Everyone', f.assigned)}${opt('none', 'Not assigned', f.assigned)}${S.meta.users.map(u => opt(u.id, u.name, f.assigned)).join('')}</select>` : ''}
        <select id="crmFFu" onchange="crmLeadsFilter('followup',this.value)">${opt('', 'Any follow-up', f.followup)}${opt('overdue', 'Overdue', f.followup)}${opt('today', 'Due today', f.followup)}${opt('upcoming', 'Upcoming', f.followup)}${opt('none', 'Not scheduled', f.followup)}</select>
        <input type="date" id="crmLeadsFrom" value="${H(f.from)}"><input type="date" id="crmLeadsTo" value="${H(f.to)}">
        <select id="crmFSort" onchange="crmLeadsFilter('sort',this.value)">${opt('recent', 'Newest first', f.sort)}${opt('updated', 'Recently updated', f.sort)}${opt('followup', 'Follow-up time', f.sort)}${opt('oldest', 'Oldest first', f.sort)}${opt('name', 'Name A–Z', f.sort)}</select>
        ${f.calls === 'never' ? '<span class="crm-chip" onclick="crmLeadsFilter(\'calls\',\'\')">Never called ✕</span>' : ''}
        </div>
      </div>`;
  }
  function renderLeads() {
    const p = perm();
    $('crmView').innerHTML = `
      <div class="crm-bar crm-actions">
        <button class="btn btn-primary" onclick="crmAddLead()">${ICON.plus}<span>Add lead</span></button>
        <button class="btn btn-outline" onclick="crmImport()">${ICON.upload}<span>Upload Excel</span></button>
        <button class="btn btn-outline" onclick="crmExport()">${ICON.download}<span>Export</span></button>
        <span class="crm-spacer"></span>${syncBtnHtml()}
      </div>
      ${leadFilters()}
      ${p.all ? '<div class="crm-bulk" id="crmBulk" hidden></div>' : ''}
      <div class="th-card crm-card crm-list" id="crmList">${loading()}</div>`;
    loadLeads();
  }
  window.crmToggleFilters = function () {
    S.fOpen = !S.fOpen;
    const f = $('crmFilters');
    if (f) { f.classList.toggle('open', S.fOpen); f.querySelector('.crm-ftoggle').setAttribute('aria-expanded', S.fOpen ? 'true' : 'false'); }
  };
  let _qTimer = null;
  window.crmLeadsSearch = function () { clearTimeout(_qTimer); _qTimer = setTimeout(() => { S.leads.q = $('crmQ').value.trim(); S.leads.page = 1; loadLeads(); }, 300); };
  window.crmLeadsFilter = function (k, v) {
    if (k === 'stage' && String(v).startsWith('kind:')) { S.leads.kind = v.slice(5); S.leads.stage = ''; }
    else if (k === 'stage') { S.leads.stage = v; S.leads.kind = ''; }
    else S.leads[k] = v;
    if (k === 'campaign') { S.leads.stage = ''; }
    S.leads.page = 1;
    if (k === 'campaign' || k === 'calls') { renderLeads(); return; }
    loadLeads();
  };
  window.crmLeadsRange = function () { S.leads.from = $('crmLeadsFrom').value; S.leads.to = $('crmLeadsTo').value; S.leads.page = 1; loadLeads(); };
  function leadQuery(extra) {
    const f = { ...S.leads, ...extra }, q = new URLSearchParams();
    ['q', 'campaign', 'stage', 'kind', 'source', 'assigned', 'followup', 'calls', 'sort', 'page', 'size', 'from', 'to'].forEach(k => { if (f[k] !== '' && f[k] != null) q.set(k, f[k]); });
    return q;
  }
  async function loadLeads() {
    const box = $('crmList');
    if (!box) return;
    const r = await api('/api/crm/leads?' + leadQuery());
    if (!$('crmList')) return;
    if (r.error) { box.innerHTML = `<div class="crm-empty">${H(r.error)}</div>`; return; }
    S.rows = r.rows; S.sel.clear(); paintBulk();
    box.innerHTML = leadTable(r, 'leads');
  }
  function fuCell(l) {
    if (!l.next_followup_at) return l.stage_kind === 'open' ? '<span class="crm-muted">—</span>' : '';
    const late = l.stage_kind === 'open' && l.next_followup_at < nowLocal();
    const isToday = l.next_followup_at.slice(0, 10) === today();
    return `<span class="${late ? 'crm-late' : isToday ? 'crm-today' : ''}">${H(when(l.next_followup_at))}</span>`;
  }
  function phoneCell(l) {
    if (!l.phone) return '<span class="crm-muted">—</span>';
    return `<span class="crm-phone"><span>${H(l.phone)}</span>
      <a class="crm-ico" href="tel:${H(telOf(l.phone))}" title="Call" onclick="event.stopPropagation();crmCalled(${l.id})">${ICON.phone}</a>
      <a class="crm-ico crm-ico-wa" href="https://wa.me/${H(waOf(l.phone))}" target="_blank" rel="noopener" title="WhatsApp" onclick="event.stopPropagation()">${ICON.wa}</a></span>`;
  }
  function leadTable(r, mode) {
    const p = perm();
    if (!r.rows.length) return `<div class="crm-empty">${mode === 'followups' ? 'Nothing here — no follow-ups in this list.' : 'No leads match these filters.'}</div>`;
    const pages = Math.max(1, Math.ceil(r.total / r.size));
    const sel = p.all && mode === 'leads';
    const card = l => {
      const fu = l.next_followup_at ? `<span class="crm-mc-fu">Follow-up ${fuCell(l)}</span>`
        : l.last_call_at ? `<span class="crm-mc-fu crm-muted">${H(CALL_LABEL[l.last_call_status] || '')} · ${H(when(l.last_call_at))}</span>` : '<span class="crm-mc-fu crm-muted">Not called yet</span>';
      return `<div class="crm-mcard" onclick="crmOpenLead(${l.id})">
        <div class="crm-mc-top"><div class="crm-mc-who"><div class="crm-name">${H(l.name || 'No name')}${l.enquiries > 1 ? `<span class="crm-rep">×${l.enquiries}</span>` : ''}</div>
          ${l.company || l.city ? `<div class="crm-sub">${H([l.company, l.city].filter(Boolean).join(' · '))}</div>` : ''}</div>${stagePill(l.stage_name, l.stage_color, l.stage_kind)}</div>
        ${l.product ? `<div class="crm-mc-req">${H(l.product)}</div>` : ''}
        <div class="crm-mc-meta">${srcPill(l.source)}<span>${H(when(l.lead_at))}</span>${p.all ? `<span>${l.assigned_name ? H(l.assigned_name) : 'Not assigned'}</span>` : ''}</div>
        <div class="crm-mc-foot">${fu}${l.phone ? `<span class="crm-mc-acts">
          <a class="crm-ico" href="tel:${H(telOf(l.phone))}" title="Call ${H(l.phone)}" aria-label="Call" onclick="event.stopPropagation();crmCalled(${l.id})">${ICON.phone}</a>
          <a class="crm-ico crm-ico-wa" href="https://wa.me/${H(waOf(l.phone))}" target="_blank" rel="noopener" aria-label="WhatsApp" onclick="event.stopPropagation()">${ICON.wa}</a></span>` : ''}</div>
      </div>`;
    };
    return `<div class="crm-cards">${r.rows.map(card).join('')}</div>
      <div class="crm-table-wrap crm-desk"><table class="crm-table no-mcards">
      <thead><tr>${sel ? '<th class="cb"><input type="checkbox" onclick="crmSelAll(this.checked)" aria-label="Select all"></th>' : ''}<th>Lead</th><th>Phone</th><th>Source</th><th>Requirement</th><th>Stage</th>${p.all ? '<th>Assigned</th>' : ''}<th>Follow-up</th><th>Last call</th><th>Added</th></tr></thead>
      <tbody>${r.rows.map(l => `<tr onclick="crmOpenLead(${l.id})">
        ${sel ? `<td class="cb" onclick="event.stopPropagation()"><input type="checkbox" data-id="${l.id}" onchange="crmSel(${l.id},this.checked)"></td>` : ''}
        <td class="crm-lead"><div class="crm-name">${H(l.name || 'No name')}${l.enquiries > 1 ? `<span class="crm-rep" title="Enquired ${l.enquiries} times">×${l.enquiries}</span>` : ''}</div><div class="crm-sub">${H([l.company, l.city].filter(Boolean).join(' · '))}</div></td>
        <td>${phoneCell(l)}</td>
        <td>${srcPill(l.source)}${l.source_detail ? `<div class="crm-sub">${H(l.source_detail)}</div>` : ''}</td>
        <td class="crm-req" title="${H(l.product || '')}">${H(l.product || '—')}</td>
        <td>${stagePill(l.stage_name, l.stage_color, l.stage_kind)}</td>
        ${p.all ? `<td class="crm-who" style="white-space:nowrap">${l.assigned_name ? H(l.assigned_name) : '<span class="crm-muted">Not assigned</span>'}</td>` : ''}
        <td class="crm-fu" style="white-space:nowrap">${fuCell(l)}</td>
        <td>${l.last_call_at ? `${H(CALL_LABEL[l.last_call_status] || l.last_call_status || '')}<div class="crm-sub">${H(when(l.last_call_at))} · ${l.calls_count} call${l.calls_count === 1 ? '' : 's'}</div>` : '<span class="crm-muted">Not called</span>'}</td>
        <td class="crm-nowrap" style="white-space:nowrap">${H(when(l.lead_at))}</td></tr>`).join('')}</tbody></table></div>
      <div class="crm-pager"><span>${r.total} lead${r.total === 1 ? '' : 's'} · page ${r.page} of ${pages}</span>
        <button class="btn btn-outline btn-sm" ${r.page <= 1 ? 'disabled' : ''} onclick="crmPage('${mode}',${r.page - 1})">← Prev</button>
        <button class="btn btn-outline btn-sm" ${r.page >= pages ? 'disabled' : ''} onclick="crmPage('${mode}',${r.page + 1})">Next →</button></div>`;
  }
  window.crmPage = function (mode, n) { if (mode === 'followups') { S.fuPage = n; loadFollowups(); } else { S.leads.page = n; loadLeads(); } window.scrollTo(0, 0); };
  window.crmSel = function (id, on) { if (on) S.sel.add(id); else S.sel.delete(id); paintBulk(); };
  window.crmSelAll = function (on) { document.querySelectorAll('#crmList td.cb input').forEach(c => { c.checked = on; crmSel(Number(c.dataset.id), on); }); };
  function paintBulk() {
    const b = $('crmBulk');
    if (!b) return;
    b.hidden = !S.sel.size;
    if (!S.sel.size) return;
    b.innerHTML = `<b>${S.sel.size} selected</b>
      <select id="crmBulkUser"><option value="">Assign to…</option>${opt('none', 'Nobody (unassign)', '')}${S.meta.users.map(u => opt(u.id, u.name, '')).join('')}</select>
      <button class="btn btn-outline btn-sm" onclick="crmBulk('assign')">Assign</button>
      <select id="crmBulkStage"><option value="">Move to stage…</option>${camps().map(c => `<optgroup label="${H(c.name)}">${c.stages.map(s => opt(s.id, s.name, '')).join('')}</optgroup>`).join('')}</select>
      <button class="btn btn-outline btn-sm" onclick="crmBulk('stage')">Move</button>
      <button class="btn btn-sm crm-link" onclick="crmSelAll(false);document.querySelectorAll('#crmList th.cb input').forEach(c=>c.checked=false)">Clear</button>`;
  }
  window.crmBulk = async function (what) {
    const ids = [...S.sel], body = { ids };
    if (what === 'assign') { const v = $('crmBulkUser').value; if (!v) return toast('Pick who to assign to', 'error'); body.assigned_to = v === 'none' ? null : Number(v); }
    else { const v = $('crmBulkStage').value; if (!v) return toast('Pick a stage', 'error'); body.stage_id = Number(v); }
    const r = await api('/api/crm/leads/bulk', 'POST', body);
    if (r.error) return toast(r.error, 'error');
    toast(`${r.changed} lead${r.changed === 1 ? '' : 's'} updated`);
    loadLeads();
  };
  window.crmExport = function () {
    const q = leadQuery({ page: '', size: '' });
    window.open('/api/crm/leads.csv?' + q, '_blank');
  };

  // ══════════════ FOLLOW-UPS ══════════════
  function renderFollowups() {
    const segs = [['overdue', 'Overdue'], ['today', 'Today'], ['due', 'Today + overdue'], ['upcoming', 'Upcoming'], ['none', 'Not scheduled']];
    $('crmView').innerHTML = `
      <div class="crm-bar"><div class="crm-seg">${segs.map(([k, l]) => `<button class="${S.fu === k ? 'on' : ''}" onclick="crmFollowups('${k}')">${l}</button>`).join('')}</div><span class="crm-spacer"></span>${syncBtnHtml()}</div>
      <div class="th-card crm-card crm-list" id="crmList">${loading()}</div>`;
    S.fuPage = 1;
    loadFollowups();
  }
  async function loadFollowups() {
    const q = new URLSearchParams({ followup: S.fu, sort: S.fu === 'none' ? 'recent' : 'followup', page: S.fuPage || 1, size: 50 });
    const r = await api('/api/crm/leads?' + q);
    const box = $('crmList');
    if (!box) return;
    if (r.error) { box.innerHTML = `<div class="crm-empty">${H(r.error)}</div>`; return; }
    S.rows = r.rows;
    box.innerHTML = leadTable(r, 'followups');
  }

  // ══════════════ LEAD PANEL ══════════════
  function ensurePanel() {
    if ($('crmLeadModal')) return;
    document.body.insertAdjacentHTML('beforeend', `
      <div class="modal-overlay crm-drawer-ov" id="crmLeadModal" onclick="if(event.target===this)crmCloseLead()">
        <div class="crm-drawer" role="dialog" aria-modal="true" aria-labelledby="crmLeadTitle" tabindex="-1"><div id="crmLeadBody"></div></div>
      </div>`);
  }
  window.crmCloseLead = function () { closeModal('crmLeadModal'); S.lead = null; };
  window.crmCalled = function (id) { S.justCalled = id; setTimeout(() => crmOpenLead(id, true), 300); };
  window.crmOpenLead = async function (id, afterCall) {
    ensurePanel();
    $('crmLeadBody').innerHTML = loading();
    $('crmLeadModal').classList.add('open');
    const r = await api('/api/crm/leads/' + id);
    if (r.error) { $('crmLeadBody').innerHTML = `<div class="crm-empty">${H(r.error)}</div>`; return; }
    S.lead = r;
    paintLead(afterCall);
  };
  function fuQuick() {
    const d = new Date(), at = (dd, h, m) => { const x = new Date(d); x.setDate(x.getDate() + dd); x.setHours(h, m || 0, 0, 0); return x; };
    const inH = new Date(d.getTime() + 3600e3);
    const fmt = x => `${ymd(x)}T${pad(x.getHours())}:${pad(x.getMinutes())}`;
    return [['In 1 hour', fmt(inH)], ['Today 5 PM', d.getHours() < 17 ? fmt(at(0, 17)) : ''], ['Tomorrow 11 AM', fmt(at(1, 11))], ['In 2 days', fmt(at(2, 11))], ['Next week', fmt(at(7, 11))]].filter(x => x[1]);
  }
  function paintLead(afterCall) {
    const { lead: l, activities } = S.lead, p = perm();
    const camp = camps().find(c => c.id === l.campaign_id) || { stages: [] };
    const field = (k, label, type) => `<label class="crm-f"><span>${label}</span>${type === 'area' ? `<textarea data-k="${k}" rows="2">${H(l[k] || '')}</textarea>` : `<input type="${type || 'text'}" data-k="${k}" value="${H(l[k] || '')}">`}</label>`;
    const fuVal = l.next_followup_at ? l.next_followup_at.replace(' ', 'T') : '';
    $('crmLeadBody').innerHTML = `
      <div class="crm-lh">
        <div class="crm-lh-top">
          <div><h3 id="crmLeadTitle">${H(l.name || 'No name')}</h3>
            <div class="crm-sub">${srcPill(l.source)} ${H(l.source_detail || '')} · Added ${H(when(l.lead_at, true))}${l.enquiries > 1 ? ` · enquired ${l.enquiries} times` : ''}</div></div>
          <button class="crm-x" onclick="crmCloseLead()" aria-label="Close">${ICON.close}</button>
        </div>
        <div class="crm-lh-acts">
          ${l.phone ? `<a class="btn btn-primary" href="tel:${H(telOf(l.phone))}" onclick="setTimeout(()=>{const s=document.getElementById('crmCallStatus');if(s)s.scrollIntoView({block:'center'})},400)">${ICON.phone}<span>Call ${H(l.phone)}</span></a>
          <a class="btn btn-outline" href="https://wa.me/${H(waOf(l.phone))}" target="_blank" rel="noopener">${ICON.wa}<span>WhatsApp</span></a>` : '<span class="crm-muted">No phone number</span>'}
          ${l.alt_phone ? `<a class="btn btn-outline" href="tel:${H(telOf(l.alt_phone))}">${ICON.phone}<span>${H(l.alt_phone)}</span></a>` : ''}
        </div>
        <div class="crm-lh-grid">
          <label class="crm-f"><span>Stage</span><select id="crmLStage" onchange="crmLeadSet('stage_id',this.value)">${camp.stages.map(s => opt(s.id, s.name, l.stage_id)).join('')}</select></label>
          ${p.all ? `<label class="crm-f"><span>Assigned to</span><select id="crmLUser" onchange="crmLeadSet('assigned_to',this.value)">${opt('', 'Not assigned', l.assigned_to || '')}${S.meta.users.map(u => opt(u.id, u.name, l.assigned_to || '')).join('')}</select></label>`
            : `<label class="crm-f"><span>Assigned to</span><input type="text" value="${H(l.assigned_name || '—')}" disabled></label>`}
          <label class="crm-f"><span>Next follow-up</span><input type="datetime-local" id="crmLFu" value="${H(fuVal)}" onchange="crmLeadSet('next_followup_at',this.value)"${l.stage_kind !== 'open' ? ' disabled title="Closed stage — no follow-up"' : ''}></label>
          ${camps().length > 1 ? `<label class="crm-f"><span>Campaign</span><select onchange="crmLeadSet('campaign_id',this.value)">${camps().map(c => opt(c.id, c.name, l.campaign_id)).join('')}</select></label>` : ''}
        </div>
      </div>

      <section class="crm-sec${afterCall ? ' crm-hl' : ''}">
        <h4>Log a call</h4>
        <div class="crm-seg crm-seg-wrap" id="crmCallStatus">${Object.entries(CALL_LABEL).map(([k, v]) => `<button type="button" data-s="${k}" onclick="crmPickCall(this)">${v}</button>`).join('')}</div>
        <textarea id="crmCallNote" rows="2" placeholder="What did they say? (optional)"></textarea>
        <div class="crm-row">
          <label class="crm-f"><span>Next follow-up</span><input type="datetime-local" id="crmCallFu" value="${H(fuVal)}"></label>
          <label class="crm-f"><span>Move to stage</span><select id="crmCallStage">${opt('', 'Keep: ' + (l.stage_name || ''), '')}${camp.stages.filter(s => s.id !== l.stage_id).map(s => opt(s.id, s.name, '')).join('')}</select></label>
        </div>
        <div class="crm-quick">${fuQuick().map(([lab, v]) => `<button type="button" onclick="document.getElementById('crmCallFu').value='${v}'">${lab}</button>`).join('')}<button type="button" onclick="document.getElementById('crmCallFu').value=''">No follow-up</button></div>
        <button class="btn btn-primary crm-save" id="crmCallSave" onclick="crmSaveCall(this)">Save call</button>
      </section>

      ${l.product || l.message ? `<section class="crm-sec"><h4>Requirement</h4>${l.product ? `<div class="crm-prod">${H(l.product)}</div>` : ''}${l.message ? `<div class="crm-msg">${H(l.message)}</div>` : ''}</section>` : ''}

      <section class="crm-sec">
        <h4>Details</h4>
        <div class="crm-row crm-details" id="crmLDetails">
          ${field('name', 'Name')}${field('phone', 'Phone', 'tel')}${field('alt_phone', 'Alternate phone', 'tel')}${field('email', 'Email', 'email')}
          ${field('company', 'Company')}${field('city', 'City')}${field('state', 'State')}${field('pincode', 'Pincode')}
          ${field('product', 'Product / requirement')}${field('category', 'Category')}${field('tag', 'Tag')}${field('address', 'Address')}
        </div>
        ${field('remark', 'Remark', 'area')}
        <button class="btn btn-outline crm-save" onclick="crmSaveDetails(this)">Save details</button>
      </section>

      <section class="crm-sec">
        <h4>Timeline</h4>
        <div class="crm-note-add"><input type="text" id="crmNoteIn" placeholder="Add a note…" onkeydown="if(event.key==='Enter')crmAddNote()"><button class="btn btn-outline btn-sm" onclick="crmAddNote()">Add</button></div>
        <ol class="crm-tl">${activities.map(actHtml).join('') || '<li class="crm-muted">Nothing yet</li>'}</ol>
        ${p.admin ? `<button class="btn btn-sm crm-link crm-del" onclick="crmDeleteLead(${l.id})">Delete this lead</button>` : ''}
      </section>`;
    // focus the close button, not the first date box (the modal helper focuses the first field)
    setTimeout(() => { const x = document.querySelector('#crmLeadModal .crm-drawer'); if (x) x.focus({ preventScroll: true }); if (afterCall) { const s = $('crmCallStatus'); if (s) s.scrollIntoView({ block: 'center' }); } }, 120);
  }
  function actHtml(a) {
    const m = a.meta || {};
    let t = '', cls = '';
    if (a.type === 'call') { cls = a.call_status === 'connected' ? 'ok' : 'miss'; t = `Call — <b>${H(CALL_LABEL[a.call_status] || a.call_status)}</b>${m.followup ? ` · follow-up ${H(when(m.followup))}` : ''}`; }
    else if (a.type === 'stage') { cls = m.toKind === 'won' ? 'ok' : m.toKind === 'lost' ? 'miss' : ''; t = `Stage: ${H(m.from || '—')} → <b>${H(m.to)}</b>`; }
    else if (a.type === 'assign') t = `Assigned to <b>${H(m.to)}</b>`;
    else if (a.type === 'followup') t = m.at ? `Follow-up set for <b>${H(when(m.at))}</b>` : 'Follow-up removed';
    else if (a.type === 'note') t = 'Note';
    else if (a.type === 'enquiry') { cls = 'info'; t = `Enquired again${m.source ? ' on ' + H(SOURCE_LABEL[m.source] || m.source) : ''}${m.detail ? ' (' + H(m.detail) + ')' : ''}`; }
    else if (a.type === 'created') { cls = 'info'; t = `Lead added${m.source ? ' from ' + H(SOURCE_LABEL[m.source] || m.source) : ''}`; }
    else t = H(a.type);
    return `<li class="${cls}"><div class="crm-tl-h">${t}</div>${a.note ? `<div class="crm-tl-n">${H(a.note)}</div>` : ''}<div class="crm-sub">${H(when(a.at, true))}${a.user_name ? ' · ' + H(a.user_name) : ''}</div></li>`;
  }
  window.crmPickCall = function (b) { b.parentElement.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b)); };
  async function refreshLead() { const id = S.lead && S.lead.lead.id; if (!id) return; const r = await api('/api/crm/leads/' + id); if (!r.error) { S.lead = r; paintLead(); } refreshList(); }
  function refreshList() { if (S.view === 'leads') loadLeads(); else if (S.view === 'followups') loadFollowups(); else if (S.view === 'dash') crmDashRange(); }
  window.crmLeadSet = async function (k, v) {
    const body = {};
    body[k] = k === 'next_followup_at' ? (v || '').replace('T', ' ') : (v === '' ? null : Number(v));
    const r = await api('/api/crm/leads/' + S.lead.lead.id, 'PUT', body);
    if (r.error) { toast(r.error, 'error'); paintLead(); return; }
    toast('Saved');
    refreshLead();
  };
  window.crmSaveCall = async function (btn) {
    const on = document.querySelector('#crmCallStatus button.on');
    if (!on) { toast('Pick the call result first', 'error'); return; }
    busy(btn, true);
    const r = await api(`/api/crm/leads/${S.lead.lead.id}/call`, 'POST', {
      status: on.dataset.s, note: $('crmCallNote').value.trim(), next_followup_at: $('crmCallFu').value.replace('T', ' '), stage_id: Number($('crmCallStage').value) || null
    });
    busy(btn, false);
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Call saved');
    refreshLead();
  };
  window.crmSaveDetails = async function (btn) {
    const body = {};
    document.querySelectorAll('#crmLeadBody [data-k]').forEach(el => { body[el.dataset.k] = el.value.trim(); });
    busy(btn, true);
    const r = await api('/api/crm/leads/' + S.lead.lead.id, 'PUT', body);
    busy(btn, false);
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Details saved');
    refreshLead();
  };
  window.crmAddNote = async function () {
    const v = $('crmNoteIn').value.trim();
    if (!v) return;
    const r = await api(`/api/crm/leads/${S.lead.lead.id}/note`, 'POST', { note: v });
    if (r.error) { toast(r.error, 'error'); return; }
    refreshLead();
  };
  window.crmDeleteLead = async function (id) {
    if (!(await uiConfirm('Delete this lead and its call history? This cannot be undone.', { danger: true, okLabel: 'Delete' }))) return;
    const r = await api('/api/crm/leads/' + id, 'DELETE');
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Lead deleted');
    crmCloseLead();
    refreshList();
  };

  // ══════════════ ADD LEAD ══════════════
  function modal(id, title, inner, wide) {
    let m = $(id);
    if (!m) { document.body.insertAdjacentHTML('beforeend', `<div class="modal-overlay" id="${id}"><div class="modal crm-modal${wide ? ' crm-modal-wide' : ''}"></div></div>`); m = $(id); }
    m.querySelector('.modal').innerHTML = `<div class="crm-mh"><h3>${H(title)}</h3><button class="crm-x" onclick="closeModal('${id}')" aria-label="Close">${ICON.close}</button></div>${inner}`;
    m.classList.add('open');
    return m;
  }
  async function needMeta() {
    if (S.meta) return true;
    const r = await api('/api/crm/meta');
    if (r.error) { toast(r.error, 'error'); return false; }
    S.meta = r;
    return true;
  }
  window.crmAddLead = async function () {
    if (!(await needMeta())) return;
    const p = perm();
    modal('crmAddModal', 'Add lead', `
      <div class="crm-row">
        <label class="crm-f"><span>Name</span><input type="text" id="crmANm" maxlength="200"></label>
        <label class="crm-f"><span>Phone</span><input type="tel" id="crmAPh" maxlength="30" placeholder="10-digit mobile"></label>
        <label class="crm-f"><span>Email</span><input type="email" id="crmAEm" maxlength="200"></label>
        <label class="crm-f"><span>Company</span><input type="text" id="crmACo" maxlength="200"></label>
        <label class="crm-f"><span>City</span><input type="text" id="crmACi" maxlength="120"></label>
        <label class="crm-f"><span>Product / requirement</span><input type="text" id="crmAPr" maxlength="300"></label>
        <label class="crm-f"><span>Source</span><select id="crmASrc">${['MANUAL', 'WALK_IN', 'REFERENCE', 'WEBSITE', 'OTHER'].map(s => opt(s, SOURCE_LABEL[s], 'MANUAL')).join('')}</select></label>
        <label class="crm-f"><span>Campaign</span><select id="crmACamp">${camps().filter(c => c.is_active).map(c => opt(c.id, c.name, '')).join('')}</select></label>
        ${p.all ? `<label class="crm-f"><span>Assign to</span><select id="crmAUser">${opt('', 'Not assigned', '')}${S.meta.users.map(u => opt(u.id, u.name, '')).join('')}</select></label>` : ''}
        <label class="crm-f"><span>Follow-up</span><input type="datetime-local" id="crmAFu"></label>
      </div>
      <label class="crm-f"><span>Remark</span><textarea id="crmARe" rows="2" maxlength="1000"></textarea></label>
      <div class="crm-mf"><button class="btn btn-outline" onclick="closeModal('crmAddModal')">Cancel</button><button class="btn btn-primary" onclick="crmSaveNew(this)">Save lead</button></div>`, true);
    setTimeout(() => $('crmANm').focus(), 60);
  };
  window.crmSaveNew = async function (btn, force) {
    const body = {
      name: $('crmANm').value.trim(), phone: $('crmAPh').value.trim(), email: $('crmAEm').value.trim(), company: $('crmACo').value.trim(), city: $('crmACi').value.trim(),
      product: $('crmAPr').value.trim(), source: $('crmASrc').value, campaign_id: Number($('crmACamp').value) || null, remark: $('crmARe').value.trim(),
      next_followup_at: $('crmAFu').value.replace('T', ' ')
    };
    if ($('crmAUser')) body.assigned_to = $('crmAUser').value ? Number($('crmAUser').value) : null;
    if (force) body.force = true;
    busy(btn, true);
    const r = await api('/api/crm/leads', 'POST', body);
    busy(btn, false);
    if (r.existingId) {
      const open = await uiConfirm(`${r.error}. Open that lead instead?`, { okLabel: 'Open existing', cancelLabel: 'Add as new anyway' });
      if (open) { closeModal('crmAddModal'); crmOpenLead(r.existingId); } else crmSaveNew(btn, true);
      return;
    }
    if (r.error) { toast(r.error, 'error'); return; }
    closeModal('crmAddModal');
    toast(r.repeat ? 'Number already in the CRM — added to that lead as a new enquiry' : 'Lead added');
    refreshList();
    crmOpenLead(r.id);
  };

  // ══════════════ IMPORT (CSV / Excel) ══════════════
  const COLS = {
    name: ['name', 'customer name', 'contact name', 'full name', 'lead name', 'sender name'], phone: ['phone', 'mobile', 'contact number', 'phone number', 'mobile number', 'number', 'contact'],
    alt_phone: ['alt phone', 'alternate phone', 'alternate number', 'phone 2'], email: ['email', 'email id', 'e-mail'], company: ['company', 'company name', 'firm'],
    city: ['city', 'location'], state: ['state'], address: ['address'], pincode: ['pincode', 'pin code', 'zip'], product: ['product', 'requirement', 'product name', 'interested in'],
    message: ['message', 'enquiry', 'details', 'description'], category: ['category'], tag: ['tag', 'tags'], remark: ['remark', 'remarks', 'note', 'notes']
  };
  function parseCsv(text) {
    const rows = []; let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
      else if (c === '"') q = true;
      else if (c === ',' || c === '\t') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(x => String(x).trim()));
  }
  async function readSheet(file) {
    if (/\.xlsx$/i.test(file.name)) {
      const X = await loadExcelJs();
      const wb = new X.Workbook();
      await wb.xlsx.load(await file.arrayBuffer());
      const ws = wb.worksheets[0], out = [];
      ws.eachRow({ includeEmpty: false }, r => {
        const vals = [];
        for (let c = 1; c <= ws.columnCount; c++) {
          let v = r.getCell(c).value;
          if (v && typeof v === 'object') v = v.text || v.result || (v.richText ? v.richText.map(t => t.text).join('') : '') || (v instanceof Date ? ymd(v) : '');
          vals.push(v == null ? '' : String(v));
        }
        out.push(vals);
      });
      return out;
    }
    return parseCsv((await file.text()).replace(/^﻿/, ''));
  }
  function mapRows(table) {
    const head = (table[0] || []).map(h => String(h).trim().toLowerCase());
    const idx = {};
    Object.entries(COLS).forEach(([k, names]) => { const i = head.findIndex(h => names.includes(h)); if (i >= 0) idx[k] = i; });
    return { idx, rows: table.slice(1).map(r => Object.fromEntries(Object.entries(idx).map(([k, i]) => [k, String(r[i] == null ? '' : r[i]).trim()]))).filter(o => o.name || o.phone) };
  }
  window.crmImport = function () {
    const p = perm();
    modal('crmImpModal', 'Upload leads from Excel / CSV', `
      <p class="crm-help">First row = column names. Recognised: <b>Name, Phone</b> (or Mobile), Email, Company, City, State, Address, Pincode, Product / Requirement, Message, Category, Tag, Remark.
        A number already in the CRM is added to that lead as a new enquiry, not doubled. <a href="#" onclick="crmTemplate();return false">Download a sample file</a></p>
      <label class="crm-file">${ICON.upload}<span id="crmImpName">Click to choose a .xlsx or .csv file</span><input type="file" id="crmImpFile" accept=".csv,.xlsx,text/csv" onchange="crmImpPick(this)"></label>
      <div id="crmImpPrev"></div>
      <div class="crm-row">
        <label class="crm-f"><span>Campaign</span><select id="crmImpCamp">${camps().filter(c => c.is_active).map(c => opt(c.id, c.name, '')).join('')}</select></label>
        ${p.all ? `<label class="crm-f"><span>Assign to</span><select id="crmImpUser">${opt('auto', 'Auto-assign (Settings)', 'auto')}${opt('', 'Not assigned', 'auto')}${S.meta.users.map(u => opt(u.id, u.name, 'auto')).join('')}</select></label>` : ''}
      </div>
      <div class="crm-mf"><button class="btn btn-outline" onclick="closeModal('crmImpModal')">Cancel</button><button class="btn btn-primary" id="crmImpGo" onclick="crmImpGo(this)" disabled>Upload</button></div>`, true);
    S.imp = null;
  };
  window.crmTemplate = function () {
    const csv = '﻿Name,Phone,Email,Company,City,Product,Remark\r\nRavi Sharma,9876543210,ravi@example.com,Sharma Traders,Jaipur,Sublimation printer,Wants price list\r\n';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = 'crm-leads-sample.csv'; a.click();
  };
  window.crmImpPick = async function (inp) {
    const f = inp.files[0];
    if (!f) return;
    $('crmImpName').textContent = f.name;
    $('crmImpPrev').innerHTML = loading();
    try {
      const m = mapRows(await readSheet(f));
      if (!('name' in m.idx) && !('phone' in m.idx)) throw new Error('No "Name" or "Phone" column found in the first row');
      if (m.rows.length > 5000) throw new Error(`The file has ${m.rows.length} rows — upload at most 5,000 at a time`);
      S.imp = m.rows;
      $('crmImpPrev').innerHTML = `<div class="crm-imp-ok"><b>${m.rows.length}</b> row${m.rows.length === 1 ? '' : 's'} ready · columns found: ${Object.keys(m.idx).map(k => H(k.replace('_', ' '))).join(', ')}</div>
        <div class="crm-table-wrap"><table class="crm-table crm-table-sm"><thead><tr><th>Name</th><th>Phone</th><th>City</th><th>Product</th></tr></thead><tbody>
        ${m.rows.slice(0, 5).map(r => `<tr><td>${H(r.name || '')}</td><td>${H(r.phone || '')}</td><td>${H(r.city || '')}</td><td>${H(r.product || '')}</td></tr>`).join('')}</tbody></table></div>`;
      $('crmImpGo').disabled = !m.rows.length;
    } catch (e) {
      S.imp = null; $('crmImpGo').disabled = true;
      $('crmImpPrev').innerHTML = `<div class="crm-imp-err">${H(e.message || 'Could not read this file')}</div>`;
    }
  };
  window.crmImpGo = async function (btn) {
    if (!S.imp || !S.imp.length) return;
    busy(btn, true);
    const body = { rows: S.imp, campaign_id: Number($('crmImpCamp').value) || null };
    if ($('crmImpUser')) body.assigned_to = $('crmImpUser').value === 'auto' ? 'auto' : ($('crmImpUser').value ? Number($('crmImpUser').value) : null);
    const r = await api('/api/crm/import', 'POST', body);
    busy(btn, false);
    if (r.error) { toast(r.error, 'error'); return; }
    closeModal('crmImpModal');
    toast(`${r.added} added${r.repeats ? `, ${r.repeats} already in the CRM (marked as repeat enquiry)` : ''}${r.skipped ? `, ${r.skipped} skipped (no name/phone or bad number)` : ''}`);
    refreshList();
  };

  // ══════════════ REPORTS ══════════════
  function renderReports() {
    const tabs = [['calls', 'Call analysis'], ['funnel', 'Lead funnel'], ['sources', 'Lead sources'], ['missed', 'Missed follow-ups']];
    $('crmView').innerHTML = `
      <div class="crm-bar">
        <div class="crm-seg">${tabs.map(([k, l]) => `<button class="${S.rep.tab === k ? 'on' : ''}" onclick="crmRepTab('${k}')">${l}</button>`).join('')}</div>
        <span class="crm-spacer"></span>
        <input type="date" id="crmRepFrom" value="${S.rep.from || daysAgo(6)}"><input type="date" id="crmRepTo" value="${S.rep.to || today()}">
        <button class="btn btn-outline" onclick="crmRepCsv()">${ICON.download}<span>CSV</span></button>
      </div>
      <div id="crmRepBody">${loading()}</div>`;
    crmRepRange();
  }
  window.crmRepTab = function (k) { S.rep.tab = k; renderReports(); };
  window.crmRepGroup = function (g) { S.rep.group = g; crmRepRange(); };
  window.crmRepRange = async function () {
    if (!$('crmRepBody')) return;
    S.rep.from = $('crmRepFrom').value; S.rep.to = $('crmRepTo').value;
    const r = await api('/api/crm/reports?' + new URLSearchParams({ from: S.rep.from, to: S.rep.to, group: S.rep.group }));
    const body = $('crmRepBody');
    if (!body) return;
    if (r.error) { body.innerHTML = `<div class="crm-empty">${H(r.error)}</div>`; return; }
    S.repData = r;
    body.innerHTML = ({ calls: repCalls, funnel: repFunnel, sources: repSources, missed: repMissed })[S.rep.tab](r);
  };
  function repCalls(r) {
    const t = r.calls.reduce((a, x) => ({ calls: a.calls + x.calls, connected: a.connected + x.connected, missed: a.missed + x.missed, leads: a.leads + x.leads }), { calls: 0, connected: 0, missed: 0, leads: 0 });
    const rate = (c, n) => (n ? Math.round(c * 100 / n) + '%' : '—');
    const g = r.group, showDay = g !== 'agent', showAgent = g !== 'day';
    return `
      <div class="th-kpis">
        <div class="th-kpi"><span class="k-label">Total calls</span><span class="k-value">${t.calls}</span></div>
        <div class="th-kpi"><span class="k-label">Connected</span><span class="k-value">${t.connected}</span></div>
        <div class="th-kpi"><span class="k-label">Connection rate</span><span class="k-value">${rate(t.connected, t.calls)}</span></div>
        <div class="th-kpi"><span class="k-label">Not connected</span><span class="k-value">${t.missed}</span></div>
      </div>
      <div class="th-card crm-card">
        <div class="crm-card-h"><b>Calls</b><span class="crm-seg crm-seg-sm">${[['day_agent', 'Day × agent'], ['agent', 'Agent'], ['day', 'Day']].map(([k, l]) => `<button class="${g === k ? 'on' : ''}" onclick="crmRepGroup('${k}')">${l}</button>`).join('')}</span></div>
        ${r.calls.length ? `<div class="crm-table-wrap"><table class="crm-table no-mcards crm-rep-t"><thead><tr>${showDay ? '<th>Day</th>' : ''}${showAgent ? '<th>Agent</th>' : ''}<th class="n crm-hm">Unique leads</th><th class="n">Calls</th><th class="n">Connected</th><th class="n crm-hm">Not connected</th><th class="n">Rate</th></tr></thead>
        <tbody><tr class="crm-total">${showDay ? '<td>Total</td>' : ''}${showAgent ? `<td>${showDay ? '' : 'Total'}</td>` : ''}<td class="n crm-hm">—</td><td class="n">${t.calls}</td><td class="n">${t.connected}</td><td class="n crm-hm">${t.missed}</td><td class="n">${rate(t.connected, t.calls)}</td></tr>
        ${r.calls.map(x => `<tr>${showDay ? `<td class="crm-nowrap">${H(when(x.d))}</td>` : ''}${showAgent ? `<td>${H(x.agent || '—')}</td>` : ''}<td class="n crm-hm">${x.leads}</td><td class="n">${x.calls}</td><td class="n">${x.connected}</td><td class="n crm-hm">${x.missed}</td><td class="n">${rate(x.connected, x.calls)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="crm-empty">No calls logged in this range</div>'}
      </div>
      ${r.status.length ? `<div class="th-card crm-card"><div class="crm-card-h"><b>Call results</b></div><div class="crm-bars">${r.status.map(s => `<div><span>${H(CALL_LABEL[s.status] || s.status)}</span><i style="width:${Math.max(2, Math.round(s.n * 100 / t.calls))}%"></i><b>${s.n}</b></div>`).join('')}</div></div>` : ''}`;
  }
  function repFunnel(r) {
    const byCamp = {};
    r.funnel.forEach(x => { (byCamp[x.campaign] = byCamp[x.campaign] || []).push(x); });
    return Object.entries(byCamp).map(([c, list]) => {
      const tot = list.reduce((a, x) => a + x.n, 0) || 1;
      return `<div class="th-card crm-card"><div class="crm-card-h"><b>${H(c)}</b><span>Leads added ${H(when(r.from))} – ${H(when(r.to))}, by current stage</span></div>
        <div class="crm-bars">${list.map(x => `<div><span>${H(x.stage)}</span><i style="width:${Math.max(2, Math.round(x.n * 100 / tot))}%;background:${H(x.color || '#4F6EF7')}"></i><b>${x.n}</b></div>`).join('')}</div></div>`;
    }).join('') || '<div class="crm-empty">No campaigns</div>';
  }
  function repSources(r) {
    if (!r.sources.length) return '<div class="crm-empty">No leads in this range</div>';
    return `<div class="th-card crm-card"><div class="crm-table-wrap"><table class="crm-table no-mcards"><thead><tr><th>Source</th><th class="n">Leads</th><th class="n">Won</th><th class="n crm-hm">Lost</th><th class="n">Conversion</th></tr></thead><tbody>
      ${r.sources.map(s => `<tr><td>${srcPill(s.source)}</td><td class="n">${s.n}</td><td class="n">${s.won}</td><td class="n crm-hm">${s.lost}</td><td class="n">${s.n ? Math.round(s.won * 100 / s.n) + '%' : '—'}</td></tr>`).join('')}</tbody></table></div></div>`;
  }
  function repMissed(r) {
    if (!r.missed.length) return '<div class="crm-empty">No missed follow-ups in this range</div>';
    return `<div class="th-card crm-card"><div class="crm-card-h"><b>${r.missed.length} follow-up${r.missed.length === 1 ? '' : 's'} not done on time</b><span>Still open, time already passed</span></div>
      <div class="crm-table-wrap"><table class="crm-table"><thead><tr><th>Lead</th><th>Phone</th><th>Stage</th><th>Assigned</th><th>Was due</th></tr></thead><tbody>
      ${r.missed.map(x => `<tr onclick="crmOpenLead(${x.id})"><td class="crm-name">${H(x.name || 'No name')}</td><td>${H(x.phone || '')}</td><td>${H(x.stage_name)}</td><td>${H(x.assigned_name || '—')}</td><td class="crm-late">${H(when(x.next_followup_at))}</td></tr>`).join('')}</tbody></table></div></div>`;
  }
  window.crmRepCsv = function () {
    const r = S.repData;
    if (!r) return;
    const t = S.rep.tab;
    const rows = t === 'calls' ? [['Day', 'Agent', 'Unique leads', 'Total calls', 'Connected', 'Not connected'], ...r.calls.map(x => [x.d, x.agent, x.leads, x.calls, x.connected, x.missed])]
      : t === 'funnel' ? [['Campaign', 'Stage', 'Leads'], ...r.funnel.map(x => [x.campaign, x.stage, x.n])]
      : t === 'sources' ? [['Source', 'Leads', 'Won', 'Lost'], ...r.sources.map(x => [SOURCE_LABEL[x.source] || x.source, x.n, x.won, x.lost])]
      : [['Lead', 'Phone', 'Stage', 'Assigned', 'Was due'], ...r.missed.map(x => [x.name, x.phone, x.stage_name, x.assigned_name, x.next_followup_at])];
    const cell = v => { const s = String(v == null ? '' : v); return /[",\n]|^[=+\-@]/.test(s) ? '"' + (/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""') + '"' : s; };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['﻿' + rows.map(r2 => r2.map(cell).join(',')).join('\r\n')], { type: 'text/csv' }));
    a.download = `crm-${t}-${r.from}-to-${r.to}.csv`; a.click();
  };

  // ══════════════ SETTINGS (admin) ══════════════
  async function renderSettings() {
    $('crmView').innerHTML = loading();
    const r = await api('/api/crm/settings');
    if (!$('crmView') || S.view !== 'settings') return;
    if (r.error) { $('crmView').innerHTML = `<div class="crm-empty">${H(r.error)}</div>`; return; }
    S.settings = r;
    const im = r.indiamart, me = r.meta;
    const campSel = (id, cur) => `<select id="${id}">${opt('', 'First active campaign', cur || '')}${camps().map(c => opt(c.id, c.name, cur || '')).join('')}</select>`;
    const lastLine = l => l ? `Last fetched ${H(when(l, true))}` : 'Not fetched yet';
    const lastRes = x => !x ? '' : x.ok
      ? `<div class="crm-test ok">Last fetch ${H(when(x.at, true))}: ${x.fetched} enquir${x.fetched === 1 ? 'y' : 'ies'}, ${x.added} new${x.repeats ? `, ${x.repeats} repeat` : ''}</div>`
      : `<div class="crm-test err">Last fetch failed (${H(when(x.at, true))}): ${H(x.message || '')}</div>`;
    $('crmView').innerHTML = `
      <div class="crm-set">
        <div class="th-card crm-card">
          <div class="crm-card-h"><b>IndiaMART</b><span class="${im.keySet ? 'crm-ok' : 'crm-muted'}">${im.keySet ? 'Connected · ' + lastLine(im.lastFetch) : im.keyLost ? 'Saved key can’t be read — enter it again' : 'Not connected'}</span></div>
          <p class="crm-help">IndiaMART seller panel → <b>Lead Manager</b> → menu → <b>Import / Export leads</b> → <b>CRM key (Pull API)</b>. IndiaMART allows one fetch every 5 minutes and up to 7 days back.</p>
          <label class="crm-f"><span>CRM key</span><input type="password" id="crmImKey" autocomplete="off" placeholder="${im.keySet ? 'Saved (' + H(im.keyHint) + ') — type a new one to replace' : 'Paste the IndiaMART CRM key'}"></label>
          <div class="crm-row">
            <label class="crm-f"><span>New leads go to</span>${campSel('crmImCamp', im.campaignId)}</label>
            <label class="crm-check"><input type="checkbox" id="crmImOn"${im.enabled ? ' checked' : ''}> Fetch automatically</label>
          </div>
          <div class="crm-btns"><button class="btn btn-outline" onclick="crmTest('indiamart',this)">Test key</button><button class="btn btn-primary" onclick="crmSaveSrc('indiamart',this)">Save</button>
            ${im.keySet ? `<select id="crmImDays" class="crm-days" title="Fetch older enquiries again">${[1, 2, 3, 7].map(d => opt(d, `Last ${d} day${d === 1 ? '' : 's'}`, 7)).join('')}</select><button class="btn btn-outline" onclick="crmBackfill(this)">Fetch again</button>` : ''}
            ${im.keySet ? '<button class="btn crm-link" onclick="crmClearKey(\'indiamart\')">Remove key</button>' : ''}</div>
          <div class="crm-test" id="crmImTest"></div>${lastRes(r.lastIndiamart)}
        </div>

        <div class="th-card crm-card">
          <div class="crm-card-h"><b>Meta (Facebook / Instagram lead ads)</b><span class="${me.tokenSet && me.pageId ? 'crm-ok' : 'crm-muted'}">${me.tokenSet && me.pageId ? 'Connected · ' + lastLine(me.lastFetch) : me.tokenLost ? 'Saved token can’t be read — enter it again' : 'Not connected'}</span></div>
          <p class="crm-help">Needs the <b>Page ID</b> and a <b>Page access token</b> with <i>leads_retrieval, pages_show_list, pages_read_engagement, pages_manage_ads</i>. Use a long-lived or System User token — a short one stops working in about an hour. The first fetch brings the last 30 days.</p>
          <div class="crm-row">
            <label class="crm-f"><span>Page ID</span><input type="text" id="crmMePage" inputmode="numeric" value="${H(me.pageId)}" placeholder="e.g. 104598…"></label>
            <label class="crm-f"><span>Page access token</span><input type="password" id="crmMeTok" autocomplete="off" placeholder="${me.tokenSet ? 'Saved (' + H(me.tokenHint) + ') — paste a new one to replace' : 'Paste the token'}"></label>
          </div>
          <div class="crm-row">
            <label class="crm-f"><span>New leads go to</span>${campSel('crmMeCamp', me.campaignId)}</label>
            <label class="crm-check"><input type="checkbox" id="crmMeOn"${me.enabled ? ' checked' : ''}> Fetch automatically</label>
          </div>
          <div id="crmMeForms" class="crm-forms">${me.formIds.length ? `<div class="crm-help">Fetching only ${me.formIds.length} chosen form${me.formIds.length === 1 ? '' : 's'}. Press “Test & list forms” to change.</div>` : ''}</div>
          <div class="crm-btns"><button class="btn btn-outline" onclick="crmTest('meta',this)">Test &amp; list forms</button><button class="btn btn-primary" onclick="crmSaveSrc('meta',this)">Save</button>
            ${me.tokenSet ? '<button class="btn crm-link" onclick="crmClearKey(\'meta\')">Remove token</button>' : ''}</div>
          <div class="crm-test" id="crmMeTest"></div>${lastRes(r.lastMeta)}
        </div>

        <div class="th-card crm-card">
          <div class="crm-card-h"><b>Fetching &amp; assigning</b></div>
          <div class="crm-row">
            <label class="crm-f"><span>Fetch new leads every</span><select id="crmAuto">${[[0, 'Off (only “Fetch leads” button)'], [5, '5 minutes'], [10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour']].map(([v, l]) => opt(v, l, r.autoSyncMin)).join('')}</select></label>
            <label class="crm-f"><span>New leads are</span><select id="crmAsMode" onchange="document.getElementById('crmAsUsers').hidden=this.value!=='round_robin'">${opt('none', 'Left unassigned', r.assign.mode)}${opt('round_robin', 'Shared one by one (round robin)', r.assign.mode)}</select></label>
          </div>
          <div id="crmAsUsers" class="crm-users"${r.assign.mode === 'round_robin' ? '' : ' hidden'}>
            ${r.users.length ? r.users.map(u => `<label class="crm-check"><input type="checkbox" value="${u.id}"${r.assign.userIds.includes(u.id) ? ' checked' : ''}> ${H(u.name)}</label>`).join('') : '<div class="crm-help">Give people CRM access first (Users → Access → CRM).</div>'}
          </div>
          <div class="crm-btns"><button class="btn btn-primary" onclick="crmSaveAssign(this)">Save</button></div>
        </div>

        <div class="th-card crm-card">
          <div class="crm-card-h"><b>Campaigns &amp; stages</b><button class="btn btn-outline btn-sm" onclick="crmNewCampaign()">${ICON.plus}<span>New campaign</span></button></div>
          <p class="crm-help">Like NeoDove pipelines (e.g. Sales, Service Call). A lead starts in the first open stage. <b>Won</b> / <b>Lost</b> stages close the lead and clear its follow-up.</p>
          <div id="crmCamps">${camps().map(campEditor).join('')}</div>
        </div>

        <div class="th-card crm-card">
          <div class="crm-card-h"><b>Fetch log</b><span>Last 30</span></div>
          ${r.log.length ? `<div class="crm-table-wrap"><table class="crm-table crm-table-sm no-mcards"><thead><tr><th>When</th><th>Source</th><th>Result</th><th class="n crm-hm">Fetched</th><th class="n">New</th><th class="n crm-hm">Repeat</th><th class="crm-hm">Note</th></tr></thead><tbody>
          ${r.log.map(x => `<tr><td class="crm-nowrap">${H(when(x.at))}</td><td>${H(x.source === 'INDIAMART' ? 'IndiaMART' : 'Meta')}</td><td>${x.ok ? '<span class="th-pill green">OK</span>' : `<span class="th-pill red" title="${H(x.message || '')}">Failed</span>`}</td><td class="n crm-hm">${x.fetched}</td><td class="n">${x.added}</td><td class="n crm-hm">${x.repeats}</td><td class="crm-sub crm-hm">${H(x.message || '')}</td></tr>`).join('')}</tbody></table></div>` : '<div class="crm-empty">No fetches yet</div>'}
        </div>
      </div>`;
  }
  function campEditor(c) {
    const row = s => `<div class="crm-st-row" data-id="${s.id || ''}">
      <input type="color" value="${H(s.color || '#2554E8')}" title="Colour"><input type="text" value="${H(s.name)}" maxlength="80" placeholder="Stage name">
      <select>${opt('open', 'Open', s.kind)}${opt('won', 'Won (customer)', s.kind)}${opt('lost', 'Lost', s.kind)}</select>
      <button class="crm-x" title="Move up" onclick="crmStMove(this,-1)">↑</button><button class="crm-x" title="Remove" onclick="this.parentElement.remove()">${ICON.close}</button></div>`;
    return `<div class="crm-camp" data-id="${c.id}">
      <div class="crm-row"><label class="crm-f"><span>Campaign name</span><input type="text" class="crm-camp-name" value="${H(c.name)}" maxlength="120"></label>
        <label class="crm-check"><input type="checkbox" class="crm-camp-on"${c.is_active ? ' checked' : ''}> Active</label></div>
      <div class="crm-st-list">${c.stages.map(row).join('')}</div>
      <div class="crm-btns"><button class="btn btn-outline btn-sm" onclick="crmStAdd(this)">${ICON.plus}<span>Add stage</span></button><span class="crm-spacer"></span>
        <button class="btn crm-link btn-sm" onclick="crmDelCampaign(${c.id})">Delete campaign</button><button class="btn btn-primary btn-sm" onclick="crmSaveCampaign(${c.id},this)">Save campaign</button></div>
    </div>`;
  }
  window.crmStAdd = function (b) {
    const list = b.closest('.crm-camp').querySelector('.crm-st-list');
    list.insertAdjacentHTML('beforeend', `<div class="crm-st-row" data-id=""><input type="color" value="#64748B"><input type="text" maxlength="80" placeholder="Stage name">
      <select>${opt('open', 'Open', 'open')}${opt('won', 'Won (customer)', '')}${opt('lost', 'Lost', '')}</select><button class="crm-x" title="Move up" onclick="crmStMove(this,-1)">↑</button><button class="crm-x" title="Remove" onclick="this.parentElement.remove()">${ICON.close}</button></div>`);
    list.lastElementChild.querySelector('input[type=text]').focus();
  };
  window.crmStMove = function (b) { const r = b.parentElement, p = r.previousElementSibling; if (p) r.parentElement.insertBefore(r, p); };
  window.crmSaveCampaign = async function (id, btn) {
    const box = btn.closest('.crm-camp');
    const stages = [...box.querySelectorAll('.crm-st-row')].map(r => ({ id: Number(r.dataset.id) || null, color: r.querySelector('input[type=color]').value, name: r.querySelector('input[type=text]').value.trim(), kind: r.querySelector('select').value }));
    if (stages.some(s => !s.name)) { toast('Every stage needs a name (or remove the empty one)', 'error'); return; }
    busy(btn, true);
    const r = await api('/api/crm/campaigns/' + id, 'PUT', { name: box.querySelector('.crm-camp-name').value.trim(), is_active: box.querySelector('.crm-camp-on').checked, stages });
    busy(btn, false);
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Campaign saved');
    await reloadMeta(); renderSettings();
  };
  window.crmNewCampaign = async function () {
    const name = ((await uiPrompt('New campaign name', '', { placeholder: 'e.g. Service Call' })) || '').trim();
    if (!name) return;
    const r = await api('/api/crm/campaigns', 'POST', { name });
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Campaign added with default stages — rename them as you like');
    await reloadMeta(); renderSettings();
  };
  window.crmDelCampaign = async function (id) {
    if (!(await uiConfirm('Delete this campaign and its stages? Only possible when it has no leads.', { danger: true, okLabel: 'Delete' }))) return;
    const r = await api('/api/crm/campaigns/' + id, 'DELETE');
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Campaign deleted');
    await reloadMeta(); renderSettings();
  };
  window.crmTest = async function (src, btn) {
    const out = $(src === 'indiamart' ? 'crmImTest' : 'crmMeTest');
    const body = src === 'indiamart' ? { source: src, key: $('crmImKey').value.trim() } : { source: src, token: $('crmMeTok').value.trim(), pageId: $('crmMePage').value.trim() };
    busy(btn, true); out.className = 'crm-test'; out.textContent = 'Checking…';
    const r = await api('/api/crm/settings/test', 'POST', body);
    busy(btn, false);
    if (r.error) { out.className = 'crm-test err'; out.textContent = r.error; return; }
    out.className = 'crm-test ok'; out.textContent = r.message;
    if (src === 'meta' && r.forms) {
      const chosen = new Set((S.settings.meta.formIds || []).map(String));
      $('crmMeForms').innerHTML = r.forms.length ? `<div class="crm-help">Tick the forms to fetch — none ticked = all active forms.</div>${r.forms.map(f => `<label class="crm-check"><input type="checkbox" value="${H(f.id)}"${chosen.has(String(f.id)) ? ' checked' : ''}> ${H(f.name)} <span class="crm-muted">${H(f.status || '')}${f.leads != null ? ' · ' + f.leads + ' leads' : ''}</span></label>`).join('')}` : '';
      S.metaFormsShown = true;
    }
  };
  window.crmBackfill = async function (btn) {
    const days = Number($('crmImDays').value);
    busy(btn, true);
    const r = await api('/api/crm/sync', 'POST', { source: 'indiamart', days });
    busy(btn, false);
    const v = r.result && r.result.indiamart;
    if (r.error || (v && v.error)) { toast(r.error || v.error, 'error'); renderSettings(); return; }
    toast(v ? `IndiaMART: ${v.fetched} enquir${v.fetched === 1 ? 'y' : 'ies'} — ${v.added} new${v.repeats ? `, ${v.repeats} repeat` : ''}` : 'Done');
    renderSettings();
  };
  window.crmSaveSrc = async function (src, btn) {
    const body = {};
    if (src === 'indiamart') body.indiamart = { key: $('crmImKey').value.trim(), enabled: $('crmImOn').checked, campaignId: Number($('crmImCamp').value) || null };
    else {
      body.meta = { pageId: $('crmMePage').value.trim(), token: $('crmMeTok').value.trim(), enabled: $('crmMeOn').checked, campaignId: Number($('crmMeCamp').value) || null };
      if (S.metaFormsShown) body.meta.formIds = [...document.querySelectorAll('#crmMeForms input:checked')].map(i => i.value);
    }
    busy(btn, true);
    const r = await api('/api/crm/settings', 'PUT', body);
    busy(btn, false);
    if (r.error) { toast(r.error, 'error'); return; }
    const on = src === 'indiamart' ? r.indiamart.enabled : r.meta.enabled;
    const want = src === 'indiamart' ? body.indiamart.enabled : body.meta.enabled;
    toast(want && !on ? 'Saved — auto fetch stays off until the key / token is set' : 'Saved');
    S.metaFormsShown = false;
    await reloadMeta(); renderSettings();
  };
  window.crmClearKey = async function (src) {
    if (!(await uiConfirm(`Remove the saved ${src === 'indiamart' ? 'IndiaMART key' : 'Meta token'}? Fetching stops until a new one is added.`, { danger: true, okLabel: 'Remove' }))) return;
    const r = await api('/api/crm/settings', 'PUT', src === 'indiamart' ? { indiamart: { clearKey: true } } : { meta: { clearToken: true } });
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Removed');
    await reloadMeta(); renderSettings();
  };
  window.crmSaveAssign = async function (btn) {
    const body = { autoSyncMin: Number($('crmAuto').value), assign: { mode: $('crmAsMode').value, userIds: [...document.querySelectorAll('#crmAsUsers input:checked')].map(i => Number(i.value)) } };
    busy(btn, true);
    const r = await api('/api/crm/settings', 'PUT', body);
    busy(btn, false);
    if (r.error) { toast(r.error, 'error'); return; }
    toast('Saved');
  };

  document.addEventListener('keydown', e => { if (e.key === 'Escape' && $('crmLeadModal') && $('crmLeadModal').classList.contains('open')) crmCloseLead(); });
})();
