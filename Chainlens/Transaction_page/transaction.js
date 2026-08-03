/* ========================================
   ChainLens – User Transaction Page
   JavaScript (Vanilla)
   ======================================== */

// ---------- Mock Data (User POV) ----------
const transactions = [
  {
    id: "TRX-9482-1A",
    merchant: "CloudScale Inc.",
    description: "Cloud hosting – Pro Plan",
    amount: 12450.0,
    status: "success",
    risk: 12,
    date: "2026-08-01T12:04:12",
  },
  {
    id: "TRX-7710-3C",
    merchant: "Unknown Terminal",
    description: "POS purchase",
    amount: 2100.0,
    status: "pending",
    risk: 68,
    date: "2026-08-01T12:02:45",
  },
  {
    id: "TRX-1022-8F",
    merchant: "Lux-Watch Store",
    description: "Luxury watch – restricted",
    amount: 45000.0,
    status: "blocked",
    risk: 92,
    date: "2026-08-01T11:58:30",
  },
  {
    id: "TRX-5509-2B",
    merchant: "Global Retail",
    description: "Online order #88421",
    amount: 125.5,
    status: "success",
    risk: 4,
    date: "2026-08-01T11:50:01",
  },
  {
    id: "TRX-3391-7D",
    merchant: "Netflix",
    description: "Subscription – Premium",
    amount: 15.99,
    status: "success",
    risk: 2,
    date: "2026-07-31T09:15:00",
  },
  {
    id: "TRX-8821-4E",
    merchant: "Uber",
    description: "Ride to Airport",
    amount: 42.3,
    status: "success",
    risk: 8,
    date: "2026-07-30T18:42:11",
  },
  {
    id: "TRX-1109-9A",
    merchant: "Amazon",
    description: "Electronics – Order #A293",
    amount: 899.0,
    status: "success",
    risk: 15,
    date: "2026-07-29T14:20:33",
  },
  {
    id: "TRX-6644-2C",
    merchant: "Crypto Exchange",
    description: "USDT → USDC swap",
    amount: 5000.0,
    status: "pending",
    risk: 45,
    date: "2026-07-28T21:05:18",
  },
  {
    id: "TRX-2290-5F",
    merchant: "Starbucks",
    description: "Coffee & pastry",
    amount: 12.75,
    status: "success",
    risk: 1,
    date: "2026-07-28T08:12:00",
  },
  {
    id: "TRX-9912-8B",
    merchant: "Apple Store",
    description: "AirPods Pro 2",
    amount: 249.0,
    status: "success",
    risk: 6,
    date: "2026-07-27T16:30:45",
  },
  {
    id: "TRX-4471-1E",
    merchant: "Wire Transfer",
    description: "International – flagged",
    amount: 12500.0,
    status: "blocked",
    risk: 88,
    date: "2026-07-26T11:00:00",
  },
  {
    id: "TRX-3088-6D",
    merchant: "Spotify",
    description: "Family Plan",
    amount: 16.99,
    status: "success",
    risk: 3,
    date: "2026-07-25T07:00:00",
  },
];

// ---------- State ----------
let currentSort = "newest";
let searchQuery = "";
let statusFilters = new Set(["success", "pending", "blocked"]);
let riskFilters = new Set(["low", "medium", "high"]);

// ---------- DOM Refs ----------
const tableBody = document.getElementById("txTableBody");
const searchInput = document.getElementById("searchInput");
const clearSearchBtn = document.getElementById("clearSearch");
const visibleCountEl = document.getElementById("visibleCount");
const totalCountEl = document.getElementById("totalCount");
const emptyState = document.getElementById("emptyState");
const menuToggle = document.getElementById("menuToggle");
const menuClose = document.getElementById("menuClose");
const sideMenu = document.getElementById("sideMenu");
const menuOverlay = document.getElementById("menuOverlay");
const filterBtn = document.getElementById("filterBtn");
const filterMenu = document.getElementById("filterMenu");
const sortBtn = document.getElementById("sortBtn");
const sortMenu = document.getElementById("sortMenu");
const sortLabel = document.getElementById("sortLabel");
const filterDropdown = document.getElementById("filterDropdown");
const sortDropdown = document.getElementById("sortDropdown");

