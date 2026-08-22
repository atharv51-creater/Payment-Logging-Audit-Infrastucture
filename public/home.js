/* ==========================================================================
   AuditPay - Home & Platform Core Script (home.js)
   Fintech & Algorand Telemetry + Responsive Controls
   ========================================================================== */

(function () {
  'use strict';

  // --- Theme Controller ---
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
  }

  // --- Mobile Top Header Home Nav Toggle ---
  function setupMobileHomeNav() {
    const toggleBtn = document.getElementById('mobileHomeNavBtn');
    const navLinks = document.querySelector('.home-nav-links');

    if (toggleBtn && navLinks) {
      toggleBtn.addEventListener('click', () => {
        navLinks.classList.toggle('open');
        const isOpen = navLinks.classList.contains('open');
        toggleBtn.setAttribute('aria-expanded', isOpen);
      });

      // Close menu when clicking link on mobile
      navLinks.querySelectorAll('a').forEach(link => {
        link.addEventListener('click', () => {
          navLinks.classList.remove('open');
        });
      });
    }
  }

  // --- Mobile Sidebar Controls (App Pages) ---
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
  }

  // --- Algorand & Fintech Live Telemetry Engine ---
  function startAlgorandTelemetry() {
    let blockNum = 41892108;
    const blockEl = document.getElementById('telemetryBlockNum');
    const tpsEl = document.getElementById('telemetryTps');
    const timerEl = document.getElementById('telemetryBlockTime');

    if (blockEl) {
      setInterval(() => {
        blockNum++;
        blockEl.textContent = `#${blockNum.toLocaleString()}`;
        if (tpsEl) {
          const jitterTps = Math.floor(10400 + Math.random() * 800);
          tpsEl.textContent = `${jitterTps.toLocaleString()}`;
        }
      }, 2800); // Algorand ~2.8s block finality
    }

    if (timerEl) {
      let subSeconds = 0;
      setInterval(() => {
        subSeconds = (subSeconds + 0.1) % 2.8;
        timerEl.textContent = `${subSeconds.toFixed(1)}s`;
      }, 100);
    }
  }

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : String(str);
    return div.innerHTML;
  }

  // --- Toast Notification ---
  function showToast(message, type = 'success') {
    let container = document.getElementById('toastContainer');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toastContainer';
      container.className = 'toast-container';
      document.body.appendChild(container);
    }

    const toast = document.createElement('div');
    toast.className = `toast badge-${type}`;
    const icon = type === 'success' ? '✓' : type === 'warning' ? '⚠️' : 'ℹ';
    toast.innerHTML = `<span style="font-weight:700;">${icon}</span> <span>${message}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transform = 'translateX(100%)';
      setTimeout(() => toast.remove(), 300);
    }, 3500);
  }

  // --- Algorand Public Search Handler ---
  // Real Algorand mainnet identifier shapes: a 58-char base32 address, a
  // 52-char base32 transaction ID, or a plain-integer asset ID. No real
  // Algorand address ever starts with the literal string "ALGO" or "4A" --
  // those were never a valid detection rule.
  const ADDRESS_RE = /^[A-Z2-7]{58}$/;
  const TXID_RE = /^[A-Z2-7]{52}$/;
  const ASSET_ID_RE = /^\d+$/;
  const INDEXER_BASE = 'https://mainnet-idx.algonode.cloud';
  const EXPLORER_BASE = 'https://lora.algokit.io/mainnet';
  const MICROALGOS_PER_ALGO = 1_000_000;

  function fmtAlgo(microalgos) {
    if (microalgos == null) return '—';
    return `${(Number(microalgos) / MICROALGOS_PER_ALGO).toLocaleString(undefined, { maximumFractionDigits: 6 })} ALGO`;
  }

  function truncateMiddle(str) {
    return str.length > 20 ? `${str.slice(0, 12)}...${str.slice(-8)}` : str;
  }

  function resultCard({ query, kind, badge, bodyHtml, explorerPath }) {
    const explorerUrl = `${EXPLORER_BASE}/${explorerPath}`;
    return `
      <div class="card" style="margin-top: 24px; animation: slideInRight 0.3s ease;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px; flex-wrap: wrap; gap: 10px;">
          <h4 style="margin:0; font-size: 1.1rem; display: flex; align-items: center; gap: 8px;">
            <span>${escapeHtml(kind)}:</span>
            <span style="font-family: monospace; color: var(--algo-green);">${escapeHtml(truncateMiddle(query))}</span>
          </h4>
          ${badge}
        </div>
        ${bodyHtml}
        <div style="margin-top: 16px;">
          <a href="${explorerUrl}" target="_blank" rel="noopener" class="btn btn-primary" style="font-size: 0.85rem; padding: 8px 16px;">
            View on Algorand Explorer →
          </a>
        </div>
      </div>
    `;
  }

  function kv(label, value) {
    return `
      <div style="display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid var(--border-color); font-size: 0.85rem;">
        <span style="color: var(--text-secondary);">${escapeHtml(label)}</span>
        <strong style="font-family: monospace;">${escapeHtml(value)}</strong>
      </div>
    `;
  }

  async function lookupAddress(address) {
    const res = await fetch(`${INDEXER_BASE}/v2/accounts/${encodeURIComponent(address)}`);
    if (res.status === 400 || res.status === 404) return { notFound: true };
    if (!res.ok) throw new Error(`Indexer returned ${res.status}`);
    const { account } = await res.json();
    const bodyHtml = [
      kv('Balance', fmtAlgo(account.amount)),
      kv('Status', account.status || 'Offline'),
      kv('Assets Opted In', account['total-assets-opted-in'] ?? 0),
      kv('Apps Opted In', account['total-apps-opted-in'] ?? 0),
      kv('Assets Created', account['total-created-assets'] ?? 0),
      kv('Apps Created', account['total-created-apps'] ?? 0),
    ].join('');
    const badge = Number(account.amount) > 0
      ? '<span class="badge badge-success">● Active on Mainnet</span>'
      : '<span class="badge badge-warning">No mainnet balance found</span>';
    return { html: resultCard({ query: address, kind: 'Address', badge, bodyHtml, explorerPath: `account/${encodeURIComponent(address)}` }) };
  }

  async function lookupAsset(assetId) {
    const res = await fetch(`${INDEXER_BASE}/v2/assets/${encodeURIComponent(assetId)}`);
    if (res.status === 404) return { notFound: true };
    if (!res.ok) throw new Error(`Indexer returned ${res.status}`);
    const { asset } = await res.json();
    const p = asset.params || {};
    const bodyHtml = [
      kv('Name', p.name || 'Unnamed asset'),
      kv('Unit', p['unit-name'] || '—'),
      kv('Total Supply', p.total != null ? Number(p.total).toLocaleString() : '—'),
      kv('Decimals', p.decimals ?? 0),
      kv('Creator', p.creator ? truncateMiddle(p.creator) : '—'),
      kv('Default Frozen', p['default-frozen'] ? 'Yes' : 'No'),
    ].join('');
    return {
      html: resultCard({
        query: String(assetId),
        kind: 'Asset ID',
        badge: '<span class="badge badge-algo">● Algorand Standard Asset</span>',
        bodyHtml,
        explorerPath: `asset/${encodeURIComponent(assetId)}`,
      }),
    };
  }

  async function lookupTransaction(txId) {
    const res = await fetch(`${INDEXER_BASE}/v2/transactions/${encodeURIComponent(txId)}`);
    if (res.status === 404) return { notFound: true };
    if (!res.ok) throw new Error(`Indexer returned ${res.status}`);
    const { transaction: tx } = await res.json();
    const bodyHtml = [
      kv('Type', tx['tx-type'] || '—'),
      kv('Sender', tx.sender ? truncateMiddle(tx.sender) : '—'),
      kv('Confirmed Round', tx['confirmed-round'] ?? '—'),
      kv('Fee', fmtAlgo(tx.fee)),
    ].join('');
    return {
      html: resultCard({
        query: txId,
        kind: 'Transaction',
        badge: '<span class="badge badge-success">● Confirmed on Mainnet</span>',
        bodyHtml,
        explorerPath: `transaction/${encodeURIComponent(txId)}`,
      }),
    };
  }

  function setupSearch() {
    const searchBtn = document.getElementById('heroSearchBtn');
    const searchInput = document.getElementById('heroSearchInput');
    const searchResultArea = document.getElementById('searchResultArea');
    if (!searchBtn || !searchInput || !searchResultArea) return;

    let inFlight = false;

    const handleSearch = async () => {
      if (inFlight) return;
      const query = searchInput.value.trim();
      if (!query) {
        showToast('Please enter an Algorand address, ASA ID, or TX Hash', 'warning');
        return;
      }

      let lookup;
      if (ADDRESS_RE.test(query)) lookup = () => lookupAddress(query);
      else if (TXID_RE.test(query)) lookup = () => lookupTransaction(query);
      else if (ASSET_ID_RE.test(query)) lookup = () => lookupAsset(query);
      else {
        searchResultArea.style.display = 'block';
        searchResultArea.innerHTML = `
          <div class="card" style="margin-top: 24px;">
            <p style="font-size: 0.9rem; color: var(--text-secondary); margin: 0;">
              "${escapeHtml(query)}" doesn't look like an Algorand address (58 characters), transaction ID (52 characters), or asset ID (a number). AuditPay indexes Algorand only.
            </p>
          </div>
        `;
        return;
      }

      inFlight = true;
      const originalLabel = searchBtn.innerHTML;
      searchBtn.disabled = true;
      searchBtn.innerHTML = 'Searching…';
      searchResultArea.style.display = 'block';
      searchResultArea.innerHTML = '<div class="card" style="margin-top: 24px;"><p style="margin:0; color: var(--text-secondary);">Querying Algorand mainnet…</p></div>';

      try {
        const result = await lookup();
        if (result.notFound) {
          searchResultArea.innerHTML = `
            <div class="card" style="margin-top: 24px;">
              <p style="font-size: 0.9rem; color: var(--text-secondary); margin: 0;">
                Nothing found on Algorand Mainnet for <span style="font-family: monospace;">${escapeHtml(truncateMiddle(query))}</span>.
              </p>
            </div>
          `;
        } else {
          searchResultArea.innerHTML = result.html;
          if (window.lucide) window.lucide.createIcons();
          showToast('Lookup complete!', 'success');
        }
      } catch (err) {
        console.error('[home/search] lookup failed:', err);
        searchResultArea.innerHTML = `
          <div class="card" style="margin-top: 24px;">
            <p style="font-size: 0.9rem; color: var(--text-secondary); margin: 0;">
              Could not reach the Algorand indexer right now. Please try again in a moment.
            </p>
          </div>
        `;
      } finally {
        inFlight = false;
        searchBtn.disabled = false;
        searchBtn.innerHTML = originalLabel;
      }
    };

    searchBtn.addEventListener('click', handleSearch);
    searchInput.addEventListener('keypress', (e) => {
      if (e.key === 'Enter') handleSearch();
    });
  }

  // --- Contact Form ---
  function setupContactForm() {
    const form = document.getElementById('contactForm');
    if (form) {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        showToast('Thank you! Our Algorand Enterprise Security team will contact you within 15 minutes.', 'success');
        form.reset();
      });
    }
  }

  // --- Home Nav Active Link Selection ---
  function setupNavActiveState() {
    const links = document.querySelectorAll('.home-nav-link');
    if (!links.length) return;

    links.forEach(link => {
      link.addEventListener('click', function () {
        links.forEach(l => l.classList.remove('active'));
        this.classList.add('active');
      });
    });

    // Update active link on scroll when sections come into view
    const sections = document.querySelectorAll('section[id]');
    if ('IntersectionObserver' in window && sections.length) {
      const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            const id = entry.target.getAttribute('id');
            links.forEach(l => {
              if (l.getAttribute('href') === `#${id}`) {
                l.classList.add('active');
              } else {
                l.classList.remove('active');
              }
            });
          }
        });
      }, { threshold: 0.3 });

      sections.forEach(sec => observer.observe(sec));
    }
  }

  // Initialize DOM
  document.addEventListener('DOMContentLoaded', () => {
    initTheme();
    setupMobileHomeNav();
    setupNavActiveState();
    setupSidebar();
    startAlgorandTelemetry();
    setupSearch();
    setupContactForm();

    const themeBtn = document.getElementById('themeToggleBtn');
    if (themeBtn) {
      themeBtn.addEventListener('click', toggleTheme);
    }

    if (window.lucide) {
      window.lucide.createIcons();
    }
  });

})();
