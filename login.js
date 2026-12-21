const form = document.getElementById("login-form");
const errorBox = document.getElementById("login-error");
const loginBtn = document.getElementById("login-btn");

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorBox.style.display = "none";
  loginBtn.disabled = true;
  loginBtn.textContent = "Logging in...";

  const data = new FormData(form);
  try {
    const cred = await auth.signInWithEmailAndPassword(data.get("email"), data.get("password"));
    const { role } = await getCurrentUserRole(cred.user);

    if (role === "staff") {
      window.location.href = "dashboard.html";
    } else if (role === "tenant") {
      window.location.href = "portal.html";
    } else {
      errorBox.textContent = "This account isn't set up as a tenant or staff member yet. Contact the office.";
      errorBox.style.display = "block";
      loginBtn.disabled = false;
      loginBtn.textContent = "Log In";
      auth.signOut();
    }
  } catch (err) {
    console.error(err);
    const msg = (err && err.message) || "";
    if (/invalid login credentials/i.test(msg)) {
      errorBox.textContent = "Incorrect email or password.";
    } else if (/email not confirmed/i.test(msg)) {
      errorBox.textContent = "Please confirm your email first (check your inbox), or ask the office to confirm your account.";
    } else if (/invalid api key|failed to fetch|networkerror|load failed/i.test(msg)) {
      errorBox.textContent = "Can't reach Supabase. Check SUPABASE_URL and SUPABASE_ANON_KEY in supabase-config.js. (" + msg + ")";
    } else {
      errorBox.textContent = "Login failed: " + (msg || "unknown error");
    }
    errorBox.style.display = "block";
    loginBtn.disabled = false;
    loginBtn.textContent = "Log In";
  }
});
