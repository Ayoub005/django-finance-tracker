import {
  initDB,
  cacheExpensesFromServer,
  getLocalExpenses,
  getDeletedExpenses,
  addLocalExpense,
  markLocalExpenseDeleted,
  restoreLocalExpense,
  permanentlyDeleteLocalExpense,
  removeLocalExpenseRow,
  getPendingExpenses,
  markExpenseSynced,
  cacheTrustVaultFromServer,
  getLocalContacts,
  getLocalLedgers,
  getDeletedLedgers,
  addLocalLedger,
  markLocalLedgerDeleted,
  restoreLocalLedger,
  permanentlyDeleteLocalLedger,
  removeLocalLedgerRow,
  getPendingLedgers,
  markLedgerSynced,
  reassignLocalExpenseCategory,
  clearLocalDB,
  pruneExpensesMissingOnServer,
  pruneTrustVaultMissingOnServer,
  requeueExpenseAsCreate,
  requeueLedgerAsCreate,
} from "./db.js";
import { LANGUAGES, t, getCurrentLanguage, applyLanguage } from "./i18n.js";

// The one place the server address is configured (also used by the sign-up screen).
const API_BASE = "https://django-finance-tracker-yo0z.onrender.com";
window.FT_API_BASE = API_BASE;

// Escapes user-entered text (notes, names, descriptions…) before it is put into
// innerHTML, so a "<" in a note can't break the page or run code.
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
window.escapeHtml = escapeHtml;

// True when the request never reached the server (offline, DNS, timeout).
// Server-side rejections (400/500) are NOT network errors and must not be
// silently queued for an offline retry that would fail forever.
function isNetworkError(err) {
  return err instanceof TypeError || err?.name === "AbortError";
}

async function readError(res) {
  try {
    const data = await res.json();
    if (data && typeof data === "object") {
      return data.error || data.detail || Object.entries(data).map(([k, v]) => `${k}: ${[].concat(v).join(" ")}`).join(" · ");
    }
    return String(data);
  } catch {
    return `Server error (${res.status})`;
  }
}

const CURRENCY_SYMBOLS = { CNY: "¥", USD: "$", EUR: "€", MAD: "د.م. ", SGD: "S$" };

let RATES_FROM_CNY = { CNY: 1, USD: 0.138, EUR: 0.128, MAD: 1.38, SGD: 0.186 };
let isInitialMonthLoad = true;

function getCurrentYearMonth() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function formatLocalDate(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function loadLiveCurrencyRates() {
  const today = formatLocalDate();
  const cachedDate = localStorage.getItem("fx_rates_date");
  const cachedRates = localStorage.getItem("fx_rates_data");

  // 1. Load cached rates immediately (instant + offline-safe)
  if (cachedRates) {
    try {
      RATES_FROM_CNY = { ...RATES_FROM_CNY, ...JSON.parse(cachedRates) };
    } catch {}
  }

  const allActiveCached = getActiveCurrencies().every((c) => Boolean(RATES_FROM_CNY[c]));
  if (cachedDate === today && cachedRates && allActiveCached) return;

  // 3. Fetch fresh daily rates (supports CNY, USD, EUR, MAD, SGD)
  try {
    const res = await fetch("https://open.er-api.com/v6/latest/CNY");
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.rates) {
      RATES_FROM_CNY = {
        ...data.rates,
        CNY: 1,
      };
      localStorage.setItem("fx_rates_data", JSON.stringify(RATES_FROM_CNY));
      localStorage.setItem("fx_rates_date", today);
      console.log("[FX] Live daily rates updated:", RATES_FROM_CNY);

      // Re-render numbers with fresh rates
      renderDashboard();
      if (!document.getElementById("tab-trust-vault").classList.contains("hidden")) {
        renderTrustVault(true);
      }
    }
  } catch {
    console.warn("[FX] Offline—using last cached exchange rates.");
  }
}

let allExpenses = [];
let deletedExpenses = [];
let allContacts = [];
let allLedgers = [];
let deletedLedgers = [];

let expenseChart = null;
let trustChartInstance = null;
let isSyncing = false;

let modalDatePickerInstance = null;
let ledgerDatePickerInstance = null;
let ledgerDueDatePickerInstance = null;

// ==================== 1. CURSOR GLOW & THEME TOGGLE ====================
const blob = document.getElementById("mouse-glow");
window.onpointermove = (event) => {
  if (!blob) return;
  blob.animate({ left: `${event.clientX}px`, top: `${event.clientY}px` }, { duration: 3000, fill: "forwards" });
};

const themeToggleBtn = document.getElementById("themeToggleBtn");
const themeToggleDarkIcon = document.getElementById("themeToggleDarkIcon");
const themeToggleLightIcon = document.getElementById("themeToggleLightIcon");

function applySavedTheme() {
  const saved = localStorage.getItem("color-theme") || "dark";
  if (saved === "dark") {
    document.documentElement.classList.add("dark");
    themeToggleLightIcon?.classList.remove("hidden");
    themeToggleDarkIcon?.classList.add("hidden");
  } else {
    document.documentElement.classList.remove("dark");
    themeToggleDarkIcon?.classList.remove("hidden");
    themeToggleLightIcon?.classList.add("hidden");
  }
}

themeToggleBtn?.addEventListener("click", () => {
  const isDark = document.documentElement.classList.toggle("dark");
  localStorage.setItem("color-theme", isDark ? "dark" : "light");
  themeToggleDarkIcon.classList.toggle("hidden");
  themeToggleLightIcon.classList.toggle("hidden");
});

function setSyncBadge(text) {
  const syncLabel = document.getElementById("sync-state-label");
  if (syncLabel) syncLabel.textContent = text;
}

async function updateOfflineBadge() {
  try {
    const [pendingExp, pendingLed] = await Promise.all([getPendingExpenses(), getPendingLedgers()]);
    const totalPending = pendingExp.length + pendingLed.length;
    setSyncBadge(totalPending > 0 ? `${t("offline_mode")} (${totalPending})` : t("offline_sqlite"));
  } catch {
    setSyncBadge(t("offline_mode"));
  }
}

// ==================== 2. AUTHENTICATION & BOOT ====================
window.setAppLanguage = function (langCode) {
  applyLanguage(langCode);
  rebuildCustomSelect(document.getElementById("transaction_type"));
  rebuildCustomSelect(document.querySelector('#quickLogForm select[name="payment_method"]'));
  if (typeof renderOnboardingStep === "function" && !document.getElementById("onboardingModal")?.classList.contains("hidden")) {
    renderOnboardingStep();
  }
  if (localStorage.getItem("auth_token")) {
    populateMonthDropdown(allExpenses);
    renderDashboard();
    renderTrustVault(false);
    renderRecycleBin();
    renderSettingsView();
    renderRecurringBills();
    updatePinSettingsUI();
    markPreferencesDirtyAndSync();
  }
};

window.addEventListener("DOMContentLoaded", async () => {
  applySavedTheme();
  applyLanguage(getCurrentLanguage());

  document.querySelectorAll("[data-lang-selector]:not(#settingsLanguageSelect)").forEach((sel) => {
    sel.addEventListener("change", (e) => window.setAppLanguage(e.target.value));
  });

  try {
    await initDB();
    setSyncBadge("SQLite Ready");
  } catch (err) {
    console.error("SQLite init failed:", err);
  }

  modalDatePickerInstance = flatpickr("#modalDatePicker", {
    defaultDate: "today",
    dateFormat: "Y-m-d",
    disableMobile: true,
    animate: true,
  });

  ledgerDatePickerInstance = flatpickr("#ledgerDatePicker", {
    defaultDate: "today",
    dateFormat: "Y-m-d",
    disableMobile: true,
    animate: true,
  });

  ledgerDueDatePickerInstance = flatpickr("#ledgerDueDatePicker", {
    dateFormat: "Y-m-d",
    disableMobile: true,
    animate: true,
  });

  const savedCurrency = localStorage.getItem("default_currency") || "CNY";
  const dashCurr = document.getElementById("displayCurrencySelect");
  const vaultCurr = document.getElementById("vaultDisplayCurrencySelect");
  if (dashCurr) dashCurr.value = savedCurrency;
  if (vaultCurr) vaultCurr.value = savedCurrency;

  loadLiveCurrencyRates();

  initMagicSelects();

  syncCategoryDropdown();

  const bindCustomFileInput = (inputId) => {
    const input = document.getElementById(inputId);
    const label = document.querySelector(`[data-file-label-for="${inputId}"]`);
    if (!input || !label) return;
    const syncLabel = () => {
      const file = input.files?.[0];
      if (file) {
        label.removeAttribute("data-i18n");
        label.textContent = file.name;
      } else {
        label.setAttribute("data-i18n", "no_file_chosen");
        label.textContent = t("no_file_chosen");
      }
    };
    input.addEventListener("change", syncLabel);
    input.form?.addEventListener("reset", () => setTimeout(syncLabel, 0));
  };
  bindCustomFileInput("quickLogReceipt");
  bindCustomFileInput("ledger_receipt");

  const savedToken = localStorage.getItem("auth_token");
  if (savedToken) {
    await enterApp(savedToken);
  }
});

async function syncIfNeeded() {
  const token = localStorage.getItem("auth_token");
  if (!token || isSyncing) return;
  const [pendingExp, pendingLed] = await Promise.all([getPendingExpenses(), getPendingLedgers()]);
  const currentStatus = document.getElementById("sync-state-label")?.textContent || "";
  if (pendingExp.length > 0 || pendingLed.length > 0 || currentStatus.includes("Offline") || currentStatus.includes("Error")) {
    syncWithServer(token);
  }
}

window.addEventListener("online", () => {
  const token = localStorage.getItem("auth_token");
  if (token) syncWithServer(token);
});
window.addEventListener("focus", syncIfNeeded);
window.addEventListener("offline", updateOfflineBadge);
setInterval(syncIfNeeded, 15000);

document.getElementById("sync-state-label")?.closest(".rounded-2xl")?.addEventListener("click", () => {
  const token = localStorage.getItem("auth_token");
  if (token) syncWithServer(token);
});

document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const loginError = document.getElementById("login-error");
  const btn = document.getElementById("login-submit-btn");
  loginError.classList.add("hidden");
  const btnSpan = btn.querySelector("span");
  if (btnSpan) btnSpan.textContent = "...";
  btn.disabled = true;

  const username = document.getElementById("username").value.trim();
  const password = document.getElementById("password").value;

  try {
    const res = await fetch(`${API_BASE}/api/login/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();

    if (!res.ok || !data.token) {
      loginError.textContent = "Invalid username or password.";
      loginError.classList.remove("hidden");
      return;
    }

    // Find out who actually signed in (they may have typed their email).
    let accountName = username;
    try {
      const profileRes = await fetch(`${API_BASE}/api/profile/`, { headers: { Authorization: `Token ${data.token}` } });
      if (profileRes.ok) accountName = (await profileRes.json()).username || username;
    } catch {
      /* keep typed name */
    }

    // If a different account used this computer before (e.g. after a session
    // expired), wipe its cached data so it can't show up — or be uploaded — here.
    const previousOwner = localStorage.getItem("db_owner");
    if (previousOwner && previousOwner.toLowerCase() !== accountName.toLowerCase()) {
      await clearLocalDB();
      [
        "custom_categories", "active_currencies", "default_currency", "monthly_budget",
        "recurring_bills", "deleted_recurring_bills", "onboarding_done", "prefs_dirty",
        "avatar_url", "last_sync_time", "app_pin_hash", "pin_attempts", "pin_lockout_until",
      ].forEach((k) => localStorage.removeItem(k));
    }
    localStorage.setItem("db_owner", accountName);

    localStorage.setItem("auth_token", data.token);
    localStorage.setItem("username", accountName);
    await enterApp(data.token);
  } catch {
    loginError.textContent = "Cannot reach server. First login requires internet.";
    loginError.classList.remove("hidden");
  } finally {
    const btnSpan = btn.querySelector("span");
    if (btnSpan) btnSpan.textContent = t("access_vault");
    btn.disabled = false;
  }
});

function renderAvatar(username, imageUrl) {
  const initial = (username || "U").charAt(0).toUpperCase();
  const avatarEl = document.getElementById("nav-avatar");
  document.getElementById("nav-username").textContent = username || "User";

  if (!imageUrl) {
    avatarEl.textContent = initial;
    return;
  }

  const fullUrl = imageUrl.startsWith("http") ? imageUrl : `${API_BASE}${imageUrl}`;
  const img = document.createElement("img");
  img.src = fullUrl;
  img.alt = initial;
  img.className = "w-full h-full object-cover";
  img.onerror = () => { avatarEl.textContent = initial; };
  avatarEl.replaceChildren(img);
}

async function enterApp(token) {
  document.getElementById("login-view").classList.add("hidden");
  document.getElementById("app-shell").classList.remove("hidden");

  renderAvatar(localStorage.getItem("username") || "User", localStorage.getItem("avatar_url") || "");

  await loadFromLocalSQLite();
  await checkAndRunRecurringBills();
  renderRecurringBills();
  await Promise.all([loadProfile(token), syncWithServer(token)]);
  await sweepOrphanedCategories();
  await checkAndRunRecurringBills();
  renderRecurringBills();
  initCurrenciesAndOnboarding();
  initPinLock();
}

async function refreshMemoryFromSQLite() {
  allExpenses = await getLocalExpenses();
  deletedExpenses = await getDeletedExpenses();
  allContacts = await getLocalContacts();
  allLedgers = await getLocalLedgers();
  deletedLedgers = await getDeletedLedgers();
}

async function loadFromLocalSQLite() {
  try {
    await refreshMemoryFromSQLite();
    populateMonthDropdown(allExpenses);
    renderDashboard();
    renderTrustVault(false);
    renderRecycleBin();
    updateSidebarBadges();
  } catch (err) {
    console.error("Failed reading local SQLite:", err);
  }
}

async function loadProfile(token) {
  try {
    const res = await fetch(`${API_BASE}/api/profile/`, {
      headers: { Authorization: `Token ${token}` },
    });
    if (!res.ok) return;
    const profile = await res.json();
    const uname = profile.username || localStorage.getItem("username") || "User";
    localStorage.setItem("username", uname);
    if (profile.image) localStorage.setItem("avatar_url", profile.image);
    renderAvatar(uname, profile.image || "");
  } catch {
    // Offline: keep cached username & avatar initial
  }
}


// ==================== 3. OFFLINE-FIRST SYNC ENGINE ==================== //

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}


function collectLocalPreferences() {
  return {
    custom_categories: getCategories(),
    active_currencies: getActiveCurrencies(),
    default_currency: localStorage.getItem("default_currency") || "CNY",
    monthly_budget: localStorage.getItem("monthly_budget") || "0",
    recurring_bills: getRecurringBills(),
    deleted_recurring_bills: getDeletedRecurringBills(),
    app_language: getCurrentLanguage(),
    onboarding_done: true,
  };
}

function applyRemotePreferences(remote) {
  if (!remote || typeof remote !== "object") return;

  if (Array.isArray(remote.custom_categories) && remote.custom_categories.length >= 3) {
    localStorage.setItem("custom_categories", JSON.stringify(remote.custom_categories));
  }
  if (Array.isArray(remote.active_currencies) && remote.active_currencies.length > 0) {
    localStorage.setItem("active_currencies", JSON.stringify(remote.active_currencies));
  }
  if (remote.default_currency) {
    localStorage.setItem("default_currency", remote.default_currency);
  }
  if (remote.monthly_budget !== undefined) {
    localStorage.setItem("monthly_budget", String(remote.monthly_budget));
  }
  if (Array.isArray(remote.recurring_bills)) {
    localStorage.setItem("recurring_bills", JSON.stringify(remote.recurring_bills));
  }
  if (Array.isArray(remote.deleted_recurring_bills)) {
    localStorage.setItem("deleted_recurring_bills", JSON.stringify(remote.deleted_recurring_bills));
  }
  if (remote.app_language && LANGUAGES[remote.app_language]) {
    applyLanguage(remote.app_language);
  }
  if (remote.custom_categories || remote.default_currency) {
    localStorage.setItem("onboarding_done", "true");
  }

  syncAllCurrencyDropdowns(true);
  syncCategoryDropdown();
  renderCategoryManager();
  renderRecurringBills();
  renderRecycleBin();
  updateSidebarBadges();
  renderDashboard();
}

async function syncUserPreferences(token) {
  if (!token) return;
  const isDirty = localStorage.getItem("prefs_dirty") === "true";

  try {
    if (isDirty) {
      const res = await fetchWithTimeout(`${API_BASE}/api/preferences/`, {
        method: "PUT",
        headers: {
          Authorization: `Token ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ data: collectLocalPreferences() }),
      }, 15000);
      if (res.ok) {
        localStorage.removeItem("prefs_dirty");
      }
      return;
    }

    const res = await fetchWithTimeout(`${API_BASE}/api/preferences/`, {
      headers: { Authorization: `Token ${token}` },
    }, 15000);
    if (!res.ok) return;

    const payload = await res.json();
    const remoteData = payload?.data || {};
    if (remoteData && (remoteData.onboarding_done || remoteData.default_currency)) {
      applyRemotePreferences(remoteData);
    }
  } catch (err) {
    console.warn("[Prefs] Offline—using local settings:", err);
  }
}

function markPreferencesDirtyAndSync() {
  localStorage.setItem("prefs_dirty", "true");
  const token = localStorage.getItem("auth_token");
  if (token) syncUserPreferences(token);
}


async function syncWithServer(token, options = {}) {
  const { silent = false } = options;
  if (isSyncing) return;
  isSyncing = true;
  if (!silent) setSyncBadge(t("syncing"));

  try {
    // STEP A: Push pending local expense mutations to Django
    const pendingExpenses = await getPendingExpenses();
    for (const item of pendingExpenses) {
      if (item.sync_status === "pending_create") {
        const formData = new FormData();
        formData.append("amount", String(item.amount));
        formData.append("currency", item.currency || "CNY");
        formData.append("date", item.date);
        formData.append("category", item.category);
        formData.append("project", item.project || "");
        const safeMethod = item.payment_method === "Auto-Bill" ? "Bank Card" : (item.payment_method || "Cash");
        formData.append("payment_method", safeMethod);
        formData.append("notes", item.notes || "");

        const res = await fetchWithTimeout(`${API_BASE}/api/expenses/`, {
          method: "POST",
          headers: { Authorization: `Token ${token}` },
          body: formData,
        }, 15000);
        if (res.ok) {
          const created = await res.json();
          await markExpenseSynced(item.local_id, created.id);
        } else {
          console.error("[Sync] Expense create rejected:", res.status, await res.text());
        }
      } else if (item.sync_status === "pending_delete" && item.server_id) {
        const res = await fetchWithTimeout(`${API_BASE}/api/expenses/${item.server_id}/`, {
          method: "PATCH",
          headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ is_deleted: true }),
        }, 15000);
        if (res.ok) await markExpenseSynced(item.local_id);
        else if (res.status === 404) await removeLocalExpenseRow(item.local_id); // already gone on server
      } else if (item.sync_status === "pending_restore" && item.server_id) {
        const res = await fetchWithTimeout(`${API_BASE}/api/expenses/${item.server_id}/`, {
          method: "PATCH",
          headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ is_deleted: false }),
        }, 15000);
        if (res.ok) await markExpenseSynced(item.local_id);
        else if (res.status === 404) await requeueExpenseAsCreate(item.local_id); // re-upload it
      } else if (item.sync_status === "pending_permanent_delete" && item.server_id) {
        const res = await fetchWithTimeout(`${API_BASE}/api/expenses/${item.server_id}/`, {
          method: "DELETE",
          headers: { Authorization: `Token ${token}` },
        }, 15000);
        if (res.ok || res.status === 404) await removeLocalExpenseRow(item.local_id);
      }
    }

    // STEP B: Push pending local Trust Vault mutations to Django
    const pendingLedgers = await getPendingLedgers();
    for (const item of pendingLedgers) {
      if (item.sync_status === "pending_create") {
        const contactId = await getOrCreateContactId(item.contact_name, token);
        const formData = new FormData();
        formData.append("contact", String(contactId));
        formData.append("transaction_type", item.transaction_type);
        formData.append("amount", String(item.amount));
        formData.append("date", item.date);
        formData.append("description", item.description || "");
        if (item.due_date) formData.append("due_date", item.due_date);

        const res = await fetchWithTimeout(`${API_BASE}/api/ledgers/`, {
          method: "POST",
          headers: { Authorization: `Token ${token}` },
          body: formData,
        }, 15000);
        if (res.ok) {
          const created = await res.json();
          await markLedgerSynced(item.local_id, created.id);
        } else {
          console.error("[Sync] Ledger create rejected:", res.status, await res.text());
        }
      } else if (item.sync_status === "pending_delete" && item.server_id) {
        const res = await fetchWithTimeout(`${API_BASE}/api/ledgers/${item.server_id}/`, {
          method: "PATCH",
          headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ is_deleted: true }),
        }, 15000);
        if (res.ok) await markLedgerSynced(item.local_id);
        else if (res.status === 404) await removeLocalLedgerRow(item.local_id);
      } else if (item.sync_status === "pending_restore" && item.server_id) {
        const res = await fetchWithTimeout(`${API_BASE}/api/ledgers/${item.server_id}/`, {
          method: "PATCH",
          headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ is_deleted: false }),
        }, 15000);
        if (res.ok) await markLedgerSynced(item.local_id);
        else if (res.status === 404) await requeueLedgerAsCreate(item.local_id);
      } else if (item.sync_status === "pending_permanent_delete" && item.server_id) {
        const res = await fetchWithTimeout(`${API_BASE}/api/ledgers/${item.server_id}/`, {
          method: "DELETE",
          headers: { Authorization: `Token ${token}` },
        }, 15000);
        if (res.ok || res.status === 404) await removeLocalLedgerRow(item.local_id);
      }
    }

    // STEP B2: Sync User Preferences (Categories, Colors, Currencies, Budget, Recurring Bills)
    await syncUserPreferences(token);

    // STEP C: Pull latest authoritative data from Django & cache into SQLite
    const [expRes, contactsRes, ledgersRes] = await Promise.all([
      // include_deleted=1: also returns recycle-bin rows, so deletes and restores
      // made on the website show up here too.
      fetchWithTimeout(`${API_BASE}/api/expenses/?include_deleted=1`, { headers: { Authorization: `Token ${token}` } }, 15000),
      fetchWithTimeout(`${API_BASE}/api/contacts/`, { headers: { Authorization: `Token ${token}` } }, 15000),
      fetchWithTimeout(`${API_BASE}/api/ledgers/?include_deleted=1`, { headers: { Authorization: `Token ${token}` } }, 15000),
    ]);

    if (expRes.status === 401) {
      logout();
      return;
    }

    if (expRes.ok) {
      const serverExpenses = await expRes.json();
      await cacheExpensesFromServer(serverExpenses);
      await pruneExpensesMissingOnServer(serverExpenses);
    }

    if (contactsRes.ok && ledgersRes.ok) {
      const serverContacts = await contactsRes.json();
      const serverLedgers = await ledgersRes.json();
      await cacheTrustVaultFromServer(serverContacts, serverLedgers);
      await pruneTrustVaultMissingOnServer(serverContacts, serverLedgers);
    }

    if (silent) {
      await refreshMemoryFromSQLite();
    } else {
      await loadFromLocalSQLite();
      const isVaultOpen = !document.getElementById("tab-trust-vault").classList.contains("hidden");
      if (isVaultOpen) renderTrustVault(true);
    }

    const [remExp, remLed] = await Promise.all([getPendingExpenses(), getPendingLedgers()]);
    const remaining = remExp.length + remLed.length;
    setSyncBadge(remaining === 0 ? t("live_synced") : `Sync Error (${remaining})`);
    if (remaining === 0) {
      localStorage.setItem("last_sync_time", new Date().toLocaleString());
      const syncTimeEl = document.getElementById("last-sync-time");
      if (syncTimeEl) syncTimeEl.textContent = localStorage.getItem("last_sync_time");
    }
  } catch (err) {
    console.warn("Server unreachable, running in offline SQLite mode:", err);
    await updateOfflineBadge();
  } finally {
    isSyncing = false;
  }
}

// ==================== 4. DASHBOARD: EXPENSES ====================
function getAppLocale() {
  const map = { en: "en-US", ar: "ar-EG-u-nu-latn", dar: "ar-MA-u-nu-latn", zh: "zh-CN", fr: "fr-FR" };
  return map[getCurrentLanguage()] || "en-US";
}

function populateMonthDropdown(expenses) {
  const monthSelect = document.getElementById("monthFilterSelect");
  const currentYM = getCurrentYearMonth();
  const targetVal = isInitialMonthLoad ? currentYM : monthSelect.value;
  isInitialMonthLoad = false;

  // Always include the current month even if 0 expenses are logged yet
  const monthSet = new Set(expenses.map((e) => e.date.slice(0, 7)));
  monthSet.add(currentYM);
  const months = [...monthSet].sort().reverse();

  monthSelect.innerHTML = `<option value="all">${t("all_months")}</option>`;
  months.forEach((ym) => {
    const [y, m] = ym.split("-");
    const label = new Date(Number(y), Number(m) - 1, 1).toLocaleString(getAppLocale(), {
      month: "long",
      year: "numeric",
    });
    const opt = document.createElement("option");
    opt.value = ym;
    opt.textContent = label;
    if (ym === targetVal) opt.selected = true;
    monthSelect.appendChild(opt);
  });

  const existingWrapper = monthSelect.parentElement;
  if (existingWrapper && existingWrapper.classList.contains("magic-wrapper")) {
    existingWrapper.parentNode.insertBefore(monthSelect, existingWrapper);
    existingWrapper.remove();
    delete monthSelect.dataset.magicActive;
  }
  initMagicSelects(document.getElementById("top-filters-container"));
}

function convertAmount(item, targetCurrency) {
  if (item.currency === targetCurrency) return parseFloat(item.amount) || 0;
  const inCny = parseFloat(item.amount_in_cny) || parseFloat(item.amount) || 0;
  return inCny * (RATES_FROM_CNY[targetCurrency] || 1);
}

