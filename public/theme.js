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
      h.innerHTML = `<h1>${esc(info.title)}</h1><p>${esc(info.sub)}</p>`;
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

  function sidebarSections() {
    document.querySelectorAll('#sidebar .nav-section').forEach(sec => {
      let n = sec.nextElementSibling, any = false;
      while (n && !n.classList.contains('nav-section')) { if (n.classList.contains('nav-item') && isShown(n)) any = true; n = n.nextElementSibling; }
      sec.style.display = any ? '' : 'none';
    });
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

  function start() {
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
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
