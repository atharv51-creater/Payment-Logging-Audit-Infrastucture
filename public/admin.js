/* ==========================================================================
   AuditPay - Admin Console (admin.js)

   Rewritten from a fully mocked treasury/CSAT/client-tier dashboard to pull
   exclusively from the real admin-key-gated backend (src/routes/admin.js,
   src/routes/audit.js):

     - GET  /admin/services            registered service_name -> address
                                        bindings + approval status
     - POST /admin/services/:n/approve | /block | /revoke | /reassign
     - GET  /admin/actions             audit trail of every admin action
     - GET  /admin/metadata-allowlist  which metadata keys are exposed
            POST/DELETE .../:key       publicly (see src/metadata-filter.js)
     - GET  /audit/report (admin key)  platform-wide transaction count +
                                        totals by asset

   There is no treasury, no client tier/CSAT concept, no risk-score engine,
   and no webhook config anywhere in the backend -- those sections are gone
   rather than left as mocked placeholders. Session gating matches the
   dashboard/wallet/transaction/fraud pages: window.AuditPaySession from
   session.js, x-admin-key attached automatically by adminFetch().
   ========================================================================== */

(function () {
  'use strict';

  // BUG FIX (post-audit): matches src/certificate-view.js's KNOWN_DECIMALS
  // -- see the BUG FIX comment on fmtAmount below.
  const KNOWN_DECIMALS = { USDC: 6 };

  let allServices = [];
  let allActions = [];
  let statusChart = null;
  let volumeChart = null;

  // -- theme -----------------------------------------------------------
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

  // -- sidebar / identity ------------------------------------------------
  // No admin username exists on this backend -- just the shared
  // ADMIN_API_KEY. Showing the last 4 characters of the key actually
  // stored in sessionStorage (see session.js) is a real, non-fabricated
  // way to confirm which key is active, useful if more than one is ever
  // rotated in.
  function updateAdminIdentity() {
    const key = window.AuditPaySession.getAdminKey() || '';
    const subEl = document.getElementById('adminUserSubtitle');
    if (subEl) {
      subEl.textContent = key.length >= 4
        ? `Admin key •••${key.slice(-4)}`
        : 'Signed in via admin key';
    }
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

    const signOutBtn = document.getElementById('adminSignOutBtn');
    if (signOutBtn) {
      signOutBtn.addEventListener('click', (e) => {
        e.preventDefault();
        window.AuditPaySession.clearAdminSession();
        window.location.href = 'home.html';
      });
    }

    updateAdminIdentity();
  }

  // -- helpers -----------------------------------------------------------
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
    toast.style.cssText = 'padding: 12px 18px; margin-top: 8px; border-radius: 8px; font-size: 0.9rem; font-weight: 500; background: #1e293b; color: #fff; border: 1px solid rgba(255,255,255,0.1); box-shadow: 0 10px 25px rgba(0,0,0,0.5); display: flex; align-items: center; gap: 8px;';
    toast.innerHTML = `<span>${type === 'success' ? '✓' : type === 'danger' ? '✕' : 'ℹ'}</span> <span>${escapeHtml(msg)}</span>`;
    container.appendChild(toast);
    setTimeout(() => toast.remove(), 4000);
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  function fmtDate(isoLike) {
    // Same convention as dashboard.js/wallet.js/transaction.js/fraud.js --
    // SQLite 'YYYY-MM-DD HH:MM:SS' is UTC with no offset marker, so append
    // 'Z' before parsing rather than let the browser assume local time.
    if (!isoLike) return '—';
    const d = new Date(isoLike.includes('T') ? isoLike : isoLike.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return isoLike;
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }

  function truncateAddr(addr) {
    if (!addr) return '—';
    if (addr.length <= 14) return addr;
    return `${addr.slice(0, 8)}...${addr.slice(-6)}`;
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

  function copyToClipboard(text, label) {
    navigator.clipboard.writeText(text).then(() => showToast(`${label} copied to clipboard`));
  }

  // Wraps adminFetch with JSON parsing + error surfacing so every call
  // site gets the server's actual error message (e.g. a failed signature
  // check on reassign) instead of a generic failure toast.
  async function adminJson(path, options = {}) {
    const res = await window.AuditPaySession.adminFetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `Request failed (HTTP ${res.status})`);
    }
    return data;
  }

  function isSessionRedirect(err) {
    return err && /Admin session invalid/.test(err.message || '');
  }

  // -- stat cards + status chart -----------------------------------------
  function updateServiceStats() {
    const total = allServices.length;
    const pending = allServices.filter((s) => s.status === 'pending').length;
    const approved = allServices.filter((s) => s.status === 'approved').length;
    const blocked = allServices.filter((s) => s.status === 'blocked').length;

    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val.toLocaleString();
    };
    set('statTotalServices', total);
    set('statPendingServices', pending);
    set('statApprovedServices', approved);
    set('statBlockedServices', blocked);
  }

  function renderServiceStatusChart() {
    if (typeof Chart === 'undefined') return;
    const ctx = document.getElementById('serviceStatusChart');
    if (!ctx) return;

    const pending = allServices.filter((s) => s.status === 'pending').length;
    const approved = allServices.filter((s) => s.status === 'approved').length;
    const blocked = allServices.filter((s) => s.status === 'blocked').length;

    const isDark = (document.documentElement.getAttribute('data-theme') || 'dark') === 'dark';
    const textColor = isDark ? '#9ca3af' : '#64748b';

    if (statusChart) statusChart.destroy();

    if (pending + approved + blocked === 0) {
      return;
    }

    statusChart = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: ['Pending', 'Approved', 'Blocked'],
        datasets: [{
          data: [pending, approved, blocked],
          backgroundColor: ['#f59e0b', '#10b981', '#ef4444'],
          borderWidth: 0
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { position: 'bottom', labels: { color: textColor, font: { size: 11 } } }
        },
        cutout: '68%'
      }
    });
  }

  // -- platform volume chart (GET /audit/report) --------------------------
  let latestTotalsByAsset = {};

  function renderVolumeChart() {
    if (typeof Chart === 'undefined') return;
    const ctx = document.getElementById('platformVolumeChart');
    if (!ctx) return;

    const isDark = (document.documentElement.getAttribute('data-theme') || 'dark') === 'dark';
    const textColor = isDark ? '#9ca3af' : '#64748b';
    const gridColor = isDark ? 'rgba(167, 139, 250, 0.08)' : 'rgba(124, 58, 237, 0.08)';

    const assets = Object.keys(latestTotalsByAsset);
    const labels = assets.length ? assets : ['No data yet'];
    const data = assets.length ? assets.map((a) => Number(latestTotalsByAsset[a]) || 0) : [0];

    if (volumeChart) volumeChart.destroy();
    volumeChart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels,
        datasets: [{
          label: 'Total logged volume (platform)',
          data,
          backgroundColor: 'rgba(139, 92, 246, 0.55)',
          borderRadius: 6
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { display: false } },
        scales: {
          x: { ticks: { color: textColor }, grid: { color: gridColor } },
          y: { ticks: { color: textColor }, grid: { color: gridColor } }
        }
      }
    });
  }

  function renderCharts() {
    renderServiceStatusChart();
    renderVolumeChart();
  }

  // -- client / service roster table --------------------------------------
  function renderClientTable() {
    const tbody = document.getElementById('clientTableBody');
    if (!tbody) return;

    const query = (document.getElementById('clientSearchInput')?.value || '').toLowerCase().trim();
    const statusFilter = document.getElementById('clientStatusFilter')?.value || 'ALL';

    const filtered = allServices.filter((s) => {
      const matchesStatus = statusFilter === 'ALL' || s.status === statusFilter;
      const text = `${s.service_name} ${s.pay_to_address}`.toLowerCase();
      const matchesQuery = !query || text.includes(query);
      return matchesStatus && matchesQuery;
    });

    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="6" style="text-align:center; color: var(--text-secondary); padding: 24px;">No services matching filter criteria.</td></tr>';
      return;
    }

    const badgeClass = { pending: 'badge-warning', approved: 'badge-success', blocked: 'badge-danger' };

    tbody.innerHTML = filtered.map((s) => `
      <tr data-service="${escapeHtml(s.service_name)}">
        <td style="font-weight: 600;">${escapeHtml(s.service_name)}</td>
        <td>
          <code class="copy-address" data-copy="${escapeHtml(s.pay_to_address)}" style="font-size: 0.78rem; cursor: pointer;" title="Click to copy full address">${escapeHtml(truncateAddr(s.pay_to_address))}</code>
        </td>
        <td><span class="badge ${badgeClass[s.status] || 'badge-info'}">${escapeHtml(s.status)}</span></td>
        <td style="font-size: 0.8rem; color: var(--text-secondary);">${escapeHtml(fmtDate(s.registered_at))}</td>
        <td style="font-size: 0.8rem; color: var(--text-secondary);">${escapeHtml(fmtDate(s.approved_at))}</td>
        <td>
          <div style="display: flex; gap: 6px; flex-wrap: wrap;">
            <button class="btn btn-secondary" data-action="approve" data-service="${escapeHtml(s.service_name)}" style="padding: 4px 8px; font-size: 0.72rem;" ${s.status === 'approved' ? 'disabled' : ''}>Approve</button>
            <button class="btn btn-secondary" data-action="block" data-service="${escapeHtml(s.service_name)}" style="padding: 4px 8px; font-size: 0.72rem;" ${s.status === 'blocked' ? 'disabled' : ''}>Block</button>
            <button class="btn btn-secondary" data-action="reassign" data-service="${escapeHtml(s.service_name)}" data-address="${escapeHtml(s.pay_to_address)}" style="padding: 4px 8px; font-size: 0.72rem;">Reassign</button>
            <button class="btn btn-secondary" data-action="revoke" data-service="${escapeHtml(s.service_name)}" style="padding: 4px 8px; font-size: 0.72rem; color: var(--danger);">Revoke</button>
          </div>
        </td>
      </tr>
    `).join('');
  }

  // Event delegation -- the tbody is fully replaced on every render, so
  // one listener attached at setup time (rather than re-attaching per-row
  // handlers after each innerHTML write) is what actually stays wired up.
  function setupClientTableDelegation() {
    const tbody = document.getElementById('clientTableBody');
    if (!tbody) return;

    tbody.addEventListener('click', (e) => {
      const copyEl = e.target.closest('.copy-address');
      if (copyEl) {
        copyToClipboard(copyEl.getAttribute('data-copy'), 'Address');
        return;
      }

      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const serviceName = btn.getAttribute('data-service');

      if (action === 'approve') return handleApprove(serviceName);
      if (action === 'block') return handleBlock(serviceName);
      if (action === 'revoke') return handleRevoke(serviceName);
      if (action === 'reassign') return openReassignModal(serviceName, btn.getAttribute('data-address'));
    });
  }

  async function handleApprove(serviceName) {
    if (!confirm(`Approve "${serviceName}" to use /log?`)) return;
    try {
      await adminJson(`/admin/services/${encodeURIComponent(serviceName)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      showToast(`Approved "${serviceName}".`);
      await Promise.all([loadServices(), loadAdminActions()]);
    } catch (err) {
      if (isSessionRedirect(err)) return;
      showToast(err.message || 'Approve failed.', 'danger');
    }
  }

  async function handleBlock(serviceName) {
    if (!confirm(`Block "${serviceName}"? This revokes permission to use /log without touching the registration -- it can be re-approved later.`)) return;
    try {
      await adminJson(`/admin/services/${encodeURIComponent(serviceName)}/block`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      showToast(`Blocked "${serviceName}".`);
      await Promise.all([loadServices(), loadAdminActions()]);
    } catch (err) {
      if (isSessionRedirect(err)) return;
      showToast(err.message || 'Block failed.', 'danger');
    }
  }

  async function handleRevoke(serviceName) {
    const reason = window.prompt(
      `Revoke registration for "${serviceName}"? This deletes it entirely and frees the name up for anyone (including its real owner) to register. This cannot be undone.\n\nOptional reason (Cancel to abort):`
    );
    if (reason === null) return;
    try {
      await adminJson(`/admin/services/${encodeURIComponent(serviceName)}/revoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: reason || undefined }),
      });
      showToast(`Revoked "${serviceName}".`);
      await Promise.all([loadServices(), loadAdminActions()]);
    } catch (err) {
      if (isSessionRedirect(err)) return;
      showToast(err.message || 'Revoke failed.', 'danger');
    }
  }

  // -- reassign modal -------------------------------------------------------
  function openReassignModal(serviceName, address) {
    const modal = document.getElementById('reassignModal');
    if (!modal) return;
    document.getElementById('reassignServiceName').value = serviceName || '';
    document.getElementById('reassignNewAddress').value = '';
    document.getElementById('reassignSignature').value = '';
    document.getElementById('reassignReason').value = '';
    const challengeEl = document.getElementById('challengeDisplay');
    if (challengeEl) { challengeEl.style.display = 'none'; challengeEl.textContent = ''; }
    modal.classList.add('active');
  }

  function closeReassignModal() {
    document.getElementById('reassignModal')?.classList.remove('active');
  }

  async function handleGetChallenge() {
    const serviceName = document.getElementById('reassignServiceName').value.trim();
    const newAddress = document.getElementById('reassignNewAddress').value.trim();
    if (!serviceName || !newAddress) {
      showToast('Enter the service name and new payout address first.', 'danger');
      return;
    }
    try {
      // GET /services/challenge is intentionally public/unauthenticated
      // (see src/routes/services.js) -- it just returns the exact string
      // that needs to be signed, so a plain fetch is correct here rather
      // than adminFetch.
      const res = await fetch(`/services/challenge?service_name=${encodeURIComponent(serviceName)}&pay_to_address=${encodeURIComponent(newAddress)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Could not get challenge (HTTP ${res.status})`);

      const challengeEl = document.getElementById('challengeDisplay');
      if (challengeEl) {
        challengeEl.textContent = data.challenge;
        challengeEl.style.display = 'block';
      }
      copyToClipboard(data.challenge, 'Challenge string');
    } catch (err) {
      showToast(err.message || 'Could not fetch challenge.', 'danger');
    }
  }

  async function handleReassignSubmit(e) {
    e.preventDefault();
    const serviceName = document.getElementById('reassignServiceName').value.trim();
    const pay_to_address = document.getElementById('reassignNewAddress').value.trim();
    const signature = document.getElementById('reassignSignature').value.trim();
    const reason = document.getElementById('reassignReason').value.trim();

    if (!serviceName || !pay_to_address || !signature) {
      showToast('Service name, new address, and signature are all required.', 'danger');
      return;
    }

    try {
      await adminJson(`/admin/services/${encodeURIComponent(serviceName)}/reassign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pay_to_address, signature, reason: reason || undefined }),
      });
      showToast(`Reassigned "${serviceName}".`);
      closeReassignModal();
      await Promise.all([loadServices(), loadAdminActions()]);
    } catch (err) {
      if (isSessionRedirect(err)) return;
      showToast(err.message || 'Reassign failed.', 'danger');
    }
  }

  function setupReassignModal() {
    const openBtns = [document.getElementById('openReassignModalBtn'), document.getElementById('openReassignModalBtn2')];
    openBtns.forEach((btn) => btn && btn.addEventListener('click', () => openReassignModal('', '')));

    document.getElementById('closeReassignModalBtn')?.addEventListener('click', closeReassignModal);
    document.getElementById('cancelReassignBtn')?.addEventListener('click', closeReassignModal);
    document.getElementById('getChallengeBtn')?.addEventListener('click', handleGetChallenge);
    document.getElementById('reassignForm')?.addEventListener('submit', handleReassignSubmit);
  }

  // -- metadata allowlist ---------------------------------------------------
  function renderAllowlist(keys) {
    const container = document.getElementById('metadataAllowlistList');
    if (!container) return;

    if (!keys.length) {
      container.innerHTML = '<span style="color: var(--text-secondary); font-size: 0.85rem;">No keys allowed yet -- every metadata field is currently stripped from public receipts.</span>';
      return;
    }

    container.innerHTML = keys.map((key) => `
      <span class="badge badge-info" style="display: inline-flex; align-items: center; gap: 6px; padding: 6px 10px;">
        ${escapeHtml(key)}
        <button data-remove-key="${escapeHtml(key)}" title="Remove" style="background:none; border:none; color:inherit; cursor:pointer; font-size: 0.9rem; line-height:1; padding:0;">&times;</button>
      </span>
    `).join('');
  }

  async function loadMetadataAllowlist() {
    try {
      const data = await adminJson('/admin/metadata-allowlist');
      renderAllowlist(data.allowlist || []);
    } catch (err) {
      if (isSessionRedirect(err)) return;
      console.error('[admin] failed to load metadata allowlist:', err);
    }
  }

  function setupAllowlistControls() {
    const container = document.getElementById('metadataAllowlistList');
    if (container) {
      container.addEventListener('click', async (e) => {
        const btn = e.target.closest('button[data-remove-key]');
        if (!btn) return;
        const key = btn.getAttribute('data-remove-key');
        try {
          const data = await adminJson(`/admin/metadata-allowlist/${encodeURIComponent(key)}`, { method: 'DELETE' });
          renderAllowlist(data.allowlist || []);
          showToast(`Removed "${key}" from the allowlist.`);
        } catch (err) {
          if (isSessionRedirect(err)) return;
          showToast(err.message || 'Could not remove key.', 'danger');
        }
      });
    }

    const form = document.getElementById('addAllowlistKeyForm');
    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = document.getElementById('newAllowlistKeyInput');
        const key = input.value.trim();
        if (!key) return;
        try {
          const data = await adminJson(`/admin/metadata-allowlist/${encodeURIComponent(key)}`, { method: 'POST' });
          renderAllowlist(data.allowlist || []);
          input.value = '';
          showToast(`Added "${key}" to the allowlist.`);
        } catch (err) {
          if (isSessionRedirect(err)) return;
          showToast(err.message || 'Could not add key.', 'danger');
        }
      });
    }
  }

  // -- admin action log (GET /admin/actions) ---------------------------------
  function renderActionsLog() {
    const stream = document.getElementById('adminActionsStream');
    if (!stream) return;

    if (!allActions.length) {
      stream.innerHTML = '<div class="log-item">No admin actions recorded yet.</div>';
      return;
    }

    const colorFor = { approve: 'var(--success)', block: 'var(--danger)', revoke: 'var(--danger)', reassign: 'var(--warning)' };

    stream.innerHTML = allActions.map((a) => {
      const color = colorFor[a.action] || 'var(--accent-light)';
      let detail;
      if (a.action === 'reassign') {
        detail = `${escapeHtml(a.service_name)}: ${escapeHtml(truncateAddr(a.old_pay_to_address))} → ${escapeHtml(truncateAddr(a.new_pay_to_address))}`;
      } else {
        detail = `${escapeHtml(a.service_name)} (${escapeHtml(truncateAddr(a.old_pay_to_address))})`;
      }
      const reason = a.reason ? ` — ${escapeHtml(a.reason)}` : '';
      return `
        <div class="log-item">
          <div>
            <span style="color: ${color}; font-weight: 600;">[${escapeHtml((a.action || '').toUpperCase())}]</span>
            ${detail}${reason}
          </div>
          <span class="log-time">${escapeHtml(fmtDate(a.performed_at))}</span>
        </div>
      `;
    }).join('');
  }

  async function loadAdminActions() {
    try {
      const data = await adminJson('/admin/actions');
      allActions = data.actions || [];
      renderActionsLog();
    } catch (err) {
      if (isSessionRedirect(err)) return;
      console.error('[admin] failed to load admin actions:', err);
    }
  }

  // -- services + platform volume loads --------------------------------------
  async function loadServices() {
    try {
      const data = await adminJson('/admin/services');
      allServices = data.services || [];
      updateServiceStats();
      renderClientTable();
      renderServiceStatusChart();
    } catch (err) {
      if (isSessionRedirect(err)) return;
      console.error('[admin] failed to load services:', err);
      showToast('Could not load registered services.', 'danger');
    }
  }

  async function loadPlatformVolume() {
    try {
      // GET /audit/report with no ?service= and an X-Admin-Key returns the
      // platform-wide ledger (see src/routes/audit.js) -- transactionCount
      // and totalsByAsset are real aggregates, not per-service numbers.
      const data = await adminJson('/audit/report');
      const txEl = document.getElementById('statPlatformTxCount');
      if (txEl) txEl.textContent = (data.transactionCount || 0).toLocaleString();

      const volEl = document.getElementById('statPlatformVolume');
      if (volEl) {
        const parts = Object.entries(data.totalsByAsset || {}).map(([asset, total]) => fmtAmount(total, asset));
        volEl.textContent = parts.length ? parts.join(' · ') : '0';
      }

      latestTotalsByAsset = data.totalsByAsset || {};
      renderVolumeChart();
    } catch (err) {
      if (isSessionRedirect(err)) return;
      console.error('[admin] failed to load platform volume:', err);
    }
  }

  async function loadAllAdminData() {
    await Promise.all([loadServices(), loadPlatformVolume(), loadAdminActions(), loadMetadataAllowlist()]);
  }

  function setupFilters() {
    document.getElementById('clientSearchInput')?.addEventListener('input', renderClientTable);
    document.getElementById('clientStatusFilter')?.addEventListener('change', renderClientTable);
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireAdminKey()) return;

    initTheme();
    setupSidebar();
    setupClientTableDelegation();
    setupFilters();
    setupReassignModal();
    setupAllowlistControls();
    loadAllAdminData();

    const themeBtn = document.getElementById('themeToggleBtn');
    if (themeBtn) themeBtn.addEventListener('click', toggleTheme);

    const refreshBtn = document.getElementById('refreshAdminDataBtn');
    if (refreshBtn) refreshBtn.addEventListener('click', loadAllAdminData);

    if (window.lucide) window.lucide.createIcons();
  });

})();