function getFilteredExpenses() {
  const selectedMonth = document.getElementById("monthFilterSelect")?.value || "all";
  const searchTerm = (document.getElementById("searchInput")?.value || "").trim().toLowerCase();
  const displayCurrency = document.getElementById("displayCurrencySelect")?.value || "CNY";
  const sym = CURRENCY_SYMBOLS[displayCurrency] || "";

  return allExpenses.filter((exp) => {
    if (selectedMonth !== "all" && !String(exp.date || "").startsWith(selectedMonth)) {
      return false;
    }

    if (searchTerm) {
      const dispAmt = convertAmount(exp, displayCurrency).toFixed(2);

      const searchableText = [
        exp.date,
        exp.category,
        exp.notes,
        exp.payment_method,
        exp.project,
        displayCurrency,
        dispAmt,
        `${sym}${dispAmt}`,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      if (!searchableText.includes(searchTerm)) return false;
    }

    return true;
  });
}

function updateDashboardMetricsAndChart() {
  const displayCurrency = document.getElementById("displayCurrencySelect").value;
  const symbol = CURRENCY_SYMBOLS[displayCurrency] || "¥";
  const filtered = getFilteredExpenses();

  document.querySelectorAll(".currency-symbol").forEach((el) => (el.textContent = symbol));
  document.getElementById("banner-currency-base").textContent = displayCurrency;
  document.getElementById("banner-vault-node").textContent = `${displayCurrency} ${t("node_suffix")}`;

  let totalSpent = 0;
  const categoryTotals = {};
  const uniqueDates = new Set();

  filtered.forEach((exp) => {
    const val = convertAmount(exp, displayCurrency);
    totalSpent += val;
    uniqueDates.add(exp.date);
    categoryTotals[exp.category] = (categoryTotals[exp.category] || 0) + val;
  });

  const dailyAverage = uniqueDates.size > 0 ? totalSpent / uniqueDates.size : 0;
  const sortedCats = Object.entries(categoryTotals).sort((a, b) => b[1] - a[1]);
  const highestCategory = sortedCats.length > 0 ? sortedCats[0][0] : t("none_label");

  document.getElementById("stat-total-spent").setAttribute("data-target", totalSpent.toFixed(2));
  document.getElementById("stat-daily-avg").setAttribute("data-target", dailyAverage.toFixed(2));
  document.getElementById("stat-top-category").textContent = highestCategory;
  const topCatBadge = document.getElementById("stat-top-category-badge");
  if (topCatBadge) {
    const topPct = totalSpent > 0 && sortedCats.length > 0 ? (sortedCats[0][1] / totalSpent) * 100 : 0;
    topCatBadge.textContent = sortedCats.length > 0 ? `${topPct.toFixed(1)}% ${t("of_total_spend")}` : t("no_expenses_yet");
  }
  animateCounters(".animated-counter");

  updateChart(
    sortedCats.map((c) => c[0]),
    sortedCats.map((c) => Number(c[1].toFixed(2))),
    symbol
  );

  updateBurnRatePanel(totalSpent, displayCurrency, symbol);

  return { filtered, displayCurrency, symbol };
}

function renderDashboard() {
  const { filtered, displayCurrency, symbol } = updateDashboardMetricsAndChart();
  renderTransactionsTable(filtered, displayCurrency, symbol);
  renderFinancialIntelligence();
  updateSidebarBadges();
}

let expenseChartSymbol = "¥";
let lastExpenseChartSig = "";

function updateChart(labels, data, symbol) {
  const canvas = document.getElementById("expenseChart");
  if (!canvas) return;

  const colors = labels.map((l) => getCategoryColor(l));
  const sig = `${labels.join(",")}|${data.join(",")}|${symbol}|${colors.join(",")}`;
  if (expenseChart && lastExpenseChartSig === sig) return;
  lastExpenseChartSig = sig;
  expenseChartSymbol = symbol;

  const ctx = canvas.getContext("2d");
  if (expenseChart) {
    expenseChart.data.labels = labels;
    expenseChart.data.datasets[0].data = data;
    expenseChart.data.datasets[0].backgroundColor = colors.map((c) => c + "d9");
    expenseChart.data.datasets[0].hoverBackgroundColor = colors;
    expenseChart.update();
    return;
  }

  Chart.defaults.color = "#9ca3af";
  Chart.defaults.borderColor = "rgba(156, 163, 175, 0.1)";

  expenseChart = new Chart(ctx, {
    type: "bar",
    data: {
      labels,
      datasets: [
        {
          label: "Amount Spent",
          data,
          backgroundColor: colors.map((c) => c + "d9"),
          hoverBackgroundColor: colors,
          borderRadius: 8,
          borderSkipped: false,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: {
        y: { beginAtZero: true, ticks: { callback: (value) => expenseChartSymbol + value } },
        x: { grid: { display: false } },
      },
      animations: {
        y: {
          duration: 1600,
          easing: "easeInOutQuad",
          from: (context) => (context.type === "data" ? context.chart.scales.y.getPixelForValue(0) : undefined),
        },
      },
    },
  });
}

function getPaymentBadgeHTML(method) {
  if (method === "WeChat Pay") {
    return `<span class="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 shadow-sm">
      <span class="w-6 h-6 rounded-lg bg-[#07c160] text-white flex items-center justify-center shadow-sm">
        <svg class="w-4 h-4 fill-current" viewBox="0 0 24 24"><path d="M8.5,13.5C7.67,13.5 7,12.83 7,12C7,11.17 7.67,10.5 8.5,10.5C9.33,10.5 10,11.17 10,12C10,12.83 9.33,13.5 8.5,13.5M15.5,13.5C14.67,13.5 14,12.83 14,12C14,11.17 14.67,10.5 15.5,10.5C16.33,10.5 17,11.17 17,12C17,12.83 16.33,13.5 15.5,13.5M12,2C6.48,2 2,5.92 2,10.75C2,13.39 3.32,15.75 5.5,17.35V21L9.16,18.97C10.06,19.22 11.01,19.35 12,19.35C17.52,19.35 22,15.43 22,10.75C22,5.92 17.52,2 12,2Z"/></svg>
      </span>${t("pay_wechat")}</span>`;
  }
  if (method === "Alipay") {
    return `<span class="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20 shadow-sm">
      <span class="w-6 h-6 rounded-lg bg-[#1677ff] text-white flex items-center justify-center shadow-sm font-black text-xs">支</span>${t("pay_alipay")}</span>`;
  }
  if (method === "Bank Card") {
    return `<span class="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20 shadow-sm">
      <span class="w-6 h-6 rounded-lg bg-indigo-500 text-white flex items-center justify-center shadow-sm">
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M3 10h18M7 15h1m4 0h1m-7 4h12a3 3 0 003-3V8a3 3 0 00-3-3H6a3 3 0 00-3 3v8a3 3 0 003 3z"/></svg>
      </span>${t("pay_bank_card")}</span>`;
  }
  return `<span class="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 shadow-sm">
    <span class="w-6 h-6 rounded-lg bg-amber-500 text-white flex items-center justify-center shadow-sm">
      <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M17 9V7a2 2 0 00-2-2H5a2 2 0 00-2 2v6a2 2 0 002 2h2m2 4h10a2 2 0 002-2v-6a2 2 0 00-2-2H9a2 2 0 00-2 2v6a2 2 0 002 2zm7-5a2 2 0 11-4 0 2 2 0 014 0z"/></svg>
    </span>${method && method !== "Cash" ? method : t("pay_cash")}</span>`;
}

function renderTransactionsTable(expenses, displayCurrency, symbol) {
  const tbody = document.getElementById("transactions-tbody");
  if (expenses.length === 0) {
    const searchTerm = (document.getElementById("searchInput")?.value || "").trim().toLowerCase();
    const selectedMonth = document.getElementById("monthFilterSelect")?.value || "all";

    let otherMonthMatches = 0;
    if (searchTerm && selectedMonth !== "all") {
      otherMonthMatches = allExpenses.filter((exp) => {
        const rawAmt = Number(exp.amount || 0);
        const cnyAmt = Number(exp.amount_in_cny || 0);
        const dispAmt = convertAmount(exp, displayCurrency);
        const text = [
          exp.date, exp.category, exp.notes, exp.payment_method, exp.project, exp.currency,
          String(exp.amount ?? ""), rawAmt.toFixed(2),
          String(exp.amount_in_cny ?? ""), cnyAmt.toFixed(2),
          dispAmt.toFixed(2), `${symbol}${dispAmt.toFixed(2)}`,
        ].filter(Boolean).join(" ").toLowerCase();
        return text.includes(searchTerm);
      }).length;
    }

    const hintBtn = otherMonthMatches > 0
      ? `<button type="button" onclick="const m=document.getElementById('monthFilterSelect'); m.value='all'; m.dispatchEvent(new Event('change')); window.rebuildCustomSelect(m);" class="mt-3 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-400 border border-cyan-500/30 text-xs font-extrabold transition-all cursor-pointer">${t("other_months_found")} ${otherMonthMatches} · ${t("show_all_months")}</button>`
      : "";

    tbody.innerHTML = `<tr><td colspan="5" class="p-8 text-center text-gray-400 dark:text-gray-500 font-medium italic"><div>${t("no_tx_period")}</div>${hintBtn}</td></tr>`;
    return;
  }

  tbody.innerHTML = expenses
    .map((exp, idx) => {
      const displayAmt = convertAmount(exp, displayCurrency).toFixed(2);
      const pendingBadge =
        exp.sync_status && exp.sync_status !== "synced"
          ? `<span class="bg-amber-500/15 text-amber-500 text-[10px] px-2 py-0.5 rounded-full font-bold border border-amber-500/30">${t("pending_sync")}</span>`
          : "";
      const projectBadge =
        exp.project && exp.project !== "None"
          ? `<span class="bg-cyan-50 dark:bg-cyan-950/60 text-cyan-700 dark:text-cyan-400 text-[11px] px-2.5 py-0.5 rounded-full font-semibold border border-cyan-200 dark:border-cyan-800/50">${escapeHtml(exp.project)}</span>`
          : "";
      const notesText =
        exp.notes && exp.notes !== "None"
          ? `<span class="text-gray-500 dark:text-gray-400 text-xs italic">${escapeHtml(exp.notes)}</span>`
          : "";
      const receiptBtn = exp.receipt
        ? `<div class="mt-2">
            <button type="button" onclick="openReceiptModal('${exp.receipt}', '${escapeAttr(exp.category)} - ${exp.date}')" class="inline-flex items-center gap-1.5 text-xs font-bold text-cyan-600 dark:text-cyan-400 hover:underline cursor-pointer">
              <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"></path></svg>
              ${t("view_receipt")}
            </button>
          </div>`
        : "";

      return `
        <tr class="border-b border-gray-100 dark:border-slate-800/60 hover:bg-gray-50/50 dark:hover:bg-slate-800/50 transition-colors animate-slide-in text-gray-700 dark:text-gray-300" style="animation-delay: ${Math.min(idx + 1, 10) * 60}ms;">
          <td class="p-4 whitespace-nowrap">${exp.date}</td>
          <td class="p-4">
            <div class="flex items-center gap-2 text-gray-900 dark:text-white font-bold">
              <span class="w-2.5 h-2.5 rounded-full flex-shrink-0" style="background:${getCategoryColor(exp.category)}; box-shadow: 0 0 8px ${getCategoryColor(exp.category)};"></span>
              ${escapeHtml(exp.category)} ${pendingBadge}
            </div>
            <div class="mt-1 flex flex-wrap items-center gap-2">${projectBadge}${notesText}</div>
            ${receiptBtn}
          </td>
          <td class="p-4 font-bold text-lg text-emerald-600 dark:text-emerald-400">
            <span class="stealth-blur">${symbol}${displayAmt}</span> <span class="text-xs text-gray-400 dark:text-slate-500 font-medium">${displayCurrency}</span>
          </td>
          <td class="p-4">${getPaymentBadgeHTML(exp.payment_method)}</td>
          <td class="p-4 text-center">
            <button type="button" onclick="deleteTransaction(this, '${exp.id}')" class="text-red-500 hover:text-white hover:bg-red-500 px-3 py-1.5 rounded-lg font-semibold text-sm transition-all duration-300">
              ${t("delete_btn")}
            </button>
          </td>
        </tr>`;
    })
    .join("");
}

document.getElementById("quickLogForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = localStorage.getItem("auth_token");
  const submitBtn = document.getElementById("quickLogSubmitBtn");
  const originalText = submitBtn.textContent;
  submitBtn.textContent = t("saving_btn");
  submitBtn.disabled = true;

  const formData = new FormData(e.target);
  const receiptInput = e.target.querySelector('input[name="receipt"]');
  if (!receiptInput || !receiptInput.files.length) {
    formData.delete("receipt");
  }

  const amountVal = parseFloat(formData.get("amount")) || 0;
  const currencyVal = formData.get("currency") || "CNY";
  const approxCny = amountVal / (RATES_FROM_CNY[currencyVal] || 1);
  let saved = true;

  const localRecord = {
    amount: amountVal,
    currency: currencyVal,
    amount_in_cny: approxCny,
    date: formData.get("date"),
    category: formData.get("category"),
    project: formData.get("project") || "",
    payment_method: formData.get("payment_method") || "Cash",
    notes: formData.get("notes") || "",
    receipt: "",
  };

  try {
    const res = await fetch(`${API_BASE}/api/expenses/`, {
      method: "POST",
      headers: { Authorization: `Token ${token}` },
      body: formData,
    });

    if (!res.ok) {
      showToast("Could not save expense: " + (await readError(res)), "error");
      saved = false;
      return;
    }

    const newExpense = await res.json();
    await addLocalExpense(newExpense, "synced", newExpense.id);
    setSyncBadge(t("live_synced"));
  } catch (err) {
    if (!isNetworkError(err)) {
      console.error("[QuickLog] Unexpected error:", err);
      showToast("Could not save expense. Please try again.", "error");
      saved = false;
      return;
    }
    await addLocalExpense(localRecord, "pending_create", null);
    await updateOfflineBadge();
  } finally {
    if (!saved) {
      submitBtn.textContent = originalText;
      submitBtn.disabled = false;
      return;
    }
    await loadFromLocalSQLite();
    showToast(t("toast_exp_logged"), "success");
    closeModal();
    setTimeout(() => {
      e.target.reset();
      modalDatePickerInstance?.setDate("today");
      const defaultCurr = localStorage.getItem("default_currency") || "CNY";
      const currSelect = e.target.querySelector('select[name="currency"]');
      if (currSelect) {
        currSelect.value = defaultCurr;
        rebuildCustomSelect(currSelect);
      }
      updateQuickLogFxPreview();
    }, 350);
    submitBtn.textContent = originalText;
    submitBtn.disabled = false;
  }
});

// ZERO-RELOAD SMOOTH DELETE (matches your website exactly)
window.deleteTransaction = async function (btn, id) {
  const token = localStorage.getItem("auth_token");
  const row = btn.closest("tr");
  const tbody = row.closest("tbody");

  // 1. Unlock CSS entrance animation & play exact red slide-left transition
  row.style.opacity = "1";
  row.style.transform = "translateX(0)";
  row.style.animation = "none";
  void row.offsetWidth;
  row.style.transition = "all 0.5s cubic-bezier(0.16, 1, 0.3, 1)";
  row.style.backgroundColor = "rgba(239, 68, 68, 0.15)";

  setTimeout(() => {
    row.style.opacity = "0";
    row.style.transform = "translateX(-100px)";
  }, 50);

  // 2. Move item to Recycle Bin in memory + SQLite immediately
  const removedItem = allExpenses.find((e) => String(e.id) === String(id));
  allExpenses = allExpenses.filter((e) => String(e.id) !== String(id));
  if (removedItem) {
    deletedExpenses.unshift({ ...removedItem, is_deleted: 1 });
  }

  // Smoothly update totals & bar chart without touching remaining table rows
  updateDashboardMetricsAndChart();

  updateSidebarBadges();
  showToast(t("toast_exp_binned"), "error", {
    label: t("undo_btn"),
    onClick: async () => {
      deletedExpenses = deletedExpenses.filter((e) => String(e.id) !== String(id));
      if (removedItem) allExpenses.unshift({ ...removedItem, is_deleted: 0 });
      await restoreLocalExpense(id);
      renderDashboard();
      updateSidebarBadges();
      if (token) syncWithServer(token, { silent: true });
      showToast(t("toast_exp_restored"), "success");
    },
  });

  setTimeout(() => {
    row.remove();
    if (tbody && tbody.children.length === 0) {
      tbody.innerHTML = `<tr class="animate-pop-up"><td colspan="5" class="p-8 text-center text-gray-400 dark:text-gray-500 font-medium italic">${t("no_tx_period")}</td></tr>`;
    }
  }, 500);

  await markLocalExpenseDeleted(id);
  if (token) syncWithServer(token, { silent: true });
};

// ==================== 5. TRUST VAULT: CONTACTS & LEDGERS ====================
function getContactName(ledger) {
  if (ledger.contact_name) return ledger.contact_name;
  if (ledger.contact && typeof ledger.contact === "object" && ledger.contact.name) return ledger.contact.name;
  const found = allContacts.find((c) => c.id === ledger.contact);
  return found ? found.name : "Unknown Contact";
}

function formatReadableDate(isoDate) {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-");
  return new Date(Number(y), Number(m) - 1, Number(d)).toLocaleDateString(getAppLocale(), {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });
}

// For values inside onclick="fn('...')": escape for the JS string, then for the HTML attribute.
function escapeAttr(str) {
  return String(str ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/\r?\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

let activeVaultFilter = "all";

function getLocalTodayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function getDueBadgeInfo(dueDateStr) {
  if (!dueDateStr) return null;
  const todayStr = getLocalTodayStr();
  const [ty, tm, td] = todayStr.split("-").map(Number);
  const [dy, dm, dd] = dueDateStr.split("-").map(Number);
  const diffDays = Math.round((new Date(dy, dm - 1, dd) - new Date(ty, tm - 1, td)) / 86400000);

  if (diffDays < 0) {
    return {
      isOverdue: true,
      priority: 0,
      html: `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 text-[10px] uppercase tracking-wider font-extrabold bg-rose-500/15 text-rose-500 rounded-lg border border-rose-500/30 animate-pulse">${t("overdue_prefix")} ${Math.abs(diffDays)}${t("days_short")}</span>`,
    };
  }
  if (diffDays === 0) {
    return {
      isOverdue: false,
      priority: 1,
      html: `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 text-[10px] uppercase tracking-wider font-extrabold bg-amber-500/15 text-amber-500 rounded-lg border border-amber-500/30">${t("due_today")}</span>`,
    };
  }
  if (diffDays <= 7) {
    return {
      isOverdue: false,
      priority: 2,
      html: `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 text-[10px] uppercase tracking-wider font-bold bg-cyan-500/15 text-cyan-500 rounded-lg border border-cyan-500/30">${t("due_in_prefix")} ${diffDays}${t("days_short")}</span>`,
    };
  }
  return {
    isOverdue: false,
    priority: 3,
    html: `<span class="inline-flex items-center gap-1 px-2.5 py-0.5 text-[10px] font-bold bg-slate-500/10 text-slate-400 rounded-lg border border-slate-500/20">${t("due_on")} ${formatReadableDate(dueDateStr)}</span>`,
  };
}

function buildContactGroups() {
  const groupsMap = new Map();

  allLedgers.forEach((ledger) => {
    const rawName = getContactName(ledger).trim() || "Unknown Contact";
    const key = rawName.toLowerCase();
    if (!groupsMap.has(key)) {
      groupsMap.set(key, {
        name: rawName,
        items: [],
        lentCny: 0,
        borrowedCny: 0,
        netCny: 0,
        hasOverdue: false,
        earliestDue: null,
        bestPriority: 99,
      });
    }
    const g = groupsMap.get(key);
    const amt = parseFloat(ledger.amount) || 0;
    g.items.push(ledger);
    if (ledger.transaction_type === "LENT") g.lentCny += amt;
    else g.borrowedCny += amt;
  });

  const groups = [...groupsMap.values()].map((g) => {
    g.netCny = g.lentCny - g.borrowedCny;
    g.items.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));

    if (Math.abs(g.netCny) >= 0.005) {
      g.items.forEach((item) => {
        if (!item.due_date) return;
        const info = getDueBadgeInfo(item.due_date);
        if (info && info.isOverdue) g.hasOverdue = true;
        if (info && info.priority < g.bestPriority) {
          g.bestPriority = info.priority;
          g.earliestDue = item.due_date;
        }
      });
    }
    return g;
  });

  // Sort: Overdue first -> Upcoming due dates -> Largest active balance -> Settled
  groups.sort((a, b) => {
    const aSettled = Math.abs(a.netCny) < 0.005;
    const bSettled = Math.abs(b.netCny) < 0.005;
    if (aSettled !== bSettled) return aSettled ? 1 : -1;
    if (a.bestPriority !== b.bestPriority) return a.bestPriority - b.bestPriority;
    return Math.abs(b.netCny) - Math.abs(a.netCny);
  });

  return groups;
}

window.copyVaultReminder = async function (contactName, formattedAmount, latestDesc, latestDate) {
  const msg = `Hey ${contactName} — quick reminder about ${formattedAmount}${latestDesc ? ` for "${latestDesc}"` : ""}${latestDate ? ` (logged ${formatReadableDate(latestDate)})` : ""}.`;
  try {
    await navigator.clipboard.writeText(msg);
    showToast(`Copied reminder for ${contactName}`, "success");
  } catch {
    showToast(msg, "info");
  }
};

function updateTrustVaultMetricsAndChart(animateNow = true) {
  const displayCurrency = document.getElementById("vaultDisplayCurrencySelect").value;
  const symbol = CURRENCY_SYMBOLS[displayCurrency] || "¥";
  const rate = RATES_FROM_CNY[displayCurrency] || 1;

  document.querySelectorAll(".vault-currency-symbol").forEach((el) => (el.textContent = symbol));
  document.getElementById("vault-display-currency-label").textContent = displayCurrency;

  const groups = buildContactGroups();
  let totalLent = 0;
  let totalBorrowed = 0;
  let activePeopleCount = 0;
  let overduePeopleCount = 0;
  let overdueTotalDisplay = 0;

  groups.forEach((g) => {
    const netConverted = g.netCny * rate;
    if (netConverted > 0.005) {
      totalLent += netConverted;
      activePeopleCount++;
    } else if (netConverted < -0.005) {
      totalBorrowed += Math.abs(netConverted);
      activePeopleCount++;
    }
    if (g.hasOverdue && Math.abs(netConverted) > 0.005) {
      overduePeopleCount++;
      overdueTotalDisplay += Math.abs(netConverted);
    }
  });

  const overdueCountEl = document.getElementById("top-overdue-count");
  const overdueAmtEl = document.getElementById("top-overdue-amount");
  const overdueDotEl = document.getElementById("overdue-status-dot");
  const overduePillEl = document.getElementById("vault-overdue-pill-count");

  if (overdueCountEl) overdueCountEl.textContent = String(overduePeopleCount);
  if (overdueAmtEl) {
    overdueAmtEl.textContent =
      overduePeopleCount > 0 ? `${symbol}${overdueTotalDisplay.toFixed(2)} ${t("past_due")}` : t("all_on_schedule");
  }
  if (overdueDotEl) {
    overdueDotEl.classList.toggle("animate-pulse", overduePeopleCount > 0);
    overdueDotEl.classList.toggle("opacity-30", overduePeopleCount === 0);
  }
  if (overduePillEl) {
    overduePillEl.textContent = String(overduePeopleCount);
    overduePillEl.classList.toggle("hidden", overduePeopleCount === 0);
  }

  const netBalance = totalLent - totalBorrowed;
  const activeVolume = totalLent + totalBorrowed;

  document.getElementById("top-lent").setAttribute("data-target", totalLent.toFixed(2));
  document.getElementById("top-borrowed").setAttribute("data-target", totalBorrowed.toFixed(2));
  document.getElementById("top-net").setAttribute("data-target", netBalance.toFixed(2));

  const topNetWrap = document.getElementById("top-net-wrapper");
  topNetWrap.className = `text-3xl font-extrabold stealth-blur ${netBalance >= 0 ? "text-cyan-600 dark:text-cyan-400" : "text-rose-500"}`;

  document.getElementById("matrix-volume").textContent = activeVolume.toFixed(2);
  document.getElementById("matrix-count").textContent = activePeopleCount;
  document.getElementById("chartCenterNet").textContent = Math.abs(netBalance).toFixed(0);
  document.getElementById("chart-net-color").className =
    netBalance >= 0 ? "text-2xl font-black text-cyan-600 dark:text-cyan-400 stealth-blur" : "text-2xl font-black text-rose-500 stealth-blur";

  if (animateNow) {
    animateCounters(".vault-animated-counter");
    renderTrustChart(totalLent, totalBorrowed, symbol);
  }

  return { symbol, rate, groups };
}

window.toggleVaultCardMenu = function (btn, event) {
  event.stopPropagation();
  const wrapper = btn.closest(".vault-menu-wrapper");
  const menu = wrapper?.querySelector(".vault-card-menu");
  if (!menu) return;

  const isHidden = menu.classList.contains("hidden");
  document.querySelectorAll(".vault-card-menu").forEach((m) => m.classList.add("hidden"));
  if (isHidden) menu.classList.remove("hidden");
};

document.addEventListener("click", () => {
  document.querySelectorAll(".vault-card-menu").forEach((m) => m.classList.add("hidden"));
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    document.querySelectorAll(".vault-card-menu").forEach((m) => m.classList.add("hidden"));
  }
});

window.openNewAgreementForContact = function (contactName) {
  document.getElementById("openLedgerModalBtn")?.click();
  setTimeout(() => {
    const nameInput = document.getElementById("contact_name");
    if (nameInput) nameInput.value = contactName;
    document.getElementById("ledger_amount")?.focus();
  }, 40);
};

window.deleteContactGroupLedgers = async function (contactName, btn) {
  const token = localStorage.getItem("auth_token");
  const card = btn.closest(".ledger-card");
  const key = contactName.trim().toLowerCase();

  const matching = allLedgers.filter(
    (l) => (getContactName(l).trim() || "Unknown Contact").toLowerCase() === key
  );
  if (matching.length === 0) return;

  if (card) {
    card.style.transition = "all 0.45s cubic-bezier(0.16, 1, 0.3, 1)";
    card.style.opacity = "0";
    card.style.transform = "translateX(-80px)";
  }

  const ids = new Set(matching.map((m) => String(m.id)));
  allLedgers = allLedgers.filter((l) => !ids.has(String(l.id)));
  matching.forEach((m) => deletedLedgers.unshift({ ...m, is_deleted: 1 }));

  updateTrustVaultMetricsAndChart(true);
  updateSidebarBadges();

  showToast(`Moved ${matching.length} record${matching.length === 1 ? "" : "s"} for ${contactName} to Recycle Bin`, "error", {
    label: t("undo_btn"),
    onClick: async () => {
      deletedLedgers = deletedLedgers.filter((l) => !ids.has(String(l.id)));
      matching.forEach((m) => allLedgers.unshift({ ...m, is_deleted: 0 }));
      for (const m of matching) await restoreLocalLedger(m.id);
      renderTrustVault(true);
      updateSidebarBadges();
      if (token) syncWithServer(token, { silent: true });
      showToast(`Restored ${contactName}'s records`, "success");
    },
  });

  setTimeout(() => renderTrustVault(false), 460);
  for (const m of matching) await markLocalLedgerDeleted(m.id);
  if (token) syncWithServer(token, { silent: true });
};

function renderTrustVault(animateNow = true) {
  const { symbol, rate, groups } = updateTrustVaultMetricsAndChart(animateNow);
  const searchTerm = (document.getElementById("vaultSearchInput")?.value || "").trim().toLowerCase();

  const filteredGroups = groups.filter((g) => {
    if (activeVaultFilter === "LENT" && g.netCny <= 0.005) return false;
    if (activeVaultFilter === "BORROWED" && g.netCny >= -0.005) return false;
    if (activeVaultFilter === "OVERDUE" && !g.hasOverdue) return false;

    if (searchTerm) {
      const netDisp = (Math.abs(g.netCny) * rate).toFixed(2);
      const itemStrings = g.items.map((i) => {
        const itemDisp = ((parseFloat(i.amount) || 0) * rate).toFixed(2);
        return `${i.description || ""} ${i.date || ""} ${itemDisp} ${symbol}${itemDisp}`;
      });
      const haystack = [g.name, netDisp, `${symbol}${netDisp}`, ...itemStrings]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(searchTerm)) return false;
    }
    return true;
  });

  const grid = document.getElementById("vault-grid");
  if (filteredGroups.length === 0) {
    grid.innerHTML = `
      <div class="col-span-full py-16 flex flex-col items-center justify-center bg-white/40 dark:bg-slate-900/40 backdrop-blur-2xl rounded-3xl border border-dashed border-gray-300 dark:border-slate-700">
        <h3 class="text-xl font-extrabold text-gray-900 dark:text-white">${allLedgers.length === 0 ? t("no_active_agreements") : t("no_matching_contacts")}</h3>
        <p class="text-sm text-gray-500 dark:text-gray-400 mt-1">${allLedgers.length === 0 ? t("no_agreements_hint") : t("no_matches_hint")}</p>
      </div>`;
    return;
  }

  grid.innerHTML = filteredGroups
    .map((g, idx) => {
      const isSettled = Math.abs(g.netCny) < 0.005;
      const isOwedToYou = g.netCny > 0.005;
      const absDisplayAmt = (Math.abs(g.netCny) * rate).toFixed(2);
      const latestItem = g.items[0];
      const dueBadge = !isSettled && g.earliestDue ? getDueBadgeInfo(g.earliestDue)?.html || "" : "";
      const hasPending = g.items.some((i) => i.sync_status && i.sync_status !== "synced");
      const pendingBadge = hasPending
        ? `<span class="inline-block px-2 py-0.5 text-[10px] uppercase font-bold bg-amber-500/15 text-amber-500 rounded-lg border border-amber-500/30">${t("pending_sync")}</span>`
        : "";

      const statusBadge = isSettled
        ? `<span class="inline-block px-3 py-1 text-[10px] uppercase tracking-wider font-bold bg-slate-500/15 text-slate-400 rounded-lg border border-slate-500/30">${t("settled_badge")}</span>`
        : isOwedToYou
        ? `<span class="inline-block px-3 py-1 text-[10px] uppercase tracking-wider font-bold bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 rounded-lg border border-emerald-200/50">${t("owes_you")}</span>`
        : `<span class="inline-block px-3 py-1 text-[10px] uppercase tracking-wider font-bold bg-rose-50 dark:bg-rose-500/10 text-rose-600 dark:text-rose-400 rounded-lg border border-rose-200/50">${t("you_owe")}</span>`;

      const avatarBg = isSettled
        ? "bg-gradient-to-br from-slate-500 to-slate-700"
        : isOwedToYou
        ? "bg-gradient-to-br from-emerald-400 to-emerald-600"
        : "bg-gradient-to-br from-rose-400 to-rose-600";

      const amountColor = isSettled ? "text-slate-400" : isOwedToYou ? "text-emerald-500" : "text-rose-500";
      const cardBorder = g.hasOverdue
        ? "border-rose-500/50 dark:border-rose-500/40"
        : "border-gray-200/80 dark:border-slate-800";

      const historyRows = g.items
        .map((item) => {
          const itemLent = item.transaction_type === "LENT";
          const itemAmt = ((parseFloat(item.amount) || 0) * rate).toFixed(2);
          const itemReceipt = item.receipt
            ? `<button type="button" onclick="openReceiptModal('${item.receipt}', '${escapeAttr(g.name)} - ${escapeAttr(item.description)}')" class="text-[11px] font-bold text-cyan-500 hover:underline">${t("receipt_word")}</button>`
            : "";
          return `
            <div class="flex items-center justify-between gap-2 py-2 px-2.5 rounded-xl bg-gray-100/70 dark:bg-slate-800/60 text-xs">
              <div class="min-w-0">
                <div class="font-bold text-gray-800 dark:text-gray-200 truncate">${item.description ? escapeHtml(item.description) : t("agreement_word")}</div>
                <div class="text-[10px] text-gray-400 flex items-center gap-2">
                  <span>${formatReadableDate(item.date)}</span>
                  ${item.due_date ? `<span>· ${t("due_on")} ${formatReadableDate(item.due_date)}</span>` : ""}
                  ${itemReceipt}
                </div>
              </div>
              <div class="flex items-center gap-2 flex-shrink-0">
                <span class="font-extrabold stealth-blur ${itemLent ? "text-emerald-500" : "text-rose-500"}">
                  ${itemLent ? "+" : "-"}${symbol}${itemAmt}
                </span>
                <button type="button" onclick="editLedger('${item.id}', '${escapeAttr(g.name)}', '${item.transaction_type}', '${item.amount}', '${item.date}', '${escapeAttr(item.description)}', '${item.due_date || ""}')" title="Edit" class="p-1 text-gray-400 hover:text-cyan-400 transition-colors">✎</button>
                <button type="button" onclick="deleteLedger('${item.id}', this)" title="Delete" class="p-1 text-gray-400 hover:text-rose-500 transition-colors">✕</button>
              </div>
            </div>`;
        })
        .join("");

      return `
        <div class="ledger-card bg-white/80 dark:bg-slate-900/80 backdrop-blur-2xl border ${cardBorder} rounded-3xl p-6 relative flex flex-col justify-between transition-transform duration-500 transform hover:-translate-y-1 animate-pop-up" style="animation-delay: ${Math.min(idx + 1, 8) * 70}ms;">
          <div>
            <div class="flex items-center justify-between gap-3 mb-4">
              <div class="flex items-center gap-3 min-w-0">
                <div class="w-12 h-12 rounded-xl flex items-center justify-center font-bold text-white shadow-lg flex-shrink-0 ${avatarBg}">
                  ${g.name.charAt(0).toUpperCase()}
                </div>
                <div class="min-w-0">
                  <h4 class="font-extrabold text-gray-900 dark:text-white text-lg truncate">${escapeHtml(g.name)}</h4>
                  <p class="text-xs font-semibold text-gray-500 dark:text-gray-400">${g.items.length} ${g.items.length === 1 ? t("record_word") : t("records_word")} · ${t("latest_word")} ${formatReadableDate(latestItem?.date)}</p>
                </div>
              </div>

              <div class="vault-menu-wrapper relative flex-shrink-0">
                <button type="button" onclick="toggleVaultCardMenu(this, event)" title="Card actions"
                  class="p-2 rounded-xl bg-gray-100/80 dark:bg-slate-800/80 text-gray-500 dark:text-gray-400 hover:text-cyan-400 hover:bg-cyan-500/10 transition-all">
                  <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 20 20">
                    <path d="M10 6a2 2 0 110-4 2 2 0 010 4zM10 12a2 2 0 110-4 2 2 0 010 4zM10 18a2 2 0 110-4 2 2 0 010 4z"/>
                  </svg>
                </button>

                <div class="vault-card-menu hidden absolute end-0 mt-2 w-52 rounded-2xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-2xl border border-gray-200/80 dark:border-slate-700/80 shadow-2xl p-1.5 z-40">
                  <button type="button" onclick="openNewAgreementForContact('${escapeAttr(g.name)}')"
                    class="w-full text-start px-3 py-2 rounded-xl text-xs font-bold text-gray-700 dark:text-slate-200 hover:bg-cyan-500/15 hover:text-cyan-400 flex items-center gap-2 transition-colors">
                    <span>＋</span><span>${t("add_record_with")} ${escapeHtml(g.name)}</span>
                  </button>
                  ${
                    latestItem
                      ? `<button type="button" onclick="editLedger('${latestItem.id}', '${escapeAttr(g.name)}', '${latestItem.transaction_type}', '${latestItem.amount}', '${latestItem.date}', '${escapeAttr(latestItem.description)}', '${latestItem.due_date || ""}')"
                          class="w-full text-start px-3 py-2 rounded-xl text-xs font-bold text-gray-700 dark:text-slate-200 hover:bg-cyan-500/15 hover:text-cyan-400 flex items-center gap-2 transition-colors">
                          <span>✎</span><span>${t("edit_latest_agreement")}</span>
                        </button>`
                      : ""
                  }
                  ${
                    isOwedToYou
                      ? `<button type="button" onclick="copyVaultReminder('${escapeAttr(g.name)}', '${escapeAttr(symbol + absDisplayAmt)}', '${escapeAttr(latestItem?.description || "")}', '${latestItem?.date || ""}')"
                          class="w-full text-start px-3 py-2 rounded-xl text-xs font-bold text-gray-700 dark:text-slate-200 hover:bg-emerald-500/15 hover:text-emerald-400 flex items-center gap-2 transition-colors">
                          <span>📋</span><span>${t("copy_polite_reminder")}</span>
                        </button>`
                      : ""
                  }
                  <div class="my-1 border-t border-gray-200/60 dark:border-slate-800"></div>
                  <button type="button" onclick="deleteContactGroupLedgers('${escapeAttr(g.name)}', this)"
                    class="w-full text-start px-3 py-2 rounded-xl text-xs font-bold text-rose-500 hover:bg-rose-500/15 flex items-center gap-2 transition-colors">
                    <span>🗑</span><span>${t("move_to_bin")}</span>
                  </button>
                </div>
              </div>
            </div>

            <div class="flex flex-wrap items-center gap-1.5 mb-3">
              ${statusBadge}
              ${dueBadge}
              ${pendingBadge}
            </div>

            <p class="text-sm text-gray-600 dark:text-gray-300 font-medium line-clamp-2 mb-4">${escapeHtml(latestItem?.description || "")}</p>

            <details class="group/hist mb-4">
              <summary class="list-none cursor-pointer inline-flex items-center gap-1.5 text-xs font-extrabold text-cyan-600 dark:text-cyan-400 hover:underline select-none">
                <span>${t("view_history")} (${g.items.length})</span>
                <svg class="w-3.5 h-3.5 transition-transform group-open/hist:rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M19 9l-7 7-7-7"></path></svg>
              </summary>
              <div class="mt-2.5 space-y-2 max-h-48 overflow-y-auto pr-1">
                ${historyRows}
              </div>
            </details>
          </div>

          <div class="flex justify-between items-center gap-3 border-t border-gray-100 dark:border-slate-800/80 pt-4 relative z-10">
            <div>
              <span class="block text-[10px] font-bold text-gray-400 dark:text-gray-500 uppercase tracking-widest">${t("net_balance")}</span>
              <span class="text-2xl font-extrabold stealth-blur ${amountColor}">
                ${symbol}<span class="amount-val">${absDisplayAmt}</span>
              </span>
            </div>

            ${
              !isSettled
                ? `<button type="button" onclick="openSettleModal('${escapeAttr(g.name)}', '${isOwedToYou ? "LENT" : "BORROWED"}', ${Math.abs(g.netCny).toFixed(4)})" class="px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-cyan-600 hover:from-emerald-400 hover:to-cyan-500 text-white text-xs font-extrabold shadow-md shadow-emerald-500/20 transition-all hover:-translate-y-0.5">
                    ${t("settle_up")}
                  </button>`
                : ""
            }
          </div>
        </div>`;
    })
    .join("");

  grid.querySelectorAll("details").forEach((det) => {
    det.addEventListener("toggle", () => {
      if (!det.open) return;
      const card = det.closest(".ledger-card");
      if (!card) return;
      requestAnimationFrame(() => {
        const overflow = card.getBoundingClientRect().bottom - (window.innerHeight - 24);
        if (overflow > 0) {
          window.scrollBy({ top: overflow, behavior: "smooth" });
        }
      });
    });
  });
}

