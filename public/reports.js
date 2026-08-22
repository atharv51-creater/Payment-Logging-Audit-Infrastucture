/* ==========================================================================
   AuditPay - Reports & Certificates Script (reports.js)

   This page exposes backend capability that had NO UI anywhere before:

     - GET /dashboard/certificates -- session-authed, list of every
       certificate this service has generated (src/routes/dashboard.js).
     - GET /dashboard/endpoints -- session-authed, per-endpoint call counts
       and per-asset totals (src/routes/dashboard.js).
     - GET /audit/lookup?txId=... -- FREE, public, single-transaction
       receipt lookup (src/routes/audit.js).
     - GET /audit/report -- FREE for your own service, session-authed,
       full-ledger export with unfiltered metadata (src/routes/audit.js).
     - GET /audit/certificate -- generates + anchors a NEW certificate.
       Gated by x402 payment ($0.10 USDC, see the "GET /audit/certificate"
       entry in src/server.js's protectedRoutes). setupGenerate() below
       checks window.AuditPayX402 (wired by client/src/pages/reports.js,
       built from client/ into js/reports.js) and pays the 402
       automatically when a wallet is connected -- built and verified
       against a real Pera/Defly 402 -> sign -> retry round trip (see the
       CAVEAT comment on signRawTransactions in client/src/wallet-connect.js
       for what that verification covered). If no wallet is connected, this
       shows the real 402 terms honestly instead of pretending the button
       completes a purchase it can't -- generating one for real also still
       works from the CLI: `npm run test-client -- "/audit/certificate?...`
       (see scripts/test-client.js) or scripts/test-report.js for the free
       full-ledger path.

   Date-range presets (Last 30 days / This quarter / This year / All time)
   and the per-certificate/per-result Share button are ported 1:1 from the
   archived React dashboard's ReportsPage.jsx (applyPreset() and
   <ShareButton>) -- same semantics, plain DOM instead of JSX.

   Certificate/endpoint totals reuse the same BigInt-safe amount formatting
   as the server's own certificate-view.js (KNOWN_DECIMALS) -- `amount` is
   an arbitrary-precision base-unit integer string, and plain
   Number(amount) loses precision past 2^53 base units.
   ========================================================================== */

