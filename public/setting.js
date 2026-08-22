/* ==========================================================================
   AuditPay - Settings Script (setting.js)

   Two tabs, both real:

     - Preferences: theme + language (i18n.js, unchanged), plus a
       certificate-network default (testnet/mainnet, localStorage-
       persisted) that reports.js actually reads on load -- only shown when
       GET /health reports mainnetEnabled, same guard the certificate form
       on the Reports page uses.
     - Account & Security: real identity via GET /services/:name (public
       lookup, same as profile.js), a working Sign Out, and an honest
       explanation of how re-binding a wallet actually works on this
       backend (admin-mediated, never a self-service field -- see
       src/routes/admin.js's reassign endpoint).

   No "Edit Profile" (name/email/company/business type), no "Account"
   username/email/phone fields, no "Notifications" toggles -- none of that
   has a backend. This system has no user accounts, no email field in the
   schema, and no notification delivery mechanism of any kind, so those
   were fake controls that saved to nowhere.
   ========================================================================== */

(function () {
  'use strict';

  const NETWORK_PREF_KEY = 'auditpay_report_network';

  function updateThemeButtons(theme) {
    const darkBtn = document.getElementById('prefThemeDark');
    const lightBtn = document.getElementById('prefThemeLight');
    if (!darkBtn || !lightBtn) return;
    if (theme === 'dark') {
      darkBtn.classList.remove('btn-secondary'); darkBtn.classList.add('btn-primary');
      lightBtn.classList.remove('btn-primary'); lightBtn.classList.add('btn-secondary');
    } else {
      lightBtn.classList.remove('btn-secondary'); lightBtn.classList.add('btn-primary');
      darkBtn.classList.remove('btn-primary'); darkBtn.classList.add('btn-secondary');
    }
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('auditpay_theme', theme);
    updateThemeButtons(theme);
  }

  function initTheme() {
    const savedTheme = localStorage.getItem('auditpay_theme') || 'dark';
    applyTheme(savedTheme);
    const darkBtn = document.getElementById('prefThemeDark');
    const lightBtn = document.getElementById('prefThemeLight');
    if (darkBtn) darkBtn.addEventListener('click', () => { applyTheme('dark'); showToast('Dark mode enabled'); });
    if (lightBtn) lightBtn.addEventListener('click', () => { applyTheme('light'); showToast('Light mode enabled'); });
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

  function truncateAddress(addr) {
    if (!addr) return '—';
    if (addr.length <= 16) return addr;
    return `${addr.slice(0, 10)}...${addr.slice(-8)}`;
  }

  function fmtDate(isoLike) {
    if (!isoLike) return '—';
    const d = new Date(isoLike.includes('T') ? isoLike : isoLike.replace(' ', 'T') + 'Z');
    if (isNaN(d.getTime())) return isoLike;
    return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
  }

  function statusBadge(status) {
    if (status === 'approved') return { cls: 'badge-success', label: 'Approved' };
    if (status === 'blocked') return { cls: 'badge-danger', label: 'Blocked' };
    return { cls: 'badge-warning', label: 'Pending review' };
  }

  function setupTabs() {
    const btns = document.querySelectorAll('.tab-btn');
    const panes = document.querySelectorAll('.tab-pane');
    btns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-tab');
        btns.forEach((b) => b.classList.remove('active'));
        panes.forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        document.getElementById(target)?.classList.add('active');
      });
    });
  }

  function setupLanguagePref() {
    const select = document.getElementById('prefLanguage');
    if (!select) return;
    const savedLang = localStorage.getItem('auditpay_language') || 'en-US';
    select.value = savedLang;
    select.addEventListener('change', (e) => {
      const lang = e.target.value;
      localStorage.setItem('auditpay_language', lang);
      if (window.applyLanguage) window.applyLanguage(lang);
      showToast('Website language updated!');
    });
  }

  // Certificate-network preference -- real in the sense that reports.js
  // actually reads NETWORK_PREF_KEY as its starting network. Only shown
  // when the server has mainnet turned on at all (GET /health), same as
  // the network toggle on the Reports page -- there's nothing to switch to
  // otherwise (see acceptsFor() in src/server.js).
  function setupNetworkPref() {
    const group = document.getElementById('prefNetworkGroup');
    const testnetBtn = document.getElementById('prefNetworkTestnet');
    const mainnetBtn = document.getElementById('prefNetworkMainnet');
    if (!group || !testnetBtn || !mainnetBtn) return;

    function reflect(network) {
      [testnetBtn, mainnetBtn].forEach((btn) => {
        const active = btn.dataset.network === network;
        btn.classList.toggle('btn-primary', active);
        btn.classList.toggle('btn-secondary', !active);
      });
    }

    function select(network) {
      localStorage.setItem(NETWORK_PREF_KEY, network);
      reflect(network);
      showToast(`Default certificate network set to ${network}`);
    }

    testnetBtn.addEventListener('click', () => select('testnet'));
    mainnetBtn.addEventListener('click', () => select('mainnet'));

    fetch('/health').then((r) => r.json()).then((d) => {
      if (d && d.mainnetEnabled) {
        group.style.display = 'block';
        reflect(localStorage.getItem(NETWORK_PREF_KEY) || 'testnet');
      }
    }).catch(() => {
      // /health unreachable -- leave the group hidden, matching the
      // testnet-only fallback used elsewhere (dashboard.js, reports.js).
    });
  }

  function renderAccountCard(service) {
    const nameEl = document.getElementById('acctServiceName');
    const addrEl = document.getElementById('acctWalletAddress');
    const statusEl = document.getElementById('acctStatusBadge');
    const registeredEl = document.getElementById('acctRegisteredAt');

    if (nameEl) nameEl.textContent = service.service_name;
    if (addrEl) {
      addrEl.textContent = truncateAddress(service.pay_to_address);
      addrEl.title = service.pay_to_address || '';
    }
    if (registeredEl) registeredEl.textContent = fmtDate(service.registered_at);
    if (statusEl) {
      const { cls, label } = statusBadge(service.status);
      statusEl.innerHTML = `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
    }
  }

  async function loadAccountCard(serviceName) {
    try {
      const res = await fetch(`/services/${encodeURIComponent(serviceName)}`);
      if (!res.ok) return; // Non-fatal here -- the Account tab just stays at its loading dashes.
      const body = await res.json();
      renderAccountCard(body.service);
    } catch (err) {
      console.error('[setting] failed to load service identity:', err);
    }
  }

  function setupSignOut(serviceName) {
    const btn = document.getElementById('signOutBtn');
    const label = document.getElementById('sessSignedInAs');
    if (label) label.textContent = `Signed in as ${serviceName}`;
    if (!btn) return;
    btn.addEventListener('click', () => {
      window.AuditPaySession.clearUserSession();
      window.location.href = 'login.html';
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireUserSession()) return;

    const serviceName = window.AuditPaySession.getSessionService() || 'Service';

    initTheme();
    setupSidebar(serviceName);
    setupTabs();
    setupLanguagePref();
    setupNetworkPref();
    setupSignOut(serviceName);
    loadAccountCard(serviceName);

    if (window.lucide) window.lucide.createIcons();
  });

})();
