/* ==========================================================================
   AuditPay - Transaction Stream Script (transaction.js)

   Rewritten to pull real data from GET /dashboard/transactions and
   GET /dashboard/overview (see src/routes/dashboard.js) instead of
   mockTxData. Same session-gating pattern as dashboard.js/wallet.js.

   NOTE ON STATUS: payment_logs only ever contains rows that already PASSED
   verification (a duplicate, mismatched amount, or unconfirmed tx is
   rejected outright into a separate table -- see rejected_attempts /
   the Fraud & Alerts page) -- so there's no real success/pending/failed
   gradient per row here, only "verified". The old status filter is
   repurposed below into a real endpoint filter instead.
   ========================================================================== */

(function () {
  'use strict';

  // BUG FIX (post-audit): matches src/certificate-view.js's KNOWN_DECIMALS
  // -- see the BUG FIX comment on fmtAmount below.
  const KNOWN_DECIMALS = { USDC: 6 };

  // The backend returns up to 200 rows per page (src/routes/dashboard.js
  // caps `limit` at 200). We fetch that in one shot and do the "View All" /
  // search / filter / sort entirely client-side against this one real page,
  // same UX as the old mock's isShowingAll toggle. `overviewTotal` (from
  // GET /dashboard/overview) is the TRUE total across all of this service's
  // history, shown in the stat card even if it's larger than what's loaded.
  const PAGE_SIZE = 200;
  let allTransactions = [];
  let overviewTotal = 0;
  let rejectedCount = 0;
  let isShowingAll = false;
  const initialLimit = 5;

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

  function showToast(message, type = 'info') {
    let toast = document.createElement('div');
    toast.className = 'toast-notification';
    toast.style.position = 'fixed';
    toast.style.bottom = '20px';
    toast.style.right = '20px';
    toast.style.padding = '12px 20px';
    toast.style.borderRadius = '8px';
    toast.style.background = type === 'warning' ? '#ef4444' : 'var(--accent-light, #8b5cf6)';
    toast.style.color = '#ffffff';
    toast.style.fontWeight = '600';
    toast.style.fontSize = '0.85rem';
    toast.style.boxShadow = '0 10px 25px rgba(0,0,0,0.3)';
    toast.style.zIndex = '9999';
    toast.style.transition = 'all 0.3s ease';
    toast.innerText = message;
    document.body.appendChild(toast);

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

  // BUG FIX (post-audit, same class as fmtAmount above): amounts are
  // arbitrary-precision base-unit integer strings -- `Number(amount)`
  // loses precision past 2^53 base units, which could misorder two
  // genuinely different totals in the high-low/low-high sort. Compare
  // with BigInt instead. Falls back to 0n for a malformed amount, same
  // defensive behavior as fmtAmount/db.js's sumAmounts.
  function toBigIntSafe(value) {
    try {
      return BigInt(value ?? 0);
    } catch {
      return 0n;
    }
  }

  // BUG FIX (post-audit): used by updateStatCards to sum tx.amount values
  // exactly with BigInt instead of plain `+`, storing the running total
  // back as a string -- same pattern as db.js's sumAmounts and wallet.js's
  // addAmountStrings.
  function addAmountStrings(current, amount) {
    let n;
    try {
      n = BigInt(amount ?? 0);
    } catch {
      n = 0n;
    }
    return ((current ? BigInt(current) : 0n) + n).toString();
  }

  // logged_at is stored as SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, no offset
  // marker) -- append 'Z' so the browser parses it as UTC, same fix as
  // dashboard.js.
  function fmtDate(isoLike) {
    if (!isoLike) return '—';
    const d = new Date(isoLike.includes('T') ? isoLike : isoLike.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return isoLike;
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }

  function populateEndpointFilter(transactions) {
    const select = document.getElementById('txEndpointFilter');
    if (!select) return;
    const current = select.value;
    const endpoints = [...new Set(transactions.map((tx) => tx.endpoint || 'Unspecified'))].sort();

    select.innerHTML = '<option value="all">All Endpoints</option>' +
      endpoints.map((ep) => `<option value="${escapeHtml(ep)}">${escapeHtml(ep)}</option>`).join('');

    if (endpoints.includes(current)) select.value = current;
  }

  function getFilteredAndSortedData() {
    const searchInput = document.getElementById('txSearchInput');
    const endpointFilter = document.getElementById('txEndpointFilter');
    const sortOrder = document.getElementById('txSortOrder');

    const query = (searchInput?.value || '').toLowerCase().trim();
    const endpoint = endpointFilter?.value || 'all';
    const sort = sortOrder?.value || 'newest';

    let list = allTransactions.filter((tx) => {
      const txEndpoint = tx.endpoint || 'Unspecified';
      const matchesSearch = !query ||
        (tx.tx_id || '').toLowerCase().includes(query) ||
        txEndpoint.toLowerCase().includes(query);
      const matchesEndpoint = endpoint === 'all' || txEndpoint === endpoint;
      return matchesSearch && matchesEndpoint;
    });

    list.sort((a, b) => {
      if (sort === 'newest') return new Date(b.logged_at) - new Date(a.logged_at);
      if (sort === 'oldest') return new Date(a.logged_at) - new Date(b.logged_at);
      // BUG FIX (post-audit): compared with `Number(amount)`, which loses
      // precision past 2^53 base units and could misorder two genuinely
      // different amounts. BigInt comparison instead, same reasoning as
      // certificate-view.js's toBigIntSafe-based sort.
      if (sort === 'high-low') {
        const diff = toBigIntSafe(b.amount) - toBigIntSafe(a.amount);
        return diff > 0n ? 1 : diff < 0n ? -1 : 0;
      }
      if (sort === 'low-high') {
        const diff = toBigIntSafe(a.amount) - toBigIntSafe(b.amount);
        return diff > 0n ? 1 : diff < 0n ? -1 : 0;
      }
      return 0;
    });

    return list;
  }

  function renderTable() {
    const tbody = document.getElementById('txTableBody');
    if (!tbody) return;

    const data = getFilteredAndSortedData();
    const displayData = isShowingAll ? data : data.slice(0, initialLimit);

    if (displayData.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="5" style="text-align: center; color: var(--text-secondary); padding: 24px;">
            No transactions found matching criteria.
          </td>
        </tr>
      `;
    } else {
      tbody.innerHTML = displayData.map((tx) => `
        <tr data-tx-id="${escapeHtml(tx.tx_id)}">
          <td style="font-family: monospace; font-weight: 600;">${escapeHtml(tx.tx_id)}</td>
          <td style="font-family: monospace; font-size: 0.85rem; color: var(--accent-light);">${escapeHtml(tx.endpoint || 'Unspecified')}</td>
          <td style="font-weight: 600;">${escapeHtml(fmtAmount(tx.amount, tx.asset))}</td>
          <td style="color: var(--text-secondary); font-size: 0.85rem;">${escapeHtml(fmtDate(tx.logged_at))}</td>
          <td><span class="badge badge-success">verified</span></td>
        </tr>
      `).join('');
    }

    const viewAllBtn = document.getElementById('viewAllTxBtn');
    if (viewAllBtn) {
      if (data.length <= initialLimit) {
        viewAllBtn.style.display = 'none';
      } else {
        viewAllBtn.style.display = 'inline-block';
        viewAllBtn.textContent = isShowingAll ? 'Show Less' : 'View All Transactions';
      }
    }

    if (window.lucide) window.lucide.createIcons();
  }

  function updateStatCards() {
    const totalEl = document.getElementById('txStatTotal');
    const volumeEl = document.getElementById('txStatVolume');
    const shownEl = document.getElementById('txStatShown');
    const endpointsEl = document.getElementById('txStatEndpoints');
    const rejectedEl = document.getElementById('txStatRejected');

    if (totalEl) totalEl.textContent = overviewTotal.toLocaleString();
    if (shownEl) shownEl.textContent = allTransactions.length.toLocaleString();

    const distinctEndpoints = new Set(allTransactions.map((tx) => tx.endpoint || 'Unspecified'));
    if (endpointsEl) endpointsEl.textContent = distinctEndpoints.size.toLocaleString();

    // BUG FIX (post-audit): summed with plain `Number(tx.amount)` -- same
    // precision bug as fmtAmount above, just building the total instead of
    // formatting an existing one. `amount` is an arbitrary-precision
    // base-unit integer string; summing with BigInt and storing back as a
    // string (same pattern as db.js's sumAmounts / certificates.js's
    // totalsByAsset) keeps every digit intact before fmtAmount formats it.
    const totalsByAsset = {};
    for (const tx of allTransactions) {
      totalsByAsset[tx.asset] = addAmountStrings(totalsByAsset[tx.asset], tx.amount);
    }
    const parts = Object.entries(totalsByAsset).map(([asset, total]) => fmtAmount(total, asset));
    if (volumeEl) volumeEl.textContent = (parts.length ? parts.join(' · ') : '0') + ' loaded volume';

    if (rejectedEl) rejectedEl.textContent = rejectedCount.toLocaleString();
  }

  // BUG FIX (post-audit): transaction.html ships a fully-styled "Detail
  // Trace" modal (#txModal / #modalContent, see transaction.css) that
  // nothing ever opened -- clicking a row did nothing. The functions below
  // wire it up using data already loaded into allTransactions, so opening
  // the modal is instant and needs no extra network request.

  // Same lora.algokit.io explorer base pattern src/networks.js uses
  // server-side (NETWORKS[...].explorerBase) -- payment_logs.network is
  // stored as "algorand-testnet" / "algorand-mainnet" (see db.js), so a
  // simple substring check picks the right one without needing a new
  // server field just for this link.
  function explorerBaseFor(network) {
    return (network || '').toLowerCase().includes('mainnet')
      ? 'https://lora.algokit.io/mainnet'
      : 'https://lora.algokit.io/testnet';
  }

  function findTxById(txId) {
    return allTransactions.find((tx) => tx.tx_id === txId) || null;
  }

  function renderTxDetailHtml(tx) {
    const rows = [
      ['Transaction ID', tx.tx_id],
      ['Endpoint', tx.endpoint || 'Unspecified'],
      ['Amount', fmtAmount(tx.amount, tx.asset)],
      ['Network', tx.network || '—'],
      ['Payer Address', tx.payer_address || '—'],
      ['Paid To', tx.pay_to_address || '—'],
      ['Logged At', fmtDate(tx.logged_at)],
      ['Status', 'Verified'],
    ];

    const rowsHtml = rows.map(([label, value]) => `
      <div class="tx-detail-row">
        <span>${escapeHtml(label)}</span>
        <strong>${escapeHtml(value)}</strong>
      </div>
    `).join('');

    // metadata is a free-form JSON blob (see db.js's metadata column /
    // metadata-allowlist.js) -- pretty-print it when it parses, otherwise
    // show it as-is rather than hiding it.
    let metadataBlock = '';
    if (tx.metadata) {
      let pretty = tx.metadata;
      try {
        pretty = JSON.stringify(JSON.parse(tx.metadata), null, 2);
      } catch {
        // not JSON -- show the raw string
      }
      metadataBlock = `
        <div style="margin-top: 16px;">
          <div style="color: var(--text-secondary); font-size: 0.8rem; margin-bottom: 6px;">Metadata</div>
          <pre class="code-block" style="margin: 0; white-space: pre-wrap;">${escapeHtml(pretty)}</pre>
        </div>
      `;
    }

    const explorerUrl = `${explorerBaseFor(tx.network)}/transaction/${encodeURIComponent(tx.tx_id)}`;

    return `
      <div class="modal-header">
        <h3 style="font-size: 1.2rem; margin: 0;">Transaction Detail</h3>
        <button class="close-modal-btn" id="txModalCloseBtn" aria-label="Close">&times;</button>
      </div>
      <div>${rowsHtml}</div>
      ${metadataBlock}
      <div style="margin-top: 20px; text-align: right;">
        <a href="${explorerUrl}" target="_blank" rel="noopener" class="btn btn-secondary" style="font-size: 0.8rem; display: inline-flex; align-items: center; gap: 6px;">
          <i data-lucide="external-link" style="width: 14px; height: 14px;"></i> View on Explorer
        </a>
      </div>
    `;
  }

  function closeTxModal() {
    document.getElementById('txModal')?.classList.remove('active');
  }

  function openTxModal(tx) {
    const modal = document.getElementById('txModal');
    const content = document.getElementById('modalContent');
    if (!modal || !content) return;

    content.innerHTML = renderTxDetailHtml(tx);
    modal.classList.add('active');
    document.getElementById('txModalCloseBtn')?.addEventListener('click', closeTxModal);
    if (window.lucide) window.lucide.createIcons();
  }

  function setupTxModal() {
    const tbody = document.getElementById('txTableBody');
    const modal = document.getElementById('txModal');

    if (tbody) {
      tbody.addEventListener('click', (e) => {
        const row = e.target.closest('tr[data-tx-id]');
        if (!row) return;
        const tx = findTxById(row.getAttribute('data-tx-id'));
        if (tx) openTxModal(tx);
      });
    }

    if (modal) {
      // Only close on a direct click on the backdrop itself, not on
      // anything inside .modal-card (same guard admin.js's reassign
      // modal doesn't need since it uses separate cancel/close buttons,
      // but this modal's content is fully dynamic).
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeTxModal();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeTxModal();
    });
  }

  async function loadTransactions() {
    try {
      const [txRes, overviewRes] = await Promise.all([
        window.AuditPaySession.apiFetch(`/dashboard/transactions?limit=${PAGE_SIZE}&offset=0`),
        window.AuditPaySession.apiFetch('/dashboard/overview'),
      ]);

      if (!txRes.ok) {
        showToast('Could not load transactions (' + txRes.status + ')', 'warning');
        return;
      }
      const txData = await txRes.json();
      allTransactions = txData.transactions || [];
      overviewTotal = txData.total || allTransactions.length;

      if (overviewRes.ok) {
        const overview = await overviewRes.json();
        rejectedCount = overview.rejectedCount || 0;
      }

      populateEndpointFilter(allTransactions);
      updateStatCards();
      renderTable();
    } catch (err) {
      if (err && /Session expired/.test(err.message || '')) return;
      console.error('[transaction] failed to load transactions:', err);
      showToast('Could not reach the server to load transactions.', 'warning');
    }
  }

  function setupControls() {
    const searchInput = document.getElementById('txSearchInput');
    const endpointFilter = document.getElementById('txEndpointFilter');
    const sortOrder = document.getElementById('txSortOrder');
    const viewAllBtn = document.getElementById('viewAllTxBtn');
    const reloadBtn = document.getElementById('reloadTxBtn');
    const reloadIcon = document.getElementById('reloadIcon');

    if (searchInput) searchInput.addEventListener('input', () => renderTable());
    if (endpointFilter) endpointFilter.addEventListener('change', () => renderTable());
    if (sortOrder) sortOrder.addEventListener('change', () => renderTable());

    if (viewAllBtn) {
      viewAllBtn.addEventListener('click', () => {
        isShowingAll = !isShowingAll;
        renderTable();
      });
    }

    if (reloadBtn) {
      reloadBtn.addEventListener('click', async () => {
        if (reloadIcon) reloadIcon.style.transform = 'rotate(360deg)';
        await loadTransactions();
        setTimeout(() => {
          if (reloadIcon) reloadIcon.style.transform = 'none';
        }, 500);
        showToast('Transactions list updated!');
      });
    }

    // Export Dropdown
    const exportDropdownBtn = document.getElementById('exportDropdownBtn');
    const exportMenu = document.getElementById('exportMenu');
    const exportPdfBtn = document.getElementById('exportPdfBtn');
    const exportExcelBtn = document.getElementById('exportExcelBtn');

    if (exportDropdownBtn && exportMenu) {
      exportDropdownBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        exportMenu.style.display = exportMenu.style.display === 'block' ? 'none' : 'block';
      });

      document.addEventListener('click', () => {
        exportMenu.style.display = 'none';
      });
    }

    // Export Excel (.csv) -- real, currently-filtered/sorted data
    if (exportExcelBtn) {
      exportExcelBtn.addEventListener('click', () => {
        const data = getFilteredAndSortedData();
        let csv = 'Transaction_ID,Endpoint,Amount,Asset,Date & Time,Status\n';
        data.forEach(item => {
          csv += `"${item.tx_id}","${item.endpoint || 'Unspecified'}","${item.amount}","${item.asset || ''}","${fmtDate(item.logged_at)}","verified"\n`;
        });

        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `Transactions_Export_${new Date().toISOString().slice(0,10)}.csv`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        showToast('Exported to Excel (CSV) successfully!');
      });
    }

    // Export PDF -- same real data, printed via the browser's print dialog
    if (exportPdfBtn) {
      exportPdfBtn.addEventListener('click', () => {
        const data = getFilteredAndSortedData();
        let printWindow = window.open('', '_blank');
        if (!printWindow) {
          showToast('Please allow popups to export PDF', 'warning');
          return;
        }

        let rowsHtml = data.map(item => `
          <tr>
            <td style="padding: 8px; border: 1px solid #ddd; font-family: monospace;">${escapeHtml(item.tx_id)}</td>
            <td style="padding: 8px; border: 1px solid #ddd; font-family: monospace;">${escapeHtml(item.endpoint || 'Unspecified')}</td>
            <td style="padding: 8px; border: 1px solid #ddd;">${escapeHtml(fmtAmount(item.amount, item.asset))}</td>
            <td style="padding: 8px; border: 1px solid #ddd;">${escapeHtml(fmtDate(item.logged_at))}</td>
            <td style="padding: 8px; border: 1px solid #ddd; text-transform: uppercase; font-weight: bold;">verified</td>
          </tr>
        `).join('');

        printWindow.document.write(`
          <html>
            <head>
              <title>Transactions Report</title>
              <style>
                body { font-family: Arial, sans-serif; padding: 20px; color: #333; }
                h2 { color: #5b21b6; margin-bottom: 8px; }
                p { color: #666; font-size: 14px; margin-top: 0; }
                table { width: 100%; border-collapse: collapse; margin-top: 20px; font-size: 13px; }
                th { background-color: #f3f4f6; padding: 10px; border: 1px solid #ddd; text-align: left; }
              </style>
            </head>
            <body>
              <h2>Transactions Statement</h2>
              <p>Generated on: ${new Date().toLocaleString()}</p>
              <table>
                <thead>
                  <tr>
                    <th>Transaction_ID</th>
                    <th>Endpoint</th>
                    <th>Amount</th>
                    <th>Date & Time</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  ${rowsHtml}
                </tbody>
              </table>
              <script>
                window.onload = function() { window.print(); }
              </script>
            </body>
          </html>
        `);
        printWindow.document.close();
        showToast('Exporting PDF document...');
      });
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireUserSession()) return;

    initTheme();
    setupSidebar();
    setupControls();
    setupTxModal();
    loadTransactions();

    if (window.lucide) window.lucide.createIcons();
  });

})();
