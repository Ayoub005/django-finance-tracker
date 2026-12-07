// Phone layout switch for Finance Tracker.
// Turns on for Android/iOS phones and portrait tablets (and for the website demo on
// narrow screens), never for
// the Windows/Mac app. All buttons reuse the app's existing ones, so behaviour
// (sync, stealth, theme, sign-out, quick log) stays exactly the same.
(function () {
    "use strict";

    const UA = navigator.userAgent || "";
    const isPhoneOS = /Android|iPhone|iPad|iPod/i.test(UA);
    const isDesktopApp = "__TAURI_INTERNALS__" in window && !isPhoneOS;
    const root = document.documentElement;
    const narrow = window.matchMedia("(max-width: 760px)");
    // Phones always get the phone layout. Tablets get it until the screen is wide
    // enough (1024px, landscape) for the desktop layout.
    const tabletNarrow = window.matchMedia("(max-width: 1023px)");

    // Phones and tablets have no window to minimise or close.
    if (isPhoneOS) root.classList.add("phone-os");

    const shouldBeMobile = () => (isPhoneOS && tabletNarrow.matches) || (!isDesktopApp && narrow.matches);

    const ICONS = {
        logo: '<svg width="18" height="18" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6"/></svg>',
        search: '<svg width="22" height="22" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/></svg>',
        plus: '<svg width="28" height="28" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-width="2.6" d="M12 5v14M5 12h14"/></svg>',
    };

    let built = false;
    let topbar, title, syncDot, fab, sheet, backdrop, dock, dockHome, avatarBtn;

    function build() {
        if (built) return;
        const shell = document.getElementById("app-shell");
        const aside = shell && shell.querySelector("aside");
        if (!aside) return;
        built = true;

        // Top app bar
        topbar = document.createElement("div");
        topbar.className = "m-topbar";
        topbar.innerHTML = `<span class="m-logo" aria-hidden="true">${ICONS.logo}</span>
            <span class="m-title"></span>
            <span class="m-sync" title=""></span>
            <button type="button" class="m-icon-btn m-search" aria-label="Search">${ICONS.search}</button>
            <button type="button" class="m-icon-btn m-avatar-btn" aria-label="Menu"></button>`;
        document.body.appendChild(topbar);
        title = topbar.querySelector(".m-title");
        syncDot = topbar.querySelector(".m-sync");
        avatarBtn = topbar.querySelector(".m-avatar-btn");

        // Search opens the existing command palette (same as Ctrl + K)
        topbar.querySelector(".m-search").addEventListener("click", () => {
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true }));
        });

        // Floating add button: expense on most tabs, agreement on the Trust Vault
        fab = document.createElement("button");
        fab.type = "button";
        fab.className = "m-fab";
        fab.setAttribute("aria-label", "Add");
        fab.innerHTML = ICONS.plus;
        fab.addEventListener("click", (e) => {
            e.stopPropagation();
            const onVault = !document.getElementById("tab-trust-vault")?.classList.contains("hidden");
            if (onVault) document.getElementById("openLedgerModalBtn")?.click();
            else if (typeof window.openModal === "function") window.openModal();
        });
        document.body.appendChild(fab);

        // Menu sheet: holds the sidebar's bottom section (stealth, theme, pace, profile, sign out)
        dock = aside.lastElementChild;
        dockHome = aside;
        backdrop = document.createElement("div");
        backdrop.className = "m-sheet-backdrop";
        sheet = document.createElement("div");
        sheet.className = "m-sheet";
        sheet.setAttribute("role", "dialog");
        sheet.setAttribute("aria-modal", "true");
        document.body.append(backdrop, sheet);
        avatarBtn.addEventListener("click", openSheet);
        backdrop.addEventListener("click", closeSheet);
        sheet.addEventListener("click", (e) => {
            if (e.target.closest("#logout-btn")) closeSheet();
        });
        document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeSheet(); });

        // Keep title, avatar and sync dot in step with the app
        new MutationObserver(refresh).observe(aside, { subtree: true, attributes: true, attributeFilter: ["class"], childList: true, characterData: true });
        const syncLabel = document.getElementById("sync-state-label");
        if (syncLabel) new MutationObserver(refresh).observe(syncLabel, { childList: true, characterData: true, subtree: true });
        const avatar = document.getElementById("nav-avatar");
        if (avatar) new MutationObserver(refresh).observe(avatar, { childList: true, subtree: true, attributes: true });
        refresh();
    }

    function refresh() {
        if (!built) return;
        const active = document.querySelector("aside nav .rail-btn.active [data-i18n]");
        title.textContent = active ? active.textContent.trim() : "Finance Tracker";

        const label = (document.getElementById("sync-state-label")?.textContent || "").toLowerCase();
        syncDot.title = document.getElementById("sync-state-label")?.textContent || "";
        syncDot.classList.toggle("is-pending", /pending|sync|en attente|待|معلق|كيتسن/.test(label) && !/live|secured|synced|en direct/.test(label));
        syncDot.classList.toggle("is-offline", /offline|hors ligne|离线|غير متصل|بلا/.test(label));

        const avatar = document.getElementById("nav-avatar");
        if (avatar) avatarBtn.innerHTML = avatar.outerHTML.replace('id="nav-avatar"', "");

        const onDashboard = !document.getElementById("tab-dashboard")?.classList.contains("hidden");
        const onVault = !document.getElementById("tab-trust-vault")?.classList.contains("hidden");
        fab.hidden = !(onDashboard || onVault);
    }

    function openSheet() {
        if (!dock) return;
        backdrop.classList.add("m-open");
        sheet.classList.add("m-open");
    }

    function closeSheet() {
        if (!sheet) return;
        sheet.classList.remove("m-open");
        backdrop.classList.remove("m-open");
    }

    function apply() {
        const mobile = shouldBeMobile();
        root.classList.toggle("mobile-ui", mobile);
        if (mobile) {
            build();
            if (dock && dock.parentElement !== sheet) sheet.appendChild(dock); // into the menu sheet
            refresh();
        } else if (built) {
            closeSheet();
            if (dock && dock.parentElement !== dockHome) dockHome.appendChild(dock); // back into the sidebar
        }
    }

    // Phones: allow drawing behind the status bar / gesture bar, using safe-area insets.
    if (isPhoneOS) {
        const meta = document.querySelector('meta[name="viewport"]');
        if (meta && !/viewport-fit/.test(meta.content)) meta.content += ", viewport-fit=cover";
    }

    // Android back button: close the open sheet or dialog instead of leaving the app.
    // A history entry is kept in place so the back gesture lands here first.
    function closeTopLayer() {
        if (sheet && sheet.classList.contains("m-open")) { closeSheet(); return true; }
        const open = Array.from(document.querySelectorAll('[id$="Modal"]'))
            .filter((m) => !m.classList.contains("hidden") && getComputedStyle(m).display !== "none");
        const top = open[open.length - 1];
        if (!top) return false;
        if (top.id === "commandPaletteModal") {
            document.getElementById("commandPaletteInput")
                ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
            return true;
        }
        const closer = Array.from(top.querySelectorAll("button")).find((b) =>
            /^(close|cancel)/i.test(b.id) || /close/i.test(b.getAttribute("onclick") || "") || b.textContent.trim() === "×");
        if (closer) { closer.click(); return true; }
        return false;
    }
    if (isPhoneOS && window.top === window && history.pushState) {
        history.pushState({ mobileGuard: true }, "");
        window.addEventListener("popstate", () => {
            if (closeTopLayer()) history.pushState({ mobileGuard: true }, "");
            else if (root.classList.contains("mobile-ui") && document.getElementById("tab-dashboard")?.classList.contains("hidden")
                     && typeof window.switchTab === "function" && !document.getElementById("app-shell")?.classList.contains("hidden")) {
                window.switchTab("dashboard"); // back from another tab goes to the dashboard first
                history.pushState({ mobileGuard: true }, "");
            }
            // otherwise let the back press go through (the app closes)
        });
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", apply);
    else apply();
    [narrow, tabletNarrow].forEach((mq) => (mq.addEventListener ? mq.addEventListener("change", apply) : mq.addListener(apply)));
})();
