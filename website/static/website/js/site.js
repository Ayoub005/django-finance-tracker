// Finance Tracker website: small, dependency-free enhancements.
(function () {
    "use strict";

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

    // ---------- Header gets a solid background once you scroll ----------
    const header = $("[data-header]");
    if (header) {
        const onScroll = () => header.classList.toggle("is-scrolled", window.scrollY > 8);
        onScroll();
        window.addEventListener("scroll", onScroll, { passive: true });
    }

    // ---------- Mobile menu ----------
    const toggle = $("[data-nav-toggle]");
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

    // ---------- Language menu closes when you click elsewhere ----------
    const langMenu = $("[data-lang-menu]");
    if (langMenu) {
        document.addEventListener("click", (e) => { if (!langMenu.contains(e.target)) langMenu.open = false; });
        document.addEventListener("keydown", (e) => { if (e.key === "Escape") langMenu.open = false; });
    }

    // ---------- Detect the visitor's computer ----------
    function macChip() {
        // Browsers don't say which chip a Mac has, but the graphics chip name gives it
        // away: Intel Macs report an Intel/AMD GPU. Apple chips are the default since 2020.
        try {
            const gl = document.createElement("canvas").getContext("webgl");
            const ext = gl && gl.getExtension("WEBGL_debug_renderer_info");
            const gpu = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "";
            if (/Intel|AMD|Radeon|NVIDIA/i.test(gpu)) return "mac-intel";
        } catch (err) { /* fall through */ }
        return "mac-arm";
    }
    function detectPlatform() {
        const ua = navigator.userAgent || "";
        const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
        if (/Android/i.test(ua)) return "android";
        if (/iPhone|iPad|iPod/i.test(ua) || (navigator.maxTouchPoints > 1 && /Macintosh/i.test(ua) && !window.matchMedia("(pointer: fine)").matches)) {
            return "mobile";
        }
        if (/Win/i.test(platform) || /Windows/i.test(ua)) return "windows";
        if (/Mac/i.test(platform) || /Macintosh/i.test(ua)) return macChip();
        return null;
    }
    const platform = detectPlatform();

    const cta = $("[data-os-cta]");
    const ctaLabel = $("[data-os-label]");
    if (cta && ctaLabel && platform && platform !== "mobile") {
        ctaLabel.textContent = platform === "windows" ? cta.dataset.labelWindows
            : platform === "android" ? cta.dataset.labelAndroid : cta.dataset.labelMac;
        cta.setAttribute("href", cta.getAttribute("href") + "#" + platform);
    }
    const recommended = platform && $(`[data-platform="${platform}"]`);
    if (recommended) {
        recommended.classList.add("is-recommended");
        const badge = document.createElement("span");
        badge.className = "recommended-badge";
        badge.textContent = recommended.dataset.recommendedLabel || "";
        $("h2", recommended).appendChild(badge);
    }
    const mobileNote = $("[data-mobile-note]");
    if (mobileNote && platform === "mobile") mobileNote.hidden = false;

    // ---------- Hero: soft glow that follows the mouse ----------
    const glowHero = $("[data-glow]");
    if (glowHero && !reduceMotion && window.matchMedia("(pointer: fine)").matches) {
        let raf = 0;
        glowHero.addEventListener("pointermove", (e) => {
            if (raf) return;
            raf = requestAnimationFrame(() => {
                const r = glowHero.getBoundingClientRect();
                glowHero.style.setProperty("--mx", `${e.clientX - r.left}px`);
                glowHero.style.setProperty("--my", `${e.clientY - r.top}px`);
                raf = 0;
            });
        });
    }

    // ---------- Command bar typing demo (plays when its story step is reached) ----------
    const demo = $("[data-command-demo]");
    const commandDemo = (() => {
        if (!demo) return { play() {}, stop() {} };
        const textEl = $("[data-command-text]", demo);
        const result = $("[data-command-result]", demo);
        const command = "new 45 food wechat";
        let token = 0;
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        return {
            async play() {
                const mine = ++token;
                if (reduceMotion) { textEl.textContent = command; result.classList.add("is-visible"); return; }
                textEl.textContent = "";
                result.classList.remove("is-visible");
                await wait(500);
                for (const ch of command) {
                    if (mine !== token) return;
                    textEl.textContent += ch;
                    await wait(ch === " " ? 130 : 60 + Math.random() * 50);
                }
                await wait(400);
                if (mine === token) result.classList.add("is-visible");
            },
            stop() { token++; },
        };
    })();

    // ---------- Scroll story: the app window follows the text ----------
    const story = $("[data-story]");
    if (story && "IntersectionObserver" in window) {
        const windowEl = $(".story-window", story);
        const frames = $$("[data-frame]", story);
        const steps = $$("[data-step]", story);
        let current = null;

        const activate = (step) => {
            if (step === current) return;
            current = step;
            steps.forEach((s) => s.classList.toggle("is-active", s === step));
            const name = step.dataset.step;
            const [scale, ox, oy] = (step.dataset.focus || "1 50 50").split(" ").map(Number);
            frames.forEach((f) => {
                const on = f.dataset.frame === name;
                f.classList.toggle("is-active", on);
                f.style.transformOrigin = `${ox}% ${oy}%`;
                f.style.transform = on ? `scale(${scale})` : "scale(1.04)";
            });
            const showCommand = name === "palette";
            windowEl.classList.toggle("show-command", showCommand);
            if (showCommand) commandDemo.play(); else commandDemo.stop();
        };

        const io = new IntersectionObserver((entries) => {
            entries.forEach((entry) => { if (entry.isIntersecting) activate(entry.target); });
        }, { rootMargin: "-45% 0px -45% 0px" });
        steps.forEach((s) => io.observe(s));
        activate(steps[0]);
    }

    // ---------- Currency converter with live rates ----------
    const converter = $("[data-converter]");
    if (converter) {
        const CODES = ["CNY", "USD", "EUR", "MAD", "SGD", "GBP", "JPY", "TRY", "AED", "SAR", "CAD", "AUD", "CHF", "KRW"];
        // Units per 1 CNY, used if live rates can't be loaded.
        let rates = { CNY: 1, USD: 0.139, EUR: 0.128, MAD: 1.33, SGD: 0.185, GBP: 0.109, JPY: 21.4, TRY: 4.8,
            AED: 0.51, SAR: 0.52, CAD: 0.19, AUD: 0.21, CHF: 0.122, KRW: 192 };
        const amountEl = $("[data-conv-amount]", converter);
        const fromEl = $("[data-conv-from]", converter);
        const resultsEl = $("[data-conv-results]", converter);
        const noteEl = $("[data-conv-note]", converter);
        const fmt = (n, code) => new Intl.NumberFormat("en-US", {
            maximumFractionDigits: ["JPY", "KRW"].includes(code) ? 0 : 2,
            minimumFractionDigits: ["JPY", "KRW"].includes(code) ? 0 : 2,
        }).format(n);

        const render = () => {
            const amount = Math.max(0, parseFloat(amountEl.value) || 0);
            const from = fromEl.value;
            const inCny = amount / (rates[from] || 1);
            resultsEl.innerHTML = "";
            CODES.filter((c) => c !== from).slice(0, 8).forEach((code) => {
                const li = document.createElement("li");
                const a = document.createElement("span"); a.textContent = code;
                const b = document.createElement("span"); b.textContent = fmt(inCny * rates[code], code);
                li.append(a, b);
                resultsEl.appendChild(li);
            });
        };
        amountEl.addEventListener("input", render);
        fromEl.addEventListener("change", render);
        render();

        const cached = (() => { try { return JSON.parse(sessionStorage.getItem("ft_rates") || "null"); } catch { return null; } })();
        if (cached) { rates = { ...rates, ...cached }; render(); }
        else {
            const ctrl = new AbortController();
            setTimeout(() => ctrl.abort(), 5000);
            fetch("https://open.er-api.com/v6/latest/CNY", { signal: ctrl.signal })
                .then((r) => r.json())
                .then((data) => {
                    if (data && data.rates) {
                        CODES.forEach((c) => { if (data.rates[c]) rates[c] = data.rates[c]; });
                        try { sessionStorage.setItem("ft_rates", JSON.stringify(rates)); } catch { /* ignore */ }
                        render();
                    }
                })
                .catch(() => { noteEl.textContent = noteEl.dataset.offline; });
        }
    }
})();
