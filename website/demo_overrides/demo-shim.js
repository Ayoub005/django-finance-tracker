// Live-demo setup for the website. Loaded before the app's own code.
// - fills the app with realistic example data that always ends today
// - answers the app's server calls (/api/...) from memory instead of the real server
// - provides the small part of the Tauri desktop bridge the app uses
// Nothing leaves the browser and everything resets when the page is reloaded.
(function () {
    "use strict";

    const API_BASE = "https://django-finance-tracker-yo0z.onrender.com";
    const params = new URLSearchParams(location.search);
    const LANGS = ["en", "fr", "zh", "ar", "dar"];
    const lang = LANGS.includes(params.get("lang")) ? params.get("lang") : "en";

    // ---------- Example data (seeded, so every visitor sees the same story) ----------
    let seed = 20261207;
    const rand = () => {
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = (list) => list[Math.floor(rand() * list.length)];
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const daysAgo = (n) => { const d = new Date(); d.setHours(12, 0, 0, 0); d.setDate(d.getDate() - n); return iso(d); };
    const RATES = { CNY: 1, USD: 0.1389, EUR: 0.1282, MAD: 1.33, SGD: 0.1852, GBP: 0.109, JPY: 21.4 };

    const CATS = [
        ["Food & Dining", ["Lunch at the canteen", "Hotpot with friends", "Groceries", "Bubble tea", "Breakfast"], [12, 95], ["WeChat Pay", "Alipay"]],
        ["Transportation", ["Metro card top-up", "Didi to the airport", "Bus pass", "High-speed train"], [6, 260], ["Alipay", "WeChat Pay"]],
        ["Housing & Utilities", ["Electricity bill", "Internet", "Water bill"], [60, 180], ["Bank Card"]],
        ["Academics", ["Algorithms textbook", "Printing", "Cloud server for project"], [15, 220], ["Alipay", "Bank Card"]],
        ["Lifestyle & Ent.", ["Cinema", "Gym day pass", "Concert ticket", "New headphones"], [35, 420], ["WeChat Pay", "Bank Card"]],
    ];

    const server = { expenses: [], contacts: [], ledgers: [], prefs: {}, nextId: 1000 };
    let id = 1;
    for (let back = 0; back < 100; back++) {
        const count = [0, 1, 1, 2][Math.floor(rand() * 4)];
        for (let k = 0; k < count; k++) {
            const [category, notes, [lo, hi], pays] = pick(CATS);
            let currency = "CNY";
            let amount = lo + rand() * (hi - lo);
            if (rand() < 0.12) { currency = pick(["USD", "EUR", "MAD"]); amount *= RATES[currency]; }
            amount = Math.round(amount * 100) / 100;
            server.expenses.push({
                id: id++, amount: amount.toFixed(2), currency, amount_in_cny: (amount / RATES[currency]).toFixed(2),
                date: daysAgo(back), category, project: category === "Academics" ? "Semester 1" : "",
                payment_method: pick(pays), notes: pick(notes), receipt: null, is_deleted: false,
            });
        }
    }
    server.expenses.push({ id: id++, amount: "48.00", currency: "CNY", amount_in_cny: "48.00", date: daysAgo(4),
        category: "Transportation", project: "", payment_method: "Cash", notes: "Duplicate taxi entry", receipt: null, is_deleted: true });

    server.contacts = [{ id: 1, name: "Yasmine" }, { id: 2, name: "Li Wei" }, { id: 3, name: "Omar" }, { id: 4, name: "Sara" }];
    const ledger = (lid, c, type, amount, date, description, due) => ({
        id: lid, contact: c, contact_name: server.contacts.find((x) => x.id === c).name, transaction_type: type,
        amount: amount.toFixed(2), date, due_date: due || null, description, receipt: null, is_settled: false, is_deleted: false, repayments: [],
    });
    server.ledgers = [
        ledger(1, 1, "LENT", 600, daysAgo(17), "Flight ticket home", daysAgo(-13)),
        ledger(2, 1, "BORROWED", 150, daysAgo(6), "Partial Settlement"),
        ledger(3, 2, "BORROWED", 320, daysAgo(9), "Shared apartment deposit", daysAgo(-8)),
        ledger(4, 3, "LENT", 85, daysAgo(2), "Concert ticket"),
        ledger(5, 4, "LENT", 240, daysAgo(38), "Laptop repair", daysAgo(3)),
    ];
    const ym = daysAgo(0).slice(0, 7);
    server.prefs = {
        onboarding_done: true, default_currency: "CNY", monthly_budget: "6000", app_language: lang,
        active_currencies: ["CNY", "USD", "EUR", "MAD", "SGD"],
        recurring_bills: [
            { id: "rec_1", title: "Phone plan", amount: 59, currency: "CNY", category: "Housing & Utilities", day: 5, lastLoggedYM: ym },
            { id: "rec_2", title: "Music subscription", amount: 15, currency: "CNY", category: "Lifestyle & Ent.", day: 28, lastLoggedYM: null },
            { id: "rec_3", title: "Gym", amount: 120, currency: "CNY", category: "Lifestyle & Ent.", day: 1, lastLoggedYM: ym },
        ],
        deleted_recurring_bills: [],
    };

    // ---------- Fresh app state for this visit ----------
    try {
        localStorage.clear();
        const set = (k, v) => localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
        set("auth_token", "demo-token");
        set("username", "Demo");
        set("db_owner", "Demo");
        set("color-theme", params.get("theme") === "light" ? "light" : "dark");
        set("app_language", lang);
        set("onboarding_done", "true");
        set("default_currency", "CNY");
        set("monthly_budget", "6000");
        set("active_currencies", server.prefs.active_currencies);
        set("recurring_bills", server.prefs.recurring_bills);
    } catch (e) {
        /* storage blocked: the app still runs, settings just won't persist */
    }

    // ---------- The desktop bridge (window buttons do nothing in a browser) ----------
    const noop = async () => {};
    window.__TAURI__ = {
        core: { invoke: async () => [] },
        window: { getCurrentWindow: () => ({ minimize: noop, toggleMaximize: noop, close: noop, startDragging: noop }) },
    };

    // ---------- Fake server ----------
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    const toCny = (amount, currency) => (parseFloat(amount) / (RATES[currency] || 1)).toFixed(2);

    async function readBody(init) {
        const body = init && init.body;
        if (!body) return {};
        if (body instanceof FormData) {
            const out = {};
            body.forEach((v, k) => { if (typeof v === "string") out[k] = v; });
            return out;
        }
        try { return JSON.parse(body); } catch { return {}; }
    }

    async function handle(path, method, init) {
        await delay(120 + Math.random() * 160); // feels like a real network
        const data = await readBody(init);
        const m = path.match(/^\/api\/(expenses|ledgers|contacts|repayments)\/(?:(\d+)\/)?$/);

        if (path === "/api/login/") return json({ token: "demo-token" });
        if (path === "/api/profile/") return json({ username: "Demo", email: "demo@example.com", image: null });
        if (path === "/api/health/") return json({ status: "ok" });
        if (path === "/api/preferences/") {
            if (method === "PUT" || method === "PATCH") Object.assign(server.prefs, data.data || data);
            return json({ data: server.prefs, updated_at: new Date().toISOString() });
        }
        if (path.startsWith("/api/auth/")) {
            return json({ error: "This is a demo. Download the app to create a real account." }, 400);
        }
        if (!m) return json({ detail: "Not found." }, 404);

        const [, kind, idStr] = m;
        const table = server[kind] || [];
        const row = idStr ? table.find((r) => r.id === Number(idStr)) : null;

        if (!idStr && method === "GET") {
            return json(kind === "contacts" ? table : table.filter((r) => !r.is_deleted || /include_deleted=1/.test(init.__url)));
        }
        if (!idStr && method === "POST") {
            const created = { id: ++server.nextId, ...data, is_deleted: false };
            if (kind === "expenses") {
                created.currency = (data.currency || "CNY").toUpperCase();
                created.amount_in_cny = toCny(data.amount, created.currency);
                created.receipt = null;
            }
            if (kind === "ledgers") {
                created.contact = Number(data.contact);
                created.contact_name = (server.contacts.find((c) => c.id === created.contact) || {}).name || "";
                created.is_settled = false;
                created.repayments = [];
                created.due_date = data.due_date || null;
            }
            table.push(created);
            return json(created, 201);
        }
        if (!row) return json({ detail: "Not found." }, 404);
        if (method === "GET") return json(row);
        if (method === "PATCH" || method === "PUT") {
            Object.entries(data).forEach(([k, v]) => {
                row[k] = v === "true" ? true : v === "false" ? false : v;
            });
            if (kind === "ledgers" && data.contact) {
                row.contact = Number(data.contact);
                row.contact_name = (server.contacts.find((c) => c.id === row.contact) || {}).name || row.contact_name;
            }
            if (kind === "expenses" && (data.amount || data.currency)) row.amount_in_cny = toCny(row.amount, row.currency);
            return json(row);
        }
        if (method === "DELETE") {
            server[kind] = table.filter((r) => r !== row);
            return new Response(null, { status: 204 });
        }
        return json({ detail: "Method not allowed." }, 405);
    }

    const realFetch = window.fetch.bind(window);
    window.fetch = function (input, init = {}) {
        const url = typeof input === "string" ? input : input.url;
        if (url.startsWith(API_BASE)) {
            const path = url.slice(API_BASE.length).split("?")[0];
            const method = (init.method || "GET").toUpperCase();
            return handle(path, method, { ...init, __url: url });
        }
        return realFetch(input, init);
    };
})();