const VAULT_TAB_ORDER = ["all", "LENT", "BORROWED", "OVERDUE"];
let vaultFilterAnimTimer = null;
let vaultFilterCleanupTimer = null;

document.querySelectorAll(".vault-filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const nextFilter = btn.dataset.vaultFilter || "all";
    if (nextFilter === activeVaultFilter) return;

    const oldIdx = VAULT_TAB_ORDER.indexOf(activeVaultFilter);
    const newIdx = VAULT_TAB_ORDER.indexOf(nextFilter);
    const dir = newIdx >= oldIdx ? 1 : -1;
    activeVaultFilter = nextFilter;

    document.querySelectorAll(".vault-filter-btn").forEach((b) => {
      const isOn = b === btn;
      const isOverdueBtn = b.dataset.vaultFilter === "OVERDUE";
      b.className = isOn
        ? isOverdueBtn
          ? "vault-filter-btn inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-extrabold bg-rose-500/15 text-rose-400 border border-rose-500/35 transition-all scale-[1.03]"
          : "vault-filter-btn inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-extrabold bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border border-cyan-500/30 transition-all scale-[1.03]"
        : "vault-filter-btn inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-white/60 dark:bg-slate-900/60 text-gray-600 dark:text-gray-300 border border-gray-200/80 dark:border-slate-800 hover:border-cyan-500/40 transition-all";
    });

    const grid = document.getElementById("vault-grid");
    if (!grid) {
      renderTrustVault(false);
      return;
    }

    clearTimeout(vaultFilterAnimTimer);
    clearTimeout(vaultFilterCleanupTimer);

    const startHeight = grid.offsetHeight;
    grid.style.height = `${startHeight}px`;
    grid.style.overflow = "hidden";

    // 1. Fast directional exit (120ms)
    grid.style.transition = "opacity 120ms ease-out, transform 120ms ease-out";
    grid.style.opacity = "0";
    grid.style.transform = `translateX(${-14 * dir}px)`;

    vaultFilterAnimTimer = setTimeout(() => {
      renderTrustVault(false);

      // Measure natural height of the new filtered cards
      grid.style.height = "auto";
      const endHeight = grid.offsetHeight;

      // Reset to starting height + opposite horizontal offset before gliding
      grid.style.transition = "none";
      grid.style.height = `${startHeight}px`;
      grid.style.opacity = "0";
      grid.style.transform = `translateX(${18 * dir}px)`;
      void grid.offsetWidth;

      // 2. Smoothly glide opacity, slide, and container height together (250ms)
      grid.style.transition =
        "opacity 250ms cubic-bezier(0.16, 1, 0.3, 1), transform 250ms cubic-bezier(0.16, 1, 0.3, 1), height 250ms cubic-bezier(0.16, 1, 0.3, 1)";
      grid.style.opacity = "1";
      grid.style.transform = "translateX(0)";
      grid.style.height = `${endHeight}px`;

      vaultFilterCleanupTimer = setTimeout(() => {
        grid.style.height = "";
        grid.style.overflow = "";
        grid.style.transform = "";
        grid.style.transition = "";
      }, 260);
    }, 120);
  });
});

document.getElementById("overdueSummaryCard")?.addEventListener("click", () => {
  const overdueBtn = document.querySelector('.vault-filter-btn[data-vault-filter="OVERDUE"]');
  overdueBtn?.click();
  document.getElementById("vault-grid")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
});

document.getElementById("vaultSearchInput")?.addEventListener("input", () => {
  renderTrustVault(false);
});


let trustChartSymbol = "¥";
let lastTrustChartSig = "";

function renderTrustChart(lent, borrowed, symbol) {
  const canvas = document.getElementById("trustChart");
  if (!canvas) return;

  const sig = `${lent.toFixed(2)}|${borrowed.toFixed(2)}|${symbol}|${getCurrentLanguage()}`;
  if (trustChartInstance && lastTrustChartSig === sig) return;
  lastTrustChartSig = sig;
  trustChartSymbol = symbol;

  const ctx = canvas.getContext("2d");
  const hasData = lent > 0 || borrowed > 0;
  const cData = hasData ? [lent, borrowed] : [1];

  const gradLent = ctx.createLinearGradient(0, 0, 0, 300);
  gradLent.addColorStop(0, "#34d399");
  gradLent.addColorStop(1, "#059669");

  const gradBorrowed = ctx.createLinearGradient(0, 0, 0, 300);
  gradBorrowed.addColorStop(0, "#fb7185");
  gradBorrowed.addColorStop(1, "#e11d48");

  const gradEmpty = ctx.createLinearGradient(0, 0, 0, 300);
  gradEmpty.addColorStop(0, "rgba(156, 163, 175, 0.15)");
  gradEmpty.addColorStop(1, "rgba(156, 163, 175, 0.05)");

  if (trustChartInstance) {
    trustChartInstance.data.labels = hasData ? [t("chart_deployed"), t("chart_obligations")] : [t("chart_empty")];
    trustChartInstance.data.datasets[0].data = cData;
    trustChartInstance.data.datasets[0].backgroundColor = hasData ? [gradLent, gradBorrowed] : [gradEmpty];
    trustChartInstance.data.datasets[0].hoverBackgroundColor = hasData ? ["#10b981", "#f43f5e"] : ["rgba(156, 163, 175, 0.25)"];
    trustChartInstance.update();
    return;
  }

  trustChartInstance = new Chart(ctx, {
    type: "doughnut",
    data: {
      labels: hasData ? [t("chart_deployed"), t("chart_obligations")] : [t("chart_empty")],
      datasets: [
        {
          data: cData,
          backgroundColor: hasData ? [gradLent, gradBorrowed] : [gradEmpty],
          hoverBackgroundColor: hasData ? ["#10b981", "#f43f5e"] : ["rgba(156, 163, 175, 0.25)"],
          borderColor: "transparent",
          borderWidth: 0,
          hoverOffset: 12,
          borderRadius: 20,
          spacing: 2,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      cutout: "84%",
      layout: { padding: 25 },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: false,
          external: ({ chart, tooltip }) => {
            const parent = chart.canvas.parentNode;
            let tip = parent.querySelector(".vault-ring-tooltip");
            if (!tip) {
              tip = document.createElement("div");
              tip.className = "vault-ring-tooltip";
              tip.style.cssText =
                "position:absolute;pointer-events:none;z-index:40;background:rgba(15,23,42,0.96);border:1px solid rgba(148,163,184,0.2);border-radius:12px;padding:10px 14px;box-shadow:0 12px 28px rgba(0,0,0,0.45);color:#fff;white-space:nowrap;opacity:0;transition:opacity 0.16s ease,left 0.16s ease,top 0.16s ease,transform 0.16s ease;";
              parent.appendChild(tip);
            }

            const isEmpty = chart.data.labels?.[0] === t("chart_empty");
            if (isEmpty || tooltip.opacity === 0 || !tooltip.dataPoints?.length) {
              tip.style.opacity = "0";
              return;
            }

            const dp = tooltip.dataPoints[0];
            const arc = dp.element;
            const color = dp.dataset.hoverBackgroundColor?.[dp.dataIndex] || "#22d3ee";
            const angle = Math.atan2(tooltip.caretY - arc.y, tooltip.caretX - arc.x);
            const dist = arc.outerRadius + 12;
            const rimX = arc.x + Math.cos(angle) * dist;
            const rimY = arc.y + Math.sin(angle) * dist;

            const cos = Math.cos(angle);
            const sin = Math.sin(angle);
            const canGoLeft = chart.canvas.getBoundingClientRect().left > 155;

            let tx = "-50%";
            let ty = sin < 0 ? "-100%" : "0%";
            if (cos < -0.25 && canGoLeft) {
              tx = "-100%";
              ty = "-50%";
            } else if (cos > 0.25) {
              tx = "0%";
              ty = "-50%";
            }

            tip.innerHTML = `
              <div style="font-size:12px;font-weight:800;color:#cbd5e1;margin-bottom:4px;">${dp.label}</div>
              <div style="display:flex;align-items:center;gap:8px;font-size:15px;font-weight:900;">
                <span style="width:10px;height:10px;border-radius:3px;background:${color};display:inline-block;"></span>
                <span>${trustChartSymbol}${Number(dp.raw).toFixed(2)}</span>
              </div>`;

            tip.style.left = `${rimX}px`;
            tip.style.top = `${rimY}px`;
            tip.style.transform = `translate(${tx}, ${ty})`;
            tip.style.opacity = "1";
          },
        },
      },
      animation: { animateScale: true, animateRotate: true, duration: 1600, easing: "easeOutExpo" },
    },
  });
}

function populateVaultContactSuggestions() {
  const datalist = document.getElementById("vaultContactsDatalist");
  if (!datalist) return;
  const names = new Set();
  allContacts.forEach((c) => c?.name && names.add(c.name.trim()));
  allLedgers.forEach((l) => {
    const n = getContactName(l);
    if (n && n !== "Unknown Contact") names.add(n.trim());
  });
  datalist.innerHTML = [...names]
    .sort((a, b) => a.localeCompare(b))
    .map((n) => `<option value="${escapeHtml(n)}">`)
    .join("");
}

function updateLedgerFxHint() {
  const hint = document.getElementById("ledgerFxHint");
  if (!hint) return;
  const curr = document.getElementById("ledger_currency")?.value || "CNY";
  const amt = parseFloat(document.getElementById("ledger_amount")?.value || "0");
  if (curr === "CNY" || !amt || amt <= 0) {
    hint.textContent = "";
    return;
  }
  const cnyVal = amt / (RATES_FROM_CNY[curr] || 1);
  hint.textContent = `(≈ ¥${cnyVal.toFixed(2)} CNY)`;
}

function updateLedgerOfflineHint() {
  const hint = document.getElementById("ledgerReceiptOfflineHint");
  if (!hint) return;
  const hasFile = (document.getElementById("ledger_receipt")?.files?.length || 0) > 0;
  hint.classList.toggle("hidden", navigator.onLine || !hasFile);
}

document.getElementById("ledger_amount")?.addEventListener("input", updateLedgerFxHint);
document.getElementById("ledger_currency")?.addEventListener("change", updateLedgerFxHint);
document.getElementById("ledger_receipt")?.addEventListener("change", updateLedgerOfflineHint);

async function getOrCreateContactId(contactName, token) {
  const existing = allContacts.find(
    (c) => c.name.toLowerCase() === contactName.toLowerCase() && !String(c.id).startsWith("local_")
  );
  if (existing) return existing.id;

  const res = await fetch(`${API_BASE}/api/contacts/`, {
    method: "POST",
    headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: contactName }),
  });

  if (!res.ok) throw new Error("Could not create contact: " + (await readError(res)));
  const created = await res.json();
  allContacts.push(created);
  return created.id;
}

document.getElementById("ledgerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = localStorage.getItem("auth_token");
  const btn = document.getElementById("ledgerSubmitBtn");
  btn.textContent = t("saving_btn");
  btn.disabled = true;

  const ledgerId = document.getElementById("ledger_id").value;
  const contactName = document.getElementById("contact_name").value.trim();
  const transactionType = document.getElementById("transaction_type").value;
  const selectedCurrency = document.getElementById("ledger_currency")?.value || "CNY";
  const rawAmount = parseFloat(document.getElementById("ledger_amount").value) || 0;
  const amountInCny = (rawAmount / (RATES_FROM_CNY[selectedCurrency] || 1)).toFixed(2);
  const date = document.getElementById("ledgerDatePicker").value;
  const dueDate = document.getElementById("ledgerDueDatePicker").value;
  const description = document.getElementById("ledger_description").value.trim();

  try {
    const contactId = await getOrCreateContactId(contactName, token);

    const formData = new FormData();
    formData.append("contact", contactId);
    formData.append("transaction_type", transactionType);
    formData.append("amount", amountInCny);
    formData.append("date", date);
    formData.append("description", description);
    // Send an empty value when editing so a removed due date is cleared on the server.
    if (dueDate || ledgerId) formData.append("due_date", dueDate || "");

    const receiptInput = document.getElementById("ledger_receipt");
    if (receiptInput && receiptInput.files.length > 0) {
      formData.append("receipt", receiptInput.files[0]);
    }

    const url = ledgerId ? `${API_BASE}/api/ledgers/${ledgerId}/` : `${API_BASE}/api/ledgers/`;
    const method = ledgerId ? "PATCH" : "POST";

    const res = await fetch(url, {
      method,
      headers: { Authorization: `Token ${token}` },
      body: formData,
    });

    if (!res.ok) {
      showToast("Could not save agreement: " + (await readError(res)), "error");
      return;
    }

    toggleLedgerModal(false);
    await syncWithServer(token);
    showToast(ledgerId ? t("toast_agr_updated") : t("toast_agr_saved"), "success");
  } catch (err) {
    if (!isNetworkError(err)) {
      console.error("[Ledger] Unexpected error:", err);
      showToast("Could not save agreement. Please try again.", "error");
    } else if (ledgerId) {
      showToast("Editing a synced agreement requires internet", "error");
    } else {
      await addLocalLedger(
        {
          contact_name: contactName,
          transaction_type: transactionType,
          amount: amountInCny,
          date,
          due_date: dueDate,
          description,
          receipt: "",
        },
        "pending_create",
        null
      );
      toggleLedgerModal(false);
      await loadFromLocalSQLite();
      renderTrustVault(true);
      await updateOfflineBadge();
      showToast(t("toast_offline_saved"), "info");
    }
  } finally {
    btn.textContent = t("save_record_btn");
    btn.disabled = false;
  }
});

window.editLedger = function (id, name, type, baseAmount, date, desc, dueDate) {
  if (String(id).startsWith("local_")) {
    showToast("Connect to internet to sync before editing", "info");
    return;
  }
  populateVaultContactSuggestions();
  document.getElementById("ledger_id").value = id;
  document.getElementById("contact_name").value = name;

  const typeSelect = document.getElementById("transaction_type");
  typeSelect.value = type;
  const typeWrapper = typeSelect.parentElement;
  if (typeWrapper && typeWrapper.querySelector("button span")) {
    typeWrapper.querySelector("button span").innerText = typeSelect.options[typeSelect.selectedIndex].text;
  }

  const viewCurr = document.getElementById("vaultDisplayCurrencySelect")?.value || "CNY";
  const currSelect = document.getElementById("ledger_currency");
  if (currSelect) {
    currSelect.value = viewCurr;
    rebuildCustomSelect(currSelect);
  }

  const rate = RATES_FROM_CNY[viewCurr] || 1;
  const cleanCny = parseFloat(String(baseAmount).replace(/,/g, "")) || 0;
  document.getElementById("ledger_amount").value = (cleanCny * rate).toFixed(2);
  document.getElementById("ledger_description").value = desc;
  updateLedgerFxHint();
  updateLedgerOfflineHint();

  ledgerDatePickerInstance?.setDate(date);
  if (dueDate) ledgerDueDatePickerInstance?.setDate(dueDate);
  else ledgerDueDatePickerInstance?.clear();

  document.getElementById("ledgerModalTitle").innerText = t("edit_agreement");
  toggleLedgerModal(true);
};

// ZERO-RELOAD SMOOTH DELETE FOR TRUST VAULT CARDS
window.deleteLedger = async function (id, btn) {
  const token = localStorage.getItem("auth_token");
  const card = btn.closest(".ledger-card");

  if (card) {
    card.style.opacity = "1";
    card.style.transform = "translateX(0)";
    card.style.animation = "none";
    void card.offsetWidth;
    card.style.transition = "all 0.5s cubic-bezier(0.16, 1, 0.3, 1)";
    card.style.setProperty("background-color", "rgba(239, 68, 68, 0.4)", "important");
    card.style.setProperty("border-color", "rgba(239, 68, 68, 0.6)", "important");

    setTimeout(() => {
      card.style.opacity = "0";
      card.style.transform = "translateX(-100px)";
    }, 50);
  }

  const removed = allLedgers.find((l) => String(l.id) === String(id));
  allLedgers = allLedgers.filter((l) => String(l.id) !== String(id));
  if (removed) {
    deletedLedgers.unshift({ ...removed, is_deleted: 1 });
  }

  updateTrustVaultMetricsAndChart(true);
  updateSidebarBadges();
  showToast(t("toast_agr_binned"), "error", {
    label: t("undo_btn"),
    onClick: async () => {
      deletedLedgers = deletedLedgers.filter((l) => String(l.id) !== String(id));
      if (removed) allLedgers.unshift({ ...removed, is_deleted: 0 });
      await restoreLocalLedger(id);
      renderTrustVault(true);
      updateSidebarBadges();
      if (token) syncWithServer(token, { silent: true });
      showToast(t("toast_agr_restored"), "success");
    },
  });

  setTimeout(() => {
    renderTrustVault(false);
  }, 500);

  await markLocalLedgerDeleted(id);
  if (token) syncWithServer(token, { silent: true });
};

function toggleLedgerModal(show) {
  const overlay = document.getElementById("ledgerModal");
  const box = document.getElementById("ledgerModalBox");
  if (show) {
    overlay.classList.remove("hidden");
    overlay.classList.add("flex");
    setTimeout(() => overlay.classList.replace("opacity-0", "opacity-100"), 10);
    box.classList.add("modal-enter");
  } else {
    overlay.classList.replace("opacity-100", "opacity-0");
    box.classList.remove("modal-enter");
    setTimeout(() => {
      overlay.classList.add("hidden");
      overlay.classList.remove("flex");
    }, 300);
  }
}

document.getElementById("openLedgerModalBtn").addEventListener("click", () => {
  document.getElementById("ledgerForm").reset();
  document.getElementById("ledger_id").value = "";
  document.getElementById("ledgerModalTitle").innerText = t("new_agreement");
  populateVaultContactSuggestions();

  const typeSelect = document.getElementById("transaction_type");
  const typeWrapper = typeSelect.parentElement;
  if (typeWrapper && typeWrapper.querySelector("button span")) {
    typeWrapper.querySelector("button span").innerText = typeSelect.options[typeSelect.selectedIndex].text;
  }

  const viewCurr = document.getElementById("vaultDisplayCurrencySelect")?.value || localStorage.getItem("default_currency") || "CNY";
  const currSelect = document.getElementById("ledger_currency");
  if (currSelect) {
    currSelect.value = viewCurr;
    rebuildCustomSelect(currSelect);
  }

  updateLedgerFxHint();
  updateLedgerOfflineHint();
  ledgerDatePickerInstance?.setDate("today");
  ledgerDueDatePickerInstance?.clear();
  toggleLedgerModal(true);
});

document.getElementById("closeLedgerModalBtn").addEventListener("click", () => toggleLedgerModal(false));
document.getElementById("vaultDisplayCurrencySelect").addEventListener("change", () => renderTrustVault(true));


function toggleSettleModal(show) {
  const overlay = document.getElementById("settleModal");
  const box = document.getElementById("settleModalBox");
  if (!overlay || !box) return;

  if (show) {
    overlay.classList.remove("hidden");
    overlay.classList.add("flex");
    setTimeout(() => overlay.classList.replace("opacity-0", "opacity-100"), 10);
    box.classList.add("modal-enter");
  } else {
    overlay.classList.replace("opacity-100", "opacity-0");
    box.classList.remove("modal-enter");
    setTimeout(() => {
      overlay.classList.add("hidden");
      overlay.classList.remove("flex");
    }, 300);
  }
}

function updateSettleModalPreview() {
  const contactName = document.getElementById("settle_contact_name")?.value || "";
  const direction = document.getElementById("settle_direction")?.value || "LENT";
  const maxCny = parseFloat(document.getElementById("settle_max_cny")?.value || "0");
  const curr = document.getElementById("settle_currency")?.value || "CNY";
  const sym = CURRENCY_SYMBOLS[curr] || "";
  const converted = (maxCny * (RATES_FROM_CNY[curr] || 1)).toFixed(2);

  const summaryEl = document.getElementById("settleModalSummary");
  if (summaryEl) {
    summaryEl.textContent =
      direction === "LENT"
        ? `${contactName} ${t("currently_owes_you")} ${sym}${converted} ${curr}`
        : `${t("you_currently_owe")} ${contactName} ${sym}${converted} ${curr}`;
  }

  const amtInput = document.getElementById("settle_amount");
  if (amtInput) amtInput.value = converted;
}

window.openSettleModal = function (contactName, direction, maxCny) {
  document.getElementById("settle_contact_name").value = contactName;
  document.getElementById("settle_direction").value = direction;
  document.getElementById("settle_max_cny").value = maxCny;
  document.getElementById("settle_note").value = "";
  document.getElementById("settleModalTitle").textContent = `${t("settle_with")} ${contactName}`;

  const viewCurr = document.getElementById("vaultDisplayCurrencySelect")?.value || localStorage.getItem("default_currency") || "CNY";
  const currSelect = document.getElementById("settle_currency");
  if (currSelect) {
    currSelect.value = viewCurr;
    rebuildCustomSelect(currSelect);
  }

  updateSettleModalPreview();
  toggleSettleModal(true);
};

document.getElementById("settle_currency")?.addEventListener("change", updateSettleModalPreview);
document.getElementById("settleFullBtn")?.addEventListener("click", updateSettleModalPreview);
document.getElementById("closeSettleModalBtn")?.addEventListener("click", () => toggleSettleModal(false));

document.getElementById("settleForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = localStorage.getItem("auth_token");
  const btn = document.getElementById("settleSubmitBtn");
  btn.textContent = t("recording_btn");
  btn.disabled = true;

  const contactName = document.getElementById("settle_contact_name").value.trim();
  const direction = document.getElementById("settle_direction").value;
  const maxCny = parseFloat(document.getElementById("settle_max_cny").value || "0");
  const selectedCurr = document.getElementById("settle_currency")?.value || "CNY";
  const rawAmt = parseFloat(document.getElementById("settle_amount").value) || 0;
  const note = document.getElementById("settle_note").value.trim();

  const amountInCny = Number((rawAmt / (RATES_FROM_CNY[selectedCurr] || 1)).toFixed(2));
  const offsettingType = direction === "LENT" ? "BORROWED" : "LENT";
  const isFull = Math.abs(amountInCny - maxCny) < 0.02;
  const description = note
    ? `Settlement: ${note}`
    : isFull
    ? "Full Settlement"
    : "Partial Settlement";
  const today = getLocalTodayStr();

  try {
    const contactId = await getOrCreateContactId(contactName, token);
    const formData = new FormData();
    formData.append("contact", contactId);
    formData.append("transaction_type", offsettingType);
    formData.append("amount", String(amountInCny));
    formData.append("date", today);
    formData.append("description", description);

    const res = await fetch(`${API_BASE}/api/ledgers/`, {
      method: "POST",
      headers: { Authorization: `Token ${token}` },
      body: formData,
    });

    if (!res.ok) {
      showToast("Could not record settlement: " + (await readError(res)), "error");
      return;
    }

    toggleSettleModal(false);
    await syncWithServer(token);
    showToast(`Settled ${CURRENCY_SYMBOLS[selectedCurr] || ""}${rawAmt.toFixed(2)} with ${contactName}`, "success");
  } catch (err) {
    if (!isNetworkError(err)) {
      console.error("[Settle] Unexpected error:", err);
      showToast("Could not record settlement. Please try again.", "error");
      return;
    }
    await addLocalLedger(
      {
        contact_name: contactName,
        transaction_type: offsettingType,
        amount: amountInCny,
        date: today,
        due_date: "",
        description,
        receipt: "",
      },
      "pending_create",
      null
    );
    toggleSettleModal(false);
    await loadFromLocalSQLite();
    renderTrustVault(true);
    await updateOfflineBadge();
    showToast("Settlement saved offline — will sync when online", "info");
  } finally {
    btn.textContent = t("record_settlement");
    btn.disabled = false;
  }
});



// ==================== 6. RECYCLE BIN: RENDER, RESTORE & PERMANENT DELETE ====================
function renderRecycleBin() {
  const expTbody = document.getElementById("recycle-expenses-tbody");
  const ledTbody = document.getElementById("recycle-ledgers-tbody");
  if (!expTbody || !ledTbody) return;

  // TABLE 1: Deleted Expenses
  if (deletedExpenses.length === 0) {
    expTbody.innerHTML = `
      <tr>
        <td colspan="5" class="p-16 text-center text-gray-400 dark:text-gray-500 font-medium italic">
          ${t("empty_exp_bin")}
        </td>
      </tr>`;
  } else {
    expTbody.innerHTML = deletedExpenses
      .map((exp) => {
        const sym = CURRENCY_SYMBOLS[exp.currency] || "";
        const receiptCell = exp.receipt
          ? `<button type="button" onclick="openReceiptModal('${exp.receipt}', '${escapeAttr(exp.category)} – ${exp.date}')" class="inline-flex items-center gap-1.5 text-xs font-bold text-cyan-600 dark:text-cyan-400 bg-cyan-500/10 hover:bg-cyan-500 hover:text-white px-3 py-1.5 rounded-lg transition-all shadow-sm hover:shadow-md hover:shadow-cyan-500/30">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"></path></svg>
              ${t("view_btn")}
            </button>`
          : `<span class="text-xs text-gray-400 dark:text-slate-500 italic font-medium px-2 py-1 bg-gray-100/50 dark:bg-slate-800/50 rounded-lg">${t("none_label")}</span>`;

        return `
          <tr class="border-b border-gray-100 dark:border-slate-800/60 hover:bg-gray-50/50 dark:hover:bg-slate-800/50 transition-colors text-gray-700 dark:text-gray-300">
            <td class="p-4 whitespace-nowrap">${exp.date}</td>
            <td class="p-4 font-bold text-gray-900 dark:text-white">
              <span class="inline-flex items-center gap-2">
                <span class="w-2.5 h-2.5 rounded-full flex-shrink-0" style="background:${getCategoryColor(exp.category)}; box-shadow: 0 0 8px ${getCategoryColor(exp.category)};"></span>
                ${escapeHtml(exp.category)}
              </span>
            </td>
            <td class="p-4 text-center">${receiptCell}</td>
            <td class="p-4 font-bold text-lg text-emerald-600 dark:text-emerald-400">
              <span class="stealth-blur">${sym}${Number(exp.amount).toFixed(2)}</span> <span class="text-xs text-gray-400 dark:text-slate-500 font-medium">${exp.currency}</span>
            </td>
            <td class="p-4 flex justify-end gap-3">
              <button type="button" onclick="handleRecycleAction(this, 'expense', '${exp.id}', 'restore')" class="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-4 py-2 rounded-xl font-bold text-sm transition-all hover:bg-emerald-500 hover:text-white hover:shadow-lg hover:shadow-emerald-500/30">${t("restore_btn")}</button>
              <button type="button" onclick="handleRecycleAction(this, 'expense', '${exp.id}', 'delete')" class="bg-red-500/10 text-red-600 dark:text-red-400 px-4 py-2 rounded-xl font-bold text-sm transition-all hover:bg-red-500 hover:text-white hover:shadow-lg hover:shadow-red-500/30">${t("delete_forever_btn")}</button>
            </td>
          </tr>`;
      })
      .join("");
  }

  // TABLE 2: Deleted Agreements (Trust Vault)
  if (deletedLedgers.length === 0) {
    ledTbody.innerHTML = `
      <tr>
        <td colspan="5" class="p-16 text-center text-gray-400 dark:text-gray-500 font-medium italic">
          ${t("empty_led_bin")}
        </td>
      </tr>`;
  } else {
    const displayCurr = localStorage.getItem("default_currency") || "CNY";
    const dispSym = CURRENCY_SYMBOLS[displayCurr] || "¥";
    const dispRate = RATES_FROM_CNY[displayCurr] || 1;

    ledTbody.innerHTML = deletedLedgers
      .map((ledger) => {
        const contactName = getContactName(ledger);
        const isLent = ledger.transaction_type === "LENT";
        const convertedAmt = (Number(ledger.amount) * dispRate).toFixed(2);
        const receiptCell = ledger.receipt
          ? `<button type="button" onclick="openReceiptModal('${ledger.receipt}', '${escapeAttr(contactName)} – ${ledger.date}')" class="inline-flex items-center gap-1.5 text-xs font-bold text-cyan-600 dark:text-cyan-400 bg-cyan-500/10 hover:bg-cyan-500 hover:text-white px-3 py-1.5 rounded-lg transition-all shadow-sm hover:shadow-md hover:shadow-cyan-500/30">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"></path><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"></path></svg>
              ${t("view_btn")}
            </button>`
          : `<span class="text-xs text-gray-400 dark:text-slate-500 italic font-medium px-2 py-1 bg-gray-100/50 dark:bg-slate-800/50 rounded-lg">${t("none_label")}</span>`;

        return `
          <tr class="border-b border-gray-100 dark:border-slate-800/60 hover:bg-gray-50/50 dark:hover:bg-slate-800/50 transition-colors text-gray-700 dark:text-gray-300">
            <td class="p-4 whitespace-nowrap">${ledger.date}</td>
            <td class="p-4">
              <div class="font-bold text-gray-900 dark:text-white">${escapeHtml(contactName)}</div>
              <div class="text-xs text-gray-500 dark:text-gray-400">
                ${isLent ? t("you_lent_money") : t("you_borrowed_money")}
              </div>
            </td>
            <td class="p-4 text-center">${receiptCell}</td>
            <td class="p-4 font-bold text-lg ${isLent ? "text-emerald-600 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}">
              <span class="stealth-blur">${dispSym}${convertedAmt}</span> <span class="text-xs text-gray-400 dark:text-slate-500 font-medium">${displayCurr}</span>
            </td>
            <td class="p-4 flex justify-end gap-3">
              <button type="button" onclick="handleRecycleAction(this, 'ledger', '${ledger.id}', 'restore')" class="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-4 py-2 rounded-xl font-bold text-sm transition-all hover:bg-emerald-500 hover:text-white hover:shadow-lg hover:shadow-emerald-500/30">${t("restore_btn")}</button>
              <button type="button" onclick="handleRecycleAction(this, 'ledger', '${ledger.id}', 'delete')" class="bg-red-500/10 text-red-600 dark:text-red-400 px-4 py-2 rounded-xl font-bold text-sm transition-all hover:bg-red-500 hover:text-white hover:shadow-lg hover:shadow-red-500/30">${t("delete_forever_btn")}</button>
            </td>
          </tr>`;
      })
      .join("");
  }

  // TABLE 3: Deleted Recurring Bills
  const recTbody = document.getElementById("recycle-recurring-tbody");
  if (recTbody) {
    const deletedBills = getDeletedRecurringBills();
    if (deletedBills.length === 0) {
      recTbody.innerHTML = `
        <tr>
          <td colspan="4" class="p-12 text-center text-gray-400 dark:text-gray-500 font-medium italic">
            ${t("empty_rec_bin")}
          </td>
        </tr>`;
    } else {
      recTbody.innerHTML = deletedBills
        .map((b) => {
          const sym = CURRENCY_SYMBOLS[b.currency] || "";
          return `
            <tr class="border-b border-gray-100 dark:border-slate-800/60 hover:bg-gray-50/50 dark:hover:bg-slate-800/50 transition-colors text-gray-700 dark:text-gray-300">
              <td class="p-4 whitespace-nowrap">
                <span class="px-2.5 py-1 rounded-lg bg-cyan-500/15 text-cyan-400 text-xs font-extrabold">${t("day_word")} ${b.day}</span>
              </td>
              <td class="p-4">
                <div class="font-bold text-gray-900 dark:text-white">${escapeHtml(b.title)}</div>
                <div class="text-xs text-gray-500 dark:text-gray-400">${escapeHtml(b.category)}</div>
              </td>
              <td class="p-4 font-bold text-lg text-emerald-600 dark:text-emerald-400">
                <span class="stealth-blur">${sym}${Number(b.amount).toFixed(2)}</span> <span class="text-xs text-gray-400 dark:text-slate-500 font-medium">${b.currency}</span>
              </td>
              <td class="p-4 flex justify-end gap-3">
                <button type="button" onclick="restoreDeletedRecurringBill('${b.id}')" class="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 px-4 py-2 rounded-xl font-bold text-sm transition-all hover:bg-emerald-500 hover:text-white hover:shadow-lg hover:shadow-emerald-500/30">${t("restore_btn")}</button>
                <button type="button" onclick="permanentlyDeleteRecurringBill('${b.id}')" class="bg-red-500/10 text-red-600 dark:text-red-400 px-4 py-2 rounded-xl font-bold text-sm transition-all hover:bg-red-500 hover:text-white hover:shadow-lg hover:shadow-red-500/30">${t("delete_forever_btn")}</button>
              </td>
            </tr>`;
        })
        .join("");
    }
  }
}

