const ADMIN_CREDENTIALS = {
    email: "admin@gmail.com",
    password: "admin123"
};

let users = [];
let adminLoginHistory = [];
let userActivity = [];
let activeSessions = 0;

function formatDateTime(value) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

document.addEventListener("DOMContentLoaded", () => {
    const loginForm = document.getElementById("adminLoginForm");
    const loginSection = document.getElementById("adminLoginSection");
    const dashboardSection = document.getElementById("adminDashboardSection");
    const loginError = document.getElementById("loginError");
    const logoutBtn = document.getElementById("adminLogoutBtn");

    const apiBase = window.location.protocol === 'file:' ? 'http://localhost:4000' : '';

    const applyDashboardData = (data) => {
        users = data.users || [];
        adminLoginHistory = data.history || [];
        userActivity = data.userActivity || [];
        activeSessions = data.activeSessions || 0;

        renderDashboard();
    };

    if (loginForm) {
        loginForm.addEventListener("submit", async (e) => {
            e.preventDefault();

            const nameInput = document.getElementById("adminName").value.trim();
            const emailInput = document.getElementById("adminEmail").value.trim();
            const passwordInput = document.getElementById("adminPassword").value;

            try {
                const response = await fetch(`${apiBase}/api/admin/login`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: nameInput, email: emailInput, password: passwordInput })
                });

                const data = await response.json();
                if (data.success) {
                    loginError.style.display = "none";
                    loginSection.style.display = "none";
                    dashboardSection.style.display = "block";
                    document.getElementById("welcomeAdminMsg").textContent = `Welcome, ${data.adminName}`;
                    applyDashboardData(data);
                    return;
                }

                loginError.textContent = data.message || "Invalid admin email or password!";
                loginError.style.display = "block";
            } catch (fetchError) {
                if (emailInput === ADMIN_CREDENTIALS.email && passwordInput === ADMIN_CREDENTIALS.password) {
                    loginError.style.display = "none";
                    loginSection.style.display = "none";
                    dashboardSection.style.display = "block";
                    document.getElementById("welcomeAdminMsg").textContent = `Welcome, ${nameInput || 'Admin'}`;
                    applyDashboardData({
                        users: users.length ? users : [],
                        history: adminLoginHistory,
                        userActivity,
                        activeSessions
                    });
                } else {
                    loginError.textContent = "Unable to reach admin backend. Please start the server or use the default admin credentials.";
                    loginError.style.display = "block";
                }
            }
        });
    }

    if (logoutBtn) {
        logoutBtn.addEventListener("click", () => {
            dashboardSection.style.display = "none";
            loginSection.style.display = "flex";
            loginForm.reset();
        });
    }

    const searchInput = document.getElementById("userSearch");
    if (searchInput) {
        searchInput.addEventListener("input", (e) => {
            const query = e.target.value.toLowerCase();
            const filteredUsers = users.filter((user) => {
                const displayName = (user.admin_name || user.full_name || user.username || '').toLowerCase();
                const email = (user.email || '').toLowerCase();
                return displayName.includes(query) || email.includes(query);
            });
            renderUserTable(filteredUsers);
        });
    }

    const togglePasswordBtn = document.getElementById("toggleAdminPassword");
    const passwordInput = document.getElementById("adminPassword");
    const passwordIcon = document.getElementById("adminPasswordIcon");

    if (togglePasswordBtn && passwordInput) {
        togglePasswordBtn.addEventListener("click", () => {
            const isPassword = passwordInput.type === "password";
            passwordInput.type = isPassword ? "text" : "password";
            passwordIcon.className = isPassword ? "fa-solid fa-eye-slash" : "fa-solid fa-eye";
        });
    }
});

function renderDashboard() {
    renderUserTable(users);
    renderLoginHistory(adminLoginHistory);
    renderUserActivity(userActivity);
    updateStats();
}

function updateStats() {
    const countDisplay = document.getElementById("totalUsersCount");
    const activeSessionsDisplay = document.querySelector('.stat-card:nth-of-type(2) h2');
    const securityFlagsDisplay = document.querySelector('.stat-card:nth-of-type(3) h2');

    if (countDisplay) countDisplay.textContent = users.length;
    if (activeSessionsDisplay) activeSessionsDisplay.textContent = activeSessions;
    if (securityFlagsDisplay) securityFlagsDisplay.textContent = 0;
}

function renderUserTable(data) {
    const tableBody = document.getElementById("userTableBody");
    if (!tableBody) return;

    tableBody.innerHTML = "";

    if (data.length === 0) {
        tableBody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding: 24px;">No users found</td></tr>`;
        return;
    }

    data.forEach((user) => {
        const row = document.createElement("tr");
        row.innerHTML = `
            <td><code>${user.id}</code></td>
            <td><strong>${user.admin_name || user.full_name || user.username || 'User'}</strong></td>
            <td>${user.email}</td>
            <td><span class="role-tag ${user.role ? user.role.toLowerCase() : 'user'}">${(user.role || 'user').toUpperCase()}</span></td>
            <td><span class="role-tag ${((user.status || 'OFFLINE').toLowerCase() === 'online') ? 'admin' : 'user'}">${(user.status || 'OFFLINE').toUpperCase()}</span></td>
            <td>${user.created_at ? formatDateTime(user.created_at) : '—'}</td>
            <td>
                <button type="button" class="delete-btn" onclick="deleteUser('${user.id}')">
                    <i class="fa-solid fa-trash"></i> Delete
                </button>
            </td>
        `;
        tableBody.appendChild(row);
    });
}

function renderLoginHistory(history) {
    const historyBody = document.getElementById("loginHistoryBody");
    if (!historyBody) return;

    historyBody.innerHTML = "";

    if (history.length === 0) {
        historyBody.innerHTML = `<tr><td colspan="6" style="text-align:center; color:#94a3b8; padding: 24px;">No login history available</td></tr>`;
        return;
    }

    history.slice().reverse().forEach((record, index) => {
        const row = document.createElement("tr");
        row.innerHTML = `
            <td>${index + 1}</td>
            <td>${record.admin_name || 'Admin'}</td>
            <td>${record.admin_email || record.email || '—'}</td>
            <td>${formatDateTime(record.login_time)}</td>
            <td>${record.ip_address || '127.0.0.1'}</td>
            <td>${record.status || 'SUCCESS'}</td>
        `;
        historyBody.appendChild(row);
    });
}

function renderUserActivity(activity) {
    const activityBody = document.getElementById("userActivityBody");
    if (!activityBody) return;

    activityBody.innerHTML = "";

    if (activity.length === 0) {
        activityBody.innerHTML = `<tr><td colspan="5" style="text-align:center; color:#94a3b8; padding: 24px;">No recent user activity</td></tr>`;
        return;
    }

    activity.forEach((entry, index) => {
        const row = document.createElement("tr");
        row.innerHTML = `
            <td>${index + 1}</td>
            <td>${entry.user_name || 'User'}</td>
            <td>${entry.email || '—'}</td>
            <td>${formatDateTime(entry.login_time)}</td>
            <td>${entry.status || 'SUCCESS'}</td>
        `;
        activityBody.appendChild(row);
    });
}

function deleteUser(userId) {
    if (confirm(`Are you sure you want to delete user ${userId}?`)) {
        users = users.filter((u) => String(u.id) !== String(userId));
        renderUserTable(users);
    }
}

