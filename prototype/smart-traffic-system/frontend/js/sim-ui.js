/**
 * sim-ui.js
 * Canvas visualizers, Algorithm X-Ray inspector, Project Architecture pipeline,
 * and Comparative Analytics UI for DualSimulation.
 */

const SimUI = (() => {
  const sim = new SimEngine.DualSimulation();

  let running = true;
  let speed = 2; // simulation speed multiplier (1x, 2x, 4x, 8x)
  let selectedJunctionId = "csmt";
  let activeTab = "algo"; // "algo" | "pipeline" | "charts"
  let lastFrameTs = null;
  let uiUpdateAccum = 0;

  const COLORS = {
    bg: "#0A0F16",
    road: "#1D2634",
    roadEdge: "#2A3648",
    dash: "#334155",
    text: "#E7ECF4",
    dim: "#8B96A5",
    go: "#34D399",
    caution: "#FBBF24",
    critical: "#F87171",
    accent: "#5EA8FF",
    emerg: "#FF3B3B",
    purple: "#A78BFA",
  };

  /* ── Helpers ── */
  function $(id) { return document.getElementById(id); }

  function setupHiDpiCanvas(canvas) {
    if (!canvas) return null;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(300, Math.floor(rect.width));
    const h = Math.max(240, Math.floor(rect.height));
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  /* ── Draw 11-Junction Connected Network Map ── */
  function renderNetworkCanvas(canvasId, world, nowMs) {
    const canvas = $(canvasId);
    const info = setupHiDpiCanvas(canvas);
    if (!info) return;
    const { ctx, w, h } = info;

    ctx.clearRect(0, 0, w, h);

    // Subtle coordinate grid background
    ctx.strokeStyle = "rgba(36, 48, 64, 0.35)";
    ctx.lineWidth = 1;
    for (let gx = 40; gx < w; gx += 48) {
      ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
    }
    for (let gy = 40; gy < h; gy += 48) {
      ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
    }

    const padX = 48;
    const padY = 34;
    const toPx = (pos) => ({
      x: padX + pos.x * (w - padX * 2),
      y: padY + pos.y * (h - padY * 2),
    });

    // 1. Draw all road connections (deduplicated undirected road beds + directional flow)
    const drawnEdges = new Set();
    for (const jMeta of SimEngine.JUNCTION_GRAPH) {
      const p1 = toPx(jMeta.layout);
      for (const [arm, link] of Object.entries(jMeta.neighbors || {})) {
        const nbrMeta = SimEngine.JUNCTION_MAP[link.target_id];
        if (!nbrMeta) continue;
        const key = [jMeta.id, nbrMeta.id].sort().join("--");
        if (drawnEdges.has(key)) continue;
        drawnEdges.add(key);

        const p2 = toPx(nbrMeta.layout);

        // Compute link load for subtle congestion glow
        const jObj = world.junctions[jMeta.id];
        const nbrObj = world.junctions[nbrMeta.id];
        const q1 = jObj.approaches[arm]?.queue.length || 0;
        const q2 = nbrObj.approaches[link.target_arm]?.queue.length || 0;
        const jTot1 = jMeta.arms.reduce((s, a) => s + jObj.approaches[a].queue.length, 0);
        const jTot2 = nbrMeta.arms.reduce((s, a) => s + nbrObj.approaches[a].queue.length, 0);
        const maxQ = Math.max(q1, q2);
        const isHot = maxQ >= 16 || Math.max(jTot1, jTot2) >= 28;
        const isWarm = !isHot && maxQ >= 9;

        // Road bed
        ctx.lineCap = "round";
        ctx.strokeStyle = isHot
          ? "rgba(248, 113, 113, 0.35)"
          : isWarm ? "rgba(251, 191, 36, 0.16)" : COLORS.road;
        ctx.lineWidth = isHot ? 14 : 13;
        ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();

        ctx.strokeStyle = isHot
          ? "rgba(248, 113, 113, 0.78)"
          : isWarm ? "rgba(251, 191, 36, 0.45)" : COLORS.roadEdge;
        ctx.lineWidth = isHot ? 1.6 : 1.2;
        ctx.setLineDash([5, 5]);
        ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    // 2. Draw moving in-transit vehicles between connected junctions
    for (const item of world.inTransit) {
      const fromMeta = SimEngine.JUNCTION_MAP[item.fromId];
      const toMeta = SimEngine.JUNCTION_MAP[item.toId];
      if (!fromMeta || !toMeta) continue;
      const p1 = toPx(fromMeta.layout);
      const p2 = toPx(toMeta.layout);
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const len = Math.max(1, Math.hypot(dx, dy));
      // Offset slightly to right-hand lane
      const nx = (-dy / len) * 3.5;
      const ny = (dx / len) * 3.5;
      const px = p1.x + dx * item.progress + nx;
      const py = p1.y + dy * item.progress + ny;

      if (item.veh.isEmergency) {
        const pulse = (Math.sin(nowMs * 0.018) + 1) * 0.5;
        ctx.beginPath();
        ctx.arc(px, py, 6 + pulse * 4, 0, Math.PI * 2);
        ctx.fillStyle = pulse > 0.5 ? "rgba(255, 59, 59, 0.45)" : "rgba(94, 168, 255, 0.45)";
        ctx.fill();

        ctx.beginPath();
        ctx.arc(px, py, 4.2, 0, Math.PI * 2);
        ctx.fillStyle = "#FF3B3B";
        ctx.fill();
        ctx.strokeStyle = "#FFFFFF";
        ctx.lineWidth = 1.2;
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(px, py, 3.0, 0, Math.PI * 2);
        ctx.fillStyle = item.veh.color;
        ctx.fill();
      }
    }

    // 3. Draw each junction node, its arms, signal lights, and waiting queue bars
    for (const jMeta of SimEngine.JUNCTION_GRAPH) {
      const j = world.junctions[jMeta.id];
      const c = toPx(jMeta.layout);
      const isSelected = jMeta.id === selectedJunctionId;
      const hasAnyEv = jMeta.arms.some(a => j.approaches[a].queue.some(v => v.isEmergency));
      const totalQ = jMeta.arms.reduce((s, a) => s + j.approaches[a].queue.length, 0);
      const activeArmLen = j.approaches[j.active_arm]?.queue.length || 0;
      const isWastingGreen = j.phase_state === "green" && activeArmLen === 0 && totalQ > 0;

      // Congestion heat glow when a junction backs up (>= 20 vehicles waiting)
      if (totalQ >= 20) {
        const intensity = Math.min(0.45, 0.14 + (totalQ - 20) * 0.01);
        ctx.beginPath();
        ctx.arc(c.x, c.y, 28, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(248, 113, 113, ${intensity.toFixed(2)})`;
        ctx.fill();
      }

      // Emergency or Gridlock halo
      if (hasAnyEv) {
        const pulse = (Math.sin(nowMs * 0.014) + 1) * 0.5;
        ctx.beginPath();
        ctx.arc(c.x, c.y, 24 + pulse * 5, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255, 59, 59, 0.8)";
        ctx.lineWidth = 2;
        ctx.stroke();
      } else if (j.spillback_stalled) {
        ctx.beginPath();
        ctx.arc(c.x, c.y, 23, 0, Math.PI * 2);
        ctx.strokeStyle = world.mode === "traditional" ? "rgba(248, 113, 113, 0.8)" : "rgba(251, 191, 36, 0.75)";
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Selection ring
      if (isSelected) {
        ctx.beginPath();
        ctx.arc(c.x, c.y, 25, 0, Math.PI * 2);
        ctx.strokeStyle = COLORS.accent;
        ctx.lineWidth = 2;
        ctx.stroke();
      }

      // Per-arm stubs + signal dots + queue pill
      const stubLen = 20;
      for (const arm of jMeta.arms) {
        const ang = ((SimEngine.ARM_ANGLES[arm] ?? 0) * Math.PI) / 180;
        const app = j.approaches[arm];
        const qLen = app.queue.length;
        const hasEv = app.queue.some(v => v.isEmergency);
        const isActive = j.active_arm === arm;
        const sigColor = isActive
          ? (j.phase_state === "green" ? COLORS.go : COLORS.caution)
          : COLORS.critical;

        const sx = c.x + Math.cos(ang) * 12;
        const sy = c.y + Math.sin(ang) * 12;
        const ex = c.x + Math.cos(ang) * (12 + stubLen);
        const ey = c.y + Math.sin(ang) * (12 + stubLen);

        // Arm road stub
        ctx.strokeStyle = app.blocked ? "#7F1D1D" : "#222D3D";
        ctx.lineWidth = 7;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(ex, ey); ctx.stroke();

        // Queue fill bar proportional to queue length
        if (qLen > 0) {
          const fillFrac = Math.min(1, qLen / 20);
          const qx = sx + (ex - sx) * fillFrac;
          const qy = sy + (ey - sy) * fillFrac;
          ctx.strokeStyle = hasEv
            ? COLORS.emerg
            : qLen >= 15 ? "#FF4D4D" : qLen >= 8 ? COLORS.caution : COLORS.accent;
          ctx.lineWidth = qLen >= 15 ? 5.0 : 4.0;
          ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(qx, qy); ctx.stroke();
        }

        // Stop-line signal dot
        ctx.beginPath();
        ctx.arc(sx, sy, isActive ? 3.5 : 2.6, 0, Math.PI * 2);
        ctx.fillStyle = sigColor;
        ctx.fill();

        // Tiny queue count near outer tip if non-zero
        if (qLen > 0 || app.blocked) {
          const tx = c.x + Math.cos(ang) * (12 + stubLen + 8);
          const ty = c.y + Math.sin(ang) * (12 + stubLen + 8);
          ctx.font = "600 9px 'IBM Plex Mono', monospace";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillStyle = app.blocked ? COLORS.caution : (hasEv ? "#FF6B6B" : (qLen >= 15 ? "#FF6B6B" : qLen >= 8 ? COLORS.caution : "#CBD5E1"));
          ctx.fillText(app.blocked ? "🚧" : (hasEv ? `🚑${qLen}` : `${qLen}`), tx, ty);
        }
      }

      // Junction core disc
      ctx.beginPath();
      ctx.arc(c.x, c.y, 12.5, 0, Math.PI * 2);
      ctx.fillStyle = isSelected ? "#1D2C42" : (isWastingGreen || j.spillback_stalled ? "#29151B" : "#131A24");
      ctx.fill();
      const hubStroke = isSelected
        ? COLORS.accent
        : (isWastingGreen || j.spillback_stalled)
          ? COLORS.critical
          : (j.phase_state === "green" ? COLORS.go : COLORS.caution);
      ctx.strokeStyle = hubStroke;
      ctx.lineWidth = 1.9;
      ctx.stroke();

      // Remaining timer inside hub
      const rem = Math.max(
        0,
        (j.phase_state === "all_red" ? SimEngine.params.all_red_clearance_sec : j.computed_duration) - j.phase_elapsed
      );
      ctx.font = "600 9px 'IBM Plex Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = j.phase_state === "all_red" ? COLORS.caution : COLORS.text;
      ctx.fillText(`${Math.ceil(rem)}s`, c.x, c.y);

      // Junction name tag below/above hub
      ctx.font = isSelected ? "700 10px 'Inter', sans-serif" : "500 9.5px 'Inter', sans-serif";
      ctx.fillStyle = isSelected ? COLORS.accent : "#CBD5E1";
      ctx.fillText(jMeta.layout.short, c.x, c.y + 39);
    }
  }

  /* ── Handle Click on Network Canvas to Select Nearest Junction ── */
  function attachCanvasClick(canvasId) {
    const canvas = $(canvasId);
    if (!canvas) return;
    canvas.addEventListener("click", (e) => {
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const padX = 48;
      const padY = 34;

      let closest = null;
      let bestDist = 42;
      for (const jMeta of SimEngine.JUNCTION_GRAPH) {
        const px = padX + jMeta.layout.x * (rect.width - padX * 2);
        const py = padY + jMeta.layout.y * (rect.height - padY * 2);
        const d = Math.hypot(mx - px, my - py);
        if (d < bestDist) {
          bestDist = d;
          closest = jMeta.id;
        }
      }
      if (closest) {
        selectedJunctionId = closest;
        const jSel = $("insp-jxn-select");
        if (jSel) jSel.value = closest;
        updateAllPanels();
      }
    });
  }

  /* ── Draw Zoomed-In Selected Junction Micro-View ── */
  function renderMicroJunction(canvasId, world, nowMs) {
    const canvas = $(canvasId);
    const info = setupHiDpiCanvas(canvas);
    if (!info) return;
    const { ctx, w, h } = info;
    ctx.clearRect(0, 0, w, h);

    const j = world.junctions[selectedJunctionId];
    if (!j) return;
    const arms = j.meta.arms;
    const cx = w / 2;
    const cy = h / 2;
    const roadW = arms.length >= 6 ? 30 : (arms.length === 5 ? 34 : 38);
    const hubR = roadW * 0.68;
    const armLen = Math.min(w, h) * 0.42;

    // 1. Draw arms
    for (const arm of arms) {
      const ang = ((SimEngine.ARM_ANGLES[arm] ?? 0) * Math.PI) / 180;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(ang);

      // Road bed
      ctx.fillStyle = "#1B2330";
      ctx.beginPath();
      ctx.roundRect(0, -roadW / 2, armLen, roadW, 4);
      ctx.fill();

      // Center divider
      ctx.strokeStyle = "#2E3B4E";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 5]);
      ctx.beginPath();
      ctx.moveTo(hubR + 10, 0);
      ctx.lineTo(armLen - 6, 0);
      ctx.stroke();
      ctx.setLineDash([]);

      // Stop bar
      const isActive = j.active_arm === arm;
      const sigColor = isActive
        ? (j.phase_state === "green" ? COLORS.go : COLORS.caution)
        : COLORS.critical;
      ctx.fillStyle = sigColor;
      ctx.fillRect(hubR + 6, -roadW / 2 + 3, 5, roadW - 6);

      // Draw individual queued vehicle beads along incoming half of road
      const app = j.approaches[arm];
      const maxDraw = Math.min(app.queue.length, 12);
      for (let i = 0; i < maxDraw; i++) {
        const veh = app.queue[i];
        const vx = hubR + 18 + i * 9;
        if (vx > armLen - 8) break;
        const vy = -roadW * 0.24;
        const vw = veh.type === "heavy_vehicle" || veh.type === "truck" ? 7.5 : 5.5;
        const vh = veh.type === "biker" ? 4.5 : 7.5;

        if (veh.isEmergency) {
          const pulse = (Math.sin(nowMs * 0.018) + 1) * 0.5;
          ctx.fillStyle = pulse > 0.5 ? "#FF3B3B" : "#60A5FA";
          ctx.fillRect(vx - 1, vy - vh / 2 - 1, vw + 2, vh + 2);
        }
        ctx.fillStyle = veh.color;
        ctx.fillRect(vx, vy - vh / 2, vw, vh);
      }

      if (app.blocked) {
        ctx.fillStyle = "rgba(251, 191, 36, 0.85)";
        ctx.fillRect(hubR + 12, -roadW / 2 + 2, 4, roadW - 4);
      }

      ctx.restore();

      // Upright arm label + count + pressure
      const lblR = armLen + 14;
      const lx = cx + Math.cos(ang) * lblR;
      const ly = cy + Math.sin(ang) * lblR;
      const m = SimEngine.getApproachMetrics(j.approaches[arm]);

      ctx.font = "700 10px 'IBM Plex Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = isActive ? sigColor : COLORS.accent;
      ctx.fillText(`${arm} (${m.count})`, lx, ly - 5);

      ctx.font = "500 9px 'IBM Plex Mono', monospace";
      ctx.fillStyle = COLORS.dim;
      if (world.mode === "adaptive") {
        const pStr = j.approaches[arm].pressure < -1000 ? "empty" : `P:${j.approaches[arm].pressure.toFixed(1)}`;
        ctx.fillText(pStr, lx, ly + 6);
      } else {
        ctx.fillText(`w:${m.weighted.toFixed(1)}`, lx, ly + 6);
      }
    }

    // 2. Center intersection hub
    ctx.beginPath();
    ctx.arc(cx, cy, hubR, 0, Math.PI * 2);
    ctx.fillStyle = "#131922";
    ctx.fill();
    ctx.strokeStyle = j.phase_state === "green" ? COLORS.go : COLORS.caution;
    ctx.lineWidth = 2;
    ctx.stroke();

    const rem = Math.max(
      0,
      (j.phase_state === "all_red" ? SimEngine.params.all_red_clearance_sec : j.computed_duration) - j.phase_elapsed
    );
    ctx.font = "700 11px 'Space Grotesk', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = COLORS.text;
    ctx.fillText(j.active_arm, cx, cy - 6);
    ctx.font = "600 10px 'IBM Plex Mono', monospace";
    ctx.fillStyle = j.phase_state === "green" ? COLORS.go : COLORS.caution;
    ctx.fillText(`${Math.ceil(rem)}s`, cx, cy + 7);
  }

  /* ── Render Comparative Time-Series Charts ── */
  function renderLineChart(canvasId, title, aKey, tKey, unit = "") {
    const canvas = $(canvasId);
    const info = setupHiDpiCanvas(canvas);
    if (!info) return;
    const { ctx, w, h } = info;
    ctx.clearRect(0, 0, w, h);

    const hist = sim.history;
    if (hist.length < 2) return;

    const pad = { l: 38, r: 12, t: 24, b: 22 };
    const cw = w - pad.l - pad.r;
    const ch = h - pad.t - pad.b;

    let maxVal = 1;
    for (const pt of hist) {
      maxVal = Math.max(maxVal, pt[aKey], pt[tKey]);
    }
    maxVal *= 1.15;

    // Grid lines
    ctx.strokeStyle = "rgba(36, 48, 64, 0.5)";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 3; i++) {
      const y = pad.t + (ch * i) / 3;
      ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
      const val = Math.round(maxVal * (1 - i / 3));
      ctx.font = "500 9px 'IBM Plex Mono', monospace";
      ctx.fillStyle = COLORS.dim;
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      ctx.fillText(`${val}${unit}`, pad.l - 5, y);
    }

    const drawSeries = (key, color) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      hist.forEach((pt, idx) => {
        const x = pad.l + (idx / Math.max(1, hist.length - 1)) * cw;
        const y = pad.t + ch - (pt[key] / maxVal) * ch;
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    };

    drawSeries(tKey, COLORS.critical);
    drawSeries(aKey, COLORS.go);

    // Chart title & latest legend
    const latest = hist[hist.length - 1];
    ctx.font = "600 11px 'Inter', sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = COLORS.text;
    ctx.fillText(title, pad.l, 5);

    ctx.font = "600 10px 'IBM Plex Mono', monospace";
    ctx.textAlign = "right";
    ctx.fillStyle = COLORS.go;
    ctx.fillText(`Adaptive: ${latest[aKey]}${unit}`, w - pad.r - 105, 6);
    ctx.fillStyle = COLORS.critical;
    ctx.fillText(`Trad: ${latest[tKey]}${unit}`, w - pad.r, 6);
  }

  /* ── Update KPI Strip ── */
  function updateKPIs() {
    const a = sim.computeSummary(sim.adaptive);
    const t = sim.computeSummary(sim.traditional);

    $("sim-clock").textContent = `t = ${sim.adaptive.simTime.toFixed(1)}s`;

    // Avg wait
    $("kpi-wait-a").textContent = `${a.avgWait.toFixed(1)}s`;
    $("kpi-wait-t").textContent = `${t.avgWait.toFixed(1)}s`;
    if (t.avgWait > 0.5) {
      const pct = Math.round(((t.avgWait - a.avgWait) / t.avgWait) * 100);
      $("kpi-wait-delta").textContent = pct >= 0 ? `↓ ${pct}% lower wait` : `↑ ${Math.abs(pct)}%`;
      $("kpi-wait-delta").className = `kpi-delta ${pct >= 0 ? "good" : "bad"}`;
    } else {
      $("kpi-wait-delta").textContent = "Equal baseline";
      $("kpi-wait-delta").className = "kpi-delta neutral";
    }

    // Throughput
    $("kpi-clear-a").textContent = a.cleared;
    $("kpi-clear-t").textContent = t.cleared;
    const clearDiff = a.cleared - t.cleared;
    $("kpi-clear-delta").textContent = clearDiff >= 0 ? `+${clearDiff} more cleared` : `${clearDiff}`;
    $("kpi-clear-delta").className = `kpi-delta ${clearDiff >= 0 ? "good" : "bad"}`;

    // Active Network Queue
    $("kpi-queue-a").textContent = `${a.queuedCount} veh`;
    $("kpi-queue-t").textContent = `${t.queuedCount} veh`;
    $("kpi-queue-delta").textContent =
      t.jammedArms > 0 ? `Trad: ${t.jammedArms} jammed arm(s)` : `Load ${a.queuedWeight} vs ${t.queuedWeight}`;
    $("kpi-queue-delta").className = `kpi-delta ${a.queuedCount <= t.queuedCount ? "good" : "neutral"}`;

    // Wasted Green Time
    $("kpi-waste-a").textContent = `${a.wastedGreen.toFixed(0)}s`;
    $("kpi-waste-t").textContent = `${t.wastedGreen.toFixed(0)}s`;
    const saved = Math.max(0, Math.round(t.wastedGreen - a.wastedGreen));
    $("kpi-waste-delta").textContent = `${saved}s empty green saved`;
    $("kpi-waste-delta").className = `kpi-delta ${saved > 0 ? "good" : "neutral"}`;

    // Emergency Transit Time
    $("kpi-ev-a").textContent = a.avgEvTime !== null ? `${a.avgEvTime}s` : "—";
    $("kpi-ev-t").textContent = t.avgEvTime !== null ? `${t.avgEvTime}s` : "—";
    if (a.avgEvTime !== null && t.avgEvTime !== null) {
      const faster = Math.round(((t.avgEvTime - a.avgEvTime) / Math.max(0.1, t.avgEvTime)) * 100);
      $("kpi-ev-delta").textContent = `${faster}% faster EV transit`;
      $("kpi-ev-delta").className = "kpi-delta good";
    } else if (a.avgEvTime !== null) {
      $("kpi-ev-delta").textContent = `Adaptive cleared (${a.evCompleted}); Trad still waiting`;
      $("kpi-ev-delta").className = "kpi-delta good";
    } else {
      $("kpi-ev-delta").textContent = "Spawn EV to compare";
      $("kpi-ev-delta").className = "kpi-delta neutral";
    }
  }

  /* ── Update Selected Junction Deep-Dive, Formula & Pipeline ── */
  function updateInspector() {
    const aj = sim.adaptive.junctions[selectedJunctionId];
    const tj = sim.traditional.junctions[selectedJunctionId];
    if (!aj || !tj) return;

    const meta = aj.meta;
    $("insp-jxn-name").textContent = `${meta.name} (${meta.ways}-way)`;
    $("insp-jxn-sub").textContent = `Adaptive: ${aj.active_arm} [${aj.phase_state.toUpperCase()}] · Rule: ${aj.active_rule}  |  Traditional: ${tj.active_arm} [${tj.phase_state.toUpperCase()}]`;

    // Update Bottleneck button label for selected junction
    const blkBtn = $("btn-toggle-bottleneck");
    if (blkBtn) {
      const firstArm = meta.arms.includes("S") ? "S" : meta.arms[0];
      const isBlocked = aj.approaches[firstArm]?.blocked;
      blkBtn.textContent = isBlocked
        ? `✅ Unblock ${meta.layout.short}-${firstArm}`
        : `🚧 Block ${meta.layout.short}-${firstArm}`;
    }

    // Highlight active rule node in Algorithm Flowchart
    const ruleMap = {
      ALL_RED_CLEARANCE: "rule-allred",
      EV_PREEMPTION: "rule-ev",
      EV_EXIT_DROP: "rule-ev",
      STARVATION_CAP: "rule-starve",
      EMPTY_SKIP: "rule-empty",
      GAP_OUT: "rule-gap",
      SPILLBACK_GUARD: "rule-pressure",
      MAX_PRESSURE: "rule-pressure",
    };
    document.querySelectorAll(".algo-step").forEach(el => el.classList.remove("active-rule"));
    const activeRuleEl = $(ruleMap[aj.active_rule] || "rule-pressure");
    if (activeRuleEl) activeRuleEl.classList.add("active-rule");

    // Live Pressure Formula Breakdown for the active/highest-pressure arm
    const activeApp = aj.approaches[aj.active_arm];
    const m = SimEngine.getApproachMetrics(activeApp);
    const p = SimEngine.params;
    const pVal = activeApp.pressure < -1000 ? 0 : activeApp.pressure;
    $("live-formula-box").innerHTML = `
      <div class="formula-title">Live Pressure Calculation — <span class="mono" style="color:var(--accent)">${meta.layout.short} · Arm ${aj.active_arm}</span></div>
      <div class="formula-eq mono">
        P(${aj.active_arm}) =
        <span class="f-term veh">${p.w_veh.toFixed(1)} × ${m.weighted.toFixed(1)}<sub>(queue)</sub></span>
        − <span class="f-term down">${p.w_down.toFixed(1)} × ${activeApp.downstream_queue.toFixed(1)}<sub>(downstream)</sub></span>
        + <span class="f-term age">${p.w_age.toFixed(2)} × ${activeApp.wait_since_green.toFixed(1)}s<sub>(wait)</sub></span>
        = <strong style="color:var(--go)">${pVal.toFixed(2)}</strong>
      </div>
      <div class="formula-note">
        Duration formula: <code>clip(min_green + Q / sat_flow, ${p.min_green_sec}s, ${p.max_green_sec}s)</code> → <strong>${aj.computed_duration}s</strong>
        · Gap-out if no arrival for <strong>${p.gap_out_threshold_sec}s</strong>
        · Hard wait cap: <strong>${p.w_max_wait_sec}s</strong>
      </div>
    `;

    // Per-arm comparison table
    const tbody = $("insp-arm-tbody");
    tbody.innerHTML = meta.arms.map(arm => {
      const aApp = aj.approaches[arm];
      const tApp = tj.approaches[arm];
      const am = SimEngine.getApproachMetrics(aApp);
      const tm = SimEngine.getApproachMetrics(tApp);
      const isAGreen = aj.active_arm === arm;
      const isTGreen = tj.active_arm === arm;

      const aBadge = isAGreen
        ? `<span class="sig-pill ${aj.phase_state === "green" ? "green" : "amber"}">${aj.phase_state === "green" ? "GREEN" : "ALL-RED"}</span>`
        : `<span class="sig-pill red">RED</span>`;
      const tBadge = isTGreen
        ? `<span class="sig-pill ${tj.phase_state === "green" ? "green" : "amber"}">${tj.phase_state === "green" ? "GREEN" : "ALL-RED"}</span>`
        : `<span class="sig-pill red">RED</span>`;

      const pStr = aApp.pressure < -1000 ? "−∞ (empty)" : aApp.pressure.toFixed(2);
      const classesStr = Object.entries(am.classCounts)
        .map(([k, v]) => `${SimEngine.VEHICLE_CLASSES[k]?.icon || k}×${v}`)
        .join(" ") || "—";

      return `
        <tr class="${isAGreen ? "row-active" : ""}">
          <td class="mono"><strong>${arm}</strong> ${aApp.blocked ? "🚧" : ""} ${am.hasEV ? "🚑" : ""}</td>
          <td class="mono">${am.count} <span class="dim">(${classesStr})</span></td>
          <td class="mono">${am.weighted.toFixed(1)}</td>
          <td class="mono" style="color:${aApp.downstream_queue > 10 ? "var(--caution)" : "var(--text-dim)"}">${aApp.downstream_queue.toFixed(1)}</td>
          <td class="mono">${aApp.wait_since_green.toFixed(1)}s</td>
          <td class="mono" style="color:${aApp.pressure > 0 ? "var(--go)" : "var(--text-dim)"}"><strong>${pStr}</strong></td>
          <td>${aBadge}</td>
          <td class="mono">${tm.count} veh · ${tBadge}</td>
        </tr>
      `;
    }).join("");

    // Update Stage Pipeline live telemetry (Tab 2)
    updateProjectPipeline(aj);
  }

  function updateProjectPipeline(aj) {
    const totalVeh = aj.meta.arms.reduce((s, a) => s + aj.approaches[a].queue.length, 0);
    const totalScore = aj.meta.arms.reduce((s, a) => s + SimEngine.getApproachMetrics(aj.approaches[a]).weighted, 0);
    const activeApp = aj.approaches[aj.active_arm];
    const exitArm = SimEngine.oppositeExitArm(aj.meta.arms, aj.active_arm);
    const nbr = exitArm ? aj.meta.neighbors?.[exitArm] : null;

    if ($("pipe-vision-val")) {
      $("pipe-vision-val").textContent = `${totalVeh} detections · weighted Q = ${totalScore.toFixed(1)}`;
    }
    if ($("pipe-graph-val")) {
      $("pipe-graph-val").textContent = nbr
        ? `${aj.active_arm} → exits ${exitArm} → feeds ${nbr.label} (${nbr.target_arm}) | dn_q=${activeApp.downstream_queue.toFixed(1)}`
        : `${aj.active_arm} → exits perimeter | dn_q=${activeApp.downstream_queue.toFixed(1)}`;
    }
    if ($("pipe-ctrl-val")) {
      $("pipe-ctrl-val").textContent = `Rule: ${aj.active_rule} → ${aj.active_arm} (${aj.phase_state}, ${aj.computed_duration}s)`;
    }
  }

  /* ── Update Side-by-Side Event Feeds ── */
  function updateEventFeeds() {
    const renderList = (elId, events) => {
      const el = $(elId);
      if (!el) return;
      el.innerHTML = events.slice(0, 14).map(ev => `
        <div class="ev-row ${ev.kind}">
          <span class="ev-ts mono">${ev.t}s</span>
          <span class="ev-jxn mono">${ev.short}</span>
          <span class="ev-msg">${ev.message}</span>
        </div>
      `).join("");
    };
    renderList("feed-adaptive", sim.adaptive.events);
    renderList("feed-traditional", sim.traditional.events);
  }

  function updateAllPanels() {
    updateKPIs();
    updateInspector();
    updateEventFeeds();
    renderMicroJunction("micro-adaptive", sim.adaptive, performance.now());
    renderMicroJunction("micro-traditional", sim.traditional, performance.now());
    if (activeTab === "charts") {
      renderLineChart("chart-queue", "Network Queue Length (Vehicles)", "aQueue", "tQueue");
      renderLineChart("chart-wait", "Average Vehicle Wait Time", "aWait", "tWait", "s");
      renderLineChart("chart-clear", "Cumulative Throughput (Cleared)", "aCleared", "tCleared");
    }
  }

  /* ── Main Animation Loop ── */
  function loop(ts) {
    if (lastFrameTs === null) lastFrameTs = ts;
    const realDt = Math.min(0.1, (ts - lastFrameTs) / 1000);
    lastFrameTs = ts;

    if (running) {
      const simDt = realDt * speed;
      // Sub-step in <= 0.25s chunks for accurate controller transitions
      let rem = simDt;
      while (rem > 0) {
        const chunk = Math.min(0.2, rem);
        sim.step(chunk);
        rem -= chunk;
      }
    }

    renderNetworkCanvas("net-adaptive", sim.adaptive, ts);
    renderNetworkCanvas("net-traditional", sim.traditional, ts);
    renderMicroJunction("micro-adaptive", sim.adaptive, ts);
    renderMicroJunction("micro-traditional", sim.traditional, ts);

    uiUpdateAccum += realDt;
    if (uiUpdateAccum >= 0.22) {
      uiUpdateAccum = 0;
      updateKPIs();
      updateInspector();
      updateEventFeeds();
      if (activeTab === "charts") {
        renderLineChart("chart-queue", "Network Queue Length (Vehicles)", "aQueue", "tQueue");
        renderLineChart("chart-wait", "Average Vehicle Wait Time", "aWait", "tWait", "s");
        renderLineChart("chart-clear", "Cumulative Throughput (Cleared)", "aCleared", "tCleared");
      }
    }

    requestAnimationFrame(loop);
  }

  /* ── Wire Controls ── */
  function bindControls() {
    // Scenario buttons
    const scenBar = $("scenario-bar");
    Object.values(SimEngine.SCENARIOS).forEach(sc => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `scen-pill ${sc.id === sim.scenario ? "active" : ""}`;
      btn.dataset.scenario = sc.id;
      btn.textContent = sc.name;
      btn.title = sc.subtitle;
      btn.addEventListener("click", () => {
        document.querySelectorAll(".scen-pill").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        sim.reset(sc.id);
        $("scenario-desc").textContent = sc.description;
        if (sc.id === "spillback_gridlock") selectedJunctionId = "csmt";
        if (sc.id === "emergency_corridor") selectedJunctionId = "flora-fountain";
        if (sc.id === "starvation_guard") selectedJunctionId = "churchgate";
        updateAllPanels();
      });
      scenBar.appendChild(btn);
    });
    $("scenario-desc").textContent = SimEngine.SCENARIOS[sim.scenario].description;

    // Junction quick-select dropdown
    const jSel = $("insp-jxn-select");
    SimEngine.JUNCTION_GRAPH.forEach(j => {
      const opt = document.createElement("option");
      opt.value = j.id;
      opt.textContent = `${j.name} (${j.ways}-way)`;
      jSel.appendChild(opt);
    });
    jSel.value = selectedJunctionId;
    jSel.addEventListener("change", () => {
      selectedJunctionId = jSel.value;
      updateAllPanels();
    });

    // Play / Pause / Reset / Speed
    $("btn-play-pause").addEventListener("click", () => {
      running = !running;
      $("btn-play-pause").textContent = running ? "⏸ Pause" : "▶ Resume";
      $("btn-play-pause").classList.toggle("btn-primary", !running);
    });

    $("btn-reset").addEventListener("click", () => {
      sim.reset(sim.scenario);
      updateAllPanels();
    });

    document.querySelectorAll(".speed-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".speed-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        speed = parseFloat(btn.dataset.speed);
      });
    });

    // Interactive Traffic Event Injectors
    $("btn-spawn-surge").addEventListener("click", () => {
      sim.spawnSurge(selectedJunctionId);
      updateAllPanels();
    });
    $("btn-spawn-ev").addEventListener("click", () => {
      sim.spawnEmergencyCorridor();
      updateAllPanels();
    });
    $("btn-toggle-bottleneck").addEventListener("click", () => {
      const meta = SimEngine.JUNCTION_MAP[selectedJunctionId];
      const arm = meta.arms.includes("S") ? "S" : meta.arms[0];
      sim.toggleBottleneck(selectedJunctionId, arm);
      updateAllPanels();
    });

    // Tabs
    document.querySelectorAll(".tab-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
        document.querySelectorAll(".tab-pane").forEach(p => p.classList.remove("active"));
        btn.classList.add("active");
        activeTab = btn.dataset.tab;
        $(`tab-${activeTab}`).classList.add("active");
        if (activeTab === "charts") {
          renderLineChart("chart-queue", "Network Queue Length (Vehicles)", "aQueue", "tQueue");
          renderLineChart("chart-wait", "Average Vehicle Wait Time", "aWait", "tWait", "s");
          renderLineChart("chart-clear", "Cumulative Throughput (Cleared)", "aCleared", "tCleared");
        }
      });
    });

    // Parameter Sliders
    const sliderBindings = [
      ["param-w-veh", "val-w-veh", "w_veh", v => v.toFixed(1)],
      ["param-w-down", "val-w-down", "w_down", v => v.toFixed(1)],
      ["param-w-age", "val-w-age", "w_age", v => v.toFixed(2)],
      ["param-max-wait", "val-max-wait", "w_max_wait_sec", v => `${v.toFixed(0)}s`],
      ["param-min-green", "val-min-green", "min_green_sec", v => `${v.toFixed(0)}s`],
      ["param-max-green", "val-max-green", "max_green_sec", v => `${v.toFixed(0)}s`],
      ["param-gap-out", "val-gap-out", "gap_out_threshold_sec", v => `${v.toFixed(1)}s`],
      ["param-trad-green", "val-trad-green", "traditional_fixed_green", v => `${v.toFixed(0)}s`],
    ];
    for (const [sId, vId, key, fmt] of sliderBindings) {
      const s = $(sId);
      const v = $(vId);
      if (!s || !v) continue;
      s.value = SimEngine.params[key];
      v.textContent = fmt(SimEngine.params[key]);
      s.addEventListener("input", () => {
        SimEngine.params[key] = parseFloat(s.value);
        v.textContent = fmt(SimEngine.params[key]);
        updateInspector();
      });
    }

    $("btn-reset-params").addEventListener("click", () => {
      Object.assign(SimEngine.params, SimEngine.defaultParams());
      for (const [sId, vId, key, fmt] of sliderBindings) {
        if ($(sId)) $(sId).value = SimEngine.params[key];
        if ($(vId)) $(vId).textContent = fmt(SimEngine.params[key]);
      }
      updateInspector();
    });

    attachCanvasClick("net-adaptive");
    attachCanvasClick("net-traditional");
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindControls();
    updateAllPanels();
    requestAnimationFrame(loop);
  });

  return { sim };
})();