// EXACT RECYCLE BIN ANIMATION: Green slide-right (Restore) & Red slide-left (Delete Forever)
window.handleRecycleAction = async function (btn, itemType, id, actionType) {
  const token = localStorage.getItem("auth_token");
  const row = btn.closest("tr");
  const tbody = row.closest("tbody");

  row.style.transition = "all 0.5s cubic-bezier(0.16, 1, 0.3, 1)";

  if (actionType === "restore") {
    row.style.backgroundColor = "rgba(16, 185, 129, 0.15)";
    setTimeout(() => {
      row.style.opacity = "0";
      row.style.transform = "translateX(100px)";
    }, 50);
  } else {
    row.style.backgroundColor = "rgba(239, 68, 68, 0.15)";
    setTimeout(() => {
      row.style.opacity = "0";
      row.style.transform = "translateX(-100px)";
    }, 50);
  }

  setTimeout(() => {
    row.remove();
    if (tbody.children.length === 0) {
      const emptyLabel =
        itemType === "expense"
          ? t("empty_exp_bin")
          : t("empty_led_bin");
      tbody.innerHTML = `
        <tr class="animate-pop-up">
          <td colspan="5" class="p-16 text-center text-gray-400 dark:text-gray-500 font-medium italic">
            ${emptyLabel}
          </td>
        </tr>`;
    }
  }, 500);

  // RESTORE (immediate)
  if (actionType === "restore") {
    if (itemType === "expense") {
      const item = deletedExpenses.find((e) => String(e.id) === String(id));
      deletedExpenses = deletedExpenses.filter((e) => String(e.id) !== String(id));
      if (item) allExpenses.unshift({ ...item, is_deleted: 0 });
      await restoreLocalExpense(id);
    } else {
      const item = deletedLedgers.find((l) => String(l.id) === String(id));
      deletedLedgers = deletedLedgers.filter((l) => String(l.id) !== String(id));
      if (item) allLedgers.unshift({ ...item, is_deleted: 0 });
      await restoreLocalLedger(id);
    }
    updateSidebarBadges();
    if (token) syncWithServer(token, { silent: true });
    showToast(t("toast_item_restored"), "success");
    return;
  }

  // DELETE FOREVER (5-second safety window with Undo)
  const removedItem =
    itemType === "expense"
      ? deletedExpenses.find((e) => String(e.id) === String(id))
      : deletedLedgers.find((l) => String(l.id) === String(id));

  if (itemType === "expense") {
    deletedExpenses = deletedExpenses.filter((e) => String(e.id) !== String(id));
  } else {
    deletedLedgers = deletedLedgers.filter((l) => String(l.id) !== String(id));
  }
  updateSidebarBadges();

  const deleteTimer = setTimeout(async () => {
    if (itemType === "expense") {
      await permanentlyDeleteLocalExpense(id);
    } else {
      await permanentlyDeleteLocalLedger(id);
    }
    if (token) syncWithServer(token, { silent: true });
  }, 5000);

  showToast(t("toast_perm_deleted"), "error", {
    label: t("undo_btn"),
    onClick: () => {
      clearTimeout(deleteTimer);
      if (removedItem) {
        if (itemType === "expense") deletedExpenses.unshift(removedItem);
        else deletedLedgers.unshift(removedItem);
      }
      renderRecycleBin();
      updateSidebarBadges();
      showToast(t("toast_perm_cancelled"), "info");
    },
  });
};

// ==================== 7. SMOOTH ROLLING COUNTER ANIMATION ====================
function animateCounters(selector = ".animated-counter") {
  const counters = document.querySelectorAll(selector);
  const duration = 900;

  counters.forEach((counter) => {
    const targetValue = parseFloat(counter.getAttribute("data-target")) || 0;
    const currentText = counter.textContent.replace(/,/g, "");
    const startValue = parseFloat(currentText) || 0;

    if (Math.abs(startValue - targetValue) < 0.005) {
      counter.textContent = targetValue.toFixed(2);
      return;
    }

    const startTime = performance.now();
    counter.classList.add("tabular-nums", "inline-block", "transition-colors", "duration-300");

    function updateCounter(currentTime) {
      const progress = Math.min((currentTime - startTime) / duration, 1);
      const easeOut = progress === 1 ? 1 : 1 - Math.pow(2, -10 * progress);
      const currentValue = startValue + (targetValue - startValue) * easeOut;

      counter.style.filter = `blur(${(1 - easeOut) * 1.5}px)`;
      counter.textContent = currentValue.toFixed(2);

      if (progress < 1) {
        requestAnimationFrame(updateCounter);
      } else {
        counter.textContent = targetValue.toFixed(2);
        counter.style.filter = "blur(0px)";
      }
    }
    requestAnimationFrame(updateCounter);
  });
}

// ==================== 8. GLASSMORPHIC MAGIC SELECTS ====================
function initMagicSelects(container = document) {
  const selects = container.querySelectorAll("select.custom-select");

  selects.forEach((select) => {
    if (select.dataset.magicActive) return;
    select.dataset.magicActive = "true";
    select.style.display = "none";

    const wrapper = document.createElement("div");
    wrapper.className = "magic-wrapper relative inline-block w-full z-50";
    if (select.closest("#top-filters-container") || select.closest("#vault-filters-container")) {
      wrapper.classList.add("sm:w-auto", "min-w-[140px]");
    }

    select.parentNode.insertBefore(wrapper, select);
    wrapper.appendChild(select);

    const activeOption = select.options[select.selectedIndex]?.text || "Select...";
    const button = document.createElement("button");
    button.type = "button";
    button.className =
      "flex items-center justify-between w-full bg-white/60 dark:bg-white/5 backdrop-blur-xl border border-gray-200/80 dark:border-white/10 text-gray-800 dark:text-gray-200 px-4 py-2.5 rounded-xl shadow-sm hover:shadow-md focus:outline-none focus:border-cyan-500 focus:ring-2 focus:ring-cyan-500/50 transition-all font-semibold";
    button.innerHTML = `<span class="truncate pr-2 pointer-events-none">${activeOption}</span> <svg class="w-4 h-4 text-cyan-500 transition-transform duration-300 flex-shrink-0 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="3" d="M19 9l-7 7-7-7"></path></svg>`;

    const menu = document.createElement("ul");
    menu.className =
      "absolute z-[100] w-full mt-2 bg-white/95 dark:bg-slate-800/95 backdrop-blur-3xl border border-gray-200/50 dark:border-white/10 rounded-xl shadow-2xl opacity-0 invisible translate-y-[-10px] transition-all duration-300 flex flex-col p-1.5 max-h-64 overflow-y-auto transform-gpu";

    Array.from(select.options).forEach((option) => {
      const li = document.createElement("li");
      li.className =
        "px-3 py-2.5 rounded-lg cursor-pointer text-sm font-semibold text-gray-700 dark:text-gray-300 hover:bg-cyan-500/10 hover:text-cyan-600 dark:hover:bg-cyan-500/20 dark:hover:text-cyan-300 transition-all flex items-center justify-between";
      li.innerText = option.text;
      if (option.selected) li.classList.add("bg-cyan-500/10", "text-cyan-600", "dark:text-cyan-400");

      li.onclick = (e) => {
        e.stopPropagation();
        select.value = option.value;
        button.querySelector("span").innerText = option.text;

        Array.from(menu.children).forEach((c) => c.classList.remove("bg-cyan-500/10", "text-cyan-600", "dark:text-cyan-400"));
        li.classList.add("bg-cyan-500/10", "text-cyan-600", "dark:text-cyan-400");

        menu.classList.add("opacity-0", "invisible", "translate-y-[-10px]");
        button.querySelector("svg").classList.remove("rotate-180");
        menu.classList.remove("is-open");
        wrapper.style.zIndex = "50";

        select.dispatchEvent(new Event("change"));
      };
      menu.appendChild(li);
    });

    wrapper.appendChild(button);
    wrapper.appendChild(menu);

    button.onclick = (e) => {
      e.stopPropagation();
      const isClosed = menu.classList.contains("opacity-0");
      document.querySelectorAll(".is-open").forEach((m) => {
        m.classList.add("opacity-0", "invisible", "translate-y-[-10px]");
        m.previousElementSibling.querySelector("svg").classList.remove("rotate-180");
        m.classList.remove("is-open");
        m.parentElement.style.zIndex = "50";
      });
      if (isClosed) {
        menu.classList.remove("opacity-0", "invisible", "translate-y-[-10px]");
        button.querySelector("svg").classList.add("rotate-180");
        menu.classList.add("is-open");
        wrapper.style.zIndex = "60";
      }
    };
  });
}

document.addEventListener("click", () => {
  document.querySelectorAll(".is-open").forEach((menu) => {
    menu.classList.add("opacity-0", "invisible", "translate-y-[-10px]");
    menu.previousElementSibling.querySelector("svg").classList.remove("rotate-180");
    menu.classList.remove("is-open");
    menu.parentElement.style.zIndex = "50";
  });
});

// ==================== 9. FILTERS, TABS, MODALS & EXPORT ====================
document.getElementById("displayCurrencySelect").addEventListener("change", (e) => {
  localStorage.setItem("default_currency", e.target.value);
  markPreferencesDirtyAndSync();
  renderDashboard();
});
document.getElementById("monthFilterSelect").addEventListener("change", renderDashboard);
document.getElementById("searchInput").addEventListener("input", renderDashboard);

window.switchTab = function (tabName) {
  ["dashboard", "trust-vault", "recycle-bin", "settings"].forEach((t) => {
    document.getElementById(`tab-${t}`)?.classList.toggle("hidden", t !== tabName);
    document.getElementById(`nav-${t}`)?.classList.toggle("active", t === tabName);
  });

  document.getElementById("floatingLogBtn")?.classList.toggle("hidden", tabName !== "dashboard");
  document.getElementById("floatingAgreementBtn")?.classList.toggle("hidden", tabName !== "trust-vault");

  if (tabName === "dashboard") {
    populateMonthDropdown(allExpenses);
    renderDashboard();
  } else if (tabName === "trust-vault") {
    renderTrustVault(true);
  } else if (tabName === "recycle-bin") {
    renderRecycleBin();
  } else if (tabName === "settings") {
    renderSettingsView();
  }
};

window.openModal = function () {
  const modal = document.getElementById("expenseModal");
  const box = document.getElementById("modalBox");

  const defaultCurr = localStorage.getItem("default_currency") || "CNY";
  const currSelect = document.querySelector('#quickLogForm select[name="currency"]');
  if (currSelect) {
    currSelect.value = defaultCurr;
    rebuildCustomSelect(currSelect);
  }
  updateQuickLogFxPreview();

  modal.classList.remove("hidden");
  modal.classList.add("flex");
  setTimeout(() => modal.classList.replace("opacity-0", "opacity-100"), 10);
  box.classList.add("modal-enter");
};

window.closeModal = function () {
  const modal = document.getElementById("expenseModal");
  const box = document.getElementById("modalBox");
  modal.classList.replace("opacity-100", "opacity-0");
  box.classList.remove("modal-enter");
  setTimeout(() => {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }, 300);
};

window.openReceiptModal = function (url, title) {
  const modal = document.getElementById("receiptModal");
  const box = document.getElementById("receiptModalBox");
  const img = document.getElementById("receiptImage");
  const pdfFallback = document.getElementById("receiptPdfFallback");

  document.getElementById("receiptTitle").innerText = title ? `Receipt: ${title}` : "Receipt Preview";
  document.getElementById("receiptDownloadBtn").href = url;

  const isImage = /\.(png|jpg|jpeg|gif|webp)(\?|$)/i.test(url);
  if (isImage) {
    pdfFallback.classList.add("hidden");
    pdfFallback.classList.remove("flex");
    img.classList.remove("hidden");
    img.src = url;
  } else {
    img.classList.add("hidden");
    pdfFallback.classList.remove("hidden");
    pdfFallback.classList.add("flex");
    document.getElementById("receiptPdfOpenBtn").href = url;
  }

  modal.classList.remove("hidden");
  modal.classList.add("flex");
  setTimeout(() => modal.classList.replace("opacity-0", "opacity-100"), 10);
  box.classList.add("modal-enter");
};

window.closeReceiptModal = function () {
  const modal = document.getElementById("receiptModal");
  const box = document.getElementById("receiptModalBox");
  modal.classList.replace("opacity-100", "opacity-0");
  box.classList.remove("modal-enter");
  setTimeout(() => {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
    document.getElementById("receiptImage").src = "";
  }, 300);
};

window.exportCSV = async function () {
  document.getElementById("exportDropdownMenu")?.classList.add("hidden");
  document.getElementById("dashExportDropdownMenu")?.classList.add("hidden");

  const { filtered, fileSuffix } = getExportScopedExpenses();
  if (filtered.length === 0) {
    showToast("No expenses in selected date range", "error");
    return;
  }

  const curr = document.getElementById("displayCurrencySelect")?.value || "CNY";
  const filename = `Finance_Export_${curr}_${fileSuffix}.csv`;
  const rows = [
    ["Date", "Category", "Original Amount", "Currency", `Amount (${curr})`, "Payment Method", "Project", "Notes"],
  ];

  filtered.forEach((e) => {
    rows.push([
      e.date,
      e.category,
      Number(e.amount || 0).toFixed(2),
      e.currency || "CNY",
      convertAmount(e, curr).toFixed(2),
      e.payment_method || "Cash",
      e.project || "",
      e.notes || "",
    ]);
  });

  const csv = "\uFEFF" + rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
  if (!(await saveExportFile(blob, filename))) return;

  closeExportModal();
  showToast(`Exported ${filename}`, "success");
};

function logout() {
  localStorage.removeItem("auth_token");
  document.getElementById("app-shell").classList.add("hidden");
  document.getElementById("login-view").classList.remove("hidden");
}


document.getElementById("logout-btn")?.addEventListener("click", async () => {
  try {
    await clearLocalDB();
  } catch (err) {
    console.warn("SQLite clear on logout warning:", err);
  }

  const savedTheme = localStorage.getItem("color-theme");
  const savedLang = localStorage.getItem("app_language");
  localStorage.clear();
  if (savedTheme) localStorage.setItem("color-theme", savedTheme);
  if (savedLang) localStorage.setItem("app_language", savedLang);
  window.location.reload();
});



// ==================== 10. SETTINGS, BURN-RATE & STEALTH MODE ====================
let currentSettingsCurrency = localStorage.getItem("default_currency") || "CNY";
let pendingStealthMode = localStorage.getItem("stealth_mode") === "true";

function applyStealthMode(enabled) {
  pendingStealthMode = enabled;
  document.body.classList.toggle("stealth-active", enabled);
  localStorage.setItem("stealth_mode", enabled ? "true" : "false");

  const openIcon = document.getElementById("stealthIconOpen");
  const hiddenIcon = document.getElementById("stealthIconHidden");
  const toggleBtn = document.getElementById("stealthToggleBtn");

  if (openIcon && hiddenIcon) {
    openIcon.classList.toggle("hidden", enabled);
    hiddenIcon.classList.toggle("hidden", !enabled);
  }
  if (toggleBtn) {
    toggleBtn.classList.toggle("border-cyan-500", enabled);
    toggleBtn.classList.toggle("ring-2", enabled);
    toggleBtn.classList.toggle("ring-cyan-500/30", enabled);
  }

  const settingsBtn = document.getElementById("settingsStealthBtn");
  if (settingsBtn) {
    settingsBtn.textContent = enabled ? t("stealth_on") : t("stealth_off");
  }
}

function toggleStealthMode() {
  const isNowActive = !document.body.classList.contains("stealth-active");
  applyStealthMode(isNowActive);
}

// Apply saved Stealth Mode on boot
applyStealthMode(localStorage.getItem("stealth_mode") === "true");

document.getElementById("stealthToggleBtn")?.addEventListener("click", toggleStealthMode);
document.getElementById("settingsStealthBtn")?.addEventListener("click", () => {
  pendingStealthMode = !pendingStealthMode;
  const settingsBtn = document.getElementById("settingsStealthBtn");
  if (settingsBtn) {
    settingsBtn.textContent = pendingStealthMode ? t("stealth_on") : t("stealth_off");
  }
});

// Keyboard shortcut: Ctrl + Shift + H
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "h") {
    e.preventDefault();
    toggleStealthMode();
  }
});

// Auto-convert the Monthly Budget input whenever you switch Default Display Currency in Settings
document.getElementById("settingsDefaultCurrency")?.addEventListener("change", (e) => {
  const newCurr = e.target.value;
  const budgetInput = document.getElementById("settingsMonthlyBudget");

  if (budgetInput && budgetInput.value.trim() !== "") {
    const oldAmount = parseFloat(budgetInput.value);
    if (!isNaN(oldAmount) && oldAmount > 0) {
      const amountInCny = oldAmount / (RATES_FROM_CNY[currentSettingsCurrency] || 1);
      const converted = amountInCny * (RATES_FROM_CNY[newCurr] || 1);
      budgetInput.value = converted.toFixed(2);
    }
  }
  currentSettingsCurrency = newCurr;
});

function updateBurnRatePanel(totalSpent, displayCurrency, symbol) {
  const panel = document.getElementById("budget-burn-panel");
  if (!panel) return;

  const rawBudget = parseFloat(localStorage.getItem("monthly_budget") || "0");
  const selectedMonth = document.getElementById("monthFilterSelect")?.value || "all";

  if (!rawBudget || rawBudget <= 0 || selectedMonth === "all") {
    panel.classList.add("hidden");
    return;
  }

  panel.classList.remove("hidden");

  const defaultCurr = localStorage.getItem("default_currency") || "CNY";
  const budgetInCny = rawBudget / (RATES_FROM_CNY[defaultCurr] || 1);
  const budgetInDisplay = budgetInCny * (RATES_FROM_CNY[displayCurrency] || 1);

  const pct = Math.min((totalSpent / budgetInDisplay) * 100, 100);
  const realPct = (totalSpent / budgetInDisplay) * 100;

  const now = new Date();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysRemaining = Math.max(1, daysInMonth - now.getDate() + 1);
  const safeDaily = Math.max(0, (budgetInDisplay - totalSpent) / daysRemaining);

  document.getElementById("burn-percent-text").textContent = `${realPct.toFixed(0)}%`;
  document.getElementById("burn-limit-text").textContent = budgetInDisplay.toFixed(2);
  document.getElementById("safe-daily-text").textContent = safeDaily.toFixed(2);

  const bar = document.getElementById("burn-progress-bar");
  const badge = document.getElementById("burn-status-badge");
  bar.style.width = `${pct.toFixed(1)}%`;

  if (realPct >= 100) {
    bar.className = "h-full rounded-full bg-gradient-to-r from-rose-500 to-red-600 transition-all duration-700";
    badge.className = "px-2.5 py-1 rounded-full bg-rose-500/20 text-rose-400 border border-rose-500/40 uppercase tracking-wider";
    badge.textContent = t("over_burn");
  } else if (realPct >= 75) {
    bar.className = "h-full rounded-full bg-gradient-to-r from-amber-400 to-orange-500 transition-all duration-700";
    badge.className = "px-2.5 py-1 rounded-full bg-amber-500/20 text-amber-400 border border-amber-500/40 uppercase tracking-wider";
    badge.textContent = t("burn_warning");
  } else {
    bar.className = "h-full rounded-full bg-gradient-to-r from-emerald-400 to-cyan-500 transition-all duration-700";
    badge.className = "px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 uppercase tracking-wider";
    badge.textContent = t("optimal_pace");
  }
}

function renderSettingsView() {
  const defaultCurr = localStorage.getItem("default_currency") || "CNY";
  currentSettingsCurrency = defaultCurr;

  const langSelect = document.getElementById("settingsLanguageSelect");
  if (langSelect) {
    langSelect.value = getCurrentLanguage();
    rebuildCustomSelect(langSelect);
  }

  const currSelect = document.getElementById("settingsDefaultCurrency");
  if (currSelect) {
    currSelect.value = defaultCurr;
    rebuildCustomSelect(currSelect);
  }

  const budgetInput = document.getElementById("settingsMonthlyBudget");
  if (budgetInput) {
    budgetInput.value = localStorage.getItem("monthly_budget") || "";
  }

  document.getElementById("fx-last-updated").textContent = localStorage.getItem("fx_rates_date") || t("default_fallback");
  document.getElementById("last-sync-time").textContent = localStorage.getItem("last_sync_time") || t("not_synced_yet");

  const fxGrid = document.getElementById("fx-rates-grid");
  if (fxGrid) {
    const activeCodes = getActiveCurrencies().filter((code) => code !== "CNY");
    fxGrid.innerHTML = activeCodes
      .map(
        (code) => `
        <div class="bg-gray-100/70 dark:bg-slate-800/70 rounded-xl px-3 py-2 flex justify-between items-center border border-gray-200/60 dark:border-slate-700/60">
          <span class="text-gray-500 dark:text-gray-400">1 CNY → ${code}</span>
          <span class="text-cyan-600 dark:text-cyan-400">${Number(RATES_FROM_CNY[code] || 1).toFixed(4)}</span>
        </div>`
      )
      .join("");
  }
  renderCurrencySettings();

  applyStealthMode(localStorage.getItem("stealth_mode") === "true");
  renderCategoryManager();
}

document.getElementById("saveSettingsBtn")?.addEventListener("click", () => {
  const newLang = document.getElementById("settingsLanguageSelect")?.value || getCurrentLanguage();
  const newCurr = document.getElementById("settingsDefaultCurrency").value;
  const newBudget = document.getElementById("settingsMonthlyBudget").value.trim();

  localStorage.setItem("default_currency", newCurr);
  localStorage.setItem("monthly_budget", newBudget || "0");
  currentSettingsCurrency = newCurr;

  applyStealthMode(pendingStealthMode);

  const dashCurr = document.getElementById("displayCurrencySelect");
  const vaultCurr = document.getElementById("vaultDisplayCurrencySelect");
  [dashCurr, vaultCurr].forEach((sel) => {
    if (!sel) return;
    sel.value = newCurr;
    rebuildCustomSelect(sel);
  });

  if (newLang !== getCurrentLanguage()) {
    window.setAppLanguage(newLang);
  } else {
    markPreferencesDirtyAndSync();
    renderDashboard();
    renderTrustVault(false);
  }

  showToast(t("saved_btn"), "success");

  const btn = document.getElementById("saveSettingsBtn");
  btn.textContent = t("saved_btn");
  setTimeout(() => (btn.textContent = t("save_preferences")), 1400);
});

document.getElementById("refreshFxBtn")?.addEventListener("click", async () => {
  const btn = document.getElementById("refreshFxBtn");
  btn.textContent = t("updating_btn");
  localStorage.removeItem("fx_rates_date");
  await loadLiveCurrencyRates();
  renderSettingsView();
  btn.textContent = t("refresh_rates");
});

document.getElementById("forceSyncNowBtn")?.addEventListener("click", async () => {
  const token = localStorage.getItem("auth_token");
  if (!token) return;
  const btn = document.getElementById("forceSyncNowBtn");
  btn.textContent = t("syncing");
  await syncWithServer(token);
  renderSettingsView();
  btn.textContent = t("sync_now");
});

window.exportJSON = async function () {
  document.getElementById("exportDropdownMenu")?.classList.add("hidden");
  document.getElementById("dashExportDropdownMenu")?.classList.add("hidden");

  const filename = `finance-snapshot-${formatLocalDate()}.json`;
  const snapshot = {
    exported_at: new Date().toISOString(),
    default_currency: localStorage.getItem("default_currency") || "CNY",
    monthly_budget: localStorage.getItem("monthly_budget") || "0",
    custom_categories: getCategories(),
    expenses: allExpenses,
    deleted_expenses: deletedExpenses,
    contacts: allContacts,
    ledgers: allLedgers,
    deleted_ledgers: deletedLedgers,
  };

  const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
  if (!(await saveExportFile(blob, filename))) return;

  showToast(`Exported ${filename}`, "success");
};

document.getElementById("exportJsonBackupBtn")?.addEventListener("click", window.exportJSON);


// ==================== 11. LIVE FX PREVIEW IN QUICK LOG MODAL ====================
function updateQuickLogFxPreview() {
  const form = document.getElementById("quickLogForm");
  const previewBox = document.getElementById("quick-fx-preview");
  const previewVal = document.getElementById("quick-fx-preview-value");
  if (!form || !previewBox || !previewVal) return;

  const amount = parseFloat(form.querySelector('input[name="amount"]')?.value || "0");
  const inputCurr = form.querySelector('select[name="currency"]')?.value || "CNY";
  const targetCurr = localStorage.getItem("default_currency") || "CNY";

  if (!amount || amount <= 0 || inputCurr === targetCurr) {
    previewBox.classList.add("hidden");
    return;
  }

  const inCny = amount / (RATES_FROM_CNY[inputCurr] || 1);
  const converted = inCny * (RATES_FROM_CNY[targetCurr] || 1);
  const sym = CURRENCY_SYMBOLS[targetCurr] || "";

  previewVal.textContent = `≈ ${sym}${converted.toFixed(2)} ${targetCurr}`;
  previewBox.classList.remove("hidden");
}

const quickFormEl = document.getElementById("quickLogForm");
quickFormEl?.querySelector('input[name="amount"]')?.addEventListener("input", updateQuickLogFxPreview);
quickFormEl?.querySelector('select[name="currency"]')?.addEventListener("change", updateQuickLogFxPreview);




// ==================== 12. COMMAND PALETTE (Ctrl + K) ====================
let cmdSelectedIndex = 0;

function getCommands() {
  return [
    { id: "new", group: "actions", icon: "+", shortcut: "", label: t("cmd_new_exp"), hint: t("cmd_new_exp_hint"), keywords: t("cmd_kw_new"), run: () => openModal() },
    { id: "agreement", group: "actions", icon: "🤝", shortcut: "", label: t("cmd_new_agr"), hint: t("cmd_new_agr_hint"), keywords: t("cmd_kw_agr"), run: () => { switchTab("trust-vault"); document.getElementById("openLedgerModalBtn")?.click(); } },
    { id: "dashboard", group: "nav", icon: "📊", shortcut: "", label: t("cmd_dash"), hint: t("cmd_dash_hint"), keywords: t("cmd_kw_dash"), run: () => switchTab("dashboard") },
    { id: "vault", group: "nav", icon: "🔒", shortcut: "", label: t("cmd_vault"), hint: t("cmd_vault_hint"), keywords: t("cmd_kw_vault"), run: () => switchTab("trust-vault") },
    { id: "recycle", group: "nav", icon: "🗑", shortcut: "", label: t("cmd_recycle"), hint: t("cmd_recycle_hint"), keywords: t("cmd_kw_recycle"), run: () => switchTab("recycle-bin") },
    { id: "settings", group: "nav", icon: "⚙", shortcut: "", label: t("cmd_settings"), hint: t("cmd_settings_hint"), keywords: t("cmd_kw_settings"), run: () => switchTab("settings") },
    { id: "stealth", group: "prefs", icon: "👁", shortcut: "Ctrl+Shift+H", label: t("cmd_stealth"), hint: t("cmd_stealth_hint"), keywords: t("cmd_kw_stealth"), run: () => toggleStealthMode() },
    { id: "theme", group: "prefs", icon: "🌓", shortcut: "", label: t("cmd_theme"), hint: t("cmd_theme_hint"), keywords: t("cmd_kw_theme"), run: () => document.getElementById("themeToggleBtn")?.click() },
    { id: "sync", group: "prefs", icon: "↻", shortcut: "", label: t("cmd_sync"), hint: t("cmd_sync_hint"), keywords: t("cmd_kw_sync"), run: () => { const tk = localStorage.getItem("auth_token"); if (tk) syncWithServer(tk); } },
    { id: "export", group: "prefs", icon: "⬇", shortcut: "", label: t("cmd_export"), hint: t("cmd_export_hint"), keywords: t("cmd_kw_export"), run: () => exportCSV() },
  ];
}

function getFilteredCommands(query) {
  const q = query.trim().toLowerCase();
  if (!q) return getCommands();
  return getCommands().filter(
    (c) => c.label.toLowerCase().includes(q) || c.hint.toLowerCase().includes(q) || c.keywords.toLowerCase().includes(q)
  );
}

function syncCmdSelectionVisuals() {
  const items = Array.from(document.querySelectorAll("#commandPaletteList [data-cmd-selectable='true']"));
  if (items.length === 0) return;
  cmdSelectedIndex = ((cmdSelectedIndex % items.length) + items.length) % items.length;

  items.forEach((el, idx) => {
    const active = idx === cmdSelectedIndex;
    el.classList.toggle("bg-cyan-500/15", active);
    el.classList.toggle("border-cyan-500/35", active);
    el.classList.toggle("text-cyan-600", active);
    el.classList.toggle("dark:text-cyan-300", active);
    el.classList.toggle("border-transparent", !active);
    if (active) el.scrollIntoView({ block: "nearest" });
  });
}

window.openCommandPalette = function () {
  const modal = document.getElementById("commandPaletteModal");
  const box = document.getElementById("commandPaletteBox");
  const input = document.getElementById("commandPaletteInput");
  if (!modal || !input) return;

  cmdSelectedIndex = 0;
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  setTimeout(() => {
    modal.classList.replace("opacity-0", "opacity-100");
    box.classList.replace("scale-95", "scale-100");
  }, 10);

  input.value = "";
  renderCommandList("");
  setTimeout(() => input.focus(), 50);
};

function closeCommandPalette() {
  const modal = document.getElementById("commandPaletteModal");
  const box = document.getElementById("commandPaletteBox");
  if (!modal) return;

  modal.classList.replace("opacity-100", "opacity-0");
  box.classList.replace("scale-100", "scale-95");
  setTimeout(() => {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }, 180);
}

// "food" -> "Food & Dining", "transport" -> "Transportation", "dining" -> "Food & Dining".
// Matches the user's own categories (exact, then start of name, then start of any word);
// anything unknown goes to "General" instead of silently creating a new category.
function resolveQuickLogCategory(raw) {
  const q = String(raw || "").trim().toLowerCase();
  if (!q) return "General";
  const names = getCategories().map((c) => c.name);
  return (
    names.find((n) => n.toLowerCase() === q) ||
    names.find((n) => n.toLowerCase().startsWith(q)) ||
    names.find((n) => n.toLowerCase().split(/[\s&,./-]+/).some((w) => w && w.startsWith(q))) ||
    "General"
  );
}

