// client/src/pages/login.js
// Bundled by client/vite.config.js into public/js/login.js.
//
// Two independent login flows on one page, matching how the backend
// actually authenticates each role (see src/auth.js and
// src/routes/admin.js):
//   - User:  connect a wallet -> GET /auth/challenge -> sign -> POST
//            /auth/login -> session token (requireSession, 24h TTL)
//   - Admin: a single shared ADMIN_API_KEY, sent as the x-admin-key
//            header on every /admin/* call -- no signature, no session.
//
// This REPLACES the old auditpay login.js, which posted an
// email+password form to nothing (the backend has no password auth at
// all). Theme toggle and role-switch UI below are carried over unchanged
// from that file.

import { connectWallet, reconnectWallet, disconnectWallet, signSelfPayTxn, setNetwork, CURRENT_NETWORK } from "../wallet-connect.js";

const SESSION_TOKEN_KEY = "auditpay_session_token";
const SESSION_SERVICE_KEY = "auditpay_session_service";
const ADMIN_KEY_STORAGE = "auditpay_admin_key";

let currentRole = "User";
let connectedWallet = null; // { walletId, address } once a wallet is connected

function initTheme() {
  const savedTheme = localStorage.getItem("auditpay_theme") || "dark";
  document.documentElement.setAttribute("data-theme", savedTheme);
  updateThemeBtnLabel(savedTheme);
}

function updateThemeBtnLabel(theme) {
  const btn = document.getElementById("themeToggleBtn");
  if (btn) {
    const icon = theme === "dark" ? "☀️" : "🌙";
    btn.innerHTML = `<span>${icon}</span>`;
  }
}

function toggleTheme() {
  const currentTheme = document.documentElement.getAttribute("data-theme") || "dark";
  const newTheme = currentTheme === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", newTheme);
  localStorage.setItem("auditpay_theme", newTheme);
  updateThemeBtnLabel(newTheme);
}

function showAlert(message, isError = true) {
  const alertBox = document.getElementById("loginAlert");
  if (alertBox) {
    alertBox.style.display = "block";
    alertBox.style.backgroundColor = isError ? "var(--danger-bg)" : "var(--success-bg)";
    alertBox.style.color = isError ? "var(--danger)" : "var(--success)";
    alertBox.style.border = `1px solid ${isError ? "var(--danger)" : "var(--success)"}`;
    alertBox.textContent = message;
  }
}

function hideAlert() {
  const alertBox = document.getElementById("loginAlert");
  if (alertBox) alertBox.style.display = "none";
}

function renderWalletConnected(result) {
  connectedWallet = result;

  const buttonRow = document.getElementById("walletButtonRow");
  const chip = document.getElementById("connectedWalletChip");
  const chipText = document.getElementById("connectedWalletText");
  if (buttonRow) buttonRow.style.display = "none";
  if (chip) chip.style.display = "flex";
  if (chipText) {
    const label = result.walletId.charAt(0).toUpperCase() + result.walletId.slice(1);
    chipText.textContent = `${label} · ${result.address.slice(0, 8)}...${result.address.slice(-6)}`;
  }

  const submitBtn = document.getElementById("userLoginSubmitBtn");
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<i data-lucide="log-in"></i> Sign In as User';
    if (window.lucide) window.lucide.createIcons();
  }
}

function resetWalletConnectionUI() {
  connectedWallet = null;
  document.querySelectorAll(".wallet-choice-btn").forEach((b) => b.classList.remove("connected"));

  const buttonRow = document.getElementById("walletButtonRow");
  const chip = document.getElementById("connectedWalletChip");
  if (buttonRow) buttonRow.style.display = "flex";
  if (chip) chip.style.display = "none";

  const submitBtn = document.getElementById("userLoginSubmitBtn");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i data-lucide="log-in"></i> Connect Wallet First';
    if (window.lucide) window.lucide.createIcons();
  }
}

function setupSwitchWalletButton() {
  const btn = document.getElementById("switchWalletBtn");
  if (!btn) return;
  btn.addEventListener("click", () => {
    disconnectWallet();
    resetWalletConnectionUI();
    hideAlert();
  });
}

function setupNetworkToggle() {
  const toggle = document.getElementById("networkToggle");
  if (!toggle) return;
  toggle.querySelectorAll("[data-network]").forEach((btn) => {
    // Reflect whatever wallet-connect.js already restored from
    // localStorage on load, so the buttons don't lie about the active
    // network after a page refresh.
    btn.classList.toggle("active", btn.dataset.network === CURRENT_NETWORK);
    btn.addEventListener("click", () => {
      if (btn.dataset.network === CURRENT_NETWORK) return;
      setNetwork(btn.dataset.network);
      toggle.querySelectorAll("[data-network]").forEach((b) => b.classList.toggle("active", b === btn));
      // A wallet connected under the old network's connector instance is
      // no longer valid -- Pera/Defly get rebuilt entirely on setNetwork().
      resetWalletConnectionUI();
      hideAlert();
    });
  });
}

