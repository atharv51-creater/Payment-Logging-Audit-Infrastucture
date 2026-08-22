/* ==========================================================================
   AuditPay - Service Profile Script (profile.js)

   Shows real service identity instead of a fake, editable name/email/
   "member since" form. This backend has no user accounts (see src/db.js's
   `services` table) -- a company IS its wallet-bound service_name
   (src/services.js), so there is nothing to "edit" here: the registered
   address is what proves the identity, not a display name a company could
   type over itself. Real data comes from:

     - window.AuditPaySession.getSessionService() -- the service_name this
       browser tab is signed in as (session.js, set by POST /auth/login).
     - GET /services/:name -- PUBLIC, unauthenticated lookup (see
       src/routes/services.js) -- returns pay_to_address, registered_at,
       approved, approved_at, status. Public on purpose: anyone (a partner,
       an auditor) can confirm who a service_name is actually bound to.

   There used to be a "Password Protection" security card here. Removed --
   this system has no password auth at all (wallet-signature login only,
   see src/auth.js), so a password toggle was pure fiction with nothing
   behind it.
   ========================================================================== */

(function () {
  'use strict';

  function initTheme() {
    const savedTheme = localStorage.getItem('auditpay_theme') || 'dark';
    document.documentElement.setAttribute('data-theme', savedTheme);
  }

  // Same identity model as dashboard.js/wallet.js/etc: no email on this
  // backend, a company signs in as a wallet-authenticated service_name.
  function initials(serviceName) {
    let out = 'SV';
    const parts = (serviceName || '').trim().split(/[\s_-]+/).filter(Boolean);
    if (parts.length >= 2) {
      out = (parts[0][0] + parts[1][0]).toUpperCase();
    } else if (parts.length === 1 && parts[0].length >= 2) {
      out = parts[0].substring(0, 2).toUpperCase();
    } else if (parts.length === 1) {
      out = parts[0][0].toUpperCase();
    }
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

  function showAlert(message, tone) {
    const alertBox = document.getElementById('profileAlert');
    if (!alertBox) return;
    const bg = tone === 'error' ? 'var(--danger-bg)' : 'var(--info-bg)';
    const fg = tone === 'error' ? 'var(--danger)' : 'var(--info)';
    alertBox.style.display = 'block';
    alertBox.style.backgroundColor = bg;
    alertBox.style.color = fg;
    alertBox.style.border = `1px solid ${fg}`;
    alertBox.textContent = message;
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
    // registered_at / approved_at are stored as SQLite 'YYYY-MM-DD HH:MM:SS'
    // (UTC, no offset marker) -- same convention as dashboard.js's fmtDate.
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

  function renderIdentity(service) {
    const nameEl = document.getElementById('identityServiceName');
    const addrEl = document.getElementById('identityWalletAddress');
    const statusRow = document.getElementById('identityStatusRow');
    const heroName = document.getElementById('heroServiceName');
    const heroAvatar = document.getElementById('heroAvatar');
    const heroRegistered = document.getElementById('heroRegisteredAt');
    const heroStatusBadge = document.getElementById('heroStatusBadge');
    const publicLookupLink = document.getElementById('publicLookupLink');

    if (nameEl) nameEl.textContent = service.service_name;
    if (addrEl) {
      addrEl.textContent = truncateAddress(service.pay_to_address);
      addrEl.title = service.pay_to_address || '';
    }
    if (heroName) heroName.textContent = service.service_name;
    if (heroAvatar) heroAvatar.textContent = initials(service.service_name);
    if (heroRegistered) heroRegistered.textContent = fmtDate(service.registered_at);

    const { cls, label } = statusBadge(service.status);
    if (statusRow) {
      statusRow.innerHTML = `<span class="badge ${cls}">${escapeHtml(label)}</span>` +
        (service.approved_at ? ` <span style="font-size: 0.75rem; color: var(--text-secondary); margin-left: 6px;">since ${escapeHtml(fmtDate(service.approved_at))}</span>` : '');
    }
    if (heroStatusBadge) {
      heroStatusBadge.className = `badge ${cls}`;
      heroStatusBadge.textContent = label;
      heroStatusBadge.style.display = 'inline-block';
    }
    if (publicLookupLink) {
      publicLookupLink.href = `/services/${encodeURIComponent(service.service_name)}`;
      publicLookupLink.style.display = 'inline-block';
    }
  }

  function setupCopyButton() {
    const btn = document.getElementById('copyWalletBtn');
    const addrEl = document.getElementById('identityWalletAddress');
    if (!btn || !addrEl) return;

    btn.addEventListener('click', async () => {
      const full = addrEl.title || addrEl.textContent;
      if (!full || full === '—') return;
      try {
        await navigator.clipboard.writeText(full);
        const original = btn.innerHTML;
        btn.innerHTML = '<i data-lucide="check" style="width: 13px; height: 13px;"></i> Copied';
        if (window.lucide) window.lucide.createIcons();
        setTimeout(() => {
          btn.innerHTML = original;
          if (window.lucide) window.lucide.createIcons();
        }, 1500);
      } catch (err) {
        // Clipboard blocked (permissions, non-secure context) -- the
        // address is still selectable in the <code> element itself.
      }
    });
  }

  function setupSignOut(serviceName) {
    const btn = document.getElementById('signOutBtn');
    const statusText = document.getElementById('sessionStatusText');
    if (statusText) statusText.textContent = `Signed in as ${serviceName}`;
    if (!btn) return;
    btn.addEventListener('click', () => {
      window.AuditPaySession.clearUserSession();
      window.location.href = 'login.html';
    });
  }

  async function loadIdentity(serviceName) {
    try {
      const res = await fetch(`/services/${encodeURIComponent(serviceName)}`);
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        showAlert(body.error || `Could not load service identity (HTTP ${res.status})`, 'error');
        return;
      }
      const body = await res.json();
      renderIdentity(body.service);
    } catch (err) {
      console.error('[profile] failed to load service identity:', err);
      showAlert('Could not reach the server to load your service identity.', 'error');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (!window.AuditPaySession.requireUserSession()) return;

    const serviceName = window.AuditPaySession.getSessionService() || 'Service';

    initTheme();
    setupSidebar(serviceName);
    setupCopyButton();
    setupSignOut(serviceName);
    loadIdentity(serviceName);

    if (window.lucide) window.lucide.createIcons();
  });

})();