const QUICK_LOG_PAYMENTS = { wechat: "WeChat Pay", alipay: "Alipay", card: "Bank Card", bank: "Bank Card", cash: "Cash" };
function resolveQuickLogPayment(raw) {
  return QUICK_LOG_PAYMENTS[String(raw || "cash").toLowerCase()] || "Cash";
}

async function runQuickLogCommand(rawText) {
  const parts = rawText.trim().split(/\s+/);
  const amount = parseFloat(parts[1]);
  if (isNaN(amount) || amount <= 0) return false;

  const category = resolveQuickLogCategory(parts[2]);
  const paymentMethod = resolveQuickLogPayment(parts[3]);

  const currency = localStorage.getItem("default_currency") || "CNY";
  const approxCny = amount / (RATES_FROM_CNY[currency] || 1);
  const today = formatLocalDate();

  await addLocalExpense(
    { amount, currency, amount_in_cny: approxCny, date: today, category, project: "", payment_method: paymentMethod, notes: "Logged via Ctrl+K", receipt: "" },
    "pending_create",
    null
  );

  await loadFromLocalSQLite();
  const token = localStorage.getItem("auth_token");
  if (token) syncWithServer(token, { silent: true });

  showToast(`${t("toast_exp_logged")}: ${CURRENCY_SYMBOLS[currency] || ""}${amount} · ${category}`, "success");
  return true;
}

async function runQuickAgreementCommand(rawText) {
  const parts = rawText.trim().split(/\s+/);
  const typeWord = parts[0].toLowerCase();
  const transactionType = typeWord === "lent" ? "LENT" : "BORROWED";
  const amount = parseFloat(parts[1]);
  if (isNaN(amount) || amount <= 0) return false;

  const rawName = parts[2] || "Unknown";
  const contactName = rawName.charAt(0).toUpperCase() + rawName.slice(1);
  const description = parts.slice(3).join(" ") || "Logged via Ctrl+K";

  const currency = localStorage.getItem("default_currency") || "CNY";
  const amountInCny = amount / (RATES_FROM_CNY[currency] || 1);
  const today = formatLocalDate();

  await addLocalLedger(
    { contact_name: contactName, transaction_type: transactionType, amount: amountInCny, date: today, due_date: "", description, receipt: "" },
    "pending_create",
    null
  );

  await loadFromLocalSQLite();
  if (!document.getElementById("tab-trust-vault").classList.contains("hidden")) {
    renderTrustVault(true);
  }
  const token = localStorage.getItem("auth_token");
  if (token) syncWithServer(token, { silent: true });
  return true;
}

function renderCommandList(query) {
  const list = document.getElementById("commandPaletteList");
  if (!list) return;

  const q = query.trim().toLowerCase();
  const curr = localStorage.getItem("default_currency") || "CNY";
  const sym = CURRENCY_SYMBOLS[curr] || "";

  // 1. Expense syntax preview / instant runner
  if (/^new(\s|$)/i.test(q)) {
    const parts = query.trim().split(/\s+/);
    const amt = parseFloat(parts[1]);
    const hasValidAmt = !isNaN(amt) && amt > 0;
    const cat = resolveQuickLogCategory(parts[2]);
    const pay = resolveQuickLogPayment(parts[3]);

    list.innerHTML = `
      <div data-cmd-selectable="true" id="cmd-quick-log" class="px-3.5 py-3 rounded-xl border border-cyan-500/35 bg-cyan-500/15 text-cyan-600 dark:text-cyan-300 flex items-center justify-between gap-3 ${hasValidAmt ? "cursor-pointer" : "opacity-85"}">
        <div class="min-w-0">
          <div class="font-extrabold text-sm truncate" dir="ltr">new ${escapeHtml(parts[1] || "<amt>")} ${escapeHtml(parts[2] || "<cat>")} ${escapeHtml(parts[3] || "[method]")}</div>
          <div class="text-[11px] opacity-80 mt-0.5">${hasValidAmt ? `${sym}${amt} ${curr} · ${escapeHtml(cat)} · ${escapeHtml(pay)}` : t("cmd_syntax_new")}</div>
        </div>
        <span class="text-[11px] font-extrabold px-2 py-0.5 rounded bg-cyan-500/20 flex-shrink-0">${hasValidAmt ? "Enter" : "Syntax"}</span>
      </div>`;

    if (hasValidAmt) {
      document.getElementById("cmd-quick-log")?.addEventListener("click", async () => {
        closeCommandPalette();
        await runQuickLogCommand(query);
      });
    }
    cmdSelectedIndex = 0;
    return;
  }

  // 2. Trust Vault syntax preview / instant runner
  if (/^(lent|borrowed)(\s|$)/i.test(q)) {
    const parts = query.trim().split(/\s+/);
    const isLent = parts[0].toLowerCase() === "lent";
    const amt = parseFloat(parts[1]);
    const hasValidAmt = !isNaN(amt) && amt > 0;
    const name = parts[2] ? parts[2].charAt(0).toUpperCase() + parts[2].slice(1) : "Contact";
    const desc = parts.slice(3).join(" ") || "Trust Vault agreement";
    const boxStyle = isLent
      ? "border-emerald-500/35 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
      : "border-rose-500/35 bg-rose-500/15 text-rose-600 dark:text-rose-300";

    list.innerHTML = `
      <div data-cmd-selectable="true" id="cmd-quick-agreement" class="px-3.5 py-3 rounded-xl border ${boxStyle} flex items-center justify-between gap-3 ${hasValidAmt ? "cursor-pointer" : "opacity-85"}">
        <div class="min-w-0">
          <div class="font-extrabold text-sm truncate" dir="ltr">${parts[0]} ${parts[1] || "&lt;amt&gt;"} ${parts[2] || "&lt;name&gt;"} ${parts.slice(3).join(" ")}</div>
          <div class="text-[11px] opacity-80 mt-0.5">${hasValidAmt ? `${isLent ? "+" : "-"}${sym}${amt} ${curr} · ${escapeHtml(name)} · ${escapeHtml(desc)}` : t("cmd_syntax_vault")}</div>
        </div>
        <span class="text-[11px] font-extrabold px-2 py-0.5 rounded bg-white/10 flex-shrink-0">${hasValidAmt ? "Enter" : "Syntax"}</span>
      </div>`;

    if (hasValidAmt) {
      document.getElementById("cmd-quick-agreement")?.addEventListener("click", async () => {
        closeCommandPalette();
        await runQuickAgreementCommand(query);
      });
    }
    cmdSelectedIndex = 0;
    return;
  }

  // 3. Grouped Commands
  const filtered = getFilteredCommands(query);
  if (filtered.length === 0) {
    list.innerHTML = `<div class="px-4 py-6 text-center text-gray-400 italic text-xs" dir="ltr">new 45 food wechat  ·  lent 500 Ali dinner</div>`;
    return;
  }

  const groupLabels = {
    actions: t("cmd_group_actions"),
    nav: t("cmd_group_nav"),
    prefs: t("cmd_group_prefs"),
  };
  const order = ["actions", "nav", "prefs"];
  let flatIdx = 0;

  list.innerHTML = order
    .map((grpKey) => {
      const items = filtered.filter((c) => c.group === grpKey);
      if (items.length === 0) return "";
      const rowsHtml = items
        .map((c) => {
          const idx = flatIdx++;
          return `
            <button type="button" data-cmd-selectable="true" data-cmd-idx="${idx}" data-cmd-id="${c.id}"
              class="w-full text-start px-3 py-2.5 rounded-xl border border-transparent flex items-center justify-between gap-3 transition-colors cursor-pointer text-gray-700 dark:text-gray-200 hover:bg-gray-100/70 dark:hover:bg-slate-800/70">
              <span class="flex items-center gap-3 min-w-0">
                <span class="w-7 h-7 rounded-lg bg-slate-800/80 border border-slate-700/70 text-cyan-400 flex items-center justify-center text-xs font-extrabold flex-shrink-0">${c.icon}</span>
                <span class="min-w-0">
                  <span class="block font-bold text-xs sm:text-sm truncate">${c.label}</span>
                  <span class="block text-[11px] text-gray-400 truncate">${c.hint}</span>
                </span>
              </span>
              ${c.shortcut ? `<kbd dir="ltr" class="px-2 py-0.5 text-[10px] font-bold rounded bg-slate-800 border border-slate-700 text-slate-400 flex-shrink-0">${c.shortcut}</kbd>` : ""}
            </button>`;
        })
        .join("");

      return `
        <div class="space-y-1">
          <div class="px-2.5 pt-1 text-[10px] font-extrabold uppercase tracking-wider text-gray-400 dark:text-slate-500">${groupLabels[grpKey]}</div>
          ${rowsHtml}
        </div>`;
    })
    .join("");

  cmdSelectedIndex = 0;
  syncCmdSelectionVisuals();

  list.querySelectorAll("[data-cmd-id]").forEach((el) => {
    el.addEventListener("mouseenter", () => {
      cmdSelectedIndex = Number(el.dataset.cmdIdx);
      syncCmdSelectionVisuals();
    });
    el.addEventListener("click", () => {
      const cmd = getCommands().find((c) => c.id === el.dataset.cmdId);
      closeCommandPalette();
      cmd?.run();
    });
  });
}

document.getElementById("commandPaletteInput")?.addEventListener("input", (e) => {
  renderCommandList(e.target.value);
});

document.getElementById("commandPaletteInput")?.addEventListener("keydown", async (e) => {
  if (e.key === "Escape") {
    closeCommandPalette();
    return;
  }
  if (e.key === "ArrowDown") {
    e.preventDefault();
    cmdSelectedIndex += 1;
    syncCmdSelectionVisuals();
    return;
  }
  if (e.key === "ArrowUp") {
    e.preventDefault();
    cmdSelectedIndex -= 1;
    syncCmdSelectionVisuals();
    return;
  }
  if (e.key === "Enter") {
    e.preventDefault();
    const val = e.target.value.trim();
    if (/^new\s+\d+/i.test(val)) {
      closeCommandPalette();
      await runQuickLogCommand(val);
      return;
    }
    if (/^(lent|borrowed)\s+\d+/i.test(val)) {
      closeCommandPalette();
      await runQuickAgreementCommand(val);
      return;
    }
    const selectables = document.querySelectorAll("#commandPaletteList [data-cmd-selectable='true']");
    const activeEl = selectables[cmdSelectedIndex] || selectables[0];
    if (activeEl) activeEl.click();
  }
});

document.getElementById("commandPaletteModal")?.addEventListener("click", (e) => {
  if (e.target.id === "commandPaletteModal") closeCommandPalette();
});

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === "k") {
    e.preventDefault();
    const isHidden = document.getElementById("commandPaletteModal")?.classList.contains("hidden");
    if (isHidden) openCommandPalette();
    else closeCommandPalette();
  }
});



// ==================== 13. LIVE SIDEBAR COUNTER BADGES ====================
function updateSidebarBadges() {
  const vaultBadge = document.getElementById("badge-vault-count");
  const vaultOverdueBadge = document.getElementById("badge-vault-overdue");
  const binBadge = document.getElementById("badge-bin-count");

  if (vaultBadge) {
    vaultBadge.textContent = allLedgers.length;
    vaultBadge.classList.toggle("hidden", allLedgers.length === 0);
  }

  if (vaultOverdueBadge) {
    const overdueCount = buildContactGroups().filter((g) => g.hasOverdue).length;
    vaultOverdueBadge.textContent = overdueCount;
    vaultOverdueBadge.classList.toggle("hidden", overdueCount === 0);
  }

  if (binBadge) {
    const totalDeleted = deletedExpenses.length + deletedLedgers.length + getDeletedRecurringBills().length;
    binBadge.textContent = totalDeleted;
    binBadge.classList.toggle("hidden", totalDeleted === 0);
  }

  // Update Sidebar Monthly Pace & Net Vault Widget
  const displayCurr = document.getElementById("displayCurrencySelect")?.value || localStorage.getItem("default_currency") || "CNY";
  const sym = CURRENCY_SYMBOLS[displayCurr] || "¥";
  const currentYM = getCurrentYearMonth();

  const monthSpent = allExpenses
    .filter((e) => String(e.date || "").startsWith(currentYM))
    .reduce((sum, e) => sum + convertAmount(e, displayCurr), 0);

  const rawBudget = parseFloat(localStorage.getItem("monthly_budget") || "0");
  const defaultCurr = localStorage.getItem("default_currency") || "CNY";
  const budgetInDisplay = rawBudget > 0
    ? (rawBudget / (RATES_FROM_CNY[defaultCurr] || 1)) * (RATES_FROM_CNY[displayCurr] || 1)
    : 0;

  const spentEl = document.getElementById("sidebar-pace-spent");
  const limitEl = document.getElementById("sidebar-pace-limit");
  const pctEl = document.getElementById("sidebar-pace-pct");
  const barEl = document.getElementById("sidebar-pace-bar");

  if (spentEl) spentEl.textContent = `${sym}${monthSpent.toFixed(2)}`;
  if (budgetInDisplay > 0) {
    const pct = (monthSpent / budgetInDisplay) * 100;
    if (limitEl) limitEl.textContent = `/ ${sym}${budgetInDisplay.toFixed(0)}`;
    if (pctEl) {
      pctEl.textContent = `${pct.toFixed(0)}%`;
      pctEl.className = pct >= 100
        ? "text-[11px] font-extrabold text-rose-400"
        : pct >= 75
        ? "text-[11px] font-extrabold text-amber-400"
        : "text-[11px] font-extrabold text-emerald-400";
    }
    if (barEl) {
      barEl.style.width = `${Math.min(100, pct).toFixed(1)}%`;
      barEl.className = pct >= 100
        ? "h-full rounded-full bg-gradient-to-r from-rose-500 to-red-600 transition-all duration-500"
        : pct >= 75
        ? "h-full rounded-full bg-gradient-to-r from-amber-400 to-orange-500 transition-all duration-500"
        : "h-full rounded-full bg-gradient-to-r from-emerald-400 to-cyan-500 transition-all duration-500";
    }
  } else {
    if (limitEl) limitEl.textContent = t("no_cap_set");
    if (pctEl) {
      pctEl.textContent = t("unbounded");
      pctEl.className = "text-[11px] font-bold text-slate-400";
    }
    if (barEl) barEl.style.width = "0%";
  }

  const vaultNetEl = document.getElementById("sidebar-vault-net");
  if (vaultNetEl) {
    const rate = RATES_FROM_CNY[displayCurr] || 1;
    const netCny = buildContactGroups().reduce((sum, g) => sum + g.netCny, 0);
    const netDisp = netCny * rate;
    vaultNetEl.textContent = `${netDisp >= 0 ? "+" : "-"}${sym}${Math.abs(netDisp).toFixed(2)}`;
    vaultNetEl.className = `font-extrabold stealth-blur ${netDisp >= 0 ? "text-cyan-500" : "text-rose-400"}`;
  }
}


// ==================== 14. CUSTOM TITLE BAR & TOAST NOTIFICATIONS ====================
(function initWindowControls() {
  const appWindow = window.__TAURI__?.window?.getCurrentWindow?.();
  if (!appWindow) return;

  document.getElementById("win-min-btn")?.addEventListener("click", () => appWindow.minimize());
  document.getElementById("win-max-btn")?.addEventListener("click", () => appWindow.toggleMaximize());
  document.getElementById("win-close-btn")?.addEventListener("click", () => appWindow.close());
})();

// Saves an export file. Android's web view can't download files by itself, so in
// the Android app we ask where to save (system "Save as" screen) and write it there.
// Everywhere else (desktop, browser demo) the normal download is used.
// Returns false if the user cancelled.
async function saveExportFile(blob, filename) {
  const tauri = window.__TAURI__;
  const isAndroidApp = /Android/i.test(navigator.userAgent) && tauri?.dialog?.save && tauri?.fs?.writeFile;
  if (isAndroidApp) {
    try {
      const target = await tauri.dialog.save({ defaultPath: filename });
      if (!target) return false;
      await tauri.fs.writeFile(target, new Uint8Array(await blob.arrayBuffer()));
      return true;
    } catch (err) {
      console.error("Export save failed:", err);
      showToast("Could not save the file", "error");
      return false;
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

function showToast(message, type = "info", action = null) {
  let container = document.getElementById("toast-container");
  if (!container) {
    container = document.createElement("div");
    container.id = "toast-container";
    document.body.appendChild(container);
  }
  // Force fixed top-right position below the custom title bar (never hidden by the + button)
  container.style.cssText =
    "position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); z-index: 99999; display: flex; flex-direction: column-reverse; align-items: center; gap: 10px; pointer-events: none;";

  const borderColors = {
    success: "rgba(16, 185, 129, 0.55)",
    error: "rgba(244, 63, 94, 0.55)",
    info: "rgba(6, 182, 212, 0.55)",
  };
  const dotColors = {
    success: "#34d399",
    error: "#fb7185",
    info: "#22d3ee",
  };

  const toast = document.createElement("div");
  toast.style.cssText = `
    pointer-events: auto;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    border-radius: 14px;
    background: rgba(15, 23, 42, 0.96);
    border: 1px solid ${borderColors[type] || borderColors.info};
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.45);
    color: #f8fafc;
    font-size: 13px;
    font-weight: 700;
    backdrop-filter: blur(12px);
    transform: translateY(20px);
    opacity: 0;
    transition: all 0.28s cubic-bezier(0.16, 1, 0.3, 1);
    cursor: pointer;
  `;

  toast.innerHTML = `
    <span style="width: 8px; height: 8px; border-radius: 9999px; flex-shrink: 0; background: ${dotColors[type] || dotColors.info}; box-shadow: 0 0 10px ${dotColors[type] || dotColors.info};"></span>
    <span>${escapeHtml(message)}</span>
  `;

  const dismiss = () => {
    toast.style.opacity = "0";
    toast.style.transform = "translateY(20px)";
    setTimeout(() => toast.remove(), 280);
  };

  if (action && action.label && typeof action.onClick === "function") {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = action.label;
    btn.style.cssText =
      "margin-left: 8px; padding: 4px 10px; border-radius: 8px; background: rgba(255,255,255,0.12); color: #fff; font-size: 11px; font-weight: 800; cursor: pointer; border: none;";
    btn.addEventListener("click", () => {
      action.onClick();
      dismiss();
    });
    toast.appendChild(btn);
  }

  container.appendChild(toast);

  // Force browser paint before sliding in
  void toast.offsetWidth;
  toast.style.transform = "translateY(0)";
  toast.style.opacity = "1";

  const timer = setTimeout(dismiss, action ? 5000 : 3000);
  toast.addEventListener("click", (e) => {
    if (e.target.tagName !== "BUTTON") {
      clearTimeout(timer);
      dismiss();
    }
  });
}
window.showToast = showToast;

// ==================== 15. CUSTOM CATEGORIES & CURATED SWATCHES ====================
const CATEGORY_SWATCHES = [
  { name: "Cyan", hex: "#06b6d4" },
  { name: "Indigo", hex: "#6366f1" },
  { name: "Emerald", hex: "#10b981" },
  { name: "Amber", hex: "#f59e0b" },
  { name: "Rose", hex: "#f43f5e" },
  { name: "Violet", hex: "#8b5cf6" },
  { name: "Pink", hex: "#ec4899" },
  { name: "Teal", hex: "#14b8a6" },
  { name: "Sky", hex: "#0ea5e9" },
  { name: "Orange", hex: "#f97316" },
];

const DEFAULT_CATEGORIES = [
  { name: "Food & Dining", color: "#10b981" },
  { name: "Transportation", color: "#6366f1" },
  { name: "Lifestyle & Ent.", color: "#06b6d4" },
  { name: "Housing & Utilities", color: "#f59e0b" },
  { name: "Academics", color: "#ec4899" },
  { name: "General", color: "#8b5cf6" },
];

let selectedSwatchHex = CATEGORY_SWATCHES[0].hex;

function getCategories() {
  let list = [...DEFAULT_CATEGORIES];
  try {
    const saved = JSON.parse(localStorage.getItem("custom_categories") || "null");
    if (Array.isArray(saved) && saved.length >= 3) list = saved;
  } catch {}

  const generalIdx = list.findIndex((c) => c.name.trim().toLowerCase() === "general");
  if (generalIdx === -1) {
    list.unshift({ name: "General", color: "#64748b" });
  } else {
    list[generalIdx].color = "#64748b";
  }

  localStorage.setItem("custom_categories", JSON.stringify(list));
  return list;
}

function saveCategories(list) {
  localStorage.setItem("custom_categories", JSON.stringify(list));
  syncCategoryDropdown();
  renderCategoryManager();
  renderDashboard();
  markPreferencesDirtyAndSync();
}

let editingCategoryIdx = null;
let editingCategoryColor = CATEGORY_SWATCHES[0].hex;

function openEditCategoryModal(idx) {
  const current = getCategories();
  const target = current[idx];
  if (!target) return;

  editingCategoryIdx = idx;
  editingCategoryColor = target.color || CATEGORY_SWATCHES[0].hex;

  let modal = document.getElementById("editCategoryModal");
  if (!modal) {
    modal = document.createElement("div");
    modal.id = "editCategoryModal";
    modal.className = "fixed inset-0 z-[120] hidden items-center justify-center bg-slate-950/75 backdrop-blur-md p-4 opacity-0 transition-opacity duration-200";
    modal.innerHTML = `
      <div class="w-full max-w-md rounded-3xl bg-slate-900 border border-slate-800 p-6 shadow-2xl">
        <h3 data-i18n="edit_cat_title" class="text-lg font-extrabold text-white mb-1">${t("edit_cat_title")}</h3>
        <p data-i18n="edit_cat_desc" class="text-xs text-slate-400 mb-4">${t("edit_cat_desc")}</p>
        <input id="editCategoryNameInput" type="text" maxlength="20" data-i18n-placeholder="edit_cat_ph" placeholder="${t("edit_cat_ph")}"
          class="w-full px-4 py-2.5 rounded-xl bg-slate-800/90 border border-slate-700 text-white text-sm font-bold focus:outline-none focus:border-cyan-500 mb-4" />
        <div data-i18n="badge_color" class="text-[11px] font-bold uppercase tracking-wider text-slate-400 mb-2">${t("badge_color")}</div>
        <div id="edit-cat-swatch-picker" class="flex flex-wrap gap-2.5 mb-6"></div>
        <div class="flex justify-end gap-2.5">
          <button type="button" id="cancelEditCatBtn" data-i18n="cancel_btn" class="px-4 py-2 rounded-xl text-xs font-bold bg-slate-800 text-slate-300 hover:bg-slate-700">${t("cancel_btn")}</button>
          <button type="button" id="confirmEditCatBtn" data-i18n="save_changes" class="px-4 py-2 rounded-xl text-xs font-extrabold bg-gradient-to-r from-cyan-500 to-blue-600 text-white shadow-lg shadow-cyan-500/20">${t("save_changes")}</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeEditCategoryModal();
    });
    document.getElementById("cancelEditCatBtn").addEventListener("click", closeEditCategoryModal);
    document.getElementById("confirmEditCatBtn").addEventListener("click", saveEditedCategory);
    document.getElementById("editCategoryNameInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        saveEditedCategory();
      }
    });
  }

  const input = document.getElementById("editCategoryNameInput");
  input.value = target.name;
  renderEditSwatchPicker();

  modal.classList.remove("hidden");
  modal.classList.add("flex");
  setTimeout(() => modal.classList.replace("opacity-0", "opacity-100"), 10);
  setTimeout(() => input.focus(), 50);
}

function renderEditSwatchPicker() {
  const el = document.getElementById("edit-cat-swatch-picker");
  if (!el) return;
  el.innerHTML = CATEGORY_SWATCHES.map(
    (s) => `
      <button type="button" data-edit-hex="${s.hex}" title="${s.name}"
        class="w-6 h-6 rounded-full transition-transform hover:scale-110 ${editingCategoryColor === s.hex ? "ring-2 ring-offset-2 ring-offset-slate-900 ring-white scale-110" : "opacity-80"}"
        style="background:${s.hex};"></button>`
  ).join("");

  el.querySelectorAll("button[data-edit-hex]").forEach((btn) => {
    btn.addEventListener("click", () => {
      editingCategoryColor = btn.dataset.editHex;
      renderEditSwatchPicker();
    });
  });
}

function closeEditCategoryModal() {
  editingCategoryIdx = null;
  const modal = document.getElementById("editCategoryModal");
  if (!modal) return;
  modal.classList.replace("opacity-100", "opacity-0");
  setTimeout(() => {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }, 200);
}

async function saveEditedCategory() {
  if (editingCategoryIdx === null) return;
  const input = document.getElementById("editCategoryNameInput");
  const newName = (input?.value || "").trim();
  if (!newName) return;
  if (newName.length > 20) {
    showToast("Category name must be 20 characters or less", "error");
    return;
  }

  const current = getCategories();
  const target = current[editingCategoryIdx];
  if (!target) return;

  const duplicate = current.some(
    (c, i) => i !== editingCategoryIdx && c.name.trim().toLowerCase() === newName.toLowerCase()
  );
  if (duplicate) {
    showToast("Another category already has that name", "error");
    return;
  }

  const oldName = target.name;
  const oldKey = oldName.trim().toLowerCase();
  current[editingCategoryIdx] = { name: newName, color: editingCategoryColor };
  closeEditCategoryModal();

  // If renamed, update all matching expenses in memory, SQLite, Recurring Bills, and Neon
  if (oldName !== newName) {
    const toPatchOnServer = [];
    [allExpenses, deletedExpenses].forEach((arr) => {
      arr.forEach((exp) => {
        if (String(exp.category || "").trim().toLowerCase() === oldKey) {
          exp.category = newName;
          const serverId = exp.server_id || (!String(exp.id).startsWith("local_") ? exp.id : null);
          if (serverId) toPatchOnServer.push(serverId);
        }
      });
    });

    await reassignLocalExpenseCategory(oldName, newName);

    const bills = getRecurringBills();
    let billsChanged = false;
    bills.forEach((b) => {
      if (String(b.category || "").trim().toLowerCase() === oldKey) {
        b.category = newName;
        billsChanged = true;
      }
    });
    if (billsChanged) {
      saveRecurringBills(bills);
      renderRecurringBills();
    }

    const token = localStorage.getItem("auth_token");
    if (token && toPatchOnServer.length > 0) {
      Promise.allSettled(
        toPatchOnServer.map((id) =>
          fetchWithTimeout(`${API_BASE}/api/expenses/${id}/`, {
            method: "PATCH",
            headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ category: newName }),
          }, 15000)
        )
      );
    }
  }

  saveCategories(current);
  renderRecycleBin();
  showToast(oldName === newName ? `Updated "${newName}" color` : `Renamed "${oldName}" → "${newName}"`, "success");
}

function renderCategoryChips(listId, countId) {
  const listEl = document.getElementById(listId);
  const countEl = document.getElementById(countId);
  if (!listEl) return;

  const cats = getCategories();
  if (countEl) countEl.textContent = `${cats.length} / 12`;

  const generalCat = cats.find((c) => c.name.trim().toLowerCase() === "general");
  const customCats = cats
    .map((c, idx) => ({ ...c, idx }))
    .filter((c) => c.name.trim().toLowerCase() !== "general");

  const generalRowHtml = generalCat
    ? `
      <div class="w-full flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-2xl bg-slate-500/10 border border-slate-500/25 mb-1.5">
        <div class="inline-flex items-center gap-2 text-xs font-extrabold text-gray-800 dark:text-slate-200">
          <span class="w-2.5 h-2.5 rounded-full flex-shrink-0" style="background:${generalCat.color};"></span>
          <span>${generalCat.name}</span>
          <span title="Fixed default category" class="text-slate-400">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.4" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"></path></svg>
          </span>
        </div>
        <span class="text-[11px] font-medium text-gray-500 dark:text-slate-400">${t("general_fallback_note")}</span>
      </div>`
    : "";

  const customChipsHtml = customCats
    .map(
      (c) => `
      <span class="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl text-xs font-bold bg-gray-100/80 dark:bg-slate-800/80 border border-gray-200/70 dark:border-slate-700/70 text-gray-800 dark:text-gray-200">
        <span class="w-2.5 h-2.5 rounded-full flex-shrink-0" style="background:${c.color}; box-shadow: 0 0 8px ${c.color};"></span>
        <span>${escapeHtml(c.name)}</span>
        <button type="button" data-edit-idx="${c.idx}" title="Rename or recolor" class="ml-1 text-gray-400 hover:text-cyan-400 transition-colors">✎</button>
        <button type="button" data-remove-idx="${c.idx}" title="Remove" class="text-gray-400 hover:text-rose-500 transition-colors font-black">&times;</button>
      </span>`
    )
    .join("");

  listEl.innerHTML = generalRowHtml + customChipsHtml;

  listEl.querySelectorAll("button[data-edit-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openEditCategoryModal(Number(btn.dataset.editIdx));
    });
  });

  listEl.querySelectorAll("button[data-remove-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const current = getCategories();
      if (current.length <= 3) {
        showToast("Keep at least 3 categories", "error");
        return;
      }
      openDeleteCategoryModal(Number(btn.dataset.removeIdx));
    });
  });
}


function getCategoryColor(name) {
  const key = String(name || "").trim().toLowerCase();

  const active = getCategories().find((c) => c.name.trim().toLowerCase() === key);
  if (active) return active.color;

  const fallbackDefault = DEFAULT_CATEGORIES.find((c) => c.name.trim().toLowerCase() === key);
  if (fallbackDefault) return fallbackDefault.color;

  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = key.charCodeAt(i) + ((hash << 5) - hash);
  }
  return CATEGORY_SWATCHES[Math.abs(hash) % CATEGORY_SWATCHES.length].hex;
}

function syncCategoryDropdown() {
  const select = document.querySelector('#quickLogForm select[name="category"]');
  if (!select) return;

  const cats = getCategories();
  const prevVal = select.value;
  select.innerHTML = cats.map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("");
  if (cats.some((c) => c.name === prevVal)) select.value = prevVal;

  const wrapper = select.parentElement;
  if (wrapper && wrapper.classList.contains("magic-wrapper")) {
    wrapper.parentNode.insertBefore(select, wrapper);
    wrapper.remove();
    delete select.dataset.magicActive;
  }
  initMagicSelects(document.getElementById("quickLogForm"));
}

function renderSwatchPicker(containerId) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = CATEGORY_SWATCHES.map(
    (s) => `
      <button type="button" data-hex="${s.hex}" title="${s.name}" class="w-6 h-6 rounded-full transition-transform hover:scale-110 ${selectedSwatchHex === s.hex ? "ring-2 ring-offset-2 ring-offset-slate-900 ring-white scale-110" : "opacity-80"}" style="background:${s.hex};"></button>`
  ).join("");

  el.querySelectorAll("button[data-hex]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedSwatchHex = btn.dataset.hex;
      renderSwatchPicker("settings-swatch-picker");
      renderSwatchPicker("onboard-swatch-picker");
    });
  });
}

let pendingDeleteCategoryIdx = null;

function openDeleteCategoryModal(idx) {
  const current = getCategories();
  const target = current[idx];
  if (!target) return;

  const key = target.name.trim().toLowerCase();
  const affectedCount =
    allExpenses.filter((e) => String(e.category || "").trim().toLowerCase() === key).length +
    deletedExpenses.filter((e) => String(e.category || "").trim().toLowerCase() === key).length;

  pendingDeleteCategoryIdx = idx;
  document.getElementById("deleteCatTitle").textContent = `Delete "${target.name}"?`;
  document.getElementById("deleteCatMessage").innerHTML =
    affectedCount > 0
      ? `Deleting <strong class="text-white">${target.name}</strong> will permanently move <strong class="text-rose-400">${affectedCount} expense${affectedCount === 1 ? "" : "s"}</strong> into <strong class="text-cyan-400">General</strong>.`
      : `No expenses are currently using <strong class="text-white">${target.name}</strong>. It will be removed from your category list.`;

  document.getElementById("confirmDeleteCatBtn").textContent =
    affectedCount > 0 ? t("delete_move_general") : t("delete_cat_btn");

  const modal = document.getElementById("deleteCategoryModal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  setTimeout(() => modal.classList.replace("opacity-0", "opacity-100"), 10);
}

function closeDeleteCategoryModal() {
  pendingDeleteCategoryIdx = null;
  const modal = document.getElementById("deleteCategoryModal");
  if (!modal) return;
  modal.classList.replace("opacity-100", "opacity-0");
  setTimeout(() => {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }, 200);
}

document.getElementById("cancelDeleteCatBtn")?.addEventListener("click", closeDeleteCategoryModal);
document.getElementById("deleteCategoryModal")?.addEventListener("click", (e) => {
  if (e.target.id === "deleteCategoryModal") closeDeleteCategoryModal();
});

document.getElementById("confirmDeleteCatBtn")?.addEventListener("click", async () => {
  if (pendingDeleteCategoryIdx === null) return;
  const current = getCategories();
  if (current.length <= 3) {
    closeDeleteCategoryModal();
    showToast("Keep at least 3 categories", "error");
    return;
  }

  const removed = current.splice(pendingDeleteCategoryIdx, 1)[0];
  const key = removed.name.trim().toLowerCase();
  closeDeleteCategoryModal();

  const toPatchOnServer = [];
  [allExpenses, deletedExpenses].forEach((arr) => {
    arr.forEach((exp) => {
      if (String(exp.category || "").trim().toLowerCase() === key) {
        exp.category = "General";
        const serverId = exp.server_id || (!String(exp.id).startsWith("local_") ? exp.id : null);
        if (serverId) toPatchOnServer.push(serverId);
      }
    });
  });

  await reassignLocalExpenseCategory(removed.name, "General");
  saveCategories(current);
  renderRecycleBin();
  showToast(`Removed "${removed.name}" · Moved expenses to General`, "info");

  const token = localStorage.getItem("auth_token");
  if (token && toPatchOnServer.length > 0) {
    await Promise.allSettled(
      toPatchOnServer.map((id) =>
        fetchWithTimeout(`${API_BASE}/api/expenses/${id}/`, {
          method: "PATCH",
          headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ category: "General" }),
        }, 15000)
      )
    );
  }
});


function renderCategoryManager() {
  renderCategoryChips("settings-category-list", "category-count-pill");
  renderCategoryChips("onboard-category-list", "onboard-category-count");
  renderSwatchPicker("settings-swatch-picker");
  renderSwatchPicker("onboard-swatch-picker");
}

function addNewCategoryFromInput(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;
  const name = input.value.trim();
  if (!name) return;

  if (name.length > 20) {
    showToast("Category name must be 20 characters or less", "error");
    return;
  }

  const current = getCategories();
  if (current.length >= 12) {
    showToast("Maximum 12 categories reached", "error");
    return;
  }
  if (current.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
    showToast("Category already exists", "error");
    return;
  }

  current.push({ name, color: selectedSwatchHex });
  saveCategories(current);
  input.value = "";
  showToast(`Added "${name}"`, "success");
}

document.getElementById("addCategoryBtn")?.addEventListener("click", () => addNewCategoryFromInput("newCategoryNameInput"));
document.getElementById("newCategoryNameInput")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addNewCategoryFromInput("newCategoryNameInput");
  }
});

document.getElementById("onboardAddCategoryBtn")?.addEventListener("click", () => addNewCategoryFromInput("onboardCategoryInput"));
document.getElementById("onboardCategoryInput")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addNewCategoryFromInput("onboardCategoryInput");
  }
});

function maybeShowCategoryOnboarding() {
  if (localStorage.getItem("categories_onboarded") === "true") return;
  renderCategoryManager();
  const modal = document.getElementById("categoryOnboardingModal");
  if (!modal) return;
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  setTimeout(() => modal.classList.replace("opacity-0", "opacity-100"), 10);
}

document.getElementById("finishCategoryOnboardingBtn")?.addEventListener("click", () => {
  localStorage.setItem("categories_onboarded", "true");
  const modal = document.getElementById("categoryOnboardingModal");
  if (!modal) return;
  modal.classList.replace("opacity-100", "opacity-0");
  setTimeout(() => {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }, 250);
  showToast("Categories ready!", "success");
});



async function sweepOrphanedCategories() {
  const activeNames = new Set(getCategories().map((c) => c.name.trim().toLowerCase()));
  const orphanNames = new Set();
  const toPatchOnServer = [];

  [allExpenses, deletedExpenses].forEach((arr) => {
    arr.forEach((exp) => {
      const cat = String(exp.category || "").trim();
      if (cat && !activeNames.has(cat.toLowerCase())) {
        orphanNames.add(cat);
        exp.category = "General";
        const serverId = exp.server_id || (!String(exp.id).startsWith("local_") ? exp.id : null);
        if (serverId) toPatchOnServer.push(serverId);
      }
    });
  });

  if (orphanNames.size === 0) return;

  for (const oldCat of orphanNames) {
    await reassignLocalExpenseCategory(oldCat, "General");
  }

  renderDashboard();
  renderRecycleBin();

  const token = localStorage.getItem("auth_token");
  if (token && toPatchOnServer.length > 0) {
    await Promise.allSettled(
      toPatchOnServer.map((id) =>
        fetch(`${API_BASE}/api/expenses/${id}/`, {
          method: "PATCH",
          headers: { Authorization: `Token ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ category: "General" }),
        })
      )
    );
  }
}


