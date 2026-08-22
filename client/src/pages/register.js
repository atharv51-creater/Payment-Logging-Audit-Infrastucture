// client/src/pages/register.js
// Bundled by client/vite.config.js into public/js/register.js.
//
// Claims a service_name by proving control of a connected wallet -- see
// src/routes/services.js (GET /services/wallet-challenge, POST
// /services/register-wallet) and src/services.js. No name/email/password
// exists server-side; this REPLACES the old auditpay register.js, which
// posted those fields to nothing.
//
// Registering does not log you in and does not mean approved -- approval
// (REQUIRE_APPROVED_SERVICE) is a separate admin action. This page makes
// that explicit in the success message instead of implying access is
// immediate.

import { connectWallet, reconnectWallet, disconnectWallet, signSelfPayTxn, setNetwork, CURRENT_NETWORK } from "../wallet-connect.js";

let connectedWallet = null;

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
  const alertBox = document.getElementById("registerAlert");
  if (alertBox) {
    alertBox.style.display = "block";
    alertBox.style.backgroundColor = isError ? "var(--danger-bg)" : "var(--success-bg)";
    alertBox.style.color = isError ? "var(--danger)" : "var(--success)";
    alertBox.style.border = `1px solid ${isError ? "var(--danger)" : "var(--success)"}`;
    alertBox.textContent = message;
  }
}

function hideAlert() {
  const alertBox = document.getElementById("registerAlert");
  if (alertBox) alertBox.style.display = "none";
}

function resetWalletConnectionUI() {
  connectedWallet = null;
  document.querySelectorAll(".wallet-choice-btn").forEach((b) => b.classList.remove("connected"));

  const buttonRow = document.getElementById("walletButtonRow");
  const chip = document.getElementById("connectedWalletChip");
  if (buttonRow) buttonRow.style.display = "flex";
  if (chip) chip.style.display = "none";

  const submitBtn = document.getElementById("registerSubmitBtn");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i data-lucide="user-plus"></i> Connect Wallet First';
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
    btn.classList.toggle("active", btn.dataset.network === CURRENT_NETWORK);
    btn.addEventListener("click", () => {
      if (btn.dataset.network === CURRENT_NETWORK) return;
      setNetwork(btn.dataset.network);
      toggle.querySelectorAll("[data-network]").forEach((b) => b.classList.toggle("active", b === btn));
      resetWalletConnectionUI();
      hideAlert();
    });
  });
}

function setWalletButtonsConnecting(isConnecting) {
  document.querySelectorAll(".wallet-choice-btn").forEach((btn) => {
    btn.disabled = isConnecting;
  });
}

function markWalletConnected(result) {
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

  const submitBtn = document.getElementById("registerSubmitBtn");
  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.innerHTML = '<i data-lucide="user-plus"></i> Register Service';
    if (window.lucide) window.lucide.createIcons();
  }
}

function setupWalletButtons() {
  const buttons = document.querySelectorAll(".wallet-choice-btn");
  buttons.forEach((btn) => {
    btn.addEventListener("click", async () => {
      hideAlert();
      setWalletButtonsConnecting(true);
      try {
        const result = await connectWallet(btn.dataset.wallet);
        markWalletConnected(result);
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
    if (restored) markWalletConnected(restored);
  } catch {
    // Nothing to restore -- leave the connect buttons as they are.
  }
}

function setupRegisterForm() {
  const form = document.getElementById("registerForm");
  if (!form) return;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    hideAlert();

    const serviceName = document.getElementById("serviceNameInput")?.value.trim();
    if (!serviceName) {
      showAlert("Enter a service name.");
      return;
    }
    if (!connectedWallet) {
      showAlert("Connect a wallet first.");
      return;
    }

    const submitBtn = document.getElementById("registerSubmitBtn");
    if (submitBtn) submitBtn.disabled = true;

    try {
      // 1. Ask the server for an unsigned registration transaction.
      const challengeRes = await fetch(
        `/services/wallet-challenge?service_name=${encodeURIComponent(serviceName)}&pay_to_address=${encodeURIComponent(connectedWallet.address)}&network=${CURRENT_NETWORK}`
      );
      const challengeBody = await challengeRes.json();
      if (!challengeRes.ok) {
        throw new Error(challengeBody.error || `Failed to get registration challenge (HTTP ${challengeRes.status})`);
      }

      // 2. Sign it with the connected wallet -- proves control of the
      //    address; nothing is broadcast to the chain.
      const signedTxnB64 = await signSelfPayTxn(challengeBody.unsignedTxn);

      // 3. Exchange the signed transaction for the registered service record.
      const registerRes = await fetch("/services/register-wallet", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          service_name: serviceName,
          pay_to_address: connectedWallet.address,
          signedTxn: signedTxnB64,
          nonce: challengeBody.nonce,
        }),
      });
      const registerBody = await registerRes.json();
      if (!registerRes.ok) {
        throw new Error(registerBody.error || `Registration failed (HTTP ${registerRes.status})`);
      }

      // Registering claims the name -- it does not grant access. /log
      // still requires admin approval by default (REQUIRE_APPROVED_SERVICE).
      showAlert(
        "Service registered. It still needs admin approval before it can log or query data -- redirecting to sign in...",
        false
      );
      setTimeout(() => {
        window.location.href = "login.html";
      }, 2500);
    } catch (err) {
      showAlert(err.message || "Registration failed.");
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
  setupWalletButtons();
  setupSwitchWalletButton();
  setupRegisterForm();
  tryRestoreWallet();
});
