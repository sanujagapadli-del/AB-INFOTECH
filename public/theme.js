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

  function start() {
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