// ==================== 16. EXPORT STUDIO: STYLED PDF, EXCELJS, CSV & JSON ====================
let exportStartPicker = null;
let exportEndPicker = null;

function initExportPickers() {
  if (exportStartPicker) return;
  exportStartPicker = flatpickr("#exportStartDate", {
    dateFormat: "Y-m-d",
    disableMobile: true,
    onChange: () => {
      clearActiveExportPreset();
      updateExportPreview();
    },
  });
  exportEndPicker = flatpickr("#exportEndDate", {
    dateFormat: "Y-m-d",
    disableMobile: true,
    onChange: () => {
      clearActiveExportPreset();
      updateExportPreview();
    },
  });
}

function clearActiveExportPreset() {
  document.querySelectorAll(".export-preset-btn").forEach((b) => {
    b.className =
      "export-preset-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-gray-300 border border-transparent hover:border-slate-700 transition-all";
  });
}

function applyExportPreset(preset) {
  initExportPickers();
  const today = new Date();
  const fmt = (d) => formatLocalDate(d);

  clearActiveExportPreset();
  const activeBtn = document.querySelector(`.export-preset-btn[data-export-preset="${preset}"]`);
  if (activeBtn) {
    activeBtn.className =
      "export-preset-btn px-3 py-1.5 rounded-xl text-xs font-bold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30 transition-all";
  }

  if (preset === "this_month") {
    const first = new Date(today.getFullYear(), today.getMonth(), 1);
    exportStartPicker.setDate(fmt(first), false);
    exportEndPicker.setDate(fmt(today), false);
  } else if (preset === "last_30") {
    const past = new Date(today);
    past.setDate(past.getDate() - 30);
    exportStartPicker.setDate(fmt(past), false);
    exportEndPicker.setDate(fmt(today), false);
  } else {
    exportStartPicker.clear();
    exportEndPicker.clear();
  }
  updateExportPreview();
}

function getExportScopedExpenses() {
  const start = document.getElementById("exportStartDate")?.value?.trim() || "";
  const end = document.getElementById("exportEndDate")?.value?.trim() || "";

  const filtered = allExpenses.filter((e) => {
    if (start && e.date < start) return false;
    if (end && e.date > end) return false;
    return true;
  });

  const rangeLabel =
    start && end ? `${start} to ${end}` : start ? `From ${start}` : end ? `Until ${end}` : "All Time";
  const fileSuffix = start && end ? `${start}_to_${end}` : formatLocalDate();

  return { filtered, rangeLabel, fileSuffix };
}

function updateExportPreview() {
  const el = document.getElementById("exportLivePreview");
  if (!el) return;
  const { filtered } = getExportScopedExpenses();
  const curr = document.getElementById("displayCurrencySelect")?.value || "CNY";
  const sym = CURRENCY_SYMBOLS[curr] || "";
  const total = filtered.reduce((sum, e) => sum + convertAmount(e, curr), 0);
  el.textContent = `${filtered.length} ${filtered.length === 1 ? t("exp_word_single") : t("exp_word_plural")} · ${sym}${total.toFixed(2)}`;
}

document.querySelectorAll(".export-preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => applyExportPreset(btn.dataset.exportPreset));
});

window.openExportModal = function () {
  initExportPickers();
  applyExportPreset("this_month");
  const modal = document.getElementById("exportStudioModal");
  if (!modal) return;
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  setTimeout(() => modal.classList.replace("opacity-0", "opacity-100"), 10);
};

window.closeExportModal = function () {
  const modal = document.getElementById("exportStudioModal");
  if (!modal) return;
  modal.classList.replace("opacity-100", "opacity-0");
  setTimeout(() => {
    modal.classList.add("hidden");
    modal.classList.remove("flex");
  }, 200);
};

document.getElementById("exportStudioModal")?.addEventListener("click", (e) => {
  if (e.target.id === "exportStudioModal") closeExportModal();
});

// PDF-safe currency formatter (avoids broken Arabic/CJK glyphs in built-in PDF fonts)
function formatPdfCurrency(amount, code) {
  const safeSymbols = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "¥" };
  const num = Number(amount || 0).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return safeSymbols[code] ? `${safeSymbols[code]}${num}` : `${code} ${num}`;
}

function drawPdfBrandLogo(doc, x, y) {
  // Rounded cyan icon badge
  doc.setFillColor(6, 182, 212);
  doc.roundedRect(x, y, 34, 34, 7, 7, "F");

  // Inner dark glass plate
  doc.setFillColor(15, 23, 42);
  doc.roundedRect(x + 3, y + 3, 28, 28, 5, 5, "F");

  // Upward trendline & arrow
  doc.setDrawColor(34, 211, 238);
  doc.setLineWidth(2.2);
  doc.line(x + 8, y + 23, x + 14, y + 17);
  doc.line(x + 14, y + 17, x + 18, y + 20);
  doc.line(x + 18, y + 20, x + 26, y + 11);
  doc.line(x + 21, y + 11, x + 26, y + 11);
  doc.line(x + 26, y + 11, x + 26, y + 16);

  // Brand wordmark
  doc.setFont("helvetica", "bold");
  doc.setFontSize(16);
  doc.setTextColor(255, 255, 255);
  doc.text("Finance", x + 43, y + 15);
  const w = doc.getTextWidth("Finance");
  doc.setTextColor(34, 211, 238);
  doc.text("Tracker", x + 43 + w, y + 15);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(8);
  doc.setTextColor(148, 163, 184);
  doc.text("EXECUTIVE FINANCIAL STATEMENT", x + 43, y + 28);
}


// 1. EXECUTIVE PDF STATEMENT
window.exportPDF = async function () {
  if (!window.jspdf || !window.jspdf.jsPDF) {
    showToast("PDF engine not loaded", "error");
    return;
  }

  const { filtered, rangeLabel, fileSuffix } = getExportScopedExpenses();
  const includeVault = Boolean(document.getElementById("exportIncludeVault")?.checked);
  if (filtered.length === 0 && (!includeVault || allLedgers.length === 0)) {
    showToast("No records in selected date range", "error");
    return;
  }

  const { jsPDF } = window.jspdf;
  const doc = new jsPDF({ orientation: "portrait", unit: "pt", format: "a4" });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const curr = document.getElementById("displayCurrencySelect")?.value || "CNY";
  const username = localStorage.getItem("username") || "User";
  const today = new Date().toLocaleDateString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
  });

  // Metrics
  const totalSpent = filtered.reduce((s, e) => s + convertAmount(e, curr), 0);
  const uniqueDays = new Set(filtered.map((e) => e.date)).size || 1;
  const dailyAvg = totalSpent / uniqueDays;
  const catStats = {};
  filtered.forEach((e) => {
    if (!catStats[e.category]) catStats[e.category] = { total: 0, count: 0 };
    catStats[e.category].total += convertAmount(e, curr);
    catStats[e.category].count += 1;
  });
  const sortedCats = Object.entries(catStats).sort((a, b) => b[1].total - a[1].total);
  const topCat = sortedCats[0]?.[0] || "None";

  // Dark Navy Header Banner + Cyan Accent Line
  doc.setFillColor(15, 23, 42);
  doc.rect(-1, -1, pageW + 2, 90, "F");
  doc.setFillColor(6, 182, 212);
  doc.rect(-1, 86, pageW + 2, 3, "F");

  drawPdfBrandLogo(doc, 40, 26);

  // Right-side Statement Metadata
  doc.setFont("helvetica", "bold");
  doc.setFontSize(10);
  doc.setTextColor(255, 255, 255);
  doc.text(`Prepared For: ${username}`, pageW - 40, 33, { align: "right" });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.setTextColor(203, 213, 225);
  doc.text(`Period: ${rangeLabel}`, pageW - 40, 48, { align: "right" });
  doc.setTextColor(148, 163, 184);
  doc.text(`Currency: ${curr}   •   Issued: ${today}`, pageW - 40, 63, { align: "right" });

  // 4 KPI Summary Cards with Left Accent Bar
  const cards = [
    { label: "TOTAL SPENT", val: formatPdfCurrency(totalSpent, curr), color: [16, 185, 129] },
    { label: "DAILY AVERAGE", val: formatPdfCurrency(dailyAvg, curr), color: [6, 182, 212] },
    { label: "TOP CATEGORY", val: topCat, color: [99, 102, 241] },
    { label: "TRANSACTIONS", val: `${filtered.length} records`, color: [245, 158, 11] },
  ];
  const cardGap = 10;
  const cardW = (pageW - 80 - cardGap * 3) / 4;

  cards.forEach((c, i) => {
    const x = 40 + i * (cardW + cardGap);
    const y = 106;
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.8);
    doc.roundedRect(x, y, cardW, 58, 6, 6, "FD");

    // Crisp left vertical accent bar
    doc.setFillColor(...c.color);
    doc.roundedRect(x + 4, y + 8, 3.5, 42, 1.5, 1.5, "F");

    doc.setTextColor(100, 116, 139);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(7.5);
    doc.text(c.label, x + 14, y + 20);

    doc.setTextColor(...c.color);
    doc.setFont("helvetica", "bold");
    const wrapped = doc.splitTextToSize(c.val, cardW - 20);
    doc.setFontSize(wrapped.length > 1 ? 10 : 11.5);
    doc.text(wrapped, x + 14, wrapped.length > 1 ? y + 35 : y + 40);
  });

  // Section 1: Category Breakdown with Visual Share Bars
  doc.setTextColor(15, 23, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text("Category Breakdown", 40, 188);

  const shareValues = sortedCats.map(([, info]) => (info.total / (totalSpent || 1)) * 100);

  doc.autoTable({
    startY: 196,
    head: [["Category", "Count", `Total (${curr})`, "Allocation"]],
    body: sortedCats.map(([cat, info], idx) => [
      cat,
      `${info.count}`,
      formatPdfCurrency(info.total, curr),
      `${shareValues[idx].toFixed(1)}%`,
    ]),
    theme: "plain",
    styles: {
      font: "helvetica",
      fontSize: 9.5,
      cellPadding: { top: 7, bottom: 7, left: 8, right: 8 },
      lineColor: [226, 232, 240],
      lineWidth: { bottom: 0.5 },
    },
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [255, 255, 255],
      fontStyle: "bold",
      fontSize: 9,
    },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: {
      0: { cellWidth: 225, fontStyle: "bold", textColor: [30, 41, 59] },
      1: { cellWidth: 55, halign: "center", textColor: [100, 116, 139] },
      2: { cellWidth: 115, halign: "right", fontStyle: "bold", textColor: [15, 23, 42] },
      3: { cellWidth: 120, halign: "right", fontStyle: "bold", textColor: [6, 182, 212] },
    },
    didParseCell: (data) => {
      if (data.section === "head") {
        if (data.column.index === 1) data.cell.styles.halign = "center";
        if (data.column.index === 2 || data.column.index === 3) data.cell.styles.halign = "right";
      }
    },
    didDrawCell: (data) => {
      if (data.section === "body" && data.column.index === 3) {
        const pct = Math.min(100, Math.max(0, shareValues[data.row.index] || 0));
        const barW = 54;
        const barH = 5.5;
        const bx = data.cell.x + 10;
        const by = data.cell.y + (data.cell.height - barH) / 2;
        doc.setFillColor(226, 232, 240);
        doc.roundedRect(bx, by, barW, barH, 2.5, 2.5, "F");
        doc.setFillColor(6, 182, 212);
        doc.roundedRect(bx, by, Math.max(3, (barW * pct) / 100), barH, 2.5, 2.5, "F");
      }
    },
    margin: { left: 40, right: 40 },
  });

  // Section 2: Itemized Transactions + Bold TOTAL Row
  const nextY = doc.lastAutoTable.finalY + 26;
  doc.setTextColor(15, 23, 42);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text("Itemized Transactions", 40, nextY);

  doc.autoTable({
    startY: nextY + 8,
    head: [["Date", "Category", "Method", "Notes / Project", "Original", `Amount (${curr})`]],
    body: filtered.map((e) => [
      e.date,
      e.category,
      e.payment_method || "Cash",
      e.notes || e.project || "—",
      formatPdfCurrency(e.amount, e.currency || "CNY"),
      formatPdfCurrency(convertAmount(e, curr), curr),
    ]),
    foot: [["TOTAL", "", "", `${filtered.length} transactions`, "", formatPdfCurrency(totalSpent, curr)]],
    showFoot: "lastPage",
    theme: "plain",
    styles: {
      font: "helvetica",
      fontSize: 9,
      cellPadding: { top: 6.5, bottom: 6.5, left: 6, right: 6 },
      lineColor: [226, 232, 240],
      lineWidth: { bottom: 0.5 },
      textColor: [30, 41, 59],
    },
    headStyles: {
      fillColor: [15, 23, 42],
      textColor: [34, 211, 238],
      fontStyle: "bold",
      fontSize: 8.8,
    },
    footStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: "bold",
      fontSize: 9.5,
      lineColor: [15, 23, 42],
      lineWidth: { top: 1.2, bottom: 1.2 },
    },
    alternateRowStyles: { fillColor: [248, 250, 252] },
    columnStyles: {
      0: { cellWidth: 68 },
      1: { cellWidth: 112, fontStyle: "bold" },
      2: { cellWidth: 72 },
      3: { cellWidth: 113, textColor: [71, 85, 105] },
      4: { cellWidth: 72, halign: "right", textColor: [100, 116, 139] },
      5: { cellWidth: 78, halign: "right", fontStyle: "bold", textColor: [16, 185, 129] },
    },
    didParseCell: (data) => {
      if ((data.section === "head" || data.section === "foot") && (data.column.index === 4 || data.column.index === 5)) {
        data.cell.styles.halign = "right";
      }
    },
    margin: { left: 40, right: 40 },
  });

  // Section 3: Trust Vault (Peer-to-Peer Ledger) when checkbox is enabled
  if (includeVault && allLedgers.length > 0) {
    const rate = RATES_FROM_CNY[curr] || 1;
    let vaultStartY = doc.lastAutoTable.finalY + 28;
    if (vaultStartY > pageH - 120) {
      doc.addPage();
      vaultStartY = 48;
    }

    doc.setTextColor(15, 23, 42);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(12);
    doc.text("Trust Vault (Peer-to-Peer Ledger)", 40, vaultStartY);

    let netVault = 0;
    const vaultRows = allLedgers.map((l) => {
      const isLent = l.transaction_type === "LENT";
      const amt = (parseFloat(l.amount) || 0) * rate;
      netVault += isLent ? amt : -amt;
      return [
        getContactName(l),
        isLent ? "OWED TO YOU" : "YOU OWE",
        l.date || "—",
        l.due_date || "—",
        l.description || "—",
        `${isLent ? "+" : "-"}${formatPdfCurrency(amt, curr)}`,
      ];
    });

    doc.autoTable({
      startY: vaultStartY + 8,
      head: [["Contact", "Type", "Date", "Due Date", "Description", `Amount (${curr})`]],
      body: vaultRows,
      foot: [
        [
          "NET BALANCE",
          "",
          "",
          `${allLedgers.length} records`,
          "",
          `${netVault >= 0 ? "+" : "-"}${formatPdfCurrency(Math.abs(netVault), curr)}`,
        ],
      ],
      showFoot: "lastPage",
      theme: "plain",
      styles: {
        font: "helvetica",
        fontSize: 9,
        cellPadding: { top: 6.5, bottom: 6.5, left: 6, right: 6 },
        lineColor: [226, 232, 240],
        lineWidth: { bottom: 0.5 },
        textColor: [30, 41, 59],
      },
      headStyles: {
        fillColor: [15, 23, 42],
        textColor: [34, 211, 238],
        fontStyle: "bold",
        fontSize: 8.8,
      },
      footStyles: {
        fillColor: [241, 245, 249],
        textColor: [15, 23, 42],
        fontStyle: "bold",
        fontSize: 9.5,
        lineColor: [15, 23, 42],
        lineWidth: { top: 1.2, bottom: 1.2 },
      },
      alternateRowStyles: { fillColor: [248, 250, 252] },
      columnStyles: {
        0: { cellWidth: 95, fontStyle: "bold" },
        1: { cellWidth: 74, halign: "center", fontStyle: "bold" },
        2: { cellWidth: 66 },
        3: { cellWidth: 66, textColor: [100, 116, 139] },
        4: { cellWidth: 126, textColor: [71, 85, 105] },
        5: { cellWidth: 88, halign: "right", fontStyle: "bold" },
      },
      didParseCell: (data) => {
        if ((data.section === "head" || data.section === "foot") && data.column.index === 5) {
          data.cell.styles.halign = "right";
        }
        if (data.section === "head" && data.column.index === 1) {
          data.cell.styles.halign = "center";
        }
        if (data.section === "body" && (data.column.index === 1 || data.column.index === 5)) {
          const isLent = allLedgers[data.row.index]?.transaction_type === "LENT";
          data.cell.styles.textColor = isLent ? [16, 185, 129] : [225, 29, 72];
        }
      },
      margin: { left: 40, right: 40 },
    });
  }

  // Executive Page Footer
  const pageCount = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setDrawColor(226, 232, 240);
    doc.setLineWidth(0.6);
    doc.line(40, pageH - 34, pageW - 40, pageH - 34);

    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(148, 163, 184);
    doc.text("Finance Tracker Desktop Vault  •  Confidential Financial Report", 40, pageH - 20);
    doc.text(`Page ${i} of ${pageCount}`, pageW - 40, pageH - 20, { align: "right" });
  }

  const filename = `Financial_Statement_${curr}_${fileSuffix}.pdf`;
  if (!(await saveExportFile(doc.output("blob"), filename))) return;
  closeExportModal();
  showToast(`Exported ${filename}`, "success");
};

