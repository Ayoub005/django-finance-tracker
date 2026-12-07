// Finance Tracker website: small, dependency-free enhancements.
(function () {
    "use strict";

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    // ---------- Header gets a solid background once you scroll ----------
    const header = document.querySelector("[data-header]");
    if (header) {
        const onScroll = () => header.classList.toggle("is-scrolled", window.scrollY > 8);
        onScroll();
        window.addEventListener("scroll", onScroll, { passive: true });
    }

    // ---------- Mobile menu ----------
    const toggle = document.querySelector("[data-nav-toggle]");
    const links = document.getElementById("nav-links");
    if (toggle && links) {
        toggle.addEventListener("click", () => {
            const open = links.classList.toggle("is-open");
            toggle.setAttribute("aria-expanded", String(open));
        });
        links.addEventListener("click", (e) => {
            if (e.target.closest("a")) {
                links.classList.remove("is-open");
                toggle.setAttribute("aria-expanded", "false");
            }
        });
    }

    // ---------- Detect the visitor's computer ----------
    function detectPlatform() {
        const ua = navigator.userAgent || "";
        const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
        if (/Win/i.test(platform) || /Windows/i.test(ua)) return "windows";
        if (/Android|iPhone|iPad|iPod/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/i.test(ua) && !window.matchMedia("(pointer: fine)").matches)) {
            return "mobile";
        }
        if (/Mac/i.test(platform) || /Macintosh/i.test(ua)) {
            return macChip();
        }
        return null;
    }

    // Browsers don't say which chip a Mac has, but the graphics chip name gives it
    // away: Intel Macs report an Intel/AMD GPU. Apple chips are the default since 2020.
    function macChip() {
        try {
            const gl = document.createElement("canvas").getContext("webgl");
            const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
            const gpu = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
            if (/Intel|AMD|Radeon|NVIDIA/i.test(gpu)) return "mac-intel";
        } catch (err) {
            /* fall through */
        }
        return "mac-arm";
    }
    const platform = detectPlatform();

    const ctaLabel = document.querySelector("[data-os-label]");
    const cta = document.querySelector("[data-os-cta]");
    if (ctaLabel && cta && platform && platform !== "mobile") {
        ctaLabel.textContent = platform === "windows" ? "Download for Windows" : "Download for Mac";
        cta.setAttribute("href", cta.getAttribute("href") + "#" + platform);
    }
    // On a phone: explain that the app is for computers (phone apps are planned).
    const mobileNote = document.querySelector("[data-mobile-note]");
    if (mobileNote && platform === "mobile") mobileNote.hidden = false;
    const recommended = platform && document.querySelector(`[data-platform="${platform}"]`);
    if (recommended) recommended.classList.add("is-recommended");

    // ---------- Hero: the command bar types a quick-log command ----------
    const demo = document.querySelector("[data-command-demo]");
    if (demo) {
        const textEl = demo.querySelector("[data-command-text]");
        const result = demo.querySelector("[data-command-result]");
        const command = "new 45 food wechat";

        if (reduceMotion) {
            textEl.textContent = command;
            result.classList.add("is-visible");
        } else {
            const wait = (ms) => new Promise((r) => setTimeout(r, ms));
            const run = async () => {
                textEl.textContent = "";
                result.classList.remove("is-visible");
                await wait(900);
                for (const ch of command) {
                    textEl.textContent += ch;
                    await wait(ch === " " ? 140 : 70 + Math.random() * 60);
                }
                await wait(450);
                result.classList.add("is-visible");
                await wait(6500);
                run();
            };
            run();
        }
    }

    // ---------- Feature tour (accessible tabs) ----------
    const tour = document.querySelector("[data-tour]");
    if (tour) {
        const tabs = Array.from(tour.querySelectorAll("[data-tour-tab]"));
        const image = tour.querySelector("[data-tour-image]");
        const caption = tour.querySelector("[data-tour-caption]");
        const panel = tour.querySelector("[role='tabpanel']");

        // Warm the browser cache so switching feels instant.
        const preload = () => tabs.forEach((t) => { const i = new Image(); i.src = t.dataset.img; });
        if ("requestIdleCallback" in window) requestIdleCallback(preload); else setTimeout(preload, 1500);

        const select = (tab, focus) => {
            tabs.forEach((t) => {
                const on = t === tab;
                t.setAttribute("aria-selected", String(on));
                t.tabIndex = on ? 0 : -1;
            });
            panel.setAttribute("aria-labelledby", tab.id);
            if (caption) caption.textContent = tab.querySelector(".tab-text").textContent;
            if (focus) tab.focus();
            if (image.getAttribute("src") === tab.dataset.img) return;
            const swap = () => {
                image.src = tab.dataset.img;
                image.alt = tab.dataset.alt;
                image.classList.remove("is-swapping");
            };
            if (reduceMotion) { swap(); return; }
            image.classList.add("is-swapping");
            setTimeout(swap, 160);
        };

        tabs.forEach((tab, i) => {
            tab.addEventListener("click", () => select(tab, false));
            tab.addEventListener("keydown", (e) => {
                const keys = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
                if (e.key in keys) {
                    e.preventDefault();
                    select(tabs[(i + keys[e.key] + tabs.length) % tabs.length], true);
                } else if (e.key === "Home") { e.preventDefault(); select(tabs[0], true); }
                else if (e.key === "End") { e.preventDefault(); select(tabs[tabs.length - 1], true); }
            });
        });
    }
})();
