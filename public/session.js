/* ==========================================================================
   AuditPay - Shared Session Helper (session.js)

   Every dashboard page (dashboard/wallet/transaction/fraud/admin) needs to
   talk to the real backend in src/routes/*.js. This file is the one place
   that knows HOW to do that, so page scripts never touch fetch() headers
   or session storage keys directly:

     - User pages (dashboard, wallet, transaction, fraud) are gated by
       requireSession (src/auth.js): Authorization: Bearer <token>, where
       the token comes from POST /auth/login (see client/src/pages/login.js,
       built into js/login.js). It is stored in sessionStorage under
       "auditpay_session_token" / "auditpay_session_service" -- the SAME
       keys login.js already writes, so login -> dashboard just works.

     - The admin page is gated by requireAdmin (src/routes/admin.js):
       x-admin-key header, stored in sessionStorage under
       "auditpay_admin_key" -- again, the same key login.js already writes
       after verifying it against GET /admin/services.

   sessionStorage (not localStorage) matches what login.js uses -- a
   session ends when the tab closes, same as the 24h server-side token
   lifetime is meant to behave like a "signed in for this session" model,
   not a permanent login.
   ========================================================================== */

(function (global) {
  'use strict';

  const SESSION_TOKEN_KEY = 'auditpay_session_token';
  const SESSION_SERVICE_KEY = 'auditpay_session_service';
  const ADMIN_KEY_STORAGE = 'auditpay_admin_key';

  function getSessionToken() {
    return sessionStorage.getItem(SESSION_TOKEN_KEY);
  }

  function getSessionService() {
    return sessionStorage.getItem(SESSION_SERVICE_KEY);
  }

  function getAdminKey() {
    return sessionStorage.getItem(ADMIN_KEY_STORAGE);
  }

  function clearUserSession() {
    sessionStorage.removeItem(SESSION_TOKEN_KEY);
    sessionStorage.removeItem(SESSION_SERVICE_KEY);
  }

  function clearAdminSession() {
    sessionStorage.removeItem(ADMIN_KEY_STORAGE);
  }

  /**
   * Redirects to login.html if there's no user session token. Call this at
   * the top of a company-dashboard page (dashboard/wallet/transaction/
   * fraud). Returns true if a session exists (caller can proceed).
   */
  function requireUserSession() {
    if (!getSessionToken()) {
      window.location.href = 'login.html';
      return false;
    }
    return true;
  }

  /**
   * Redirects to login.html if there's no admin key. Call this at the top
   * of admin.html's script.
   */
  function requireAdminKey() {
    if (!getAdminKey()) {
      window.location.href = 'login.html';
      return false;
    }
    return true;
  }

  /**
   * fetch() wrapper for the requireSession-gated company routes
   * (/dashboard/*, /audit/report, etc.) -- attaches the bearer token and
   * sends the logged-in user back to login.html on a 401 (expired or
   * invalid session), instead of leaving the page stuck showing nothing.
   */
  async function apiFetch(path, options = {}) {
    const token = getSessionToken();
    const headers = Object.assign({}, options.headers || {});
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(path, Object.assign({}, options, { headers }));

    if (res.status === 401) {
      clearUserSession();
      window.location.href = 'login.html?expired=true';
      // Throw so callers' .then()/await chains stop here rather than
      // trying to res.json() an auth-error body as if it were data.
      throw new Error('Session expired -- redirecting to login.');
    }

    return res;
  }

  /**
   * fetch() wrapper for requireAdmin-gated routes (/admin/*) -- attaches
   * x-admin-key and sends back to login.html on a 401 (bad/missing key).
   */
  async function adminFetch(path, options = {}) {
    const key = getAdminKey();
    const headers = Object.assign({}, options.headers || {}, key ? { 'x-admin-key': key } : {});

    const res = await fetch(path, Object.assign({}, options, { headers }));

    if (res.status === 401) {
      clearAdminSession();
      window.location.href = 'login.html?expired=true';
      throw new Error('Admin session invalid -- redirecting to login.');
    }

    return res;
  }

  /**
   * Binds every sidebar ".logout-btn" link on the page to actually clear
   * the session instead of just navigating to home.html and leaving the
   * token sitting in sessionStorage (which meant "Sign Out" didn't sign
   * you out at all -- requireUserSession()/requireAdminKey() only check
   * whether a token is PRESENT, so the old plain <a href="home.html">
   * left every page still "logged in" for that tab until it was closed).
   *
   * Centralized here instead of duplicated in dashboard.js/wallet.js/
   * transaction.js/fraud.js/profile.js/setting.js -- one fix now covers
   * every page that loads session.js. admin.html's sign-out button
   * (id="adminSignOutBtn") is intentionally skipped: admin.js already
   * wires it to clearAdminSession(), which is the correct session to
   * clear there, not the user session this helper clears.
   */
  function bindLogoutLinks() {
    document.querySelectorAll('.logout-btn').forEach((el) => {
      if (el.id === 'adminSignOutBtn') return; // admin.js already handles this one
      el.addEventListener('click', (e) => {
        e.preventDefault();
        clearUserSession();
        window.location.href = el.getAttribute('href') || 'home.html';
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bindLogoutLinks);
  } else {
    bindLogoutLinks();
  }

  global.AuditPaySession = {
    getSessionToken,
    getSessionService,
    getAdminKey,
    clearUserSession,
    clearAdminSession,
    requireUserSession,
    requireAdminKey,
    apiFetch,
    adminFetch,
  };
})(window);