(function () {
  'use strict';

  const KNOWN_DECIMALS = { USDC: 6 };
  const NETWORK_PREF_KEY = 'auditpay_report_network';

  function initTheme() {
    const savedTheme = localStorage.getItem('auditpay_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
  }

  function initials(serviceName) {
    let out = 'SV';
    const parts = (serviceName || '').trim().split(/[\s_-]+/).filter(Boolean);
    if (parts.length >= 2) out = (parts[0][0] + parts[1][0]).toUpperCase();
    else if (parts.length === 1 && parts[0].length >= 2) out = parts[0].substring(0, 2).toUpperCase();
    else if (parts.length === 1) out = parts[0][0].toUpperCase();
    return out;
  }

  function updateSidebarUserProfile(serviceName) {
    const avatarEl = document.getElementById('sidebarAvatar');
    const nameEl = document.getElementById('sidebarUserName');
    const emailEl = document.getElementById('sidebarUserEmail');
    if (avatarEl) avatarEl.textContent = initials(serviceName);
    if (nameEl) nameEl.textContent = serviceName;
    if (emailEl) emailEl.textContent = 'Signed in via wallet';
  }

  function setupSidebar(serviceName) {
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
    updateSidebarUserProfile(serviceName);
  }

  // Shared by the tab strip itself and by the header "Generate Report"
  // shortcut button (setupHeaderGenerateButton) below, so there's one
  // source of truth for what "switch to tab X" means.
  function activateTab(tabId) {
    const btns = document.querySelectorAll('.report-tabs .tab-btn');
    const panes = document.querySelectorAll('.tab-pane');
    btns.forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === tabId));
    panes.forEach((p) => p.classList.toggle('active', p.id === tabId));
  }

  function setupTabs() {
    const btns = document.querySelectorAll('.report-tabs .tab-btn');
    btns.forEach((btn) => {
      btn.addEventListener('click', () => activateTab(btn.getAttribute('data-tab')));
    });
  }

  // Top-bar shortcut -- always visible regardless of which tab is active,
  // so generating a certificate/report doesn't require first discovering
  // the "Generate Certificate" tab. Jumps straight there and focuses the
  // first field.
  function setupHeaderGenerateButton() {
    const btn = document.getElementById('headerGenerateReportBtn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      activateTab('tabGenerate');
      document.getElementById('tabGenerate')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      document.getElementById('genService')?.focus();
    });
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  function fmtDate(isoLike) {
    // logged_at / generated_at are stored as SQLite 'YYYY-MM-DD HH:MM:SS'
    // (UTC, no offset marker) -- same convention as dashboard.js/transaction.js.
    if (!isoLike) return '—';
    const d = new Date(isoLike.includes('T') ? isoLike : isoLike.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return isoLike;
    return d.toISOString().slice(0, 16).replace('T', ' ');
  }

  function truncateAddress(addr) {
    if (!addr) return '—';
    if (addr.length <= 16) return addr;
    return `${addr.slice(0, 10)}...${addr.slice(-8)}`;
  }

  function truncateId(id) {
    if (!id) return '—';
    return id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-6)}` : id;
  }

  // Ported from ReportsPage.jsx's isoDate() -- local YYYY-MM-DD for a date
  // input's value, same as toISOString().slice(0, 10).
  function isoDate(d) {
    return d.toISOString().slice(0, 10);
  }

  // Mirrors src/certificate-view.js's formatAmount exactly: `amount` is an
  // arbitrary-precision base-unit integer string, so scaling has to be
  // done with BigInt, not Number, or large totals silently lose precision.
  function formatAmount(amount, asset) {
    const key = typeof asset === 'string' ? asset.trim().toUpperCase() : asset;
    const decimals = KNOWN_DECIMALS[key];
    if (decimals == null) return `${amount} ${asset}`;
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
      return `${sign}${whole.toLocaleString()}${fraction ? '.' + fraction : ''} ${asset}`;
    } catch {
      return `${amount} ${asset}`;
    }
  }

  function fmtTotalsByAsset(totalsByAsset) {
    const entries = Object.entries(totalsByAsset || {});
    if (entries.length === 0) return '—';
    return entries.map(([asset, amount]) => formatAmount(amount, asset)).join(', ');
  }

  function downloadBlob(content, filename, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // ------------------------------------------------------------------------
  // Stat row (GET /dashboard/overview -- same source dashboard.html uses)
  // ------------------------------------------------------------------------
  async function loadStats() {
    try {
      const res = await window.AuditPaySession.apiFetch('/dashboard/overview');
      if (!res.ok) return;
      const data = await res.json();
      const certEl = document.getElementById('repStatCertificates');
      const txEl = document.getElementById('repStatTransactions');
      const epEl = document.getElementById('repStatEndpoints');
      if (certEl) certEl.textContent = data.certificateCount ?? '0';
      if (txEl) txEl.textContent = data.transactionCount ?? '0';
      if (epEl) epEl.textContent = data.endpointCount ?? '0';
    } catch (err) {
      console.error('[reports] failed to load overview stats:', err);
    }
  }

  // ------------------------------------------------------------------------
  // Certificate Library (GET /dashboard/certificates)
  // ------------------------------------------------------------------------
  async function loadCertificates() {
    const tbody = document.getElementById('certTbody');
    if (!tbody) return;
    try {
      const res = await window.AuditPaySession.apiFetch('/dashboard/certificates');
      if (!res.ok) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color: var(--danger); padding: 24px;">Could not load certificates (HTTP ${res.status}).</td></tr>`;
        return;
      }
      const { certificates } = await res.json();
      if (!certificates || certificates.length === 0) {
        tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color: var(--text-secondary); padding: 24px;">No certificates generated yet -- use the "Generate Certificate" tab to create your first one.</td></tr>`;
        return;
      }
      tbody.innerHTML = certificates.map((c) => `
        <tr>
          <td style="font-family: monospace; font-weight: 600;" title="${escapeHtml(c.id)}">${escapeHtml(truncateId(c.id))}</td>
          <td style="font-size: 0.85rem; color: var(--text-secondary);">${escapeHtml(c.dateFrom || 'All time')} → ${escapeHtml(c.dateTo || 'now')}</td>
          <td><span class="badge ${c.network && c.network.includes('mainnet') ? 'badge-algo' : 'badge-info'}">${escapeHtml(c.network || 'testnet')}</span></td>
          <td style="font-weight: 600;">${escapeHtml(String(c.transactionCount))}</td>
          <td style="font-size: 0.85rem; color: var(--text-secondary);">${escapeHtml(fmtDate(c.generatedAt))}</td>
          <td>
            <div class="cert-link-row">
              <a class="cert-link-chip" href="${escapeHtml(c.viewUrl)}" target="_blank" rel="noreferrer">View</a>
              <a class="cert-link-chip" href="${escapeHtml(c.pdfUrl)}" target="_blank" rel="noreferrer">PDF</a>
              <a class="cert-link-chip" href="${escapeHtml(c.csvUrl)}" target="_blank" rel="noreferrer">CSV</a>
              <a class="cert-link-chip" href="${escapeHtml(c.verifyPageUrl)}" target="_blank" rel="noreferrer">Verify</a>
              <button type="button" class="cert-link-chip" data-share-url="${escapeHtml(c.verifyPageUrl)}">Share</button>
            </div>
          </td>
        </tr>
      `).join('');
    } catch (err) {
      console.error('[reports] failed to load certificates:', err);
      tbody.innerHTML = `<tr><td colspan="6" style="text-align:center; color: var(--danger); padding: 24px;">Could not reach the server.</td></tr>`;
    }
  }

  // ------------------------------------------------------------------------
  // Endpoint Breakdown (GET /dashboard/endpoints)
  // ------------------------------------------------------------------------
  async function loadEndpoints() {
    const tbody = document.getElementById('endpointTbody');
    if (!tbody) return;
    try {
      const res = await window.AuditPaySession.apiFetch('/dashboard/endpoints');
      if (!res.ok) {
        tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color: var(--danger); padding: 24px;">Could not load endpoint data (HTTP ${res.status}).</td></tr>`;
        return;
      }
      const { endpoints } = await res.json();
      if (!endpoints || endpoints.length === 0) {
        tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color: var(--text-secondary); padding: 24px;">No logged calls yet.</td></tr>`;
        return;
      }
      tbody.innerHTML = endpoints.map((ep) => `
        <tr>
          <td style="font-family: monospace; font-size: 0.85rem; color: var(--accent-light);">${escapeHtml(ep.endpoint)}</td>
          <td style="font-weight: 600;">${escapeHtml(String(ep.callCount))}</td>
          <td style="font-size: 0.85rem;">${escapeHtml(fmtTotalsByAsset(ep.totalsByAsset))}</td>
        </tr>
      `).join('');
    } catch (err) {
      console.error('[reports] failed to load endpoints:', err);
      tbody.innerHTML = `<tr><td colspan="3" style="text-align:center; color: var(--danger); padding: 24px;">Could not reach the server.</td></tr>`;
    }
  }

  // ------------------------------------------------------------------------
  // Audit Tools -- free lookup + free full-ledger export
  // ------------------------------------------------------------------------
  function renderResultPanel(el, rows, tone) {
    el.className = `result-panel ${tone === 'error' ? 'result-error' : 'result-info'}`;
    el.innerHTML = rows.map(([label, value]) => `
      <div class="result-row">
        <span class="result-label">${escapeHtml(label)}</span>
        <span class="result-value">${value}</span>
      </div>
    `).join('');
  }

  // ------------------------------------------------------------------------
  // Share button -- ported 1:1 from ReportsPage.jsx's <ShareButton>: try the
  // Web Share API first (native share sheet on mobile/supported browsers),
  // fall back to copying the link to the clipboard, and silently no-op if
  // both are unavailable/blocked (the link is still visible/clickable in
  // the row itself either way).
  // ------------------------------------------------------------------------
  async function shareLink(url, btn) {
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({ title: 'Audit certificate', url });
        return;
      } catch {
        // User backed out of the share sheet, or the platform rejected it --
        // fall through to copy so the click still does something useful.
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      const original = btn.textContent;
      btn.textContent = 'Copied';
      btn.classList.add('rp-share-copied');
      setTimeout(() => {
        btn.textContent = original;
        btn.classList.remove('rp-share-copied');
      }, 1500);
    } catch {
      // Clipboard write blocked (permissions, non-secure context) -- link
      // is still selectable in the row, so this isn't a dead end.
    }
  }

  // Delegated click handler so this covers both the certificate library
  // rows (re-rendered on every loadCertificates()) and the one-off
  // "just generated" result panel, without re-binding listeners each time.
  // data-share-url values are server-relative paths (e.g. "/verify.html?id=...",
  // same shape as every other link on this page) -- resolved against
  // location.origin here so the shared/copied link is actually absolute
  // and usable by whoever receives it, not just this tab.
  function setupShareButtons() {
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-share-url]');
      if (!btn) return;
      const absoluteUrl = new URL(btn.getAttribute('data-share-url'), window.location.origin).toString();
      shareLink(absoluteUrl, btn);
    });
  }

  function setupLookup() {
    const input = document.getElementById('lookupTxId');
    const btn = document.getElementById('lookupBtn');
    const resultEl = document.getElementById('lookupResult');
    if (!btn || !input || !resultEl) return;

    async function runLookup() {
      const txId = input.value.trim();
      if (!txId) {
        resultEl.className = 'result-panel result-error';
        resultEl.textContent = 'Enter a transaction ID first.';
        return;
      }
      resultEl.className = 'result-panel';
      resultEl.textContent = 'Looking up…';
      try {
        const res = await fetch(`/audit/lookup?txId=${encodeURIComponent(txId)}`);
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          resultEl.className = 'result-panel result-error';
          resultEl.textContent = body.error || `No receipt found (HTTP ${res.status}).`;
          return;
        }
        const r = body.receipt;
        renderResultPanel(resultEl, [
          ['Service', escapeHtml(r.serviceName)],
          ['Payer', escapeHtml(truncateAddress(r.payerAddress))],
          ['Amount', escapeHtml(formatAmount(r.amount, r.asset))],
          ['Network', escapeHtml(r.network)],
          ['Logged at', escapeHtml(fmtDate(r.loggedAt))],
          ['Verify on-chain', `<a href="${escapeHtml(r.verifyUrl)}" target="_blank" rel="noreferrer" style="color: var(--accent-light);">Open explorer →</a>`],
        ], 'info');
      } catch (err) {
        console.error('[reports] lookup failed:', err);
        resultEl.className = 'result-panel result-error';
        resultEl.textContent = 'Could not reach the server.';
      }
    }

    btn.addEventListener('click', runLookup);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') runLookup(); });
  }

  function setupExportLedger() {
    const btn = document.getElementById('exportLedgerBtn');
    const resultEl = document.getElementById('exportLedgerResult');
    if (!btn || !resultEl) return;

    btn.addEventListener('click', async () => {
      resultEl.className = 'result-panel';
      resultEl.textContent = 'Building your export…';
      try {
        const res = await window.AuditPaySession.apiFetch('/audit/report');
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
          resultEl.className = 'result-panel result-error';
          resultEl.textContent = body.error || `Could not export ledger (HTTP ${res.status}).`;
          return;
        }
        const filename = `${body.service || 'ledger'}-full-report-${new Date().toISOString().slice(0, 10)}.json`;
        downloadBlob(JSON.stringify(body, null, 2), filename, 'application/json');
        renderResultPanel(resultEl, [
          ['Service', escapeHtml(body.service)],
          ['Transactions exported', escapeHtml(String(body.transactionCount))],
          ['Totals by asset', escapeHtml(fmtTotalsByAsset(body.totalsByAsset))],
          ['File', escapeHtml(filename)],
        ], 'info');
      } catch (err) {
        console.error('[reports] ledger export failed:', err);
        resultEl.className = 'result-panel result-error';
        resultEl.textContent = 'Could not reach the server.';
      }
    });
  }

  // ------------------------------------------------------------------------
  // Generate Certificate (GET /audit/certificate -- x402-paid, $0.10 USDC)
  // ------------------------------------------------------------------------
  function setupNetworkVisibility() {
    const group = document.getElementById('genNetworkGroup');
    const select = document.getElementById('genNetwork');
    if (!select) return;
    fetch('/health').then((r) => r.json()).then((d) => {
      const mainnetOption = select.querySelector('option[value="mainnet"]');
      if (!d || !d.mainnetEnabled) {
        if (mainnetOption) mainnetOption.remove();
        if (group) group.style.display = 'none';
      } else {
        select.value = localStorage.getItem(NETWORK_PREF_KEY) || 'testnet';
      }
    }).catch(() => {
      const mainnetOption = select.querySelector('option[value="mainnet"]');
      if (mainnetOption) mainnetOption.remove();
    });
  }

  function buildCliHint(params) {
    const qs = new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v)));
    return `npm run test-client -- "/audit/certificate?${qs.toString()}"`;
  }

  // Ported 1:1 from ReportsPage.jsx's applyPreset(): sets From/To to a
  // computed range and marks the matching preset button active. Typing in
  // either date field manually clears the active-preset highlight (the
  // dates and the preset buttons stay in sync, but neither fights the
  // other for control).
  function setupDatePresets() {
    const container = document.getElementById('genPresets');
    const fromInput = document.getElementById('genFrom');
    const toInput = document.getElementById('genTo');
    if (!container || !fromInput || !toInput) return;

    function setActivePreset(preset) {
      container.querySelectorAll('.rp-preset').forEach((b) => {
        b.classList.toggle('rp-preset-active', b.getAttribute('data-preset') === preset);
      });
    }

    function applyPreset(preset) {
      setActivePreset(preset);
      const today = new Date();
      if (preset === '30d') {
        const start = new Date(today);
        start.setDate(start.getDate() - 30);
        fromInput.value = isoDate(start);
        toInput.value = isoDate(today);
      } else if (preset === 'quarter') {
        const start = new Date(today.getFullYear(), Math.floor(today.getMonth() / 3) * 3, 1);
        fromInput.value = isoDate(start);
        toInput.value = isoDate(today);
      } else if (preset === 'year') {
        fromInput.value = isoDate(new Date(today.getFullYear(), 0, 1));
        toInput.value = isoDate(today);
      } else {
        fromInput.value = '';
        toInput.value = '';
      }
    }

    container.querySelectorAll('.rp-preset').forEach((btn) => {
      btn.addEventListener('click', () => applyPreset(btn.getAttribute('data-preset')));
    });
    fromInput.addEventListener('input', () => setActivePreset(null));
    toInput.addEventListener('input', () => setActivePreset(null));
  }

  function setupGenerate(serviceName) {
    const serviceInput = document.getElementById('genService');
    const fromInput = document.getElementById('genFrom');
    const toInput = document.getElementById('genTo');
    const assetSelect = document.getElementById('genAsset');
    const networkSelect = document.getElementById('genNetwork');
    const btn = document.getElementById('genSubmitBtn');
    const resultEl = document.getElementById('genResult');
    if (!btn || !resultEl) return;

    if (serviceInput && !serviceInput.value) serviceInput.value = serviceName;

    btn.addEventListener('click', async () => {
      const service = (serviceInput?.value || '').trim();
      if (!service) {
        resultEl.className = 'result-panel result-error';
        resultEl.textContent = 'Service name is required.';
        return;
      }
      const params = {
        service,
        from: fromInput?.value || '',
        to: toInput?.value || '',
        asset: assetSelect?.value || '',
        network: networkSelect?.value || 'testnet',
      };
      const qs = new URLSearchParams(Object.fromEntries(Object.entries(params).filter(([, v]) => v)));

      // If client/src/pages/reports.js has been built and a wallet is
      // connected (see window.AuditPayX402, wired by that module), pay the
      // 402 automatically instead of falling through to the CLI hint below.
      // Absent or unconnected -- e.g. the client hasn't been rebuilt yet --
      // this is exactly the plain fetch() this page already used.
      const walletConnected = window.AuditPayX402 && window.AuditPayX402.isConnected();
      const fetchFn = walletConnected ? window.AuditPayX402.payFetch : fetch;

      resultEl.className = 'result-panel';
      resultEl.textContent = walletConnected ? 'Contacting the server… your wallet may prompt for approval.' : 'Contacting the server…';
      btn.disabled = true;
      try {
        const res = await fetchFn(`/audit/certificate?${qs.toString()}`);
        const body = await res.json().catch(() => ({}));

        if (res.status === 201 || res.ok) {
          renderResultPanel(resultEl, [
            ['Certificate ID', escapeHtml(truncateId(body.certificateId))],
            ['Transactions', escapeHtml(String(body.transactionCount))],
            ['Totals by asset', escapeHtml(fmtTotalsByAsset(body.totalsByAsset))],
            ['Network', escapeHtml(body.network)],
            ['View', `<a href="${escapeHtml(body.verifyPageUrl)}" target="_blank" rel="noreferrer" style="color: var(--accent-light);">Open certificate →</a>`],
            ['Downloads', `
              <a class="cert-link-chip" href="${escapeHtml(body.pdfUrl)}" target="_blank" rel="noreferrer">PDF</a>
              <a class="cert-link-chip" href="${escapeHtml(body.csvUrl)}" target="_blank" rel="noreferrer">CSV</a>
            `],
            ['Share', `<button type="button" class="cert-link-chip" data-share-url="${escapeHtml(body.liveVerifyUrl || body.verifyPageUrl)}">Share</button>`],
          ], 'info');
          loadCertificates();
          loadStats();
          return;
        }

        if (res.status === 402) {
          // Real 402 from the x402 payment middleware. If a wallet was
          // connected, window.AuditPayX402.payFetch already tried to pay
          // it automatically and still came back unpaid -- most likely the
          // wallet prompt was rejected/cancelled, or the connected wallet
          // has no funds. If no wallet was connected, this dashboard just
          // has no payment client wired up for this request; show the terms
          // honestly instead of a generic failure either way.
          const priceHint = body?.accepts?.[0]?.price || body?.error || '$0.10 USDC';
          resultEl.className = 'result-panel result-info';
          resultEl.innerHTML = `
            <div class="result-row"><span class="result-label">Status</span><span class="result-value">402 Payment Required</span></div>
            <div class="result-row"><span class="result-label">Price</span><span class="result-value">${escapeHtml(String(priceHint))}</span></div>
            <p style="margin-top: 12px; font-size: 0.8rem; color: var(--text-secondary); line-height: 1.5;">
              ${walletConnected
                ? 'The connected wallet didn\'t complete this payment (rejected, or insufficient funds/testnet USDC). Try again, or use the CLI instead:'
                : 'Connect a wallet above to pay automatically, or run this from the project root with a funded testnet wallet:'}
            </p>
            <pre style="margin-top: 8px; padding: 10px; background: var(--bg-card); border-radius: 6px; font-size: 0.75rem; overflow-x: auto;">${escapeHtml(buildCliHint(params))}</pre>
          `;
          return;
        }

        resultEl.className = 'result-panel result-error';
        resultEl.textContent = body.error || `Could not generate certificate (HTTP ${res.status}).`;
      } catch (err) {
        console.error('[reports] certificate generation failed:', err);
        resultEl.className = 'result-panel result-error';
        resultEl.textContent = 'Could not reach the server.';
      } finally {
        btn.disabled = false;
      }
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireUserSession()) return;

    const serviceName = window.AuditPaySession.getSessionService() || 'Service';

    initTheme();
    setupSidebar(serviceName);
    setupTabs();
    loadStats();
    loadCertificates();
    loadEndpoints();
    setupLookup();
    setupExportLedger();
    setupNetworkVisibility();
    setupDatePresets();
    setupShareButtons();
    setupGenerate(serviceName);
    setupHeaderGenerateButton();

    if (window.lucide) window.lucide.createIcons();
  });

})();