function setupRoleButtons() {
  const userBtn = document.getElementById("roleUserBtn");
  const adminBtn = document.getElementById("roleAdminBtn");
  const userForm = document.getElementById("userLoginForm");
  const adminForm = document.getElementById("adminLoginForm");

  if (userBtn && adminBtn && userForm && adminForm) {
    userBtn.addEventListener("click", () => {
      currentRole = "User";
      userBtn.classList.add("active");
      adminBtn.classList.remove("active");
      userForm.style.display = "block";
      adminForm.style.display = "none";
      hideAlert();
    });
    adminBtn.addEventListener("click", () => {
      currentRole = "Admin";
      adminBtn.classList.add("active");
      userBtn.classList.remove("active");
      adminForm.style.display = "block";
      userForm.style.display = "none";
      hideAlert();
    });
  }
}

function setupAdminKeyToggle() {
  const toggleBtn = document.getElementById("toggleAdminKeyBtn");
  const input = document.getElementById("adminKeyInput");
  if (toggleBtn && input) {
    toggleBtn.addEventListener("click", () => {
      input.type = input.type === "password" ? "text" : "password";
    });
  }
}

function setWalletButtonsConnecting(isConnecting) {
  document.querySelectorAll(".wallet-choice-btn").forEach((btn) => {
    btn.disabled = isConnecting;
  });
}

function setupWalletButtons() {
  const buttons = document.querySelectorAll(".wallet-choice-btn");

  buttons.forEach((btn) => {
    btn.addEventListener("click", async () => {
      const walletId = btn.dataset.wallet;
      hideAlert();
      setWalletButtonsConnecting(true);
      try {
        const result = await connectWallet(walletId);
        renderWalletConnected(result);
      } catch (err) {
        showAlert(err.message || "Could not connect wallet.");
      } finally {
        setWalletButtonsConnecting(false);
      }
    });
  });
}

async function tryRestoreWallet() {
  try {
    const restored = await reconnectWallet();
    if (restored) renderWalletConnected(restored);
  } catch {
    // Nothing to restore -- leave the connect buttons as they are.
  }
}

function setupUserLoginForm() {
  const form = document.getElementById("userLoginForm");
  if (!form) return;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideAlert();

    const serviceName = document.getElementById("serviceNameInput")?.value.trim();
    if (!serviceName) {
      showAlert("Enter the service name you registered with.");
      return;
    }
    if (!connectedWallet) {
      showAlert("Connect a wallet first.");
      return;
    }

    const submitBtn = document.getElementById("userLoginSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    try {
      // 1. Ask the server for an unsigned login transaction.
      const challengeRes = await fetch(
        `/auth/challenge?service_name=${encodeURIComponent(serviceName)}&pay_to_address=${encodeURIComponent(connectedWallet.address)}&network=${CURRENT_NETWORK}`
      );
      const challengeBody = await challengeRes.json();
      if (!challengeRes.ok) {
        throw new Error(challengeBody.error || `Failed to get login challenge (HTTP ${challengeRes.status})`);
      }

      // 2. Sign it with the connected wallet -- pops the normal "approve
      //    transaction" prompt. Nothing is broadcast; only the signature
      //    is checked server-side (see src/auth.js).
      const signedTxnB64 = await signSelfPayTxn(challengeBody.unsignedTxn);

      // 3. Exchange the signed transaction for a session token.
      const loginRes = await fetch("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_name: serviceName,
          pay_to_address: connectedWallet.address,
          signedTxn: signedTxnB64,
          nonce: challengeBody.nonce,
        }),
      });
      const loginBody = await loginRes.json();
      if (!loginRes.ok) {
        throw new Error(loginBody.error || `Login failed (HTTP ${loginRes.status})`);
      }

      sessionStorage.setItem(SESSION_TOKEN_KEY, loginBody.token);
      sessionStorage.setItem(SESSION_SERVICE_KEY, loginBody.service_name);
      showAlert("Signed in -- redirecting...", false);
      window.location.href = "dashboard.html";
    } catch (err) {
      showAlert(err.message || "Login failed.");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

function setupAdminLoginForm() {
  const form = document.getElementById("adminLoginForm");
  if (!form) return;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideAlert();

    const key = document.getElementById("adminKeyInput")?.value;
    if (!key) {
      showAlert("Enter the admin API key.");
      return;
    }

    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    try {
      // Verify the key actually works before storing/trusting it, rather
      // than accepting whatever was typed -- GET /admin/services is the
      // lightest existing admin route (see src/routes/admin.js).
      const res = await fetch("/admin/services", {
        headers: { "x-admin-key": key },
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || "Invalid admin key.");
      }

      sessionStorage.setItem(ADMIN_KEY_STORAGE, key);
      showAlert("Signed in -- redirecting...", false);
      window.location.href = "admin.html";
    } catch (err) {
      showAlert(err.message || "Admin login failed.");
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

function setupThemeToggle() {
  const btn = document.getElementById("themeToggleBtn");
  if (btn) btn.addEventListener("click", toggleTheme);
}

document.addEventListener("DOMContentLoaded", () => {
  initTheme();
  setupThemeToggle();
  setupNetworkToggle();
  setupRoleButtons();
  setupAdminKeyToggle();
  setupWalletButtons();
  setupSwitchWalletButton();
  setupUserLoginForm();
  setupAdminLoginForm();
  tryRestoreWallet();
});
