// Finance Tracker hero globe: a dotted Earth where payments fly between cities
// in their own currencies. Plain canvas, no libraries. Drag to spin.
(function () {
    "use strict";

    const canvas = document.querySelector("[data-globe]");
    if (!canvas || !window.FT_LAND) return;
    const ctx = canvas.getContext("2d");
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const DEG = Math.PI / 180;

    // ---- Data -------------------------------------------------------------
    const land = [];
    for (let i = 0; i < FT_LAND.length; i += 2) {
        land.push(toVec(FT_LAND[i] / 10, FT_LAND[i + 1] / 10));
    }

    const CITIES = {
        qingdao: { lat: 36.07, lng: 120.38 },
        shanghai: { lat: 31.23, lng: 121.47 },
        casablanca: { lat: 33.57, lng: -7.59 },
        paris: { lat: 48.86, lng: 2.35 },
        london: { lat: 51.51, lng: -0.13 },
        dubai: { lat: 25.2, lng: 55.27 },
        singapore: { lat: 1.35, lng: 103.82 },
        tokyo: { lat: 35.68, lng: 139.69 },
        istanbul: { lat: 41.01, lng: 28.98 },
        newyork: { lat: 40.71, lng: -74.0 },
    };
    Object.values(CITIES).forEach((c) => { c.v = toVec(c.lat, c.lng); });

    // Each flight: from → to, and the label shown when it lands (in the destination's currency).
    const label = (canvas.dataset.labels || "").split("|");
    const FLIGHTS = [
        ["casablanca", "qingdao", "¥1,200"],
        ["qingdao", "paris", "€86.00"],
        ["paris", "casablanca", "د.م. 450"],
        ["shanghai", "singapore", "S$32.50"],
        ["dubai", "casablanca", "د.م. 300"],
        ["london", "qingdao", "¥640"],
        ["qingdao", "tokyo", "¥2,800 JPY"],
        ["istanbul", "paris", "€120.00"],
        ["newyork", "london", "£54.20"],
        ["singapore", "dubai", "AED 75"],
        ["qingdao", "casablanca", "د.م. 900"],
        ["tokyo", "shanghai", "¥45.00"],
    ].map((f, i) => ({ from: CITIES[f[0]], to: CITIES[f[1]], text: label[i] || f[2] }));

    // ---- Math helpers -----------------------------------------------------
    function toVec(lat, lng) {
        const la = lat * DEG, lo = lng * DEG;
        return [Math.cos(la) * Math.sin(lo), Math.sin(la), Math.cos(la) * Math.cos(lo)];
    }
    function rotate(v, yaw, pitch) {
        // spin around the Y axis (longitude), then tilt around X (latitude)
        const cy = Math.cos(yaw), sy = Math.sin(yaw);
        const x1 = v[0] * cy - v[2] * sy, z1 = v[0] * sy + v[2] * cy;
        const cp = Math.cos(pitch), sp = Math.sin(pitch);
        return [x1, v[1] * cp - z1 * sp, v[1] * sp + z1 * cp];
    }
    function slerp(a, b, t) {
        const dot = Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]));
        const om = Math.acos(dot);
        if (om < 1e-4) return a.slice();
        const s = Math.sin(om), k1 = Math.sin((1 - t) * om) / s, k2 = Math.sin(t * om) / s;
        return [a[0] * k1 + b[0] * k2, a[1] * k1 + b[1] * k2, a[2] * k1 + b[2] * k2];
    }

    // ---- State ------------------------------------------------------------
    let W = 0, H = 0, R = 0, cx = 0, cy = 0, dpr = 1;
    let yaw = -62 * DEG;          // start over Africa / Asia
    let pitch = 18 * DEG;
    let spin = reduceMotion ? 0 : 0.0016;
    let dragging = false, lastX = 0, lastY = 0, velYaw = 0, velPitch = 0;
    let visible = true, running = false;
    const active = [];
    let nextFlight = 0, flightIndex = 0, lastTime = 0;

    function resize() {
        const rect = canvas.getBoundingClientRect();
        dpr = Math.min(window.devicePixelRatio || 1, 2);
        W = rect.width; H = rect.height;
        canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        R = Math.min(W, H) * 0.4; cx = W / 2; cy = H / 2;
        if (!running) draw(performance.now());
    }

    function project(v) {
        const p = rotate(v, yaw, pitch);
        return { x: cx + p[0] * R, y: cy - p[1] * R, z: p[2] };
    }

    // ---- Drawing ----------------------------------------------------------
    function draw(now) {
        ctx.clearRect(0, 0, W, H);

        // atmosphere glow
        const glow = ctx.createRadialGradient(cx, cy, R * 0.9, cx, cy, R * 1.22);
        glow.addColorStop(0, "rgba(34,211,238,0.22)");
        glow.addColorStop(1, "rgba(34,211,238,0)");
        ctx.fillStyle = glow;
        ctx.beginPath(); ctx.arc(cx, cy, R * 1.22, 0, Math.PI * 2); ctx.fill();

        // ocean sphere
        const ocean = ctx.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R);
        ocean.addColorStop(0, "#14306b");
        ocean.addColorStop(1, "#071331");
        ctx.fillStyle = ocean;
        ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "rgba(103,232,249,0.35)";
        ctx.lineWidth = 1;
        ctx.stroke();

        // land dots (front hemisphere only), brighter toward the viewer
        const size = Math.max(1.2, R / 165);
        for (let i = 0; i < land.length; i++) {
            const p = project(land[i]);
            if (p.z <= 0.02) continue;
            const a = 0.3 + p.z * 0.7;
            ctx.fillStyle = `rgba(125, 211, 252, ${a.toFixed(3)})`;
            ctx.fillRect(p.x - size / 2, p.y - size / 2, size * (0.6 + p.z * 0.8), size * (0.6 + p.z * 0.8));
        }

        // city markers
        Object.values(CITIES).forEach((c) => {
            const p = project(c.v);
            if (p.z <= 0.05) return;
            ctx.fillStyle = `rgba(255,255,255,${0.5 + p.z * 0.5})`;
            ctx.beginPath(); ctx.arc(p.x, p.y, 1.6 + p.z * 1.4, 0, Math.PI * 2); ctx.fill();
        });

        // flights
        for (let i = active.length - 1; i >= 0; i--) {
            const f = active[i];
            const t = (now - f.start) / f.duration;
            if (t > 1.9) { active.splice(i, 1); continue; }
            drawFlight(f, Math.min(t, 1), t);
        }
    }

    function arcPoint(f, t) {
        const v = slerp(f.from.v, f.to.v, t);
        const lift = 1 + Math.sin(Math.PI * t) * f.height;
        return project([v[0] * lift, v[1] * lift, v[2] * lift]);
    }

    function drawFlight(f, t, rawT) {
        const head = t, tail = Math.max(0, t - 0.35);
        const steps = 28;
        let prev = null;
        for (let s = 0; s <= steps; s++) {
            const u = tail + (head - tail) * (s / steps);
            const p = arcPoint(f, u);
            if (prev && p.z > -0.15 && prev.z > -0.15) {
                const alpha = (s / steps) * 0.9 * (rawT > 1 ? Math.max(0, 1 - (rawT - 1) * 2) : 1);
                ctx.strokeStyle = `rgba(52, 211, 153, ${alpha.toFixed(3)})`;
                ctx.lineWidth = 1 + (s / steps) * 1.6;
                ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(p.x, p.y); ctx.stroke();
            }
            prev = p;
        }
        // moving head
        if (rawT < 1) {
            const p = arcPoint(f, head);
            if (p.z > -0.15) {
                ctx.fillStyle = "#a7f3d0";
                ctx.shadowColor = "#34d399"; ctx.shadowBlur = 12;
                ctx.beginPath(); ctx.arc(p.x, p.y, 2.8, 0, Math.PI * 2); ctx.fill();
                ctx.shadowBlur = 0;
            }
        }
        // landing ripple + label
        if (rawT >= 1) {
            const p = project(f.to.v);
            if (p.z <= 0.05) return;
            const k = Math.min(1, (rawT - 1) / 0.9);
            ctx.strokeStyle = `rgba(52,211,153,${(1 - k).toFixed(3)})`;
            ctx.lineWidth = 1.5;
            ctx.beginPath(); ctx.arc(p.x, p.y, 3 + k * 16, 0, Math.PI * 2); ctx.stroke();

            const alpha = k < 0.15 ? k / 0.15 : k > 0.75 ? (1 - k) / 0.25 : 1;
            ctx.globalAlpha = Math.max(0, alpha);
            ctx.font = "700 13px 'Schibsted Grotesk', system-ui, sans-serif";
            const text = f.text;
            const tw = ctx.measureText(text).width;
            const bx = p.x + 10, by = p.y - 30 - k * 8;
            ctx.fillStyle = "rgba(8, 22, 51, 0.92)";
            ctx.strokeStyle = "rgba(52, 211, 153, 0.7)";
            ctx.lineWidth = 1;
            roundRect(bx, by, tw + 18, 24, 7);
            ctx.fill(); ctx.stroke();
            ctx.fillStyle = "#a7f3d0";
            ctx.fillText(text, bx + 9, by + 16.5);
            ctx.globalAlpha = 1;
        }
    }

    function roundRect(x, y, w, h, r) {
        ctx.beginPath();
        ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
        ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
    }

    // ---- Animation loop ----------------------------------------------------
    function spawn(now) {
        // prefer flights whose destination is on the visible side
        for (let tries = 0; tries < FLIGHTS.length; tries++) {
            const f = FLIGHTS[flightIndex++ % FLIGHTS.length];
            if (project(f.to.v).z > 0.25) {
                const dist = Math.acos(Math.max(-1, Math.min(1, f.from.v[0] * f.to.v[0] + f.from.v[1] * f.to.v[1] + f.from.v[2] * f.to.v[2])));
                active.push({ ...f, start: now, duration: 1400 + dist * 900, height: 0.08 + dist * 0.12 });
                return;
            }
        }
    }

    function frame(now) {
        if (!visible) { running = false; return; }
        const dt = Math.min(48, now - (lastTime || now));
        lastTime = now;
        if (!dragging) {
            yaw += spin * dt + velYaw;
            pitch = Math.max(-0.6, Math.min(0.75, pitch + velPitch));
            velYaw *= 0.94; velPitch *= 0.94;
        }
        if (now > nextFlight && active.length < 4) {
            spawn(now);
            nextFlight = now + 1300;
        }
        draw(now);
        requestAnimationFrame(frame);
    }

    function start() {
        if (running || reduceMotion) return;
        running = true; lastTime = 0;
        requestAnimationFrame(frame);
    }

    // ---- Interaction: drag to spin ------------------------------------------
    canvas.addEventListener("pointerdown", (e) => {
        dragging = true; lastX = e.clientX; lastY = e.clientY; velYaw = velPitch = 0;
        canvas.setPointerCapture(e.pointerId);
        canvas.classList.add("is-dragging");
    });
    canvas.addEventListener("pointermove", (e) => {
        if (!dragging) return;
        const dx = e.clientX - lastX, dy = e.clientY - lastY;
        lastX = e.clientX; lastY = e.clientY;
        velYaw = dx * 0.005; velPitch = dy * 0.004;
        yaw += velYaw; pitch = Math.max(-0.6, Math.min(0.75, pitch + velPitch));
        if (reduceMotion) draw(performance.now());
    });
    const end = () => { dragging = false; canvas.classList.remove("is-dragging"); };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);

    // Pause when the globe is off-screen or the tab is hidden (saves battery).
    if ("IntersectionObserver" in window) {
        new IntersectionObserver((entries) => {
            visible = entries[0].isIntersecting && !document.hidden;
            if (visible) start();
        }).observe(canvas);
    }
    document.addEventListener("visibilitychange", () => {
        visible = !document.hidden;
        if (visible) start();
    });

    window.addEventListener("resize", resize);
    resize();
    if (reduceMotion) {
        // Still picture: show two landed payments.
        const now = performance.now();
        [FLIGHTS[0], FLIGHTS[1]].forEach((f) => active.push({ ...f, start: now - 2600, duration: 2000, height: 0.25 }));
        draw(now);
        active.forEach((f) => { f.start = now - 2000 * 1.3; });
        draw(now);
    } else {
        start();
    }
})();
