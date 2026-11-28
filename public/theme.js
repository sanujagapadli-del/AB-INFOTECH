/* AB INFOTECH — theme helpers (2026-11-28), paired with theme.css.
   Breadcrumb, page titles, the top-bar "+ New" button, avatar initials and
   empty sidebar sections. Reads app state only; never changes data. */
(function () {
  'use strict';
  if (window.__abTheme) return;
  window.__abTheme = true;

  const PAGES = {
    'dashboard': { sec: '', title: 'Dashboard', sub: 'Aaj ke pending kaam — delegation, checklist aur O2D, ek jagah.' },
    'alltasks': { sec: 'Work', title: 'All Tasks', sub: 'Delegation aur checklist — filter, revise aur done.' },
    'approvals': { sec: 'Work', title: 'Approvals', sub: 'Revision aur transfer requests jo aapke decision ka wait kar rahe hain.' },
    'o2d-fms': { sec: 'O2D System', title: 'O2D FMS', sub: 'Order se dispatch tak har order — steps, delivery aur bills.' },
    'users': { sec: 'Admin', title: 'Users & Access', sub: 'Team ke logins, roles aur page access.' },
    'profile': { sec: 'Account', title: 'Profile', sub: 'Aapki details, photo aur password.' }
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
      },
      afterDraw(chart) {
        if (!chart.canvas || chart.canvas.id !== 'dashChart') return;
        const ds = chart.data.datasets[0]; if (!ds) return;
        const total = ds.data.reduce((a, b) => a + (Number(b) || 0), 0);
        const { ctx, chartArea: { left, right, top, bottom } } = chart;
        const x = (left + right) / 2, y = (top + bottom) / 2;
        ctx.save();
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = '#0F172A'; ctx.font = "700 24px Inter, sans-serif"; ctx.fillText(String(total), x, y - 6);
        ctx.fillStyle = '#64748B'; ctx.font = "600 10px Inter, sans-serif"; ctx.fillText('TOTAL', x, y + 14);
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
      let n = sec.nextElementSibling;
      while (n && !n.classList.contains('nav-section')) { const nx = n.nextElementSibling; g.appendChild(n); n = nx; }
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
  try { if (localStorage.getItem('thSbOff') === '1') document.body.classList.add('th-sb-off'); } catch (e) {}

  const O2D_TAB_ID = { fms: 'o2dViewFms', pc: 'o2dViewPC', delivery: 'o2dViewDelivery', pending: 'o2dViewPending', reports: 'o2dViewReports', bills: 'o2dViewBillsReceivable' };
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
    const sig = orders.length + ':' + open.length + ':' + open.reduce((a, o) => a + (o.currentStep || 0), 0);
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
      // after the row that holds the view tabs (never inside that flex row)
      let host = group;
      while (host.parentElement && host.parentElement !== page) host = host.parentElement;
      host.after(strip);
    }
    const hold = open.filter(o => o.onHold).length;
    const late = open.filter(o => !o.onHold && overdue(o)).length;
    const done = orders.filter(o => o.closed && !o.cancelled).length;
    const value = open.reduce((a, o) => a + (Number(String(o.amount || 0).replace(/[^\d.-]/g, '')) || 0), 0);
    const cell = (label, val, sub, alert) => `<div class="th-kpi${alert ? ' alert' : ''}"><span class="k-label">${esc(label)}</span><span class="k-value">${esc(val)}</span>${sub ? `<span class="k-sub">${esc(sub)}</span>` : ''}</div>`;
    strip.innerHTML = cell('Total orders', orders.length, 'In this list')
      + cell('Pending', open.length, 'Not dispatched yet')
      + cell('Overdue', late, 'Current step past its time', late > 0)
      + cell('On hold', hold, 'Stock / outstanding')
      + cell('Completed', done, 'All steps done')
      + cell('Pending value', inr(value), 'Order value of pending');
  }

  function start() {
    sbGroups();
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
      sidebarSections(); syncO2dSub(); syncBell();
      if (currentPage() === 'o2d-fms' || !o2dSig) paintO2dKpis();
    }, 800);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
