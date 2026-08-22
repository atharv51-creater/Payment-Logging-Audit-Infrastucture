/* ==========================================================================
   AuditPay - Fraud & Alerts Script (fraud.js)

   Rewritten to pull real data from GET /dashboard/fraud (see
   src/routes/dashboard.js -> rejected_attempts in src/db.js) instead of
   hardcoded ALT-70xx rows. Same session-gating pattern as dashboard.js.

   NOTE ON "RISK LEVEL": every row here already IS a rejected attempt --
   there's no numeric risk score anywhere server-side, so a fabricated
   "low risk / high risk" label would just be invented on the spot. Instead,
   rows are grouped by a real, code-derived distinction: whether the reason
   text (src/routes/log.js) shows the claim was blocked BEFORE it ever
   reached on-chain verification (duplicate tx_id/replay, attribution
   mismatch, not registered/approved) vs. was actually checked against the
   chain and failed there (sender/receiver/amount mismatch, unconfirmed,
   indexer errors -- see verify-tx.js). That's a genuine split in the code
   path, not a severity score.
   ========================================================================== */

(function () {
  'use strict';

  let allRejected = [];
  let currentCategory = 'all';

  function initTheme() {
    const savedTheme = localStorage.getItem('auditpay_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
  }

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

    const avatarEl = document.getElementById('sidebarAvatar');
    const nameEl = document.getElementById('sidebarUserName');
    const emailEl = document.getElementById('sidebarUserEmail');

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

  function showToast(msg, type = 'success') {
    let container = document.getElementById('toastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toastContainer';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `toast badge-${type}`;
    toast.innerHTML = `<span>${type === 'success' ? '✓' : 'ℹ'}</span> <span>${msg}</span>`;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 3000);
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  function fmtDate(isoLike) {
    if (!isoLike) return '—';
    const d = new Date(isoLike.includes('T') ? isoLike : isoLike.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return isoLike;
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }

  // Real, code-derived category from the actual reason text (see the file
  // header comment, and src/routes/log.js for exactly where each reason
  // string comes from) -- not a fabricated risk score.
  function categorizeReason(reason) {
    const r = (reason || '').toLowerCase();
    if (r.includes('duplicate tx_id')) return { group: 'access', label: 'Replay attempt' };
    if (r.includes('different address')) return { group: 'access', label: 'Attribution mismatch' };
    if (r.includes('not registered') || r.includes('not been approved')) return { group: 'access', label: 'Access denied' };
    return { group: 'verification', label: 'On-chain verification failed' };
  }

  function idFor(row) {
    if (row.tx_id) return row.tx_id;
    return `REJ-${row.id}`;
  }

  function renderTable() {
    const tbody = document.getElementById('alertsLogTbody');
    if (!tbody) return;

    const searchInput = document.getElementById('fraudSearchInput');
    const query = (searchInput?.value || '').toLowerCase().trim();

    const filtered = allRejected.filter((row) => {
      const cat = categorizeReason(row.reason);
      const matchesCategory = currentCategory === 'all' || cat.group === currentCategory;
      const text = `${idFor(row)} ${row.endpoint || ''} ${row.reason || ''}`.toLowerCase();
      const matchesSearch = !query || text.includes(query);
      return matchesCategory && matchesSearch;
    });

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center; color: var(--text-secondary); padding: 24px;">No rejected attempts matching criteria.</td></tr>';
      return;
    }

    tbody.innerHTML = filtered.map((row) => {
      const cat = categorizeReason(row.reason);
      const badgeClass = cat.group === 'access' ? 'badge-warning' : 'badge-danger';
      return `
        <tr data-group="${cat.group}">
          <td style="font-family: monospace; font-weight: 600;">${escapeHtml(idFor(row))}</td>
          <td style="font-family: monospace; font-size: 0.85rem; color: var(--accent-light);">${escapeHtml(row.endpoint || 'Unspecified')}</td>
          <td style="font-size: 0.85rem;" title="${escapeHtml(row.reason || '')}">${escapeHtml(row.reason || '—')}</td>
          <td><span class="badge ${badgeClass}">${escapeHtml(cat.label)}</span></td>
          <td style="color: var(--text-secondary); font-size: 0.85rem;">${escapeHtml(fmtDate(row.attempted_at))}</td>
        </tr>
      `;
    }).join('');
  }

  function updateStatCards() {
    const rejectedEl = document.getElementById('fraudStatRejected');
    const accessEl = document.getElementById('fraudStatAccess');
    const endpointsEl = document.getElementById('fraudStatEndpoints');

    if (rejectedEl) rejectedEl.textContent = allRejected.length.toLocaleString();

    const accessCount = allRejected.filter((row) => categorizeReason(row.reason).group === 'access').length;
    if (accessEl) accessEl.textContent = accessCount.toLocaleString();

    const distinctEndpoints = new Set(allRejected.map((row) => row.endpoint || 'Unspecified'));
    if (endpointsEl) endpointsEl.textContent = distinctEndpoints.size.toLocaleString();
  }

  function setupFilters() {
    const allBtn = document.getElementById('filterAllBtn');
    const accessBtn = document.getElementById('filterAccessBtn');
    const verificationBtn = document.getElementById('filterVerificationBtn');
    const searchInput = document.getElementById('fraudSearchInput');

    function applyFilter(category) {
      currentCategory = category;
      [allBtn, accessBtn, verificationBtn].forEach((btn) => {
        if (!btn) return;
        btn.classList.remove('btn-primary');
        btn.classList.add('btn-secondary');
      });
      const activeBtn = category === 'access' ? accessBtn : category === 'verification' ? verificationBtn : allBtn;
      if (activeBtn) {
        activeBtn.classList.remove('btn-secondary');
        activeBtn.classList.add('btn-primary');
      }
      renderTable();
    }

    if (allBtn) allBtn.addEventListener('click', () => applyFilter('all'));
    if (accessBtn) accessBtn.addEventListener('click', () => applyFilter('access'));
    if (verificationBtn) verificationBtn.addEventListener('click', () => applyFilter('verification'));
    if (searchInput) searchInput.addEventListener('input', () => renderTable());
  }

  async function loadFraudData() {
    try {
      const res = await window.AuditPaySession.apiFetch('/dashboard/fraud');
      if (!res.ok) {
        showToast('Could not load fraud data (' + res.status + ')', 'warning');
        return;
      }
      const data = await res.json();
      allRejected = data.rejected || [];
      updateStatCards();
      renderTable();
    } catch (err) {
      if (err && /Session expired/.test(err.message || '')) return;
      console.error('[fraud] failed to load rejected attempts:', err);
      showToast('Could not reach the server to load fraud data.', 'warning');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireUserSession()) return;

    initTheme();
    setupSidebar();
    setupFilters();
    loadFraudData();

    if (window.lucide) window.lucide.createIcons();
  });

})();
