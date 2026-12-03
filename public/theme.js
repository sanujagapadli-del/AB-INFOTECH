/* Genosub — theme helpers (2026-11-28), paired with theme.css.
   Breadcrumb, page titles, the top-bar "+ New" button, avatar initials and
   empty sidebar sections. Reads app state only; never changes data. */
(function () {
  'use strict';
  if (window.__abTheme) return;
  window.__abTheme = true;

  const PAGES = {
    'dashboard': { sec: '', title: 'Dashboard', sub: 'Today’s pending work — delegations, checklists and O2D in one place.' },
    'alltasks': { sec: 'Work', title: 'All Tasks', sub: 'Delegations and checklists — filter, revise and mark done.' },
    'approvals': { sec: 'Work', title: 'Approvals', sub: 'Revision and transfer requests waiting for your decision.' },
    'o2d-fms': { sec: 'O2D System', title: 'O2D FMS', sub: 'Every order from booking to dispatch — steps, delivery and bills.' },
    'crm': { sec: 'CRM', title: 'Leads CRM', sub: 'IndiaMART and Meta leads — calls, follow-ups and the pipeline.' },
    'users': { sec: 'Admin', title: 'Users & Access', sub: 'Team logins, roles and page access.' },
    'profile': { sec: 'Account', title: 'Profile', sub: 'Your details, photo and password.' }
  };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const me = () => (typeof ME !== 'undefined' && ME && ME.id ? ME : null);
  const isShown = el => !!el && el.style.display !== 'none';
  const currentPage = () => {
    const p = document.querySelector('.page.active');
    return p ? p.id.replace(/^page-/, '') : 'dashboard';
  };

  function addHeads() {
    Object.entries(PAGES).forEach(([key, info]) => {
      const page = document.getElementById('page-' + key);
      if (!page || page.querySelector(':scope > .th-head')) return;
      const h = document.createElement('div');
      h.className = 'th-head';
      // last word in the blue → teal gradient ("Leads & CRM" style)
      const words = info.title.split(' '), last = words.pop();
      h.innerHTML = `<h1>${words.length ? esc(words.join(' ')) + ' <span class="th-grad">' + esc(last) + '</span>' : esc(last)}</h1><p>${esc(info.sub)}</p>`;
      page.insertBefore(h, page.firstElementChild);
    });
  }

  function newAction(page) {
    const canDel = typeof canDelegate === 'function' && canDelegate();
    if (page === 'o2d-fms' && isShown(document.getElementById('nav-o2d-new-order'))) return { label: '+ New Order', run: () => openNewO2dOrderModal() };
    if (page === 'crm' && typeof window.crmAddLead === 'function') return { label: '+ Add Lead', run: () => window.crmAddLead() };
    if (canDel) return { label: '+ Delegate', run: () => openDelegate() };
    return { label: '+ Checklist', run: () => openChecklist() };
  }
  window.thNewAction = function () {
    const a = newAction(currentPage());
    try { a.run(); } catch (e) { /* the app's own toast covers errors */ }
  };

  function paint() {
    const page = currentPage();
    const info = PAGES[page] || { sec: '', title: page };
    const crumb = document.getElementById('thCrumb');
    if (crumb) {
      const home = `<a onclick="navigate('dashboard',document.getElementById('nav-dashboard'))">Home</a>`;
      crumb.innerHTML = page === 'dashboard' ? '<b>Home</b>'
        : home + (info.sec ? `<span class="sep">›</span><span>${esc(info.sec)}</span>` : '') + `<span class="sep">›</span><b>${esc(info.title)}</b>`;
    }
    const btn = document.getElementById('thNewBtn');
    if (btn && me()) {
      btn.textContent = newAction(page).label;
      btn.style.display = '';
    }
  }



  function avatar() {
    const el = document.getElementById('thAvatar');
    const u = me();
    if (!el || !u || !u.name) return;
    el.textContent = String(u.name).split(/\s+/).filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();
    el.title = u.name + ' — Profile';
  }

  // Dashboard pie → doughnut with the total in the middle.
  function chartCenter() {
    if (!window.Chart || !Chart.register || (Chart.registry && Chart.registry.plugins.get('thCenter'))) return !!window.Chart;
    Chart.register({
      id: 'thCenter',
      beforeInit(chart) {
        if (!chart.canvas || chart.canvas.id !== 'dashChart') return;
        chart.config.type = 'doughnut';
        chart.config.options.cutout = '66%';
        // MOTION: ring draws in clockwise (800 ms), the centre total counts up with it
        if (MOTION_OK) chart.config.options.animation = Object.assign({}, chart.config.options.animation, { animateRotate: true, animateScale: false, duration: 800, easing: 'easeOutCubic' });
        chart.$thBorn = Date.now();
        if (MOTION_OK) setTimeout(() => { try { chart.draw(); } catch (e) {} }, 860);
      },
      afterDraw(chart) {
        if (!chart.canvas || chart.canvas.id !== 'dashChart') return;
        const ds = chart.data.datasets[0]; if (!ds) return;
        const total = ds.data.reduce((a, b) => a + (Number(b) || 0), 0);
        const { ctx, chartArea: { left, right, top, bottom } } = chart;
        const x = (left + right) / 2, y = (top + bottom) / 2;
        ctx.save();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        const k = MOTION_OK ? Math.min(1, (Date.now() - (chart.$thBorn || 0)) / 800) : 1;
        const shown = Math.round(total * (1 - Math.pow(1 - k, 3)));
        ctx.fillStyle = '#0F2A5C'; ctx.font = "700 18px Inter, sans-serif"; ctx.fillText(String(shown), x, y - 5);
        ctx.fillStyle = '#6B7794'; ctx.font = "600 10px Inter, sans-serif"; ctx.fillText('TOTAL', x, y + 12);
        ctx.restore();
      }
    });
    return true;
  }

  // ── Emoji clean-up: the UI uses one line-icon set, not emoji ──
  // Runs a moment after ui-kit (which turns a button's leading emoji into an
  // icon). Text + emoji → text only; an emoji-only button → line icon (or kept
  // when there is no matching icon); a decorative emoji-only box → hidden.
  // O2D status marks (⏳ ✓) in table cells and user-typed task text stay.
  const EMO = /(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic})(?:️|‍\p{Extended_Pictographic}️?)*\s*/gu;
  const KEEP_IN_TD = new Set(['⏳', '⌛', '✔', '✅', '❌']);
  const ICON_OF = {
    '💬': 'message-square', '🔗': 'external-link', '📷': 'camera', '📸': 'camera', '✏': 'pencil', '🗑': 'trash-2',
    '👁': 'eye', '📎': 'paperclip', '📍': 'map-pin', '📞': 'phone', '📱': 'phone', '🔍': 'search', '🔎': 'search',
    '📋': 'copy', '🔄': 'refresh-cw', '⬇': 'download', '📥': 'download', '📤': 'upload', '➕': 'plus', '✉': 'send',
    '🔔': 'bell', '⚙': 'settings', '🧭': 'arrow-up-right', '⏳': 'clock', '⌛': 'clock', '💰': 'wallet', '💵': 'wallet', '🛒': 'shopping-cart', '🔧': 'wrench', '🛠': 'wrench', '📊': 'chart-column', '📈': 'chart-column', '🏠': 'house', '✓': 'check', '🔁': 'refresh-cw', '🗂': 'file-text', '📝': 'file-text', '🖨': 'file-text', '🎥': 'camera', '🎬': 'camera', 'ℹ': 'info', '⚠': 'triangle-alert', '❌': 'x', '✖': 'x', '✅': 'check', '✔': 'check',
    '📄': 'file-text', '🧾': 'receipt', '🚚': 'truck', '📦': 'package', '🏪': 'store', '👤': 'user', '👥': 'users',
    '📅': 'calendar', '🗓': 'calendar', '⏰': 'clock', '🕐': 'clock', '🔀': 'arrow-up-right', '↗': 'arrow-up-right'
  };
  const CLICKABLE = 'button, a, .btn, .action-btn, [onclick], [role="button"]';
  const SKIP = 'script, style, textarea, input, select, option, svg, .dt-clamp, .kit-pop, [contenteditable]';
  const lucide = name => { try { return LUCIDE[name] || ''; } catch (e) { return ''; } };
  function cleanText(t) {
    const txt = t.nodeValue;
    if (!txt || !/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(txt)) return;
    const el = t.parentElement;
    if (!el || el.closest(SKIP)) return;
    const inTd = !!el.closest('td');
    EMO.lastIndex = 0;
    const out = txt.replace(EMO, m => (inTd && KEEP_IN_TD.has(m.trim().replace(/️/g, ''))) ? m : '');
    if (out === txt) return;
    if (out.trim()) {
      // a button / tab label that starts with an emoji keeps a line icon in its place
      const lead = /^\s*(\p{Extended_Pictographic}|[⬇⬆↻])/u.exec(txt);
      const ctl = lead && el.closest('button, .btn, .tab, .action-btn');
      const body = ctl && !ctl.querySelector('svg') && lucide(ICON_OF[lead[1]]);
      if (body) {
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
        svg.setAttribute('class', 'th-ico th-ico-lead'); svg.setAttribute('aria-hidden', 'true');
        svg.innerHTML = body;
        t.parentNode.insertBefore(svg, t);
        if (lead[1] === '🔄' && !ctl.title) ctl.title = 'Refresh'; // api() skips its cache on a Refresh click
      }
      t.nodeValue = out;
      return;
    }
    // emoji-only text
    const ctl = el.closest(CLICKABLE);
    if (ctl && !ctl.textContent.replace(EMO, '').trim()) {
      const key = txt.trim().replace(/️/g, '').slice(0, 2);
      const body = lucide(ICON_OF[key] || ICON_OF[[...txt.trim()][0]]);
      if (!body) return; // no matching icon: keep the emoji so the button still says something
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
      svg.setAttribute('stroke-width', '2'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
      svg.setAttribute('class', 'th-ico'); svg.setAttribute('aria-hidden', 'true');
      svg.innerHTML = body;
      t.parentNode.replaceChild(svg, t);
      return;
    }
    t.nodeValue = '';
    if (!el.textContent.trim() && !el.querySelector('img,svg,input,select,button,canvas')) el.classList.add('th-emo-gone');
  }
  function cleanIn(root) {
    if (!root) return;
    if (root.nodeType === 3) { cleanText(root); return; }
    if (root.nodeType !== 1 || root.closest && root.closest(SKIP)) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const list = [];
    for (let n = w.nextNode(); n; n = w.nextNode()) list.push(n);
    list.forEach(cleanText);
  }
  let pending = new Set(), timer = null;
  function queue(n) { pending.add(n); if (!timer) timer = setTimeout(flush, 60); }
  function flush() { timer = null; const l = [...pending]; pending = new Set(); l.forEach(n => { if (n.isConnected) cleanIn(n); }); }
  function watchEmoji() {
    cleanIn(document.body);
    new MutationObserver(ms => ms.forEach(m => {
      if (m.type === 'characterData') queue(m.target);
      else m.addedNodes.forEach(queue);
    })).observe(document.body, { childList: true, subtree: true, characterData: true });
  }

  // ── Sidebar: collapsible sections, toggle, counts, O2D sub-items ──
  const CHEV = '<svg class="th-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  function sbGroups() {
    let st = {};
    try { st = JSON.parse(localStorage.getItem('thNavClosed') || '{}'); } catch (e) {}
    document.querySelectorAll('#sidebar .nav-section').forEach(sec => {
      if (sec.dataset.thDone) return;
      sec.dataset.thDone = '1';
      const g = document.createElement('div');
      g.className = 'th-group';
      const inner = document.createElement('div');
      inner.className = 'th-group-in';
      g.appendChild(inner);
      let n = sec.nextElementSibling;
      while (n && !n.classList.contains('nav-section')) { const nx = n.nextElementSibling; inner.appendChild(n); n = nx; }
      sec.after(g);
      sec.insertAdjacentHTML('beforeend', CHEV);
      const key = sec.dataset.sec;
      const set = closed => { sec.classList.toggle('th-closed', closed); g.classList.toggle('th-closed', closed); };
      set(!!st[key]);
      sec.addEventListener('click', () => {
        const closed = !sec.classList.contains('th-closed');
        set(closed); st[key] = closed;
        try { localStorage.setItem('thNavClosed', JSON.stringify(st)); } catch (e) {}
      });
    });
  }
  function sidebarSections() {
    document.querySelectorAll('#sidebar .nav-section').forEach(sec => {
      const g = sec.nextElementSibling && sec.nextElementSibling.classList.contains('th-group') ? sec.nextElementSibling : null;
      const any = g && [...g.querySelectorAll('.nav-item')].some(isShown);
      sec.style.display = any ? '' : 'none';
      if (g) g.style.display = any ? '' : 'none';
    });
  }
  window.thToggleSidebar = function () {
    const off = !document.body.classList.contains('th-sb-off');
    document.body.classList.toggle('th-sb-off', off);
    try { localStorage.setItem('thSbOff', off ? '1' : '0'); } catch (e) {}
  };
  // The top bar (and its sidebar toggle) is gone on desktop — never start with the sidebar hidden.
  try { localStorage.removeItem('thSbOff'); } catch (e) {}

  const O2D_TAB_ID = { fms: 'o2dViewFms', pc: 'o2dViewPC', delivery: 'o2dViewDelivery', pending: 'o2dViewPending', reports: 'o2dViewReports' };
  window.thO2dView = function (view) {
    const tab = () => document.getElementById(O2D_TAB_ID[view]);
    if (currentPage() !== 'o2d-fms') {
      navigate('o2d-fms', document.getElementById('nav-o2d-fms'));
      setTimeout(() => { const t = tab(); if (t) t.click(); }, 60);
    } else { const t = tab(); if (t) t.click(); }
  };
  function syncO2dSub() {
    const sub = document.getElementById('thO2dSub');
    if (!sub) return;
    sub.hidden = !(currentPage() === 'o2d-fms' && isShown(document.getElementById('nav-o2d-fms')));
    const active = document.querySelector('#page-o2d-fms .tab.active[id^="o2dView"]');
    const view = active ? Object.keys(O2D_TAB_ID).find(k => O2D_TAB_ID[k] === active.id) : 'fms';
    sub.querySelectorAll('.th-subitem').forEach(s => s.classList.toggle('on', s.dataset.view === view));
  }
  function syncBell() {
    const b = document.getElementById('approvalBadge'), dot = document.getElementById('thBellDot');
    if (dot) dot.hidden = !(b && b.style.display !== 'none' && Number(b.textContent) > 0);
  }

  // ── O2D: KPI strip + open-order count (read from the list already loaded) ──
  const inr = n => '₹' + Math.round(n).toLocaleString('en-IN');
  function o2dOrders() { try { return Array.isArray(o2dData) ? o2dData : []; } catch (e) { return []; } }
  function overdue(o) {
    try { const s = o.steps && o.steps[o.currentStep]; return !!(s && typeof o2dIsOverdue === 'function' && o2dIsOverdue(s.planned)); } catch (e) { return false; }
  }
  let o2dSig = '';
  function paintO2dKpis() {
    const orders = o2dOrders();
    const open = orders.filter(o => !o.closed && !o.cancelled);
    const sig = orders.length + ':' + open.length + ':' + open.filter(o => o.onHold).length + ':' + open.reduce((a, o) => a + (o.currentStep || 0), 0);
    const nav = document.getElementById('nav-o2d-fms');
    if (nav) {
      let c = nav.querySelector('.th-count');
      if (!c) { c = document.createElement('span'); c.className = 'th-count'; nav.appendChild(c); }
      c.textContent = orders.length ? String(open.length) : '';
    }
    const page = document.getElementById('page-o2d-fms');
    if (!page || sig === o2dSig) return;
    o2dSig = sig;
    let strip = document.getElementById('thO2dKpis');
    if (!strip) {
      const tabs = document.getElementById('o2dViewFms');
      const group = tabs && tabs.closest('.tab-group');
      if (!group) return;
      strip = document.createElement('div');
      strip.id = 'thO2dKpis'; strip.className = 'th-kpis';
      // under the action bar (title → tabs → actions → KPI), never inside a flex row
      let host = document.getElementById('o2dPageHeader') || group;
      while (host.parentElement && host.parentElement !== page) host = host.parentElement;
      host.after(strip);
    }
    // "Pending" counts exactly like the app's own pending list: open, not cancelled, not on hold
    const fresh = open.filter(o => !o.onHold);
    let today = '';
    try { today = o2dReportsFmtDate(new Date()); } catch (e) { today = ''; }
    const newToday = today ? fresh.filter(o => String(o.timestamp || '').startsWith(today)).length : 0;
    const hold = open.filter(o => o.onHold).length;
    const late = fresh.filter(overdue).length;
    const done = orders.filter(o => o.closed && !o.cancelled).length;
    const value = open.reduce((a, o) => a + (Number(String(o.amount || 0).replace(/[^\d.-]/g, '')) || 0), 0);
    const cell = (label, val, sub, extra) => `<div class="th-kpi${extra || ''}"><span class="k-label">${esc(label)}</span><span class="k-value">${esc(val)}</span>${sub ? `<span class="k-sub">${esc(sub)}</span>` : ''}</div>`;
    const vals = [
      [orders.length, 'All orders in the list'],
      [fresh.length, newToday ? `${newToday} new today` : 'Open, not on hold'],
      [late, 'Current step past its time'],
      [hold, 'Stock or outstanding'],
      [done, 'All steps done'],
      [inr(value), 'Pending + on hold']
    ];
    if (!strip.children.length) {
      // built once; later updates only change the numbers, so a click never lands on a replaced node
      strip.innerHTML = cell('Total Orders', vals[0][0], vals[0][1])
        + cell('Pending', vals[1][0], vals[1][1], ' th-click" role="button" tabindex="0" title="Show pending orders" data-th-act="pending')
        + cell('Overdue', vals[2][0], vals[2][1])
        + cell('On Hold', vals[3][0], vals[3][1])
        + cell('Completed', vals[4][0], vals[4][1])
        + cell('Open Order Value', vals[5][0], vals[5][1]);
    }
    [...strip.children].forEach((el, i) => {
      const v = el.querySelector('.k-value'), sub = el.querySelector('.k-sub');
      if (v && v.textContent !== String(vals[i][0])) v.textContent = vals[i][0];
      if (sub && sub.textContent !== vals[i][1]) sub.textContent = vals[i][1];
    });
    strip.children[2].classList.toggle('alert', late > 0);
  }

  // ══════════════════════════════════════════════════════════
  // MOTION — all animation helpers of the theme (CSS: the MOTION block in
  // theme.css). Presentation only; never calls or changes app logic.
  // ══════════════════════════════════════════════════════════
  const MOTION_OK = !(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  const BUSY_RE = /\b(save|submit|sync|update|create|upload|send|approve|reject|confirm)\b/i;
  let inflight = 0;
  const writesInFlight = () => { try { return Number(_apiWritesInFlight) || 0; } catch (e) { return 0; } };

  function inkAll(noAnim) {
    document.querySelectorAll('.page.active .tab-group, .modal-overlay.open .tab-group').forEach(g => {
      const act = g.querySelector(':scope > .tab.active');
      if (!act || !g.offsetParent) return;
      let ink = g.querySelector(':scope > .th-ink');
      const fresh = !ink;
      if (fresh) { ink = document.createElement('span'); ink.className = 'th-ink'; g.appendChild(ink); g.classList.add('th-has-ink'); }
      const x = act.offsetLeft, w = act.offsetWidth;
      if (ink.__x === x && ink.__w === w) return;
      ink.__x = x; ink.__w = w;
      if (fresh || noAnim === true || !MOTION_OK) { ink.style.transition = 'none'; requestAnimationFrame(() => requestAnimationFrame(() => { ink.style.transition = ''; })); }
      ink.style.width = w + 'px';
      ink.style.transform = `translateX(${x}px)`;
    });
  }

  const rowKeys = new Map();
  function tableKey(tb) {
    const host = tb.closest('[id]');
    const tables = host ? [...host.querySelectorAll('tbody')] : [];
    return (host ? host.id : '') + ':' + tables.indexOf(tb);
  }
  function flashNewRows(tb) {
    if (!MOTION_OK || !tb.isConnected) return;
    const key = tableKey(tb);
    const rows = [...tb.rows];
    const ids = rows.map(r => (r.cells[0] ? r.cells[0].textContent : r.textContent).trim().slice(0, 80));
    const prev = rowKeys.get(key);
    rowKeys.set(key, new Set(ids));
    if (!prev || !prev.size) return;
    const fresh = rows.filter((r, i) => ids[i] && !prev.has(ids[i]));
    if (fresh.length && fresh.length <= 3) fresh.forEach(r => { r.classList.remove('th-flash'); void r.offsetWidth; r.classList.add('th-flash'); setTimeout(() => r.classList.remove('th-flash'), 1300); });
  }

  function motionStart() {
    // 1 · sidebar items slide in once, 30 ms apart
    if (MOTION_OK) {
      document.querySelectorAll('#sidebar .nav-section, #sidebar .nav-item').forEach((el, i) => el.style.setProperty('--si', i));
      document.body.classList.add('th-intro');
      setTimeout(() => document.body.classList.remove('th-intro'), 900);
    }
    // 1 · KPI cells / cards appear staggered (60 ms, first 8) each time a page opens
    const t = document.getElementById('topbarTitle');
    const stagger = () => {
      if (!MOTION_OK) return;
      const page = document.querySelector('.page.active');
      if (!page) return;
      const els = [...page.querySelectorAll('.th-kpi, #page-dashboard .ov-card, .task-table-card, .chart-card, .users-grid, .pf-card, .o2d-report-card, .th-card')].slice(0, 8);
      els.forEach((el, i) => { el.classList.remove('th-stg'); void el.offsetWidth; el.style.setProperty('--i', i); el.classList.add('th-stg'); });
      setTimeout(() => els.forEach(el => el.classList.remove('th-stg')), 1000);
    };
    if (t) new MutationObserver(() => { stagger(); setTimeout(inkAll, 30); }).observe(t, { childList: true, characterData: true, subtree: true });
    setTimeout(stagger, 50);

    // 2 · one sliding underline per tab row
    document.addEventListener('click', e => { if (e.target.closest && e.target.closest('.tab')) setTimeout(inkAll, 0); }, true);
    window.addEventListener('resize', () => inkAll(true));
    setInterval(inkAll, 800);

    // 4 · busy state on Save / Submit / Sync … buttons until their requests finish
    document.addEventListener('click', e => {
      const b = e.target.closest && e.target.closest('.btn');
      if (!b || b.classList.contains('tab') || !BUSY_RE.test(b.textContent || '')) return;
      setTimeout(() => {
        if (!b.isConnected || b.disabled || b.classList.contains('loading') || b.classList.contains('th-busy')) return;
        const t0 = Date.now();
        b.classList.add('th-busy'); b.disabled = true;
        const tick = setInterval(() => {
          const idle = inflight === 0 && writesInFlight() === 0;
          if (!b.isConnected || (idle && Date.now() - t0 > 250) || Date.now() - t0 > 15000) {
            clearInterval(tick); b.classList.remove('th-busy'); b.disabled = false;
          }
        }, 100);
      }, 0);
    });

    // 5 · sticky table header shadow once the table is scrolled
    document.addEventListener('scroll', e => {
      const el = e.target;
      if (el && el.nodeType === 1 && el.querySelector && el.querySelector('thead')) el.classList.toggle('th-scrolled', el.scrollTop > 0);
    }, true);

    // 5 · a row that is new in a re-drawn table flashes light blue (≤ 3 new rows only)
    new MutationObserver(ms => {
      const seen = new Set();
      ms.forEach(m => m.addedNodes.forEach(n => {
        if (n.nodeType !== 1) return;
        if (n.tagName === 'TBODY') seen.add(n);
        else if (n.tagName === 'TR' && n.parentElement && n.parentElement.tagName === 'TBODY') seen.add(n.parentElement);
        else if (n.querySelectorAll) n.querySelectorAll('tbody').forEach(tb => seen.add(tb));
      }));
      seen.forEach(flashNewRows);
    }).observe(document.body, { childList: true, subtree: true });

    // 9 · thin progress bar at the top while any request is running
    const bar = document.createElement('div');
    bar.className = 'th-progress';
    document.body.appendChild(bar);
    let barTimer = null;
    const showBar = () => { clearTimeout(barTimer); bar.style.opacity = '1'; bar.style.transform = 'scaleX(.35)'; barTimer = setTimeout(() => { if (inflight) bar.style.transform = 'scaleX(.75)'; }, 400); };
    const hideBar = () => { clearTimeout(barTimer); bar.style.transform = 'scaleX(1)'; barTimer = setTimeout(() => { bar.style.opacity = '0'; setTimeout(() => { if (!inflight) bar.style.transform = 'scaleX(0)'; }, 220); }, 180); };
    const of = window.fetch;
    if (of && !of.__th) {
      const wrapped = function () {
        inflight++; showBar();
        return of.apply(this, arguments).finally(() => { inflight = Math.max(0, inflight - 1); if (!inflight) hideBar(); });
      };
      wrapped.__th = true;
      window.fetch = wrapped;
    }
  }
  // ══ end MOTION ══

  // ── Action-bar menus (⚙ Settings): open / close, hide when empty ──
  window.thMenu = function (btn) {
    const m = btn.parentElement.querySelector('.th-menu');
    if (!m) return;
    const open = m.hidden;
    document.querySelectorAll('.th-menu').forEach(x => { x.hidden = true; });
    m.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
  };
  document.addEventListener('click', e => {
    if (e.target.closest && e.target.closest('.th-menu-wrap > .btn')) return;
    const inMenu = e.target.closest && e.target.closest('.th-menu');
    document.querySelectorAll('.th-menu').forEach(x => { if (!inMenu || x !== inMenu || e.target.closest('.btn')) x.hidden = true; });
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('.th-menu').forEach(x => { x.hidden = true; }); });
  function syncMenus() {
    document.querySelectorAll('.th-menu-wrap').forEach(w => {
      const any = [...w.querySelectorAll('.th-menu .btn')].some(b => b.style.display !== 'none');
      w.hidden = !any;
    });
  }
  // KPI cell actions (keyboard too)
  const kpiAct = el => { if (el && el.dataset.thAct === 'pending' && typeof o2dShowPending === 'function') o2dShowPending(); };
  document.addEventListener('click', e => { const k = e.target.closest && e.target.closest('.th-kpi[data-th-act]'); if (k) kpiAct(k); });
  document.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('.th-kpi[data-th-act]')) { e.preventDefault(); kpiAct(e.target); } });

  // KPI strip only on the working views; synced the moment the view tab changes
  // (an 800 ms poll let it pop in late after a switch).
  function syncO2dStrip() {
    const strip = document.getElementById('thO2dKpis');
    if (!strip) return;
    let v = 'fms';
    try { v = o2dView; } catch (e) {}
    const hide = !['fms', 'pc', 'delivery', 'pending'].includes(v);
    if (strip.hidden !== hide) strip.hidden = hide;
  }
  function watchO2dTabs() {
    const g = document.getElementById('o2dViewFms');
    const row = g && g.closest('.tab-group');
    if (!row) return;
    new MutationObserver(() => { syncO2dStrip(); syncO2dSub(); }).observe(row, { subtree: true, attributes: true, attributeFilter: ['class'] });
  }

  function start() {
    sbGroups();
    watchO2dTabs();
    motionStart();
    setTimeout(watchEmoji, 80);
    addHeads();
    paint();
    const t = document.getElementById('topbarTitle');
    if (t) new MutationObserver(paint).observe(t, { childList: true, characterData: true, subtree: true });
    let tries = 0;
    const wait = setInterval(() => {
      tries++;
      chartCenter();
      if (me()) { avatar(); sidebarSections(); paint(); }
      if ((me() && window.Chart) || tries > 60) clearInterval(wait);
    }, 250);
    // light, read-only refresh of the shell bits that follow app state
    setInterval(() => {
      if (!me()) return;
      sidebarSections(); syncO2dSub(); syncBell(); syncMenus();
      if (currentPage() === 'o2d-fms' || !o2dSig) paintO2dKpis();
      syncO2dStrip();
    }, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