// 2. EXECUTIVE STYLED EXCEL WORKBOOK (.xlsx)
window.exportExcel = async function () {
  if (!window.ExcelJS) {
    showToast("Excel engine not loaded", "error");
    return;
  }

  const { filtered, rangeLabel, fileSuffix } = getExportScopedExpenses();
  const includeVault = Boolean(document.getElementById("exportIncludeVault")?.checked);

  if (filtered.length === 0 && (!includeVault || allLedgers.length === 0)) {
    showToast("No records in selected date range", "error");
    return;
  }

  try {
    const curr = document.getElementById("displayCurrencySelect")?.value || "CNY";
    const rate = RATES_FROM_CNY[curr] || 1;
    const username = localStorage.getItem("username") || "User";
    const issuedDate = new Date().toLocaleDateString("en-US", {
      month: "short",
      day: "2-digit",
      year: "numeric",
    });

    const currFmt = `"${curr} "#,##0.00`;
    const signedCurrFmt = `+"${curr} "#,##0.00;-"${curr} "#,##0.00;"${curr} "0.00`;
    const fontName = "Segoe UI";

    const workbook = new window.ExcelJS.Workbook();
    workbook.creator = "Finance Tracker";
    workbook.created = new Date();

    // Shared Metrics
    let totalSpent = 0;
    const uniqueDays = new Set();
    const catStats = {};

    filtered.forEach((e) => {
      const conv = Number(convertAmount(e, curr).toFixed(2));
      totalSpent += conv;
      uniqueDays.add(e.date);
      if (!catStats[e.category]) catStats[e.category] = { count: 0, total: 0 };
      catStats[e.category].count += 1;
      catStats[e.category].total += conv;
    });

    const dailyAvg = uniqueDays.size > 0 ? totalSpent / uniqueDays.size : 0;
    const sortedCats = Object.entries(catStats).sort((a, b) => b[1].total - a[1].total);
    const topCat = sortedCats[0]?.[0] || "None";

    // Helper: Dark Navy Executive Header Banner (Rows 2-3, Cols B..lastCol)
    const addBanner = (sheet, lastColLetter, lastColIdx, title, subtitle) => {
      sheet.getRow(1).height = 12;
      sheet.mergeCells(`B2:${lastColLetter}2`);
      sheet.mergeCells(`B3:${lastColLetter}3`);
      sheet.getRow(2).height = 30;
      sheet.getRow(3).height = 22;

      const tCell = sheet.getCell("B2");
      tCell.value = title;
      tCell.font = { name: fontName, bold: true, size: 15, color: { argb: "FFFFFFFF" } };
      tCell.alignment = { vertical: "bottom", horizontal: "left", indent: 1 };

      const sCell = sheet.getCell("B3");
      sCell.value = subtitle;
      sCell.font = { name: fontName, size: 9.5, color: { argb: "FF94A3B8" } };
      sCell.alignment = { vertical: "top", horizontal: "left", indent: 1 };

      for (let c = 2; c <= lastColIdx; c++) {
        sheet.getRow(2).getCell(c).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
        const bottomCell = sheet.getRow(3).getCell(c);
        bottomCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
        bottomCell.border = { bottom: { style: "thick", color: { argb: "FF06B6D4" } } };
      }
      sheet.getRow(4).height = 14;
    };

    const styleTableHeader = (row, startCol, endCol, rightAlignCols = []) => {
      row.height = 28;
      for (let c = startCol; c <= endCol; c++) {
        const cell = row.getCell(c);
        cell.font = { name: fontName, bold: true, size: 10, color: { argb: "FF22D3EE" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F172A" } };
        cell.alignment = {
          vertical: "middle",
          horizontal: rightAlignCols.includes(c) ? "right" : "left",
          indent: rightAlignCols.includes(c) ? 0 : 1,
        };
        cell.border = { bottom: { style: "medium", color: { argb: "FF06B6D4" } } };
      }
    };

    const styleTableRow = (row, idx, startCol, endCol) => {
      row.height = 24;
      const bg = idx % 2 === 1 ? "FFF8FAFC" : "FFFFFFFF";
      for (let c = startCol; c <= endCol; c++) {
        const cell = row.getCell(c);
        cell.font = { name: fontName, size: 10, color: { argb: "FF1E293B" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: bg } };
        cell.border = { bottom: { style: "thin", color: { argb: "FFE2E8F0" } } };
        cell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
      }
    };

    const styleTotalRow = (row, startCol, endCol) => {
      row.height = 28;
      for (let c = startCol; c <= endCol; c++) {
        const cell = row.getCell(c);
        cell.font = { name: fontName, bold: true, size: 10.5, color: { argb: "FF0F172A" } };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };
        cell.border = {
          top: { style: "medium", color: { argb: "FF0F172A" } },
          bottom: { style: "double", color: { argb: "FF0F172A" } },
        };
        cell.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
      }
    };

    // ==================== SHEET 1: EXECUTIVE SUMMARY ====================
    const sumSheet = workbook.addWorksheet("Executive Summary", {
      properties: { tabColor: { argb: "FF06B6D4" } },
      views: [{ showGridLines: false }],
    });

    sumSheet.columns = [
      { width: 3 },  // A: Left margin
      { width: 28 }, // B: KPI 1 / Category
      { width: 22 }, // C: KPI 2 / Count
      { width: 24 }, // D: KPI 3 / Total
      { width: 28 }, // E: KPI 4 / Allocation
    ];

    addBanner(
      sumSheet,
      "E",
      5,
      "FINANCE TRACKER  •  EXECUTIVE FINANCIAL STATEMENT",
      `Prepared For: ${username}   |   Period: ${rangeLabel}   |   Currency: ${curr}   |   Issued: ${issuedDate}`
    );

    // 4 KPI Summary Cards (Rows 5-6)
    const kpis = [
      { col: 2, label: "TOTAL SPENT", val: totalSpent, fmt: currFmt, accent: "FF10B981" },
      { col: 3, label: "DAILY AVERAGE", val: dailyAvg, fmt: currFmt, accent: "FF06B6D4" },
      { col: 4, label: "TOP CATEGORY", val: topCat, fmt: null, accent: "FF6366F1" },
      { col: 5, label: "TRANSACTIONS", val: `${filtered.length} records`, fmt: null, accent: "FFF59E0B" },
    ];

    sumSheet.getRow(5).height = 20;
    sumSheet.getRow(6).height = 30;

    kpis.forEach((k) => {
      const lbl = sumSheet.getRow(5).getCell(k.col);
      lbl.value = k.label;
      lbl.font = { name: fontName, bold: true, size: 8.5, color: { argb: "FF64748B" } };
      lbl.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      lbl.alignment = { vertical: "bottom", horizontal: "left", indent: 1 };
      lbl.border = {
        top: { style: "thick", color: { argb: k.accent } },
        left: { style: "thin", color: { argb: "FFE2E8F0" } },
        right: { style: "thin", color: { argb: "FFE2E8F0" } },
      };

      const val = sumSheet.getRow(6).getCell(k.col);
      val.value = k.val;
      if (k.fmt) val.numFmt = k.fmt;
      val.font = { name: fontName, bold: true, size: 13.5, color: { argb: k.accent } };
      val.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF8FAFC" } };
      val.alignment = { vertical: "middle", horizontal: "left", indent: 1 };
      val.border = {
        bottom: { style: "thin", color: { argb: "FFE2E8F0" } },
        left: { style: "thin", color: { argb: "FFE2E8F0" } },
        right: { style: "thin", color: { argb: "FFE2E8F0" } },
      };
    });

    sumSheet.getRow(7).height = 18;

    // Category Breakdown Section Title
    sumSheet.mergeCells("B8:E8");
    const catTitle = sumSheet.getCell("B8");
    catTitle.value = "CATEGORY BREAKDOWN";
    catTitle.font = { name: fontName, bold: true, size: 11.5, color: { argb: "FF0F172A" } };
    catTitle.alignment = { vertical: "middle", horizontal: "left" };
    sumSheet.getRow(8).height = 24;

    const catHeaderRow = sumSheet.getRow(9);
    catHeaderRow.getCell(2).value = "Category";
    catHeaderRow.getCell(3).value = "Transactions";
    catHeaderRow.getCell(4).value = `Total (${curr})`;
    catHeaderRow.getCell(5).value = "Allocation";
    styleTableHeader(catHeaderRow, 2, 5, [4]);
    catHeaderRow.getCell(3).alignment = { vertical: "middle", horizontal: "center" };

    sortedCats.forEach(([cat, info], idx) => {
      const pct = totalSpent > 0 ? (info.total / totalSpent) * 100 : 0;
      const filled = Math.max(1, Math.round(pct / 10));
      const bar = `${"█".repeat(Math.min(10, filled))}${"░".repeat(Math.max(0, 10 - filled))}  ${pct.toFixed(1)}%`;

      const row = sumSheet.getRow(10 + idx);
      row.getCell(2).value = cat;
      row.getCell(3).value = info.count;
      row.getCell(4).value = Number(info.total.toFixed(2));
      row.getCell(5).value = bar;

      styleTableRow(row, idx, 2, 5);
      row.getCell(2).font = { name: fontName, bold: true, size: 10, color: { argb: "FF0F172A" } };
      row.getCell(3).alignment = { vertical: "middle", horizontal: "center" };
      row.getCell(3).font = { name: fontName, size: 10, color: { argb: "FF64748B" } };
      row.getCell(4).numFmt = currFmt;
      row.getCell(4).alignment = { vertical: "middle", horizontal: "right" };
      row.getCell(4).font = { name: fontName, bold: true, size: 10, color: { argb: "FF059669" } };
      row.getCell(5).font = { name: "Consolas", bold: true, size: 9.5, color: { argb: "FF0891B2" } };
    });

    if (sortedCats.length > 0) {
      const endRow = 9 + sortedCats.length;
      const totRow = sumSheet.getRow(endRow + 1);
      totRow.getCell(2).value = "TOTAL";
      totRow.getCell(3).value = { formula: `SUM(C10:C${endRow})` };
      totRow.getCell(4).value = { formula: `SUM(D10:D${endRow})` };
      totRow.getCell(5).value = "100.0%";
      styleTotalRow(totRow, 2, 5);
      totRow.getCell(3).alignment = { vertical: "middle", horizontal: "center" };
      totRow.getCell(4).numFmt = currFmt;
      totRow.getCell(4).alignment = { vertical: "middle", horizontal: "right" };
      totRow.getCell(4).font = { name: fontName, bold: true, size: 11, color: { argb: "FF059669" } };
    }

    // ==================== SHEET 2: ITEMIZED TRANSACTIONS ====================
    const expSheet = workbook.addWorksheet("Transactions", {
      properties: { tabColor: { argb: "FF10B981" } },
      views: [{ showGridLines: false, state: "frozen", ySplit: 5 }],
    });

    expSheet.columns = [
      { width: 3 },  // A: Margin
      { width: 14 }, // B: Date
      { width: 22 }, // C: Category
      { width: 17 }, // D: Payment Method
      { width: 18 }, // E: Project
      { width: 30 }, // F: Notes
      { width: 15 }, // G: Original
      { width: 11 }, // H: Currency
      { width: 18 }, // I: Amount (curr)
    ];

    addBanner(
      expSheet,
      "I",
      9,
      "ITEMIZED TRANSACTIONS",
      `Period: ${rangeLabel}   |   ${filtered.length} records   |   Base Display: ${curr}`
    );

    const expHeader = expSheet.getRow(5);
    ["Date", "Category", "Method", "Project", "Notes", "Original", "Currency", `Amount (${curr})`].forEach(
      (label, i) => {
        expHeader.getCell(i + 2).value = label;
      }
    );
    styleTableHeader(expHeader, 2, 9, [7, 9]);
    expHeader.getCell(8).alignment = { vertical: "middle", horizontal: "center" };

    filtered.forEach((e, idx) => {
      const conv = Number(convertAmount(e, curr).toFixed(2));
      const row = expSheet.getRow(6 + idx);
      row.getCell(2).value = e.date;
      row.getCell(3).value = e.category;
      row.getCell(4).value = e.payment_method || "Cash";
      row.getCell(5).value = e.project || "—";
      row.getCell(6).value = e.notes || "—";
      row.getCell(7).value = Number(e.amount) || 0;
      row.getCell(8).value = e.currency || "CNY";
      row.getCell(9).value = conv;

      styleTableRow(row, idx, 2, 9);
      row.getCell(3).font = { name: fontName, bold: true, size: 10, color: { argb: "FF0F172A" } };
      row.getCell(5).font = { name: fontName, size: 9.5, color: { argb: "FF64748B" } };
      row.getCell(6).font = { name: fontName, size: 9.5, color: { argb: "FF475569" } };
      row.getCell(7).numFmt = "#,##0.00";
      row.getCell(7).alignment = { vertical: "middle", horizontal: "right" };
      row.getCell(7).font = { name: fontName, size: 10, color: { argb: "FF64748B" } };
      row.getCell(8).alignment = { vertical: "middle", horizontal: "center" };
      row.getCell(8).font = { name: fontName, bold: true, size: 9.5, color: { argb: "FF64748B" } };
      row.getCell(9).numFmt = currFmt;
      row.getCell(9).alignment = { vertical: "middle", horizontal: "right" };
      row.getCell(9).font = { name: fontName, bold: true, size: 10, color: { argb: "FF059669" } };
    });

    if (filtered.length > 0) {
      const lastDataRow = 5 + filtered.length;
      const totRow = expSheet.getRow(lastDataRow + 1);
      totRow.getCell(2).value = "TOTAL";
      totRow.getCell(3).value = `${filtered.length} transactions`;
      totRow.getCell(9).value = { formula: `SUM(I6:I${lastDataRow})` };

      styleTotalRow(totRow, 2, 9);
      totRow.getCell(9).numFmt = currFmt;
      totRow.getCell(9).alignment = { vertical: "middle", horizontal: "right" };
      totRow.getCell(9).font = { name: fontName, bold: true, size: 11, color: { argb: "FF059669" } };

      expSheet.autoFilter = { from: "B5", to: `I${lastDataRow}` };
    }

    // ==================== SHEET 3: TRUST VAULT (OPTIONAL) ====================
    if (includeVault && allLedgers.length > 0) {
      const vaultSheet = workbook.addWorksheet("Trust Vault", {
        properties: { tabColor: { argb: "FF6366F1" } },
        views: [{ showGridLines: false, state: "frozen", ySplit: 5 }],
      });

      vaultSheet.columns = [
        { width: 3 },  // A: Margin
        { width: 22 }, // B: Contact
        { width: 14 }, // C: Type
        { width: 14 }, // D: Date
        { width: 14 }, // E: Due Date
        { width: 34 }, // F: Description
        { width: 18 }, // G: Amount
      ];

      addBanner(
        vaultSheet,
        "G",
        7,
        "TRUST VAULT  •  PEER-TO-PEER LEDGER",
        `Active Records: ${allLedgers.length}   |   Display Currency: ${curr}   |   Issued: ${issuedDate}`
      );

      const vHeader = vaultSheet.getRow(5);
      ["Contact", "Type", "Date", "Due Date", "Description", `Amount (${curr})`].forEach((label, i) => {
        vHeader.getCell(i + 2).value = label;
      });
      styleTableHeader(vHeader, 2, 7, [7]);
      vHeader.getCell(3).alignment = { vertical: "middle", horizontal: "center" };

      allLedgers.forEach((l, idx) => {
        const isLent = l.transaction_type === "LENT";
        const convertedAmt = Number(((parseFloat(l.amount) || 0) * rate).toFixed(2));
        const row = vaultSheet.getRow(6 + idx);
        row.getCell(2).value = getContactName(l);
        row.getCell(3).value = isLent ? "OWED TO YOU" : "YOU OWE";
        row.getCell(4).value = l.date || "";
        row.getCell(5).value = l.due_date || "—";
        row.getCell(6).value = l.description || "—";
        row.getCell(7).value = isLent ? convertedAmt : -convertedAmt;

        styleTableRow(row, idx, 2, 7);
        row.getCell(2).font = { name: fontName, bold: true, size: 10, color: { argb: "FF0F172A" } };
        row.getCell(3).alignment = { vertical: "middle", horizontal: "center" };
        row.getCell(3).font = {
          name: fontName,
          bold: true,
          size: 9,
          color: { argb: isLent ? "FF059669" : "FFE11D48" },
        };
        row.getCell(7).numFmt = signedCurrFmt;
        row.getCell(7).alignment = { vertical: "middle", horizontal: "right" };
        row.getCell(7).font = {
          name: fontName,
          bold: true,
          size: 10,
          color: { argb: isLent ? "FF059669" : "FFE11D48" },
        };
      });

      const lastVRow = 5 + allLedgers.length;
      const vTotRow = vaultSheet.getRow(lastVRow + 1);
      vTotRow.getCell(2).value = "NET BALANCE";
      vTotRow.getCell(3).value = `${allLedgers.length} records`;
      vTotRow.getCell(7).value = { formula: `SUM(G6:G${lastVRow})` };

      styleTotalRow(vTotRow, 2, 7);
      vTotRow.getCell(3).alignment = { vertical: "middle", horizontal: "center" };
      vTotRow.getCell(7).numFmt = signedCurrFmt;
      vTotRow.getCell(7).alignment = { vertical: "middle", horizontal: "right" };
      vTotRow.getCell(7).font = { name: fontName, bold: true, size: 11, color: { argb: "FF0891B2" } };
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const filename = `Financial_Statement_${curr}_${fileSuffix}.xlsx`;
    if (!(await saveExportFile(blob, filename))) return;

    closeExportModal();
    showToast(`Exported ${filename}`, "success");
  } catch (err) {
    console.error("Excel export failed:", err);
    showToast("Could not generate Excel file", "error");
  }
};


// 3. JSON SNAPSHOT RESTORE
document.getElementById("importJsonBackupBtn")?.addEventListener("click", () => {
  document.getElementById("importJsonInput")?.click();
});

document.getElementById("importJsonInput")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;

  try {
    const text = await file.text();
    const data = JSON.parse(text);

    if (data.default_currency) localStorage.setItem("default_currency", data.default_currency);
    if (data.monthly_budget) localStorage.setItem("monthly_budget", String(data.monthly_budget));
    if (Array.isArray(data.custom_categories) && data.custom_categories.length >= 3) {
      localStorage.setItem("custom_categories", JSON.stringify(data.custom_categories));
    }

    let importedCount = 0;
    const existingKeys = new Set(allExpenses.map((x) => `${x.date}|${x.amount}|${x.category}|${x.notes || ""}`));

    if (Array.isArray(data.expenses)) {
      for (const exp of data.expenses) {
        const key = `${exp.date}|${exp.amount}|${exp.category}|${exp.notes || ""}`;
        if (!existingKeys.has(key)) {
          await addLocalExpense(exp, "pending_create", null);
          importedCount++;
        }
      }
    }

    await loadFromLocalSQLite();
    renderSettingsView();
    showToast(importedCount > 0 ? `Restored ${importedCount} expenses from backup` : "Backup restored (no new duplicates)", "success");

    const token = localStorage.getItem("auth_token");
    if (token && importedCount > 0) syncWithServer(token, { silent: true });
  } catch (err) {
    console.error("JSON import failed:", err);
    showToast("Invalid JSON backup file", "error");
  } finally {
    e.target.value = "";
  }
});



// ==================== 17. FINANCIAL INTELLIGENCE (MoM + DAILY VELOCITY) ====================
let velocityChartInstance = null;
let velocityChartSymbol = "¥";
let velocityChartCurrency = "CNY";
let lastVelocityChartSig = "";

function renderFinancialIntelligence() {
  const displayCurrency = document.getElementById("displayCurrencySelect")?.value || "CNY";
  const selectedMonth = document.getElementById("monthFilterSelect")?.value || "all";
  const sym = CURRENCY_SYMBOLS[displayCurrency] || "";

  // --- 1. Month-over-Month (MoM) Badges (Total & Daily Average) ---
  const momEl = document.getElementById("stat-mom-badge");
  const dailyMomEl = document.getElementById("stat-daily-mom-badge");
  if (momEl || dailyMomEl) {
    const now = new Date();
    const targetYM =
      selectedMonth !== "all"
        ? selectedMonth
        : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    const [y, m] = targetYM.split("-").map(Number);
    const prevDate = new Date(y, m - 2, 1);
    const prevYM = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, "0")}`;
    const prevMonthName = prevDate.toLocaleString(getAppLocale(), { month: "short" });

    const currList = allExpenses.filter((e) => String(e.date || "").startsWith(targetYM));
    const prevList = allExpenses.filter((e) => String(e.date || "").startsWith(prevYM));

    const currTotal = currList.reduce((s, e) => s + convertAmount(e, displayCurrency), 0);
    const prevTotal = prevList.reduce((s, e) => s + convertAmount(e, displayCurrency), 0);

    const currDays = new Set(currList.map((e) => e.date)).size;
    const prevDays = new Set(prevList.map((e) => e.date)).size;
    const currDailyAvg = currDays > 0 ? currTotal / currDays : 0;
    const prevDailyAvg = prevDays > 0 ? prevTotal / prevDays : 0;

    const applyMomBadge = (el, currVal, prevVal) => {
      if (!el) return;
      if (prevVal === 0) {
        el.className = "mt-2 inline-flex self-start items-center gap-1 text-xs font-bold text-slate-400";
        el.innerHTML = `<span>${t("no_baseline_yet")}</span>`;
      } else {
        const pct = ((currVal - prevVal) / prevVal) * 100;
        const isDown = pct <= 0;
        const arrow = isDown ? "↓" : "↑";
        el.className = `mt-2 inline-flex self-start items-center gap-1 px-2 py-0.5 rounded-full text-xs font-extrabold ${
          isDown
            ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
            : "bg-rose-500/15 text-rose-400 border border-rose-500/30"
        }`;
        el.innerHTML = `<span>${arrow} ${Math.abs(pct).toFixed(1)}% ${t("vs_label")} ${prevMonthName}</span>`;
      }
    };

    applyMomBadge(momEl, currTotal, prevTotal);
    applyMomBadge(dailyMomEl, currDailyAvg, prevDailyAvg);
  }

  // --- 2. Daily Spending Velocity Chart ---
  const canvas = document.getElementById("velocityChart");
  if (!canvas || !window.Chart) return;

  const dailyMap = {};
  let labels = [];

  if (selectedMonth !== "all") {
    const [y, m] = selectedMonth.split("-").map(Number);
    const daysInMonth = new Date(y, m, 0).getDate();
    for (let d = 1; d <= daysInMonth; d++) {
      const key = `${selectedMonth}-${String(d).padStart(2, "0")}`;
      dailyMap[key] = 0;
      labels.push(String(d));
    }
    allExpenses.forEach((e) => {
      if (dailyMap[e.date] !== undefined) {
        dailyMap[e.date] += convertAmount(e, displayCurrency);
      }
    });
  } else {
    const today = new Date();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(today.getDate() - i);
      const key = formatLocalDate(d);
      dailyMap[key] = 0;
      labels.push(key.slice(5));
    }
    allExpenses.forEach((e) => {
      if (dailyMap[e.date] !== undefined) {
        dailyMap[e.date] += convertAmount(e, displayCurrency);
      }
    });
  }

  const keys = Object.keys(dailyMap);
  const values = keys.map((k) => Number(dailyMap[k].toFixed(2)));

  // Update Peak Day badge
  const peakEl = document.getElementById("velocity-peak-badge");
  if (peakEl) {
    const maxVal = Math.max(...values, 0);
    if (maxVal > 0) {
      const peakIdx = values.indexOf(maxVal);
      const peakDate = keys[peakIdx].slice(5);
      peakEl.textContent = `${t("peak_label")} ${peakDate} (${sym}${maxVal.toFixed(2)})`;
    } else {
      peakEl.textContent = `${t("peak_label")} —`;
    }
  }

  const isDark = document.documentElement.classList.contains("dark");
  const sig = `${labels.join(",")}|${values.join(",")}|${displayCurrency}|${sym}|${isDark}`;
  if (velocityChartInstance && lastVelocityChartSig === sig) return;
  lastVelocityChartSig = sig;
  velocityChartSymbol = sym;
  velocityChartCurrency = displayCurrency;

  const gridColor = isDark ? "rgba(148, 163, 184, 0.1)" : "rgba(15, 23, 42, 0.06)";
  const tickColor = isDark ? "#94a3b8" : "#64748b";

  if (velocityChartInstance) {
    velocityChartInstance.data.labels = labels;
    velocityChartInstance.data.datasets[0].label = `Daily Spend (${displayCurrency})`;
    velocityChartInstance.data.datasets[0].data = values;
    velocityChartInstance.options.scales.x.ticks.color = tickColor;
    velocityChartInstance.options.scales.y.grid.color = gridColor;
    velocityChartInstance.options.scales.y.ticks.color = tickColor;
    velocityChartInstance.update();
    return;
  }

  const ctx = canvas.getContext("2d");
  const gradient = ctx.createLinearGradient(0, 0, 0, 260);
  gradient.addColorStop(0, "rgba(34, 211, 238, 0.35)");
  gradient.addColorStop(1, "rgba(99, 102, 241, 0.0)");

  velocityChartInstance = new window.Chart(ctx, {
    type: "line",
    data: {
      labels,
      datasets: [
        {
          label: `Daily Spend (${displayCurrency})`,
          data: values,
          borderColor: "#22d3ee",
          backgroundColor: gradient,
          borderWidth: 2.5,
          fill: true,
          tension: 0.35,
          pointRadius: 2.5,
          pointHoverRadius: 5,
          pointBackgroundColor: "#22d3ee",
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: { duration: 1200, easing: "easeOutQuart" },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (c) => ` ${velocityChartSymbol}${Number(c.raw).toFixed(2)} ${velocityChartCurrency}`,
          },
        },
      },
      scales: {
        x: {
          grid: { display: false },
          ticks: { color: tickColor, maxTicksLimit: 10, font: { size: 11 } },
        },
        y: {
          beginAtZero: true,
          grid: { color: gridColor },
          ticks: {
            color: tickColor,
            font: { size: 11 },
            callback: (v) => `${velocityChartSymbol}${v}`,
          },
        },
      },
    },
  });
}



// ==================== 18. RECURRING BILLS AUTO-LOGGER ====================
function getRecurringBills() {
  try {
    const saved = JSON.parse(localStorage.getItem("recurring_bills") || "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function saveRecurringBills(list) {
  localStorage.setItem("recurring_bills", JSON.stringify(list));
  markPreferencesDirtyAndSync();
}

function refreshMagicSelect(select) {
  if (!select) return;
  const wrapper = select.closest(".magic-wrapper");
  if (wrapper && wrapper.parentNode) {
    wrapper.parentNode.insertBefore(select, wrapper);
    wrapper.remove();
  }
  delete select.dataset.magicActive;
  select.style.display = "";
  initMagicSelects(select.parentElement || document);
}

function renderRecurringBills() {
  const listEl = document.getElementById("recurringBillsList");
  const countEl = document.getElementById("recurring-count-badge");
  const catSelect = document.getElementById("recCategory");

  if (catSelect) {
    const cats = getCategories();
    const prev = catSelect.value;
    catSelect.innerHTML = cats.map((c) => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.name)}</option>`).join("");
    if (prev && cats.some((c) => c.name === prev)) catSelect.value = prev;
    refreshMagicSelect(catSelect);
  }
  refreshMagicSelect(document.getElementById("recCurrency"));

  if (!listEl) return;
  const bills = getRecurringBills();
  if (countEl) countEl.textContent = `${bills.length} ${t("active_count_word")}`;

  if (bills.length === 0) {
    listEl.innerHTML = `<p class="text-xs text-gray-400 dark:text-slate-500 italic py-2">${t("no_recurring_yet")}</p>`;
    return;
  }

  const currentYM = getCurrentYearMonth();
  listEl.innerHTML = bills
    .map((b) => {
      const sym = CURRENCY_SYMBOLS[b.currency] || "";
      const loggedThisMonth = b.lastLoggedYM === currentYM;
      return `
        <div class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 rounded-2xl bg-gray-50/80 dark:bg-slate-800/60 border border-gray-200/70 dark:border-slate-700/60">
          <div class="flex items-center gap-3">
            <span class="px-2.5 py-1 rounded-lg bg-cyan-500/15 text-cyan-400 text-[11px] font-extrabold">${t("day_word")} ${b.day}</span>
            <div>
              <div class="text-xs font-extrabold text-gray-900 dark:text-white">${escapeHtml(b.title)}</div>
              <div class="text-[11px] text-gray-500 dark:text-slate-400">${escapeHtml(b.category)} · ${loggedThisMonth ? `<span class="text-emerald-400 font-bold">${t("logged_this_month")}</span>` : t("scheduled_label")}</div>
            </div>
          </div>
          <div class="flex items-center gap-3">
            <span class="text-sm font-extrabold text-gray-900 dark:text-white">${sym}${Number(b.amount).toFixed(2)} <span class="text-[10px] opacity-60">${b.currency}</span></span>
            <button type="button" onclick="deleteRecurringBill('${b.id}')" title="Remove" class="p-1.5 rounded-lg text-gray-400 hover:text-rose-500 hover:bg-rose-500/10 transition-colors">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" d="M6 18L18 6M6 6l12 12"></path></svg>
            </button>
          </div>
        </div>`;
    })
    .join("");
}

function getDeletedRecurringBills() {
  try {
    const saved = JSON.parse(localStorage.getItem("deleted_recurring_bills") || "[]");
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

function saveDeletedRecurringBills(list) {
  localStorage.setItem("deleted_recurring_bills", JSON.stringify(list));
  markPreferencesDirtyAndSync();
}

window.deleteRecurringBill = function (id) {
  const bills = getRecurringBills();
  const target = bills.find((b) => b.id === id);
  if (!target) return;

  saveRecurringBills(bills.filter((b) => b.id !== id));
  const deleted = getDeletedRecurringBills();
  deleted.unshift(target);
  saveDeletedRecurringBills(deleted);

  renderRecurringBills();
  renderRecycleBin();
  updateSidebarBadges();

  showToast(`Moved "${target.title}" to Recycle Bin`, "error", {
    label: t("undo_btn"),
    onClick: () => window.restoreDeletedRecurringBill(id),
  });
};

window.restoreDeletedRecurringBill = async function (id) {
  const deleted = getDeletedRecurringBills();
  const target = deleted.find((b) => b.id === id);
  if (!target) return;

  saveDeletedRecurringBills(deleted.filter((b) => b.id !== id));
  const active = getRecurringBills();
  active.push(target);
  saveRecurringBills(active);

  await checkAndRunRecurringBills();
  renderRecurringBills();
  renderRecycleBin();
  updateSidebarBadges();
  showToast(`Restored "${target.title}"`, "success");
};

window.permanentlyDeleteRecurringBill = function (id) {
  const deleted = getDeletedRecurringBills();
  const target = deleted.find((b) => b.id === id);
  if (!target) return;

  saveDeletedRecurringBills(deleted.filter((b) => b.id !== id));
  renderRecycleBin();
  updateSidebarBadges();
  showToast(`Permanently deleted "${target.title}"`, "info");
};

document.getElementById("addRecurringForm")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = document.getElementById("recTitle").value.trim();
  const amount = parseFloat(document.getElementById("recAmount").value);
  const currency = document.getElementById("recCurrency").value || "CNY";
  const category = document.getElementById("recCategory").value || "General";
  const day = Math.min(31, Math.max(1, parseInt(document.getElementById("recDay").value, 10) || 1));

  if (!title || isNaN(amount) || amount <= 0) return;

  const bills = getRecurringBills();
  bills.push({
    id: `rec_${Date.now()}`,
    title,
    amount,
    currency,
    category,
    day,
    lastLoggedYM: null,
  });
  saveRecurringBills(bills);
  e.target.reset();
  document.getElementById("recDay").value = "1";

  await checkAndRunRecurringBills();
  renderRecurringBills();
  showToast(`Added recurring bill: ${title}`, "success");
});

async function checkAndRunRecurringBills() {
  const bills = getRecurringBills();
  if (bills.length === 0) return;

  const now = new Date();
  const currentYM = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const todayDay = now.getDate();

  let loggedCount = 0;

  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

  for (const b of bills) {
    const effectiveDay = Math.min(b.day, daysInMonth);
    if (todayDay >= effectiveDay && b.lastLoggedYM !== currentYM) {
      const dateStr = `${currentYM}-${String(effectiveDay).padStart(2, "0")}`;
      const amountInCny = b.amount / (RATES_FROM_CNY[b.currency] || 1);

      await addLocalExpense(
        {
          amount: b.amount,
          currency: b.currency,
          amount_in_cny: amountInCny,
          date: dateStr,
          category: b.category,
          project: "Recurring",
          payment_method: "Auto-Bill",
          notes: b.title,
          receipt: "",
        },
        "pending_create",
        null
      );

      b.lastLoggedYM = currentYM;
      loggedCount++;
    }
  }

  if (loggedCount > 0) {
    saveRecurringBills(bills);
    await loadFromLocalSQLite();
    renderRecurringBills();
    showToast(`Auto-logged ${loggedCount} recurring bill${loggedCount === 1 ? "" : "s"}`, "success");

    const token = localStorage.getItem("auth_token");
    if (token) syncWithServer(token, { silent: true });
  }
}




// ==================== 19. GHOST SCROLLBAR + BACK-TO-TOP PILL ====================
let scrollHideTimer = null;
const backToTopBtn = document.getElementById("backToTopBtn");

window.addEventListener(
  "scroll",
  () => {
    document.documentElement.classList.add("is-scrolling");
    clearTimeout(scrollHideTimer);
    scrollHideTimer = setTimeout(() => {
      document.documentElement.classList.remove("is-scrolling");
    }, 900);

    if (backToTopBtn) {
      const show = window.scrollY > 350;
      backToTopBtn.classList.toggle("opacity-0", !show);
      backToTopBtn.classList.toggle("pointer-events-none", !show);
      backToTopBtn.classList.toggle("translate-y-3", !show);
    }
  },
  { passive: true }
);

backToTopBtn?.addEventListener("click", () => {
  window.scrollTo({ top: 0, behavior: "smooth" });
});




// ==================== 20. 4-DIGIT APP PIN LOCK (3-STRIKE COOLDOWN) ====================
let pinBuffer = "";
let pinAttempts = parseInt(localStorage.getItem("pin_attempts") || "0", 10);
let lockoutInterval = null;
const MAX_PIN_ATTEMPTS = 3;
const LOCKOUT_SECONDS = 30;