// ---------- Helpers ----------
function getRiskLevel(score) {
  if (score <= 30) return "low";
  if (score <= 70) return "medium";
  return "high";
}

function formatCurrency(n) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
  }).format(n);
}

function formatDateTime(iso) {
  const d = new Date(iso);
  const date = d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  const time = d.toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });
  return { date, time };
}

function statusClass(status) {
  return status;
}

// ---------- Filtering + Sorting ----------
function getFilteredSorted() {
  let result = [...transactions];

  if (searchQuery.trim()) {
    const q = searchQuery.toLowerCase();
    result = result.filter(
      (tx) =>
        tx.id.toLowerCase().includes(q) ||
        tx.merchant.toLowerCase().includes(q) ||
        tx.description.toLowerCase().includes(q) ||
        String(tx.amount).includes(q)
    );
  }

  result = result.filter((tx) => statusFilters.has(tx.status));
  result = result.filter((tx) => riskFilters.has(getRiskLevel(tx.risk)));

  result.sort((a, b) => {
    switch (currentSort) {
      case "newest":
        return new Date(b.date) - new Date(a.date);
      case "oldest":
        return new Date(a.date) - new Date(b.date);
      case "amount-high":
        return b.amount - a.amount;
      case "amount-low":
        return a.amount - b.amount;
      case "risk-high":
        return b.risk - a.risk;
      default:
        return 0;
    }
  });

  return result;
}

// ---------- Render ----------
function renderTable() {
  const data = getFilteredSorted();
  totalCountEl.textContent = transactions.length;
  visibleCountEl.textContent = data.length;

  if (data.length === 0) {
    tableBody.innerHTML = "";
    emptyState.classList.remove("hidden");
    return;
  }

  emptyState.classList.add("hidden");

  tableBody.innerHTML = data
    .map((tx) => {
      const { date, time } = formatDateTime(tx.date);
      const riskLevel = getRiskLevel(tx.risk);
      const isHigh = riskLevel === "high";

      return `
      <tr class="${isHigh ? "high-risk-row" : ""}">
        <td>
          <span class="tx-id">#${tx.id}</span>
        </td>
        <td>
          <div class="merchant-cell">
            <span class="merchant-name">${tx.merchant}</span>
            <span class="merchant-sub">${tx.description}</span>
          </div>
        </td>
        <td class="amount-cell">${formatCurrency(tx.amount)}</td>
        <td>
          <span class="status-pill ${statusClass(tx.status)}">${tx.status}</span>
        </td>
        <td>
          <div class="risk-cell">
            <div class="risk-bar">
              <div class="risk-fill ${riskLevel}" style="width: ${tx.risk}%"></div>
            </div>
            <span class="risk-score">${tx.risk}/100</span>
          </div>
        </td>
        <td>
          <div class="datetime-cell">
            <span class="date-part">${date}</span>
            <span class="time-part">${time}</span>
          </div>
        </td>
        <td>
          <button class="action-btn" title="View details" data-id="${tx.id}">
            <span class="material-symbols-outlined">receipt_long</span>
          </button>
        </td>
      </tr>
    `;
    })
    .join("");
}

// ---------- KPI Update ----------
function updateKPIs() {
  const total = transactions.length;
  const successCount = transactions.filter((t) => t.status === "success").length;
  const successRate = ((successCount / total) * 100).toFixed(1);
  const avgRisk = Math.round(
    transactions.reduce((sum, t) => sum + t.risk, 0) / total
  );
  const volume = transactions
    .filter((t) => t.status === "success")
    .reduce((sum, t) => sum + t.amount, 0);

  document.getElementById("kpiTotal").textContent = total.toLocaleString();
  document.getElementById("kpiSuccess").textContent = successRate + "%";
  document.getElementById("kpiRisk").innerHTML =
    avgRisk + '<span class="unit">/100</span>';
  document.getElementById("kpiAmount").textContent = formatCurrency(volume);
}

