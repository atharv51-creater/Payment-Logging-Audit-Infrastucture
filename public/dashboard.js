/* ==========================================================================
   AuditPay - Dashboard Script (dashboard.js)
   ========================================================================== */

(function () {
  'use strict';

  // BUG FIX (post-audit): matches src/certificate-view.js's KNOWN_DECIMALS
  // -- see the BUG FIX comment on fmtAmount below.
  const KNOWN_DECIMALS = { USDC: 6 };

  let volumeChart = null;

  function initTheme() {
    const savedTheme = localStorage.getItem('auditpay_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
    updateThemeBtnLabel(savedTheme);
  }

  function updateThemeBtnLabel(theme) {
    const btn = document.getElementById('themeToggleBtn');
    if (btn) {
      const icon = theme === 'dark' ? '☀️' : '🌙';
      const label = theme === 'dark' ? 'Light Mode' : 'Dark Mode';
      btn.innerHTML = `<span>${icon} ${label}</span>`;
    }
  }

  function toggleTheme() {
    const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
    const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', newTheme);
    localStorage.setItem('auditpay_theme', newTheme);
    updateThemeBtnLabel(newTheme);
    renderCharts();
  }

  // There's no email/username on this backend -- a company signs in as a
  // wallet-authenticated service_name (see session.js / client/src/pages/
  // login.js), so that's the identity shown here. sidebarUserEmail is
  // repurposed to show the "Signed in via wallet" subtitle rather than a
  // fake email, since there is no second identity field to show.
  function updateSidebarUserProfile() {
    const serviceName = window.AuditPaySession.getSessionService() || 'Service';

    let initials = 'SV';
    const parts = serviceName.trim().split(/[\s_-]+/).filter(Boolean);
    if (parts.length >= 2) {
      initials = (parts[0][0] + parts[1][0]).toUpperCase();
    } else if (parts.length === 1 && parts[0].length >= 2) {
      initials = parts[0].substring(0, 2).toUpperCase();
    } else if (parts.length === 1) {
      initials = parts[0][0].toUpperCase();
    }

    const avatarEl = document.getElementById('sidebarAvatar') || document.querySelector('.user-profile-card .avatar');
    const nameEl = document.getElementById('sidebarUserName') || document.querySelector('.user-profile-card .user-name');
    const emailEl = document.getElementById('sidebarUserEmail') || document.querySelector('.user-profile-card .user-role');

    if (avatarEl) avatarEl.textContent = initials;
    if (nameEl) nameEl.textContent = serviceName;
    if (emailEl) emailEl.textContent = 'Signed in via wallet';
  }

  function setupSidebar() {
    const mobileBtn = document.getElementById('mobileMenuBtn');
    const sidebar = document.getElementById('sidebar');
    const overlay = document.getElementById('sidebarOverlay');

    if (mobileBtn && sidebar && overlay) {
      mobileBtn.addEventListener('click', () => {
        sidebar.classList.toggle('open');
        overlay.classList.toggle('active');
      });

      overlay.addEventListener('click', () => {
        sidebar.classList.remove('open');
        overlay.classList.remove('active');
      });
    }

    updateSidebarUserProfile();
  }

  // Real, bucketed-by-date volume for the chart, backed by
  // GET /dashboard/volume-timeseries (src/routes/dashboard.js) -- never
  // mock data. currentVolumeRange tracks which tab (1D/1W/1M/6M/1Y/Custom)
  // is active so a theme toggle or resize can redraw without refetching.
  let currentVolumeRange = '1m';
  let latestVolumeSeries = null; // { range, unit, series: [{bucket, totalsByAsset}] }

  // bucket strings coming back from the server are UTC 'YYYY-MM-DD',
  // 'YYYY-MM-DD HH:00', or 'YYYY-MM' depending on `unit` -- format each
  // into a short, human label for the chart's x-axis.
  function formatBucketLabel(bucket, unit) {
    if (unit === 'hour') {
      const d = new Date(bucket.replace(' ', 'T') + ':00Z');
      if (isNaN(d.getTime())) return bucket;
      return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
    }
    if (unit === 'month') {
      const d = new Date(bucket + '-01T00:00:00Z');
      if (isNaN(d.getTime())) return bucket;
      return d.toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' });
    }
    // day or week (week bucket is the Monday it starts on)
    const d = new Date(bucket + 'T00:00:00Z');
    if (isNaN(d.getTime())) return bucket;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }

  // Fixed, stable palette so a given asset keeps the same line color
  // across re-renders and range changes.
  const VOLUME_LINE_COLORS = ['#8b5cf6', '#22c55e', '#f59e0b', '#38bdf8', '#f472b6', '#a3e635'];

  function renderCharts() {
    if (typeof Chart === 'undefined') return;

    const isDark = (document.documentElement.getAttribute('data-theme') || 'dark') === 'dark';
    const textColor = isDark ? '#9ca3af' : '#64748b';
    const gridColor = isDark ? 'rgba(167, 139, 250, 0.08)' : 'rgba(124, 58, 237, 0.08)';

    const volCtx = document.getElementById('volumeChart');
    if (!volCtx) return;

    const series = (latestVolumeSeries && latestVolumeSeries.series) || [];
    const unit = (latestVolumeSeries && latestVolumeSeries.unit) || 'day';

    const labels = series.length ? series.map((point) => formatBucketLabel(point.bucket, unit)) : ['No data yet'];

    // Discover every asset that appears anywhere in the series (order of
    // first appearance), so a service logging more than one asset gets one
    // line per asset rather than only whichever asset the latest bucket had.
    const assets = [];
    for (const point of series) {
      for (const asset of Object.keys(point.totalsByAsset || {})) {
        if (!assets.includes(asset)) assets.push(asset);
      }
    }

    // Values are exact base-unit integer STRINGS (see db.js's BigInt-safe
    // summation) -- coerced with Number() here the same way the rest of
    // this dashboard's charts do, since a line chart's pixel height
    // doesn't need BigInt-exact precision the way a displayed total does.
    const datasets = assets.length
      ? assets.map((asset, i) => ({
          label: asset,
          data: series.map((point) => Number((point.totalsByAsset || {})[asset]) || 0),
          borderColor: VOLUME_LINE_COLORS[i % VOLUME_LINE_COLORS.length],
          backgroundColor: VOLUME_LINE_COLORS[i % VOLUME_LINE_COLORS.length] + '33',
          borderRadius: 4,
          tension: 0.3,
          fill: false,
        }))
      : [{ label: 'Total logged volume', data: [0], borderColor: '#8b5cf6', backgroundColor: 'rgba(139, 92, 246, 0.35)' }];

    if (volumeChart) volumeChart.destroy();
    volumeChart = new Chart(volCtx, {
      type: 'line',
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: assets.length > 1, labels: { color: textColor } },
          tooltip: {
            callbacks: {
              label: function(context) {
                const val = context.raw || 0;
                return ' ' + val.toLocaleString() + ' ' + (context.dataset.label || '');
              }
            }
          }
        },
        scales: {
          x: {
            ticks: { color: textColor },
            grid: { color: gridColor }
          },
          y: {
            ticks: {
              color: textColor,
              callback: function(val) {
                if (val >= 1000000) return (val / 1000000).toFixed(1) + 'M';
                if (val >= 1000) return (val / 1000).toFixed(0) + 'k';
                return String(val);
              }
            },
            grid: { color: gridColor }
          }
        }
      }
    });
  }

  async function loadVolumeTimeseries(range, customStart, customEnd) {
    currentVolumeRange = range;
    try {
      const params = new URLSearchParams({ range });
      if (range === 'custom') {
        if (!customStart || !customEnd) return;
        params.set('start', customStart);
        params.set('end', customEnd);
      }
      const res = await window.AuditPaySession.apiFetch('/dashboard/volume-timeseries?' + params.toString());
      if (!res.ok) {
        showToast('Could not load volume chart (' + res.status + ')');
        return;
      }
      latestVolumeSeries = await res.json();
      renderCharts();
    } catch (err) {
      if (err && /Session expired/.test(err.message || '')) return;
      console.error('[dashboard] failed to load volume-timeseries:', err);
      showToast('Could not reach the server to load the volume chart.');
    }
  }

  function setupVolumeRangeTabs() {
    const buttons = Array.from(document.querySelectorAll('.volume-range-btn'));
    const customRow = document.getElementById('volumeCustomRangeRow');
    const startInput = document.getElementById('volumeCustomStart');
    const endInput = document.getElementById('volumeCustomEnd');
    const applyBtn = document.getElementById('volumeCustomApplyBtn');
    if (!buttons.length) return;

    function setActive(range) {
      buttons.forEach((btn) => {
        const isActive = btn.dataset.range === range;
        btn.classList.toggle('btn-primary', isActive);
        btn.classList.toggle('btn-secondary', !isActive);
      });
      if (customRow) customRow.style.display = range === 'custom' ? 'flex' : 'none';
    }

    buttons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const range = btn.dataset.range;
        setActive(range);
        if (range === 'custom') {
          if (startInput && endInput && startInput.value && endInput.value) {
            loadVolumeTimeseries('custom', startInput.value, endInput.value);
          }
          return; // wait for Apply if dates aren't set yet
        }
        loadVolumeTimeseries(range);
      });
    });

    if (applyBtn) {
      applyBtn.addEventListener('click', () => {
        if (!startInput || !endInput || !startInput.value || !endInput.value) {
          showToast('Pick both a start and end date first.');
          return;
        }
        loadVolumeTimeseries('custom', startInput.value, endInput.value);
      });
    }
  }

  function showToast(msg) {
    let container = document.getElementById('toastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toastContainer';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = 'toast badge-success';
    toast.innerHTML = `<span>✓</span> <span>${msg}</span>`;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
  }

  function setupActions() {
    const searchInput = document.getElementById('dashboardSearchTab');
    const filterSelect = document.getElementById('filterSelect');

    function filterTable() {
      const tableBody = document.getElementById('dashboardTxTbody');
      if (!tableBody) return;
      const rows = Array.from(tableBody.querySelectorAll('tr[data-tx-id]'));
      const query = (searchInput ? searchInput.value : '').toLowerCase().trim();

      rows.forEach((row) => {
        const text = row.textContent.toLowerCase();
        const matchesQuery = !query || text.includes(query);
        row.style.display = matchesQuery ? '' : 'none';
      });

      if (filterSelect && filterSelect.value === 'oldest') {
        const sorted = rows.slice().reverse();
        sorted.forEach(r => tableBody.appendChild(r));
      } else {
        rows.forEach(r => tableBody.appendChild(r));
      }
    }

    if (searchInput) searchInput.addEventListener('input', filterTable);
    if (filterSelect) filterSelect.addEventListener('change', filterTable);
  }

  // BUG FIX (post-audit): this used to do `Number(amount).toLocaleString()`
  // with no decimals scaling at all -- `amount` is stored as base units
  // (e.g. USDC has 6 decimals), so a real total like 500000 base units
  // (0.50 USDC) rendered as the raw integer "500,000 USDC", off by 10^6.
  // Only src/certificate-view.js (server) and reports.js (client) had the
  // proper BigInt-and-decimals-aware formatAmount(); this mirrors that
  // implementation exactly -- scaling by KNOWN_DECIMALS with BigInt so an
  // arbitrary-precision base-unit string never gets rounded by Number
  // along the way either (see certificate-view.js's formatAmount for the
  // full precision rationale).
  function fmtAmount(amount, asset) {
    const key = typeof asset === 'string' ? asset.trim().toUpperCase() : asset;
    const decimals = KNOWN_DECIMALS[key];
    if (decimals == null) return `${amount} ${asset || ''}`.trim();
    try {
      const raw = String(amount).trim();
      const negative = raw.startsWith('-');
      const magnitude = BigInt(negative ? raw.slice(1) || '0' : raw || '0');
      const divisor = 10n ** BigInt(decimals);
      const whole = magnitude / divisor;
      const fractionDigits = (magnitude % divisor).toString().padStart(decimals, '0');
      let end = fractionDigits.length;
      while (end > 2 && fractionDigits[end - 1] === '0') end--;
      const fraction = fractionDigits.slice(0, end);
      const isZero = whole === 0n && !/[1-9]/.test(fraction);
      const sign = negative && !isZero ? '-' : '';
      return `${sign}${whole.toLocaleString()}${fraction ? '.' + fraction : ''} ${asset || ''}`.trim();
    } catch {
      return `${amount} ${asset || ''}`.trim();
    }
  }

  function fmtDate(isoLike) {
    // logged_at is stored as SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, no offset
    // marker) -- append 'Z' so the browser parses it as UTC instead of
    // silently treating it as local time.
    if (!isoLike) return '—';
    const d = new Date(isoLike.includes('T') ? isoLike : isoLike.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return isoLike;
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  function renderTransactionsTable(transactions) {
    const tbody = document.getElementById('dashboardTxTbody');
    if (!tbody) return;

    if (!transactions.length) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color: var(--text-secondary); padding: 24px;">No transactions logged yet.</td></tr>';
      return;
    }

    tbody.innerHTML = transactions.map((tx) => `
      <tr data-tx-id="${escapeHtml(tx.tx_id)}">
        <td style="font-family: monospace; font-weight: 600;">${escapeHtml(tx.tx_id)}</td>
        <td style="font-family: monospace; font-size: 0.85rem; color: var(--accent-light);">${escapeHtml(tx.endpoint || 'Unspecified')}</td>
        <td style="font-weight: 600;">${escapeHtml(fmtAmount(tx.amount, tx.asset))}</td>
        <td style="color: var(--text-secondary); font-size: 0.85rem;">${escapeHtml(fmtDate(tx.logged_at))}</td>
        <td><span class="badge badge-success">verified</span></td>
      </tr>
    `).join('');
  }

  async function loadDashboardData() {
    try {
      const res = await window.AuditPaySession.apiFetch('/dashboard/overview');
      if (!res.ok) {
        showToast('Could not load dashboard data (' + res.status + ')');
        return;
      }
      const data = await res.json();

      const callsEl = document.getElementById('statCallsLogged');
      const certEl = document.getElementById('statCertificates');
      const rejEl = document.getElementById('statRejected');
      const volEl = document.getElementById('statTotalVolume');

      if (callsEl) callsEl.textContent = data.transactionCount.toLocaleString();
      if (certEl) certEl.textContent = data.certificateCount.toLocaleString();
      if (rejEl) rejEl.textContent = data.rejectedCount.toLocaleString();
      if (volEl) {
        const parts = Object.entries(data.totalsByAsset || {}).map(([asset, total]) => fmtAmount(total, asset));
        volEl.textContent = parts.length ? parts.join(' · ') : '0';
      }

      renderTransactionsTable(data.recentTransactions || []);
    } catch (err) {
      // apiFetch already redirects to login.html on a 401 -- this catches
      // that thrown redirect-signal plus genuine network errors, so we
      // don't also show a toast on top of a page navigation.
      if (err && /Session expired/.test(err.message || '')) return;
      console.error('[dashboard] failed to load overview:', err);
      showToast('Could not reach the server to load dashboard data.');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireUserSession()) return;

    initTheme();
    setupSidebar();
    setupActions();
    setupVolumeRangeTabs();
    loadDashboardData();
    loadVolumeTimeseries(currentVolumeRange);

    const themeBtn = document.getElementById('themeToggleBtn');
    if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

    if (window.lucide) window.lucide.createIcons();
  });

})();
