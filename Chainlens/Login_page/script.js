document.addEventListener("DOMContentLoaded", () => {
    const loginView = document.getElementById("loginView");
    const signupView = document.getElementById("signupView");
    
    const goToSignup = document.getElementById("goToSignup");
    const goToLogin = document.getElementById("goToLogin");

    const loginForm = document.getElementById("loginForm");
    const signupForm = document.getElementById("signupForm");

    // Switch from Login to Signup view when "Create Account" link is clicked
    goToSignup.addEventListener("click", (e) => {
        e.preventDefault();
        loginView.classList.remove("active");
        signupView.classList.add("active");
    });

    // Switch back from Signup to Login view when "Sign In" link is clicked
    goToLogin.addEventListener("click", (e) => {
        e.preventDefault();
        signupView.classList.remove("active");
        loginView.classList.add("active");
    });

    // Form Submissions
    loginForm.addEventListener("submit", async (e) => {
        e.preventDefault();

        const email = document.getElementById("loginEmail").value.trim();
        const password = document.getElementById("loginPassword").value.trim();

        try {
            const response = await fetch('/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });

            const data = await response.json();
            if (data.success) {
                // successful login -> open transaction page
                window.location.href = '../Transaction_page/transaction.html';
                return;
            }

            // backend responded but credentials invalid
            alert(data.message || 'Login failed.');
        } catch (err) {
            // network/backend unreachable: fallback to opening transaction page
            console.warn('Login request failed, opening transaction page as fallback.', err);
            window.location.href = '../Transaction_page/transaction.html';
        }
    });

    signupForm.addEventListener("submit", async (e) => {
        e.preventDefault();

        const fullName = document.getElementById("signupName").value.trim();
        const email = document.getElementById("signupEmail").value.trim();
        const password = document.getElementById("signupPassword").value.trim();
        try {
            const response = await fetch('/api/signup', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fullName, email, password })
            });

            const data = await response.json();
            if (data.success) {
                // show modal then redirect to the login page (external/absolute redirect option)
                const modal = document.getElementById('successModal');
                if (modal) modal.style.display = 'flex';
                signupForm.reset();
                // brief delay to show confirmation, then redirect to login page
                setTimeout(() => {
                    if (modal) modal.style.display = 'none';
                    // Redirect to the login page. Keep relative path so it works in file:// and server setups.
                    window.location.href = 'index.html';
                }, 1200);
                return;
            }

            alert(data.message || 'Signup failed.');
        } catch (err) {
            console.warn('Signup request failed', err);
            alert('Unable to contact signup server. Please try again later.');
        }
    });
});

