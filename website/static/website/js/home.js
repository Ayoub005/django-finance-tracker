// Home page: rotating laptop screens, gentle 3D tilt, currency ticker,
// counters and the spotlight that follows the mouse on feature tiles.
(function () {
    "use strict";
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const $ = (sel, root = document) => root.querySelector(sel);
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

    // ---------- Laptop screen changes every few seconds ----------
    const shots = $$(".laptop-shot");
    if (shots.length > 1 && !reduceMotion) {
        let i = 0;
        setInterval(() => {
            if (document.hidden) return;
            shots[i].classList.remove("is-active");
            i = (i + 1) % shots.length;
            shots[i].classList.add("is-active");
        }, 4200);
    }

    // ---------- Devices tilt a little toward the mouse ----------
    const stage = $("[data-stage]");
    if (stage && !reduceMotion && window.matchMedia("(pointer: fine)").matches) {
        const hero = $("[data-hero]");
        let raf = 0;
        hero.addEventListener("pointermove", (e) => {
            cancelAnimationFrame(raf);
            raf = requestAnimationFrame(() => {
                const r = stage.getBoundingClientRect();
                const x = (e.clientX - (r.left + r.width / 2)) / r.width;
                const y = (e.clientY - (r.top + r.height / 2)) / r.height;
                stage.style.setProperty("--ry", `${(x * 7).toFixed(2)}deg`);
                stage.style.setProperty("--rx", `${(-y * 5).toFixed(2)}deg`);
            });
        });
        hero.addEventListener("pointerleave", () => {
            stage.style.setProperty("--ry", "0deg");
            stage.style.setProperty("--rx", "0deg");
        });
    }

    // ---------- Currency ticker ----------
    const track = $("[data-ticker-track]");
    if (track) {
        // Units per 1 CNY (same example rates as the converter until live ones arrive)
        let rates = { USD: 0.139, EUR: 0.128, MAD: 1.33, SGD: 0.185, GBP: 0.109, JPY: 21.4, TRY: 4.8,
            AED: 0.51, SAR: 0.52, CAD: 0.19, AUD: 0.21, CHF: 0.122, KRW: 192, CNY: 1 };
        const PAIRS = [
            ["€", "EUR", "MAD"], ["$", "USD", "CNY"], ["DH", "MAD", "CNY"], ["£", "GBP", "EUR"],
            ["AED", "AED", "MAD"], ["¥", "JPY", "CNY"], ["S$", "SGD", "USD"], ["₺", "TRY", "EUR"],
            ["SR", "SAR", "MAD"], ["C$", "CAD", "USD"], ["Fr", "CHF", "EUR"], ["₩", "KRW", "CNY"],
            ["A$", "AUD", "USD"], ["¥", "CNY", "EUR"],
        ];
        const fmt = (n) => n >= 100 ? n.toFixed(1) : n >= 1 ? n.toFixed(3) : n.toFixed(4);
        const build = () => {
            const items = PAIRS.map(([flag, a, b], k) => {
                const value = rates[b] / rates[a];
                // small, stable "today" movement so the strip feels alive
                const move = (((k * 37) % 11) - 5) / 10;
                const dir = move >= 0 ? "up" : "down";
                return `<span class="ticker-item"><span class="sym" aria-hidden="true">${flag}</span>${a}/${b} <b>${fmt(value)}</b>` +
                    `<span class="${dir}">${move >= 0 ? "▲" : "▼"} ${Math.abs(move).toFixed(1)}%</span></span>`;
            }).join("");
            // twice, so the loop is seamless
            track.innerHTML = items + items.replace(/class="ticker-item"/g, 'class="ticker-item" aria-hidden="true"');
        };
        build();
        document.addEventListener("ft:rates", (e) => { rates = { ...rates, ...e.detail }; build(); });
    }

    // ---------- Counters count up when they appear ----------
    const counters = $$("[data-count]");
    if (counters.length && "IntersectionObserver" in window && !reduceMotion) {
        const io = new IntersectionObserver((entries) => {
            entries.forEach((entry) => {
                if (!entry.isIntersecting) return;
                io.unobserve(entry.target);
                const el = entry.target, end = Number(el.dataset.count), t0 = performance.now();
                const step = (now) => {
                    const t = Math.min(1, (now - t0) / 1200);
                    el.textContent = Math.round(end * (1 - Math.pow(1 - t, 3)));
                    if (t < 1) requestAnimationFrame(step);
                };
                el.textContent = "0";
                requestAnimationFrame(step);
            });
        }, { threshold: 0.6 });
        counters.forEach((c) => io.observe(c));
    }

    // ---------- Spotlight follows the mouse on tiles ----------
    $$("[data-spot]").forEach((tile) => {
        tile.addEventListener("pointermove", (e) => {
            const r = tile.getBoundingClientRect();
            tile.style.setProperty("--mx", `${e.clientX - r.left}px`);
            tile.style.setProperty("--my", `${e.clientY - r.top}px`);
        });
    });
})();