async function hashPin(pin) {
  if (window.crypto?.subtle) {
    const data = new TextEncoder().encode(`ft_pin_salt_${pin}`);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  return btoa(`ft_pin_salt_${pin}`);
}

function getLockoutRemaining() {
  const until = parseInt(localStorage.getItem("pin_lockout_until") || "0", 10);
  const diff = Math.ceil((until - Date.now()) / 1000);
  return diff > 0 ? diff : 0;
}

function setNumpadDisabled(disabled) {
  document.querySelectorAll(".pin-key").forEach((btn) => {
    btn.disabled = disabled;
    btn.classList.toggle("opacity-40", disabled);
    btn.classList.toggle("cursor-not-allowed", disabled);
  });
}

function startLockoutCountdown() {
  clearInterval(lockoutInterval);
  const errEl = document.getElementById("pinErrorText");

  const tick = () => {
    const remaining = getLockoutRemaining();
    if (remaining > 0) {
      setNumpadDisabled(true);
      if (errEl) {
        errEl.textContent = `${t("pin_too_many_attempts")} ${remaining}s`;
        errEl.className = "text-xs font-bold text-amber-400 mb-6";
      }
    } else {
      clearInterval(lockoutInterval);
      localStorage.removeItem("pin_lockout_until");
      pinAttempts = 0;
      localStorage.setItem("pin_attempts", "0");
      setNumpadDisabled(false);
      if (errEl) {
        errEl.textContent = t("enter_pin_continue");
        errEl.className = "text-xs text-slate-400 mb-6";
      }
    }
  };

  tick();
  lockoutInterval = setInterval(tick, 1000);
}

function updatePinSettingsUI() {
  const hasPin = Boolean(localStorage.getItem("app_pin_hash"));
  const badge = document.getElementById("pin-status-badge");
  const saveBtn = document.getElementById("savePinBtn");
  const lockBtn = document.getElementById("lockNowBtn");
  const disableBtn = document.getElementById("disablePinBtn");

  if (badge) {
    badge.textContent = hasPin ? t("active_badge") : t("disabled_badge");
    badge.className = hasPin
      ? "px-3 py-1 rounded-full text-xs font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
      : "px-3 py-1 rounded-full text-xs font-bold bg-slate-500/15 text-slate-400 border border-slate-500/30";
  }
  if (saveBtn) saveBtn.textContent = hasPin ? t("update_pin_btn") : t("set_pin_btn");
  if (lockBtn) lockBtn.classList.toggle("hidden", !hasPin);
  if (disableBtn) disableBtn.classList.toggle("hidden", !hasPin);
}

function renderPinDots() {
  document.querySelectorAll("#pinDots .pin-dot").forEach((dot, i) => {
    const filled = i < pinBuffer.length;
    dot.classList.toggle("bg-cyan-400", filled);
    dot.classList.toggle("border-cyan-400", filled);
    dot.classList.toggle("shadow-[0_0_10px_#22d3ee]", filled);
    dot.classList.toggle("border-slate-600", !filled);
  });
}

function showPinLock() {
  const overlay = document.getElementById("pinLockOverlay");
  if (!overlay) return;
  pinBuffer = "";
  renderPinDots();
  overlay.classList.remove("hidden");
  overlay.classList.add("flex");

  if (getLockoutRemaining() > 0) {
    startLockoutCountdown();
  } else {
    setNumpadDisabled(false);
    const errEl = document.getElementById("pinErrorText");
    if (errEl) {
      errEl.textContent = t("enter_pin_continue");
      errEl.className = "text-xs text-slate-400 mb-6";
    }
  }
}

function hidePinLock() {
  const overlay = document.getElementById("pinLockOverlay");
  if (!overlay) return;
  overlay.classList.add("hidden");
  overlay.classList.remove("flex");
  pinBuffer = "";
}

async function handlePinInput(key) {
  const overlay = document.getElementById("pinLockOverlay");
  if (!overlay || overlay.classList.contains("hidden")) return;
  if (getLockoutRemaining() > 0) return;

  if (key === "clear") {
    pinBuffer = "";
  } else if (key === "back") {
    pinBuffer = pinBuffer.slice(0, -1);
  } else if (/^\d$/.test(key) && pinBuffer.length < 4) {
    pinBuffer += key;
  }

  renderPinDots();

  if (pinBuffer.length === 4) {
    const enteredHash = await hashPin(pinBuffer);
    const savedHash = localStorage.getItem("app_pin_hash");

    if (enteredHash === savedHash) {
      pinAttempts = 0;
      localStorage.setItem("pin_attempts", "0");
      localStorage.removeItem("pin_lockout_until");
      hidePinLock();
      showToast(t("toast_vault_unlocked"), "success");
    } else {
      pinAttempts += 1;
      localStorage.setItem("pin_attempts", String(pinAttempts));

      const card = document.getElementById("pinLockCard");
      const errEl = document.getElementById("pinErrorText");

      if (card) {
        card.style.transform = "translateX(-8px)";
        setTimeout(() => (card.style.transform = "translateX(8px)"), 70);
        setTimeout(() => (card.style.transform = "translateX(-6px)"), 140);
        setTimeout(() => (card.style.transform = "translateX(0)"), 210);
      }

      if (pinAttempts >= MAX_PIN_ATTEMPTS) {
        const until = Date.now() + LOCKOUT_SECONDS * 1000;
        localStorage.setItem("pin_lockout_until", String(until));
        startLockoutCountdown();
      } else if (errEl) {
        const left = MAX_PIN_ATTEMPTS - pinAttempts;
        errEl.textContent = `${t("pin_incorrect_left")} ${left}`;
        errEl.className = "text-xs font-bold text-rose-400 mb-6";
      }

      setTimeout(() => {
        pinBuffer = "";
        renderPinDots();
      }, 240);
    }
  }
}

document.querySelectorAll(".pin-key").forEach((btn) => {
  btn.addEventListener("click", () => handlePinInput(btn.dataset.pinKey));
});

document.addEventListener("keydown", (e) => {
  const overlay = document.getElementById("pinLockOverlay");
  if (!overlay || overlay.classList.contains("hidden")) return;
  if (/^\d$/.test(e.key)) handlePinInput(e.key);
  else if (e.key === "Backspace") handlePinInput("back");
  else if (e.key === "Escape") handlePinInput("clear");
});

document.getElementById("savePinBtn")?.addEventListener("click", async () => {
  const input = document.getElementById("newPinInput");
  const val = (input?.value || "").trim();
  if (!/^\d{4}$/.test(val)) {
    showToast(t("toast_pin_4digits"), "error");
    return;
  }
  const hashed = await hashPin(val);
  localStorage.setItem("app_pin_hash", hashed);
  if (input) input.value = "";
  updatePinSettingsUI();
  showToast(t("toast_pin_saved"), "success");
});

document.getElementById("lockNowBtn")?.addEventListener("click", showPinLock);

document.getElementById("disablePinBtn")?.addEventListener("click", () => {
  localStorage.removeItem("app_pin_hash");
  updatePinSettingsUI();
  showToast(t("toast_pin_disabled"), "info");
});

function initPinLock() {
  updatePinSettingsUI();
  if (localStorage.getItem("app_pin_hash")) {
    showPinLock();
  }
}



// ==================== 21. CUSTOM CURRENCIES & FIRST-RUN SETUP WIZARD ====================
const WORLD_CURRENCIES = {
  USD: { symbol: "$", name: "US Dollar" },
  EUR: { symbol: "€", name: "Euro" },
  CNY: { symbol: "¥", name: "Chinese Yuan" },
  MAD: { symbol: "د.م.", name: "Moroccan Dirham" },
  SGD: { symbol: "S$", name: "Singapore Dollar" },
  GBP: { symbol: "£", name: "British Pound" },
  JPY: { symbol: "¥", name: "Japanese Yen" },
  TRY: { symbol: "₺", name: "Turkish Lira" },
  AED: { symbol: "د.إ", name: "UAE Dirham" },
  SAR: { symbol: "﷼", name: "Saudi Riyal" },
  CAD: { symbol: "C$", name: "Canadian Dollar" },
  AUD: { symbol: "A$", name: "Australian Dollar" },
  CHF: { symbol: "Fr", name: "Swiss Franc" },
  KRW: { symbol: "₩", name: "South Korean Won" },
};

// Register all symbols globally so past transactions never lose formatting
if (typeof CURRENCY_SYMBOLS === "object") {
  Object.entries(WORLD_CURRENCIES).forEach(([code, info]) => {
    if (!CURRENCY_SYMBOLS[code]) CURRENCY_SYMBOLS[code] = info.symbol;
  });
}

function rebuildCustomSelect(select) {
  if (!select) return;
  const wrapper = select.closest(".magic-wrapper");
  if (wrapper && wrapper.parentNode) {
    wrapper.parentNode.insertBefore(select, wrapper);
    wrapper.remove();
  }
  delete select.dataset.magicActive;
  select.style.display = "";
  if (typeof initMagicSelects === "function") {
    initMagicSelects(select.parentElement || document);
  }
}
window.rebuildCustomSelect = rebuildCustomSelect;

function getActiveCurrencies() {
  try {
    const saved = JSON.parse(localStorage.getItem("active_currencies") || "null");
    if (Array.isArray(saved) && saved.length > 0) {
      const valid = saved.filter((c) => WORLD_CURRENCIES[c]);
      if (valid.length > 0) return valid;
    }
  } catch {}
  return ["USD", "EUR", "CNY", "MAD", "SGD"];
}

function saveActiveCurrencies(list) {
  const unique = [...new Set(list.filter((c) => WORLD_CURRENCIES[c]))];
  if (unique.length === 0) return false; // Enforce minimum 1 currency
  localStorage.setItem("active_currencies", JSON.stringify(unique));
  syncAllCurrencyDropdowns();
  renderCurrencySettings();
  markPreferencesDirtyAndSync();
  return true;
}

function syncAllCurrencyDropdowns(forcePrimary = false) {
  const active = getActiveCurrencies();
  const primary = localStorage.getItem("default_currency") || active[0];

  const targets = new Set([
    ...[
      "displayCurrencySelect",
      "vaultDisplayCurrencySelect",
      "ledger_currency",
      "settle_currency",
      "settingsDefaultCurrency",
      "recCurrency",
      "expenseCurrency",
      "currency",
      "editCurrency",
    ]
      .map((id) => document.getElementById(id))
      .filter(Boolean),
    ...document.querySelectorAll('select[name="currency"]'),
  ]);

  targets.forEach((el) => {
    if (!el || el.tagName !== "SELECT") return;
    const prev = el.value;
    el.innerHTML = active
      .map((code) => `<option value="${code}">${code} (${WORLD_CURRENCIES[code]?.symbol || code})</option>`)
      .join("");
    el.value = !forcePrimary && active.includes(prev)
      ? prev
      : active.includes(primary)
      ? primary
      : active[0];
    if (el.classList.contains("custom-select")) {
      rebuildCustomSelect(el);
    }
  });
}

function renderCurrencySettings() {
  const pillsEl = document.getElementById("activeCurrenciesPills");
  const addSelect = document.getElementById("addCurrencySelect");
  const active = getActiveCurrencies();

  if (pillsEl) {
    const canRemove = active.length > 1; // At least 1 currency must remain
    pillsEl.innerHTML = active
      .map((code) => {
        const sym = WORLD_CURRENCIES[code]?.symbol || "";
        return `
          <span class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-800/80 border border-slate-700/80 text-xs font-extrabold text-white">
            <span>${code} <span class="text-cyan-400">${sym}</span></span>
            ${
              canRemove
                ? `<button type="button" onclick="removeCustomCurrency('${code}')" title="Remove ${code}" class="text-slate-400 hover:text-rose-400 ml-0.5 transition-colors">×</button>`
                : ""
            }
          </span>`;
      })
      .join("");
  }

  if (addSelect) {
    const available = Object.keys(WORLD_CURRENCIES).filter((c) => !active.includes(c));
    addSelect.innerHTML =
      available.length > 0
        ? available.map((c) => `<option value="${c}">${c} — ${WORLD_CURRENCIES[c].name} (${WORLD_CURRENCIES[c].symbol})</option>`).join("")
        : `<option value="">${t("all_currencies_added")}</option>`;
    rebuildCustomSelect(addSelect);
  }
}

window.removeCustomCurrency = function (code) {
  const active = getActiveCurrencies();
  if (active.length <= 1) {
    showToast("At least one currency must remain active", "error");
    return;
  }
  const updated = active.filter((c) => c !== code);
  if (localStorage.getItem("default_currency") === code) {
    localStorage.setItem("default_currency", updated[0]);
  }
  saveActiveCurrencies(updated);
  renderDashboard();
  showToast(`Removed ${code}`, "info");
};

document.getElementById("addCurrencyBtn")?.addEventListener("click", async () => {
  const select = document.getElementById("addCurrencySelect");
  const code = select?.value;
  if (!code || !WORLD_CURRENCIES[code]) return;
  const active = getActiveCurrencies();
  if (!active.includes(code)) {
    active.push(code);
    saveActiveCurrencies(active);

    if (!RATES_FROM_CNY[code]) {
      localStorage.removeItem("fx_rates_date");
      await loadLiveCurrencyRates();
    }

    renderSettingsView();
    showToast(`Added ${code} (${WORLD_CURRENCIES[code].name})`, "success");
  }
});


// --- 3-STEP FIRST-RUN ONBOARDING WIZARD ---
let obStep = 1;
let obPrimary = "USD";
let obSelectedCurrencies = new Set(["USD", "EUR", "CNY", "MAD"]);
let obSelectedCategories = new Set(["General", "Food & Dining", "Housing & Utilities", "Transportation", "Academics", "Lifestyle & Ent."]);

function setupObPinBoxes(groupId) {
  const group = document.getElementById(groupId);
  if (!group) return { getValue: () => "", clear: () => {} };
  const boxes = Array.from(group.querySelectorAll("input"));

  boxes.forEach((box, idx) => {
    box.addEventListener("input", (e) => {
      const digit = e.target.value.replace(/\D/g, "").slice(-1);
      e.target.value = digit;
      box.classList.toggle("otp-filled", !!digit);
      if (digit && idx < boxes.length - 1) boxes[idx + 1].focus();
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !box.value && idx > 0) {
        boxes[idx - 1].focus();
        boxes[idx - 1].value = "";
        boxes[idx - 1].classList.remove("otp-filled");
      }
    });
  });

  return {
    getValue: () => boxes.map((b) => b.value).join(""),
    clear: () => boxes.forEach((b) => { b.value = ""; b.classList.remove("otp-filled"); }),
  };
}

const obPinCtrl1 = setupObPinBoxes("ob-pin-group-1");
const obPinCtrl2 = setupObPinBoxes("ob-pin-group-2");

const OB_LOCK_SVG = `<svg class="w-3 h-3 text-cyan-400/80 inline-block ml-1 -mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.4" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"/></svg>`;

function renderOnboardingStep() {
  [1, 2, 3].forEach((n) => {
    const stepEl = document.getElementById(`ob-step-${n}`);
    if (stepEl) {
      stepEl.classList.toggle("hidden", n !== obStep);
      if (n === obStep) {
        stepEl.classList.remove("auth-panel-enter");
        void stepEl.offsetWidth;
        stepEl.classList.add("auth-panel-enter");
      }
    }
    const pill = document.getElementById(`ob-step-pill-${n}`);
    if (pill) {
      if (n === obStep) {
        pill.className = "px-2.5 py-1 rounded-lg bg-cyan-500/15 text-cyan-400 border border-cyan-500/30 transition-all";
      } else if (n < obStep) {
        pill.className = "px-2.5 py-1 rounded-lg bg-slate-800/80 text-cyan-300/80 border border-slate-700 transition-all";
      } else {
        pill.className = "px-2.5 py-1 rounded-lg text-slate-500 border border-transparent transition-all";
      }
    }
  });

  const backBtn = document.getElementById("obBackBtn");
  const nextBtn = document.getElementById("obNextBtn");
  const skipPinBtn = document.getElementById("obSkipPinBtn");
  const skipAllBtn = document.getElementById("obSkipAllBtn");

  if (backBtn) backBtn.classList.toggle("invisible", obStep === 1);
  if (skipPinBtn) skipPinBtn.classList.toggle("hidden", obStep !== 3);
  if (skipAllBtn) skipAllBtn.classList.toggle("hidden", obStep === 3);
  if (nextBtn) nextBtn.textContent = obStep === 3 ? t("finish_launch") : t("next_btn");

  if (obStep === 1) {
    const langSelect = document.getElementById("obLanguageSelect");
    const primarySelect = document.getElementById("obPrimarySelect");
    const extraGrid = document.getElementById("obExtraCurrenciesGrid");

    if (langSelect) {
      langSelect.value = getCurrentLanguage();
      rebuildCustomSelect(langSelect);
    }
    if (primarySelect) {
      primarySelect.innerHTML = Object.entries(WORLD_CURRENCIES)
        .map(([code, info]) => `<option value="${code}" ${code === obPrimary ? "selected" : ""}>${code} — ${info.name} (${info.symbol})</option>`)
        .join("");
      rebuildCustomSelect(primarySelect);
    }
    if (extraGrid) {
      extraGrid.innerHTML = Object.keys(WORLD_CURRENCIES)
        .filter((code) => code !== obPrimary)
        .map((code) => {
          const on = obSelectedCurrencies.has(code);
          return `<button type="button" onclick="obToggleCurrency('${code}')" class="px-3 py-1.5 rounded-xl text-xs font-bold border transition-all focus:outline-none cursor-pointer ${
            on
              ? "bg-cyan-500/15 border-cyan-400/70 text-cyan-300 shadow-[0_0_10px_rgba(34,211,238,0.15)]"
              : "bg-slate-800/50 border-slate-700/70 text-slate-400 hover:border-slate-500 hover:text-slate-200"
          }">${code} <span class="opacity-70">${WORLD_CURRENCIES[code].symbol}</span></button>`;
        })
        .join("");
    }
  }

  if (obStep === 2) {
    const catGrid = document.getElementById("obCategoriesGrid");
    if (catGrid) {
      const allKnown = [...new Set(["General", "Food & Dining", "Housing & Utilities", "Transportation", "Academics", "Lifestyle & Ent.", ...obSelectedCategories])];
      catGrid.innerHTML = allKnown
        .map((name) => {
          const on = obSelectedCategories.has(name);
          const locked = name === "General";
          const safeName = name.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
          return `<button type="button" onclick="obToggleCategory('${safeName}')" class="px-3.5 py-2 rounded-xl text-xs font-bold border transition-all focus:outline-none cursor-pointer ${
            on
              ? "bg-cyan-500/15 border-cyan-400/70 text-cyan-300 shadow-[0_0_10px_rgba(34,211,238,0.12)]"
              : "bg-slate-800/50 border-slate-700/70 text-slate-400 hover:border-slate-500 hover:text-slate-200"
          }">${name}${locked ? OB_LOCK_SVG : ""}</button>`;
        })
        .join("");
    }
  }
}

document.getElementById("obPrimarySelect")?.addEventListener("change", (e) => {
  obPrimary = e.target.value;
  obSelectedCurrencies.add(obPrimary);
  renderOnboardingStep();
});

window.obToggleCurrency = (code) => {
  if (code === obPrimary) return;
  if (obSelectedCurrencies.has(code)) obSelectedCurrencies.delete(code);
  else obSelectedCurrencies.add(code);
  renderOnboardingStep();
};

window.obToggleCategory = (name) => {
  if (name === "General") return;
  if (obSelectedCategories.has(name)) obSelectedCategories.delete(name);
  else obSelectedCategories.add(name);
  renderOnboardingStep();
};

document.getElementById("obAddCatBtn")?.addEventListener("click", () => {
  const input = document.getElementById("obNewCatInput");
  const val = (input?.value || "").trim();
  if (!val) return;
  if (val.length > 20) {
    showToast("Category name must be 20 characters or less", "error");
    return;
  }
  obSelectedCategories.add(val);
  input.value = "";
  renderOnboardingStep();
});

document.getElementById("obBackBtn")?.addEventListener("click", () => {
  if (obStep > 1) {
    obStep--;
    renderOnboardingStep();
  }
});

async function completeOnboardingWizard(skipPin = false) {
  const errEl = document.getElementById("obPinError");
  errEl?.classList.add("hidden");

  if (!skipPin) {
    const p1 = obPinCtrl1.getValue();
    const p2 = obPinCtrl2.getValue();
    if (p1 || p2) {
      if (!/^\d{4}$/.test(p1)) {
        errEl.textContent = "PIN must be exactly 4 digits.";
        errEl.classList.remove("hidden");
        return;
      }
      if (p1 !== p2) {
        errEl.textContent = "PINs do not match.";
        errEl.classList.remove("hidden");
        return;
      }
      const hashed = await hashPin(p1);
      localStorage.setItem("app_pin_hash", hashed);
      updatePinSettingsUI();
    }
  }

  // Save Currencies (Primary first)
  localStorage.setItem("default_currency", obPrimary);
  const orderedCurrencies = [obPrimary, ...[...obSelectedCurrencies].filter((c) => c !== obPrimary)];
  saveActiveCurrencies(orderedCurrencies);

  // Save Categories (General always included)
  obSelectedCategories.add("General");
  const palette = ["#22d3ee", "#f59e0b", "#ec4899", "#10b981", "#8b5cf6", "#3b82f6", "#f43f5e"];
  const finalCats = [...obSelectedCategories].map((name, i) => ({
    name,
    color: name === "General" ? "#64748b" : palette[i % palette.length],
  }));
  localStorage.setItem("custom_categories", JSON.stringify(finalCats));
  localStorage.setItem("onboarding_done", "true");
  markPreferencesDirtyAndSync();

  document.getElementById("onboardingModal")?.classList.add("hidden");
  document.getElementById("onboardingModal")?.classList.remove("flex");

  syncAllCurrencyDropdowns(true);
  syncCategoryDropdown();
  renderCategoryManager();
  renderRecurringBills();
  renderDashboard();
  showToast("Setup complete! Welcome to your Vault.", "success");
}

document.getElementById("obSkipAllBtn")?.addEventListener("click", () => {
  localStorage.setItem("onboarding_done", "true");
  markPreferencesDirtyAndSync();
  document.getElementById("onboardingModal")?.classList.add("hidden");
  document.getElementById("onboardingModal")?.classList.remove("flex");
  syncAllCurrencyDropdowns(true);
  renderCurrencySettings();
});

document.getElementById("obSkipPinBtn")?.addEventListener("click", () => completeOnboardingWizard(true));

document.getElementById("obNextBtn")?.addEventListener("click", async () => {
  if (obStep < 3) {
    obStep++;
    renderOnboardingStep();
    return;
  }
  await completeOnboardingWizard(false);
});

function initCurrenciesAndOnboarding() {
  syncAllCurrencyDropdowns();
  renderCurrencySettings();

  if (localStorage.getItem("onboarding_done") !== "true") {
    obStep = 1;
    obPinCtrl1.clear();
    obPinCtrl2.clear();
    renderOnboardingStep();
    const modal = document.getElementById("onboardingModal");
    if (modal) {
      modal.classList.remove("hidden");
      modal.classList.add("flex");
    }
  }
}



// ==================== ANIMATED AUTH STAGE (CANVAS + SIGN UP + 6-SQUARE OTP + RESET) ====================
(function initAuthExperience() {
    const AUTH_API_BASE = `${API_BASE}/api`;
    const loginView = document.getElementById("login-view");
    const canvas = document.getElementById("auth-canvas");
    const glow = document.getElementById("auth-ambient-glow");
    const shell = document.getElementById("auth-card-shell");

    if (!loginView) return;

    // 1. Dynamic Particle Color Theme (Cyan / Violet / Emerald)
    let particleRGB = "6, 182, 212";
    const themes = {
        cyan: {
            rgb: "6, 182, 212",
            glow: "bg-cyan-500/15",
            shell: "from-cyan-500/50 via-blue-500/20 to-slate-900",
        },
        violet: {
            rgb: "192, 132, 252",
            glow: "bg-purple-500/15",
            shell: "from-purple-500/55 via-indigo-500/20 to-slate-900",
        },
        emerald: {
            rgb: "52, 211, 153",
            glow: "bg-emerald-500/15",
            shell: "from-emerald-500/55 via-teal-500/20 to-slate-900",
        },
    };

    function setAuthTheme(name) {
        const t = themes[name] || themes.cyan;
        particleRGB = t.rgb;
        if (glow) glow.className = `fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[520px] h-[520px] rounded-full blur-[120px] pointer-events-none z-0 transition-colors duration-700 ${t.glow}`;
        if (shell) shell.className = `relative z-10 w-full max-w-md rounded-[2rem] p-[1px] transition-all duration-500 bg-gradient-to-br ${t.shell} shadow-[0_25px_60px_-15px_rgba(0,0,0,0.85)]`;
    }

    // 2. Interactive Particle Canvas (pauses automatically when logged in)
    if (canvas) {
        const ctx = canvas.getContext("2d");
        let w = 0, h = 0, nodes = [];
        const mouse = { x: null, y: null, radius: 170 };

        window.addEventListener("mousemove", (e) => { mouse.x = e.clientX; mouse.y = e.clientY; });
        function resize() {
            w = canvas.width = window.innerWidth;
            h = canvas.height = window.innerHeight;
            nodes = [];
            const count = Math.min(75, Math.floor((w * h) / 18000));
            for (let i = 0; i < count; i++) {
                nodes.push({
                    x: Math.random() * w,
                    y: Math.random() * h,
                    vx: (Math.random() - 0.5) * 0.45,
                    vy: (Math.random() - 0.5) * 0.45,
                    r: Math.random() * 1.8 + 1,
                    a: Math.random() * 0.35 + 0.15,
                });
            }
        }
        window.addEventListener("resize", resize);
        resize();

        function drawFrame() {
            if (!loginView.classList.contains("hidden")) {
                ctx.clearRect(0, 0, w, h);
                for (let i = 0; i < nodes.length; i++) {
                    const n = nodes[i];
                    n.x += n.vx; n.y += n.vy;
                    if (n.x < 0 || n.x > w) n.vx *= -1;
                    if (n.y < 0 || n.y > h) n.vy *= -1;

                    let alpha = n.a;
                    if (mouse.x !== null) {
                        const dx = mouse.x - n.x, dy = mouse.y - n.y;
                        const dist = Math.hypot(dx, dy);
                        if (dist < mouse.radius && dist > 0) {
                            const force = (mouse.radius - dist) / mouse.radius;
                            n.x -= (dx / dist) * force * 1.4;
                            n.y -= (dy / dist) * force * 1.4;
                            alpha = Math.min(n.a + 0.5, 0.95);
                        }
                    }

                    ctx.beginPath();
                    ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
                    ctx.fillStyle = `rgba(${particleRGB}, ${alpha})`;
                    ctx.fill();

                    for (let j = i + 1; j < nodes.length; j++) {
                        const n2 = nodes[j];
                        const dist = Math.hypot(n.x - n2.x, n.y - n2.y);
                        if (dist < 115) {
                            ctx.beginPath();
                            ctx.moveTo(n.x, n.y);
                            ctx.lineTo(n2.x, n2.y);
                            ctx.strokeStyle = `rgba(${particleRGB}, ${(1 - dist / 115) * 0.16})`;
                            ctx.lineWidth = 0.8;
                            ctx.stroke();
                        }
                    }
                }
            }
            requestAnimationFrame(drawFrame);
        }
        drawFrame();
    }

    // 3. Panel Switcher with Smooth Animation
    function switchAuthPanel(target) {
        document.querySelectorAll(".auth-panel").forEach((p) => {
            p.classList.add("hidden");
            p.classList.remove("auth-panel-enter");
        });
        const active = document.getElementById(`auth-panel-${target}`);
        if (active) {
            active.classList.remove("hidden");
            void active.offsetWidth;
            active.classList.add("auth-panel-enter");
        }
        if (target === "success") setAuthTheme("emerald");
        else setAuthTheme("cyan");
    }

    document.querySelectorAll("[data-auth-switch]").forEach((btn) => {
        btn.addEventListener("click", () => switchAuthPanel(btn.getAttribute("data-auth-switch")));
    });

    // Password Eye Toggle on Login
    const toggleLoginPwdBtn = document.getElementById("toggleLoginPwdBtn");
    if (toggleLoginPwdBtn) {
        toggleLoginPwdBtn.addEventListener("click", () => {
            const pwd = document.getElementById("password");
            if (pwd) pwd.type = pwd.type === "password" ? "text" : "password";
        });
    }

    // 4. EA / Epic Games 6-Square OTP Controller
    function setupOtpGroup(groupId) {
        const group = document.getElementById(groupId);
        if (!group) return null;
        const boxes = Array.from(group.querySelectorAll(".otp-box"));

        boxes.forEach((box, idx) => {
            box.addEventListener("input", (e) => {
                const digit = e.target.value.replace(/\D/g, "").slice(-1);
                e.target.value = digit;
                box.classList.toggle("otp-filled", !!digit);
                if (digit && idx < boxes.length - 1) boxes[idx + 1].focus();
            });
            box.addEventListener("keydown", (e) => {
                if (e.key === "Backspace" && !box.value && idx > 0) {
                    boxes[idx - 1].focus();
                    boxes[idx - 1].value = "";
                    boxes[idx - 1].classList.remove("otp-filled");
                }
            });
            box.addEventListener("paste", (e) => {
                e.preventDefault();
                const pasted = (e.clipboardData.getData("text") || "").replace(/\D/g, "").slice(0, 6);
                pasted.split("").forEach((ch, i) => {
                    if (boxes[i]) {
                        boxes[i].value = ch;
                        boxes[i].classList.add("otp-filled");
                    }
                });
                const nextIdx = Math.min(pasted.length, boxes.length - 1);
                boxes[nextIdx].focus();
            });
        });

        return {
            getCode: () => boxes.map((b) => b.value).join(""),
            clear: () => {
                group.classList.remove("otp-group-error");
                boxes.forEach((b) => {
                    b.value = "";
                    b.style.animationDelay = "";
                    b.classList.remove("otp-filled", "otp-success");
                });
            },
            focusFirst: () => boxes[0]?.focus(),
            playSuccessWave: () => {
                group.classList.remove("otp-group-error");
                boxes.forEach((b, i) => {
                    b.style.animationDelay = `${i * 65}ms`;
                    b.classList.add("otp-success");
                });
            },
            playErrorShake: () => {
                group.classList.remove("otp-group-error");
                void group.offsetWidth;
                group.classList.add("otp-group-error");
                setTimeout(() => group.classList.remove("otp-group-error"), 650);
            },
        };
    }

    const suOtpCtrl = setupOtpGroup("su-otp-group");
    const fpOtpCtrl = setupOtpGroup("fp-otp-group");

    function setMsg(el, text, isError = false) {
        if (!el) return;
        el.textContent = text;
        el.className = `text-xs font-bold text-center ${isError ? "text-rose-400" : "text-emerald-400"}`;
        el.classList.remove("hidden");
    }

    async function safeJson(res) {
        const text = await res.text();
        try { return JSON.parse(text); }
        catch { return { error: `Server returned HTTP ${res.status}.` }; }
    }

    // 5. SIGN UP FLOW
    let pendingSignupEmail = "";
    let pendingSignupPayload = null;

    // Universal eye toggle for Sign Up / Reset password fields
    document.querySelectorAll("[data-toggle-pwd]").forEach((btn) => {
        btn.addEventListener("click", () => {
            const target = document.getElementById(btn.getAttribute("data-toggle-pwd"));
            if (target) target.type = target.type === "password" ? "text" : "password";
        });
    });
    const signupForm = document.getElementById("signup-form");
    const suStatus = document.getElementById("su-status");
    const suSubmitBtn = document.getElementById("su-submit-btn");

    if (signupForm) {
        signupForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            const username = document.getElementById("su-username").value.trim();
            const email = document.getElementById("su-email").value.trim();
            const password = document.getElementById("su-password").value;

            suSubmitBtn.disabled = true;
            suSubmitBtn.querySelector("span").textContent = t("auth_creating_account");
            suStatus.classList.add("hidden");

            try {
                const res = await fetch(`${AUTH_API_BASE}/auth/register/`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ username, email, password }),
                });
                const data = await safeJson(res);
                if (!res.ok) {
                    setMsg(suStatus, data.error || "Could not create account.", true);
                    return;
                }
                pendingSignupEmail = email;
                pendingSignupPayload = { username, email, password };
                document.getElementById("su-otp-subtitle").textContent = `${t("auth_code_sent_to")} ${email}`;
                suOtpCtrl?.clear();
                switchAuthPanel("signup-otp");
                suOtpCtrl?.focusFirst();
            } catch (err) {
                setMsg(suStatus, `Connection error: ${err.message}`, true);
            } finally {
                suSubmitBtn.disabled = false;
                suSubmitBtn.querySelector("span").textContent = t("create_account");
            }
        });
    }

    // Verify Sign-Up OTP
    const signupOtpForm = document.getElementById("signup-otp-form");
    const suOtpStatus = document.getElementById("su-otp-status");
    const suOtpBtn = document.getElementById("su-otp-btn");

    if (signupOtpForm) {
        signupOtpForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            const code = suOtpCtrl?.getCode() || "";
            if (code.length < 6) {
                suOtpCtrl?.playErrorShake();
                setMsg(suOtpStatus, t("auth_enter_6_digits"), true);
                return;
            }

            suOtpBtn.disabled = true;
            suOtpBtn.querySelector("span").textContent = t("auth_verifying");
            suOtpStatus.classList.add("hidden");

            try {
                const res = await fetch(`${AUTH_API_BASE}/auth/verify-register-otp/`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ email: pendingSignupEmail, otp: code }),
                });
                const data = await safeJson(res);
                if (!res.ok) {
                    suOtpCtrl?.playErrorShake();
                    setMsg(suOtpStatus, data.error || "Invalid or expired code.", true);
                    return;
                }

                suOtpCtrl?.playSuccessWave();
                setMsg(suOtpStatus, t("auth_verified"), false);
                setTimeout(() => {
                    document.getElementById("auth-success-title").textContent = t("auth_account_activated");
                    document.getElementById("auth-success-msg").textContent = t("auth_account_activated_msg");
                    if (data.username) document.getElementById("username").value = data.username;
                    switchAuthPanel("success");
                }, 850);
            } catch (err) {
                setMsg(suOtpStatus, `Connection error: ${err.message}`, true);
            } finally {
                suOtpBtn.disabled = false;
                suOtpBtn.querySelector("span").textContent = t("verify_activate");
            }
        });
    }

    const suResendBtn = document.getElementById("su-resend-otp-btn");
    if (suResendBtn) {
        suResendBtn.addEventListener("click", async () => {
            if (!pendingSignupPayload) return;
            suResendBtn.disabled = true;
            suResendBtn.textContent = t("auth_sending");
            try {
                const res = await fetch(`${AUTH_API_BASE}/auth/register/`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(pendingSignupPayload),
                });
                const data = await safeJson(res);
                if (!res.ok) {
                    setMsg(suOtpStatus, data.error || "Could not resend code.", true);
                } else {
                    suOtpCtrl?.clear();
                    suOtpCtrl?.focusFirst();
                    setMsg(suOtpStatus, t("auth_new_code_sent"), false);
                }
            } catch (err) {
                setMsg(suOtpStatus, `Connection error: ${err.message}`, true);
            } finally {
                suResendBtn.disabled = false;
                suResendBtn.textContent = t("resend_code");
            }
        });
    }

    // 6. FORGOT PASSWORD FLOW
    let pendingResetIdentifier = "";
    const fpReqForm = document.getElementById("fp-request-form");
    const fpReqStatus = document.getElementById("fp-req-status");
    const fpSendBtn = document.getElementById("fp-send-btn");

    if (fpReqForm) {
        fpReqForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            pendingResetIdentifier = document.getElementById("fp-identifier").value.trim();
            if (!pendingResetIdentifier) return;

            fpSendBtn.disabled = true;
            fpSendBtn.querySelector("span").textContent = t("auth_sending_code");
            fpReqStatus.classList.add("hidden");

            try {
                const res = await fetch(`${AUTH_API_BASE}/auth/request-otp/`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ email: pendingResetIdentifier }),
                });
                const data = await safeJson(res);
                if (!res.ok) {
                    setMsg(fpReqStatus, data.error || "Could not send code.", true);
                    return;
                }
                fpOtpCtrl?.clear();
                document.getElementById("fp-new-password").value = "";
                document.getElementById("fp-confirm-status").classList.add("hidden");
                switchAuthPanel("forgot-otp");
                fpOtpCtrl?.focusFirst();
            } catch (err) {
                setMsg(fpReqStatus, `Connection error: ${err.message}`, true);
            } finally {
                fpSendBtn.disabled = false;
                fpSendBtn.querySelector("span").textContent = t("send_code");
            }
        });
    }

    const fpConfirmForm = document.getElementById("fp-confirm-form");
    const fpConfirmStatus = document.getElementById("fp-confirm-status");
    const fpConfirmBtn = document.getElementById("fp-confirm-btn");

    if (fpConfirmForm) {
        fpConfirmForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            const code = fpOtpCtrl?.getCode() || "";
            const newPassword = document.getElementById("fp-new-password").value;

            if (code.length < 6) {
                fpOtpCtrl?.playErrorShake();
                setMsg(fpConfirmStatus, t("auth_enter_6_digits"), true);
                return;
            }

            fpConfirmBtn.disabled = true;
            fpConfirmBtn.querySelector("span").textContent = t("auth_verifying");
            fpConfirmStatus.classList.add("hidden");

            try {
                const res = await fetch(`${AUTH_API_BASE}/auth/reset-password/`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        email: pendingResetIdentifier,
                        otp: code,
                        new_password: newPassword,
                    }),
                });
                const data = await safeJson(res);
                if (!res.ok) {
                    fpOtpCtrl?.playErrorShake();
                    setMsg(fpConfirmStatus, data.error || "Invalid or expired code.", true);
                    return;
                }

                fpOtpCtrl?.playSuccessWave();
                setMsg(fpConfirmStatus, t("auth_verified_updating"), false);
                setTimeout(() => {
                    document.getElementById("auth-success-title").textContent = t("auth_pwd_updated");
                    document.getElementById("auth-success-msg").textContent = t("auth_pwd_updated_msg");
                    switchAuthPanel("success");
                }, 850);
            } catch (err) {
                setMsg(fpConfirmStatus, `Connection error: ${err.message}`, true);
            } finally {
                fpConfirmBtn.disabled = false;
                fpConfirmBtn.querySelector("span").textContent = t("verify_update_pwd");
            }
        });
    }
})();