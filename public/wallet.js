/* ==========================================================================
   AuditPay - Wallet Monitoring Script (wallet.js)

   Rewritten to pull real data from GET /dashboard/wallets (see
   src/routes/dashboard.js) instead of a mock dataset. Same
   session-gating/session.js pattern as dashboard.js: a company signs in as
   a wallet-authenticated service_name, not an email/username, so the
   sidebar identity block shows that instead of a fake email.

   NOTE ON WHAT WAS DROPPED: the previous mock had a walletHistoryChart
   (fake monthly "Total Net Portfolio USD" line) and a per-row
   success/pending/failed status filter. Neither has a real backend analog:
   there's no time-series endpoint to chart against (same reasoning as
   dashboard.js's volume chart), and every payment_logs row is, by
   definition, already verified -- rejected/failed attempts are a separate
   feed on the Fraud & Alerts page, not a per-wallet status. wallet.html no
   longer has markup for either, so neither is rebuilt here.
   ========================================================================== */

(function () {
  'use strict';

  // BUG FIX (post-audit): matches src/certificate-view.js's KNOWN_DECIMALS
  // -- see the BUG FIX comment on fmtAmount below.
  const KNOWN_DECIMALS = { USDC: 6 };

  function initTheme() {
    const savedTheme = localStorage.getItem('auditpay_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
  }

  // Same identity model as dashboard.js: no email on this backend, a
  // company signs in as a wallet-authenticated service_name.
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

  // BUG FIX (post-audit): `total` in each wallet's totalsByAsset is a
  // base-unit integer STRING (see the db.js precision fix -- GET
  // /dashboard/wallets returns exact BigInt-summed strings, not floats).
  // `(combinedTotals[asset] || 0) + total` used to do numeric addition
  // back when `total` was a lossy float; against a string, JS's `+`
  // does STRING CONCATENATION instead ("0" + "3000000" -> "03000000",
  // then worse on the next wallet) -- not just imprecise, actively wrong.
  // Combine with BigInt instead, same pattern as sumAmounts in db.js.
  function addAmountStrings(current, amount) {
    let n;
    try {
      n = BigInt(amount ?? 0);
    } catch {
      n = 0n;
    }
    return ((current ? BigInt(current) : 0n) + n).toString();
  }

  function fmtTotalsByAsset(totalsByAsset) {
    const entries = Object.entries(totalsByAsset || {});
    if (!entries.length) return '—';
    return entries.map(([asset, total]) => fmtAmount(total, asset)).join(' · ');
  }

  function truncateAddress(addr) {
    if (!addr) return '—';
    if (addr.length <= 16) return addr;
    return `${addr.slice(0, 8)}...${addr.slice(-6)}`;
  }

  function renderWalletsTable(wallets) {
    const tbody = document.getElementById('walletTbody');
    if (!tbody) return;

    if (!wallets.length) {
      tbody.innerHTML = '<tr><td colspan="3" style="text-align:center; color: var(--text-secondary); padding: 24px;">No wallets have paid to log under this service yet.</td></tr>';
      return;
    }

    tbody.innerHTML = wallets.map((w) => `
      <tr data-wallet="${escapeHtml(w.walletAddress)}">
        <td style="font-family: monospace; font-weight: 600;" title="${escapeHtml(w.walletAddress)}">${escapeHtml(truncateAddress(w.walletAddress))}</td>
        <td style="font-weight: 500;">${escapeHtml(String(w.callCount))}</td>
        <td>${escapeHtml(fmtTotalsByAsset(w.totalsByAsset))}</td>
      </tr>
    `).join('');
  }

  function updateStatCards(wallets) {
    const totalWallets = wallets.length;
    const totalCalls = wallets.reduce((sum, w) => sum + (w.callCount || 0), 0);

    const combinedTotals = {};
    for (const w of wallets) {
      for (const [asset, total] of Object.entries(w.totalsByAsset || {})) {
        combinedTotals[asset] = addAmountStrings(combinedTotals[asset], total);
      }
    }

    const walletsEl = document.getElementById('statTotalWallets');
    const callsEl = document.getElementById('statTotalCalls');
    const receivedEl = document.getElementById('statTotalReceived');
    const avgEl = document.getElementById('statAvgCalls');

    if (walletsEl) walletsEl.textContent = totalWallets.toLocaleString();
    if (callsEl) callsEl.textContent = totalCalls.toLocaleString();
    if (receivedEl) receivedEl.textContent = fmtTotalsByAsset(combinedTotals);
    if (avgEl) avgEl.textContent = totalWallets ? (totalCalls / totalWallets).toFixed(1) : '0';
  }

  function setupWalletLogsFilter() {
    const searchInput = document.getElementById('walletLogSearch');
    const tbody = document.getElementById('walletTbody');
    if (!searchInput || !tbody) return;

    searchInput.addEventListener('input', () => {
      const query = searchInput.value.toLowerCase().trim();
      const rows = tbody.querySelectorAll('tr[data-wallet]');
      rows.forEach((row) => {
        const matches = !query || row.textContent.toLowerCase().includes(query);
        row.style.display = matches ? '' : 'none';
      });
    });
  }

  async function loadWallets() {
    try {
      const res = await window.AuditPaySession.apiFetch('/dashboard/wallets');
      if (!res.ok) {
        showToast('Could not load wallet data (' + res.status + ')', 'warning');
        return;
      }
      const data = await res.json();
      const wallets = data.wallets || [];
      updateStatCards(wallets);
      renderWalletsTable(wallets);
    } catch (err) {
      if (err && /Session expired/.test(err.message || '')) return;
      console.error('[wallet] failed to load wallets:', err);
      showToast('Could not reach the server to load wallet data.', 'warning');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireUserSession()) return;

    initTheme();
    setupSidebar();
    setupWalletLogsFilter();
    loadWallets();

    if (window.lucide) window.lucide.createIcons();
  });

})();