// ---------- Event Listeners ----------

searchInput.addEventListener("input", (e) => {
  searchQuery = e.target.value;
  clearSearchBtn.classList.toggle("visible", searchQuery.length > 0);
  renderTable();
});

clearSearchBtn.addEventListener("click", () => {
  searchInput.value = "";
  searchQuery = "";
  clearSearchBtn.classList.remove("visible");
  renderTable();
  searchInput.focus();
});

filterMenu.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
  cb.addEventListener("change", () => {
    const value = cb.value;
    const isStatus = ["success", "pending", "blocked"].includes(value);

    if (isStatus) {
      if (cb.checked) statusFilters.add(value);
      else statusFilters.delete(value);
    } else {
      if (cb.checked) riskFilters.add(value);
      else riskFilters.delete(value);
    }
    renderTable();
  });
});

document.querySelectorAll(".sort-option").forEach((btn) => {
  btn.addEventListener("click", () => {
    currentSort = btn.dataset.sort;
    sortLabel.textContent = btn.textContent;
    sortDropdown.classList.remove("open");
    renderTable();
  });
});

filterBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  filterDropdown.classList.toggle("open");
  sortDropdown.classList.remove("open");
});

sortBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  sortDropdown.classList.toggle("open");
  filterDropdown.classList.remove("open");
});

document.addEventListener("click", () => {
  filterDropdown.classList.remove("open");
  sortDropdown.classList.remove("open");
});

// ========== Hamburger Menu ==========
function openMenu() {
  sideMenu.classList.add("open");
  menuOverlay.classList.add("open");
  document.body.style.overflow = "hidden";
}

function closeMenu() {
  sideMenu.classList.remove("open");
  menuOverlay.classList.remove("open");
  document.body.style.overflow = "";
}

menuToggle.addEventListener("click", openMenu);
menuClose.addEventListener("click", closeMenu);
menuOverlay.addEventListener("click", closeMenu);

document.querySelectorAll(".side-menu-item[data-page]").forEach((item) => {
  item.addEventListener("click", (e) => {
    e.preventDefault();
    const page = item.dataset.page;
    closeMenu();
    alert(`Opening: ${page.charAt(0).toUpperCase() + page.slice(1)}`);
  });
});

document.getElementById("logoutBtn").addEventListener("click", () => {
  closeMenu();
  alert("Logged out (demo)");
});

// Reset filters
document.getElementById("resetFilters").addEventListener("click", () => {
  statusFilters = new Set(["success", "pending", "blocked"]);
  riskFilters = new Set(["low", "medium", "high"]);
  searchQuery = "";
  searchInput.value = "";
  clearSearchBtn.classList.remove("visible");

  filterMenu.querySelectorAll("input").forEach((cb) => (cb.checked = true));
  currentSort = "newest";
  sortLabel.textContent = "Newest first";
  renderTable();
});

// Refresh
document.getElementById("refreshBtn").addEventListener("click", () => {
  const btn = document.getElementById("refreshBtn");
  btn.style.transform = "rotate(360deg)";
  btn.style.transition = "transform 0.5s";
  setTimeout(() => {
    btn.style.transform = "";
    renderTable();
  }, 500);
});

// Export CSV
document.getElementById("exportBtn").addEventListener("click", () => {
  const data = getFilteredSorted();
  const header = "ID,Merchant,Description,Amount,Status,Risk,Date\n";
  const rows = data
    .map(
      (tx) =>
        `${tx.id},"${tx.merchant}","${tx.description}",${tx.amount},${tx.status},${tx.risk},${tx.date}`
    )
    .join("\n");

  const blob = new Blob([header + rows], { type: "text/csv" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "chainlens-transactions.csv";
  a.click();
  URL.revokeObjectURL(url);
});

// ---------- Init ----------
updateKPIs();
renderTable();

