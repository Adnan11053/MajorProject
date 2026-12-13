/**
 * app.js — Orchestration for Connected South Mumbai Smart Traffic System
 *
 * Manages:
 *  - Dynamic N-way junction switching (4-way, 5-way, 6-way) with persistent per-junction state
 *  - Directional neighbor navigation (around junction diagram + TomTom map pins)
 *  - Live video / generated traffic video streams & Algorithm.py backend polling
 *  - Fallback local SignalEngine when live controller is paused
 */

const ARM_NAMES = {
  N:  "North approach",
  NE: "North-East approach",
  E:  "East approach",
  SE: "South-East approach",
  S:  "South approach",
  SW: "South-West approach",
  W:  "West approach",
  NW: "North-West approach",
};

/* ── persistent multi-junction state ────────────────────────────────────── */
let _activeJunction = MUMBAI_JUNCTIONS[0]; // Churchgate (4-way)
const NetworkCache = {};                   // { [jid]: { [arm]: resultObj } }

function ensureJunctionCache(jxn) {
  if (!NetworkCache[jxn.id]) NetworkCache[jxn.id] = {};
  jxn.arms.forEach(arm => {
    if (!NetworkCache[jxn.id][arm]) {
      NetworkCache[jxn.id][arm] = {
        vehicle_count:  0,
        weighted_score: 0,
        downstream_queue: 0,
        class_counts:   {},
        has_emergency:  false,
        processed:      false,
        source_type:    "none",
        annotated_image: null,
        filename:       null,
      };
    }
  });
  return NetworkCache[jxn.id];
}

function getActiveDirections() {
  return _activeJunction.arms.map(code => ({
    code,
    name: ARM_NAMES[code] || `${code} approach`,
  }));
}

let _signalResult   = null;
let _cycleStartTime = null;
let _phaseTickerId  = null;
let _backendPollId  = null;
let _simRunning     = false;

/* ── DOM ready ──────────────────────────────────────────────────────────── */
document.addEventListener("DOMContentLoaded", () => {
  buildMumbaiSelector();
  setupEventListeners();
  TomTomModule.onSelectJunction(jid => switchJunction(jid));
  JunctionRenderer.onNavigate(jid => switchJunction(jid));
  checkBackendStatus();
  switchJunction(_activeJunction.id, { initMap: true });
  startPhaseTicker();
  startBackendSync();
});

/* ════════════════════════════════════════════════════════════════════════
   JUNCTION SWITCHING (PRESERVES ALL PREVIOUS JUNCTION IMAGES & STATE)
   ════════════════════════════════════════════════════════════════════════ */
async function switchJunction(jid, opts = {}) {
  const jxn = MUMBAI_JUNCTIONS.find(j => j.id === jid);
  if (!jxn) return;

  _activeJunction = jxn;
  ensureJunctionCache(jxn);
  Detector.setActiveJunction(jxn.id);

  // Sync header inputs & selector
  const sel = document.getElementById("junction-select");
  if (sel) sel.value = jxn.id;
  const latIn = document.getElementById("lat-input");
  const lonIn = document.getElementById("lon-input");
  if (latIn) latIn.value = jxn.lat.toFixed(4);
  if (lonIn) lonIn.value = jxn.lon.toFixed(4);
  const noteEl = document.getElementById("junction-note");
  if (noteEl) noteEl.textContent = `${jxn.ways}-way · ${jxn.note || ""}`;

  // Rebuild dynamic N-way UI
  buildUploadCards();
  buildCalibrationPanel();
  initJunctionSVG();

  // Pan or init TomTom map
  if (opts.initMap) {
    TomTomModule.initMap(jxn.lat, jxn.lon, jxn.id);
    TomTomModule.fetchFlow(jxn.lat, jxn.lon, jxn.id);
  } else {
    TomTomModule.panTo(jxn.lat, jxn.lon, jxn.id);
  }

  // Restore any cached local results immediately
  restoreCardsFromCache(jxn);
  recomputeSignalPlan();

  // Also pull authoritative state from backend (captures replicated feeds / overflow)
  await syncActiveJunctionFromBackend();
}

function restoreCardsFromCache(jxn) {
  const cache = ensureJunctionCache(jxn);
  jxn.arms.forEach(arm => {
    const st = cache[arm];
    if (!st) return;
    if (st.source_type === "generated" || st.source_type === "video") {
      if (_simRunning) {
        Detector.showLiveStream(jxn.id, arm);
      } else {
        Detector.showSnapshotFrame(jxn.id, arm);
      }
      updateCardChips(arm, st);
      setCardStatus(arm, `${st.source_type === "generated" ? "Running video" : "Video"} — ${st.vehicle_count} vehicles, w:${st.weighted_score.toFixed(1)}`);
    } else if (st.annotated_image) {
      Detector.displayAnnotatedImage(arm, st.annotated_image);
      updateCardChips(arm, st);
      setCardStatus(arm, `Done — ${st.vehicle_count} vehicles, w:${st.weighted_score.toFixed(1)}`);
    } else if (st.processed) {
      Detector.showSnapshotFrame(jxn.id, arm);
      updateCardChips(arm, st);
    }
  });
}

function setCardStatus(code, msg) {
  const el = document.getElementById(`status-${code}`);
  if (el) el.textContent = msg;
}

/* ════════════════════════════════════════════════════════════════════════
   JUNCTION SELECTOR
   ════════════════════════════════════════════════════════════════════════ */
function buildMumbaiSelector() {
  const sel = document.getElementById("junction-select");
  if (!sel) return;
  sel.innerHTML = "";

  const grouped = {};
  MUMBAI_JUNCTIONS.forEach(j => {
    if (!grouped[j.area]) grouped[j.area] = [];
    grouped[j.area].push(j);
  });

  JUNCTION_AREAS.forEach(area => {
    const og = document.createElement("optgroup");
    og.label = area;
    grouped[area].forEach(j => {
      const opt = document.createElement("option");
      opt.value = j.id;
      opt.textContent = `${j.name} (${j.ways}-way)`;
      og.appendChild(opt);
    });
    sel.appendChild(og);
  });

  sel.addEventListener("change", () => {
    if (sel.value) switchJunction(sel.value);
  });
}

/* ════════════════════════════════════════════════════════════════════════
   DYNAMIC N-WAY UPLOAD CARDS
   ════════════════════════════════════════════════════════════════════════ */
function buildUploadCards() {
  const stack = document.getElementById("upload-stack");
  if (!stack) return;
  stack.innerHTML = "";

  getActiveDirections().forEach(dir => {
    const card = document.createElement("div");
    card.className = "upload-card";
    card.id = `card-${dir.code}`;
    card.innerHTML = `
      <div class="uc-head">
        <div class="uc-badge" id="badge-${dir.code}">${dir.code}</div>
        <div class="uc-title">${dir.name}</div>
        <div class="uc-sub mono" id="uc-sub-${dir.code}">image · video</div>
      </div>

      <label class="drop-zone" for="file-${dir.code}" id="dropzone-${dir.code}">
        <div class="dz-icon">⬆</div>
        <div>Click or drag — image / video feed</div>
        <input type="file" id="file-${dir.code}" accept="*/*">
      </label>

      <div class="uc-canvas-wrap" id="canvas-wrap-${dir.code}">
        <canvas id="canvas-${dir.code}"></canvas>
        <img id="stream-img-${dir.code}" class="uc-stream-img" alt="${dir.code} live feed" style="display:none;" />
      </div>
      <div class="uc-status mono" id="status-${dir.code}"></div>
      <div class="uc-stats" id="stats-${dir.code}"></div>
    `;
    stack.appendChild(card);

    const input = card.querySelector(`#file-${dir.code}`);
    input.addEventListener("change", e => {
      if (e.target.files?.[0]) Detector.processFile(dir.code, e.target.files[0]);
    });

    const dz = card.querySelector(`#dropzone-${dir.code}`);
    dz.addEventListener("dragover", e => { e.preventDefault(); dz.classList.add("dragging"); });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragging"));
    dz.addEventListener("drop", e => {
      e.preventDefault();
      dz.classList.remove("dragging");
      if (e.dataTransfer.files?.[0]) Detector.processFile(dir.code, e.dataTransfer.files[0]);
    });
  });
}

/* ════════════════════════════════════════════════════════════════════════
   CALIBRATION PANEL
   ════════════════════════════════════════════════════════════════════════ */
function buildCalibrationPanel() {
  const container = document.getElementById("calibration-controls");
  if (!container) return;
  container.innerHTML = "";

  getActiveDirections().forEach(dir => {
    const cal  = Calibration.get(dir.code);
    const row  = document.createElement("div");
    row.className = "cal-row";
    row.innerHTML = `
      <div class="cal-label">
        <span class="arm-badge">${dir.code}</span>
        <span class="cal-name">${dir.name.split(" ")[0]}</span>
      </div>
      <input type="range" id="cal-slider-${dir.code}" class="cal-slider"
             min="0.5" max="2.0" step="0.05" value="${cal}">
      <span class="cal-value mono" id="cal-val-${dir.code}">${cal.toFixed(2)}×</span>
      <select class="cal-preset" id="cal-preset-${dir.code}">
        ${Object.entries(Calibration.PRESETS).map(([k, v]) =>
          `<option value="${k}">${v.label}</option>`).join("")}
      </select>
    `;
    container.appendChild(row);

    const slider   = row.querySelector(`#cal-slider-${dir.code}`);
    const valEl    = row.querySelector(`#cal-val-${dir.code}`);
    const presetEl = row.querySelector(`#cal-preset-${dir.code}`);

    slider.addEventListener("input", () => {
      const v = parseFloat(slider.value);
      valEl.textContent = v.toFixed(2) + "×";
      Calibration.set(dir.code, v, presetEl.value);
      if (!_simRunning) recomputeSignalPlan();
    });

    presetEl.addEventListener("change", () => {
      const preset = Calibration.PRESETS[presetEl.value];
      if (preset) {
        slider.value = preset.value;
        valEl.textContent = preset.value.toFixed(2) + "×";
        Calibration.set(dir.code, preset.value, presetEl.value);
        if (!_simRunning) recomputeSignalPlan();
      }
    });
  });
}

/* ════════════════════════════════════════════════════════════════════════
   JUNCTION SVG
   ════════════════════════════════════════════════════════════════════════ */
function initJunctionSVG() {
  const container = document.getElementById("junction-svg-container");
  if (container) {
    JunctionRenderer.render(container, _activeJunction.arms, _activeJunction.neighbors || {});
  }
}

/* ════════════════════════════════════════════════════════════════════════
   LOCAL SIGNAL PLAN (WHEN LIVE BACKEND LOOP IS PAUSED)
   ════════════════════════════════════════════════════════════════════════ */
function recomputeSignalPlan() {
  const cache = ensureJunctionCache(_activeJunction);
  const dirs = getActiveDirections();
  const approaches = dirs.map(d => ({
    ...d,
    ...cache[d.code],
    zone_calibration: Calibration.get(d.code),
  }));

  _signalResult   = SignalEngine.compute(approaches);
  _cycleStartTime = Date.now();

  renderSignalBars(_signalResult);
  updateAggregates();
  dirs.forEach(d => {
    const s = cache[d.code];
    JunctionRenderer.updateArm(d.code, s);
  });

  updateEmergencyBanner(_signalResult.emergency_preempt, _signalResult.emergency_arms || []);
  tickPhase();
}

function updateEmergencyBanner(show, arms) {
  const emergBanner = document.getElementById("emergency-banner");
  if (!emergBanner) return;
  emergBanner.style.display = show ? "flex" : "none";
  if (show && arms.length > 0) {
    const textBox = emergBanner.querySelector("div:last-child");
    if (textBox) {
      textBox.innerHTML = arms.length > 1
        ? `<strong>Emergency Vehicle Pre-emption (${arms.length} approaches)</strong><br>Approaches <span class="emerg-arm" style="font-family:var(--font-mono);color:#FF3B3B;">${arms.join(", ")}</span> have priority sequentially — cleared by highest pressure`
        : `<strong>Emergency Vehicle Pre-emption</strong><br>Approach <span class="emerg-arm" style="font-family:var(--font-mono);color:#FF3B3B;">${arms[0]}</span> has priority — immediate green allocated`;
    }
  }
}

function renderSignalBars(result) {
  const planEl = document.getElementById("signal-plan");
  if (!planEl) return;
  planEl.innerHTML = "";

  const order = result.phase_order || _activeJunction.arms;

  order.forEach((code, idx) => {
    const phase = result.phases.find(p => p.code === code);
    if (!phase) return;

    const color = idx === 0 ? "#34D399" : "#F87171";
    const pct = result.total_cycle > 0
      ? Math.min(100, (phase.green / result.total_cycle) * 100)
      : 0;

    const row = document.createElement("div");
    row.className = "sig-row";
    row.id = `sig-row-${code}`;
    row.innerHTML = `
      <div class="sig-phase-num mono">${idx + 1}</div>
      <div class="sig-label">${code}</div>
      <div class="sig-track">
        <div class="sig-fill" id="sig-fill-${code}"
             style="width:${pct}%; background:${color};"></div>
      </div>
      <div class="sig-secs mono" id="sig-secs-${code}">${phase.green}s</div>
      <div class="sig-score mono dim" id="sig-score-${code}">w:${phase.demand.toFixed(1)}</div>
    `;
    planEl.appendChild(row);
  });
}

/* ════════════════════════════════════════════════════════════════════════
   LIVE PHASE TICKER (LOCAL MODE) & BACKEND SYNC (ALGORITHM.PY LIVE MODE)
   ════════════════════════════════════════════════════════════════════════ */
function startPhaseTicker() {
  if (_phaseTickerId) clearInterval(_phaseTickerId);
  _phaseTickerId = setInterval(() => {
    if (!_simRunning) tickPhase();
  }, 200);
}

function tickPhase() {
  if (_simRunning || !_signalResult || !_cycleStartTime) return;
  const elapsed = Date.now() - _cycleStartTime;
  const current = SignalEngine.getCurrentPhase(_signalResult, elapsed);
  if (!current) return;

  getActiveDirections().forEach(d => {
    const state = current.code === d.code ? current.state : "red";
    JunctionRenderer.setSignalState(d.code, state);

    const row = document.getElementById(`sig-row-${d.code}`);
    if (row) row.classList.toggle("active-phase", d.code === current.code);

    const phase = _signalResult.phases.find(p => p.code === d.code);
    const basePct = phase && _signalResult.total_cycle > 0
      ? Math.min(100, (phase.green / _signalResult.total_cycle) * 100)
      : 0;

    const fill = document.getElementById(`sig-fill-${d.code}`);
    if (fill) {
      fill.style.background =
        state === "green" ? "#34D399" :
        state === "amber" ? "#FBBF24" : "#F87171";

      if (d.code === current.code) {
        const frac = current.state === "green" && phase && phase.green > 0
          ? Math.max(0, current.remainingExact / phase.green)
          : 0;
        fill.style.width = `${(basePct * frac).toFixed(2)}%`;
      } else {
        fill.style.width = `${basePct.toFixed(2)}%`;
      }
    }

    const secsEl = document.getElementById(`sig-secs-${d.code}`);
    if (secsEl && phase) {
      secsEl.textContent = d.code === current.code
        ? `${current.remaining}s`
        : `${phase.green}s`;
    }
  });

  const activeTimer = document.getElementById("active-phase-timer");
  if (activeTimer) {
    activeTimer.textContent =
      `${current.state === "green" ? "🟢" : "🔴"} ${current.code} — ${current.remaining}s`;
  }
}

function startBackendSync() {
  if (_backendPollId) clearInterval(_backendPollId);
  _backendPollId = setInterval(() => {
    if (_simRunning) syncActiveJunctionFromBackend();
  }, 500);
}

async function syncActiveJunctionFromBackend() {
  try {
    const res = await fetch(`${Detector.BACKEND_URL}/api/junction/${_activeJunction.id}`);
    if (!res.ok) return;
    const snap = await res.json();
    _simRunning = Boolean(snap.sim_running);
    updateSimButton();

    const cache = ensureJunctionCache(_activeJunction);
    let anyBackendMedia = false;

    _activeJunction.arms.forEach(arm => {
      const aData = snap.approaches?.[arm];
      if (!aData) return;

      const cur = cache[arm];
      cur.vehicle_count = aData.vehicle_count;
      cur.weighted_score = aData.weighted_score;
      cur.downstream_queue = aData.downstream_queue;
      cur.has_emergency = aData.has_emergency;
      cur.class_counts = aData.class_counts || {};
      if (aData.has_media) {
        anyBackendMedia = true;
        cur.processed = true;
        cur.media_type = aData.media_type;
        cur.source_type = aData.media_type;
        if (_simRunning && (aData.media_type === "generated" || aData.media_type === "video")) {
          Detector.showLiveStream(_activeJunction.id, arm);
        } else if (!cur.annotated_image) {
          Detector.showSnapshotFrame(_activeJunction.id, arm);
        }
        updateCardChips(arm, cur);
        setCardStatus(
          arm,
          `${aData.media_type === "generated" ? "Live video" : aData.media_type} · ${aData.vehicle_count} veh · P:${aData.pressure}`
        );
      }
      JunctionRenderer.updateArm(arm, cur);
    });

    // Render live Algorithm.py decisions & signal bars when simulation is active
    if (_simRunning || anyBackendMedia) {
      updateAggregatesFromSnapshot(snap);
      renderBackendSignalPlan(snap);
      renderAlgoEvents(snap.events || []);
      updateEmergencyBanner(snap.emergency_preempt, snap.emergency_arms || []);
    }
  } catch (e) {
    // ignore transient poll errors
  }
}

function updateAggregatesFromSnapshot(snap) {
  let busiest = "—", maxScore = 0;
  Object.entries(snap.approaches || {}).forEach(([arm, a]) => {
    if (a.weighted_score > maxScore) {
      maxScore = a.weighted_score;
      busiest = `${ARM_NAMES[arm] || arm} (${arm})`;
    }
  });
  setText("agg-total", snap.total_vehicles ?? 0);
  setText("agg-score", (snap.total_score ?? 0).toFixed(1));
  setText("agg-busiest", busiest);

  const statusDot = document.getElementById("status-dot");
  if (statusDot) {
    statusDot.className = "status-dot " + (
      snap.has_emergency ? "critical" :
      snap.total_vehicles > 40 ? "high" :
      snap.total_vehicles > 15 ? "med" : "go"
    );
  }
}

function renderBackendSignalPlan(snap) {
  const planEl = document.getElementById("signal-plan");
  if (!planEl) return;

  const order = snap.phase_order || snap.arms;
  const maxDur = Math.max(1, snap.computed_duration || 45);
  planEl.innerHTML = "";

  order.forEach((code, idx) => {
    const a = snap.approaches?.[code];
    if (!a) return;
    const isActive = code === snap.active_arm;
    const state = isActive ? snap.phase_state : "red";
    JunctionRenderer.setSignalState(code, state);

    const color =
      state === "green" ? "#34D399" :
      state === "all_red" ? "#FBBF24" : "#F87171";

    let pct = 0;
    let secTxt = "0s";
    if (isActive) {
      const rem = Math.max(0, snap.remaining_sec || 0);
      pct = state === "green" ? Math.min(100, (rem / maxDur) * 100) : 0;
      secTxt = `${Math.ceil(rem)}s`;
    } else {
      pct = a.weighted_score > 0 ? Math.min(100, Math.max(12, (a.weighted_score / 60) * 100)) : 6;
      secTxt = a.wait_since_green > 0 ? `wait ${Math.round(a.wait_since_green)}s` : (a.cooldown ? "cooldown" : "idle");
    }

    const row = document.createElement("div");
    row.className = "sig-row" + (isActive ? " active-phase" : "");
    row.id = `sig-row-${code}`;
    row.innerHTML = `
      <div class="sig-phase-num mono">${idx + 1}</div>
      <div class="sig-label">${code}</div>
      <div class="sig-track">
        <div class="sig-fill" id="sig-fill-${code}" style="width:${pct.toFixed(1)}%; background:${color};"></div>
      </div>
      <div class="sig-secs mono" id="sig-secs-${code}" style="width:62px">${secTxt}</div>
      <div class="sig-score mono dim" id="sig-score-${code}" style="width:82px">w:${a.weighted_score.toFixed(1)}</div>
    `;
    planEl.appendChild(row);
  });

  const activeTimer = document.getElementById("active-phase-timer");
  if (activeTimer) {
    const icon = snap.phase_state === "green" ? "🟢" : "🟡";
    activeTimer.textContent = `${icon} ${snap.active_arm} — ${Math.ceil(snap.remaining_sec || 0)}s (Max-Pressure)`;
  }
}

function renderAlgoEvents(events) {
  const list = document.getElementById("algo-feed-list");
  if (!list) return;
  if (!events.length) {
    list.innerHTML = `<div class="dim">No controller transitions yet.</div>`;
    return;
  }
  list.innerHTML = events.map(ev => `
    <div class="algo-ev-row ${ev.kind || "info"}">
      <span class="algo-ev-ts">${ev.ts}</span>
      <span>${ev.message}</span>
    </div>
  `).join("");
}

/* ════════════════════════════════════════════════════════════════════════
   AGGREGATES (LOCAL MODE)
   ════════════════════════════════════════════════════════════════════════ */
function updateAggregates() {
  const cache = ensureJunctionCache(_activeJunction);
  let total = 0, totalScore = 0, busiest = null, busiestScore = -1, hasEmergency = false;
  getActiveDirections().forEach(d => {
    const s = cache[d.code];
    total      += s.vehicle_count;
    totalScore += s.weighted_score;
    if (s.weighted_score > busiestScore) { busiestScore = s.weighted_score; busiest = d; }
    if (s.has_emergency) hasEmergency = true;
  });

  setText("agg-total",   total);
  setText("agg-score",   totalScore.toFixed(1));
  setText("agg-busiest", busiest && busiestScore > 0 ? `${busiest.name} (${busiest.code})` : "—");

  const statusDot = document.getElementById("status-dot");
  if (statusDot) {
    statusDot.className = "status-dot " + (hasEmergency ? "critical" : total > 40 ? "high" : total > 15 ? "med" : "go");
  }
}

function setText(id, val) {
  const el = document.getElementById(id);
  if (el) el.textContent = val;
}

/* ════════════════════════════════════════════════════════════════════════
   DETECTOR CALLBACKS
   ════════════════════════════════════════════════════════════════════════ */
Detector.onResult((code, result) => {
  const jid = result.jid || _activeJunction.id;
  const jxn = MUMBAI_JUNCTIONS.find(j => j.id === jid) || _activeJunction;
  const cache = ensureJunctionCache(jxn);

  cache[code] = {
    ...cache[code],
    vehicle_count:   result.vehicle_count,
    weighted_score:  result.weighted_score,
    class_counts:    result.class_counts,
    has_emergency:   result.has_emergency,
    processed:       true,
    source_type:     result.source_type,
    annotated_image: result.annotated_image || cache[code].annotated_image,
    filename:        result.filename,
  };

  if (jid === _activeJunction.id) {
    updateCardChips(code, result);
    if (!_simRunning) recomputeSignalPlan();
  }

  Log.addRow({
    code:          `${jxn.name.split(" ")[0]}:${code}`,
    filename:      result.filename,
    source_type:   result.source_type,
    vehicle_count: result.vehicle_count,
    weighted_score:result.weighted_score,
    class_counts:  result.class_counts,
    has_emergency: result.has_emergency,
  });
});

Detector.onProgress((code, msg) => setCardStatus(code, msg));

function updateCardChips(code, result) {
  const statsEl = document.getElementById(`stats-${code}`);
  if (!statsEl) return;
  statsEl.innerHTML = "";

  const level = SignalEngine.congestionLevel(result.weighted_score, result.vehicle_count);
  const chips = [
    { text: `${result.vehicle_count} vehicles`, cls: "strong" },
    { text: `score ${result.weighted_score.toFixed(1)}`, cls: "mono" },
    { text: level === "low" ? "Low load" : level === "med" ? "Medium load" : "High load",
      cls: `strong ${level === "high" ? "chip-high" : level === "med" ? "chip-med" : "chip-low"}` },
  ];
  if (result.has_emergency) chips.push({ text: "🚨 EMERGENCY", cls: "chip-emergency" });

  Object.entries(result.class_counts || {}).forEach(([cls, n]) => {
    chips.push({ text: `${cls} ×${n}`, cls: "dim" });
  });

  chips.forEach(({ text, cls }) => {
    const c = document.createElement("span");
    c.className = `chip ${cls}`;
    c.textContent = text;
    statsEl.appendChild(c);
  });
}

/* ════════════════════════════════════════════════════════════════════════
   CORRIDOR VIDEO & SIMULATION CONTROLS
   ════════════════════════════════════════════════════════════════════════ */
function updateSimButton() {
  const btn = document.getElementById("btn-toggle-sim");
  if (!btn) return;
  btn.textContent = _simRunning ? "⏹ Stop Live Controller" : "▶ Start Live Controller";
  btn.classList.toggle("btn-primary", _simRunning);
  btn.classList.toggle("btn-ghost", !_simRunning);
}

async function generateVideosFromImages() {
  const btn = document.getElementById("btn-gen-video");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Generating videos…"; }
  try {
    const res = await fetch(`${Detector.BACKEND_URL}/api/junction/${_activeJunction.id}/generate_video`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ replicate: true, auto_start: true }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || "Upload at least one approach image first.");
      return;
    }
    _simRunning = Boolean(data.sim_running);
    updateSimButton();
    await syncActiveJunctionFromBackend();
  } catch (e) {
    alert(`Failed to generate videos: ${e.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "🎬 Generate Live Traffic Videos"; }
  }
}

async function toggleSimulation() {
  const endpoint = _simRunning ? "/api/network/sim/stop" : "/api/network/sim/start";
  try {
    const res = await fetch(`${Detector.BACKEND_URL}${endpoint}`, { method: "POST" });
    const data = await res.json();
    _simRunning = Boolean(data.sim_running);
    updateSimButton();
    if (_simRunning) await syncActiveJunctionFromBackend();
  } catch (e) {
    alert(`Could not toggle live controller: ${e.message}`);
  }
}

async function replicateToNeighbors() {
  const btn = document.getElementById("btn-replicate");
  if (btn) { btn.disabled = true; btn.textContent = "⏳ Replicating…"; }
  try {
    const res = await fetch(`${Detector.BACKEND_URL}/api/junction/${_activeJunction.id}/replicate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "neighbors" }),
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || "Upload feeds on this junction first.");
      return;
    }
    await syncActiveJunctionFromBackend();
  } catch (e) {
    alert(`Replication failed: ${e.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = "⇄ Replicate to Next Junctions"; }
  }
}

/* ════════════════════════════════════════════════════════════════════════
   EVENT LISTENERS
   ════════════════════════════════════════════════════════════════════════ */
function locateJunction() {
  const lat = parseFloat(document.getElementById("lat-input")?.value || _activeJunction.lat);
  const lon = parseFloat(document.getElementById("lon-input")?.value || _activeJunction.lon);
  if (isNaN(lat) || isNaN(lon)) return;
  TomTomModule.panTo(lat, lon, _activeJunction.id);
}

function setupEventListeners() {
  document.getElementById("locate-btn")?.addEventListener("click", locateJunction);
  document.getElementById("btn-gen-video")?.addEventListener("click", generateVideosFromImages);
  document.getElementById("btn-toggle-sim")?.addEventListener("click", toggleSimulation);
  document.getElementById("btn-replicate")?.addEventListener("click", replicateToNeighbors);

  document.getElementById("cal-reset-btn")?.addEventListener("click", () => {
    Calibration.resetAll();
    getActiveDirections().forEach(dir => {
      const slider = document.getElementById(`cal-slider-${dir.code}`);
      const valEl  = document.getElementById(`cal-val-${dir.code}`);
      const preset = document.getElementById(`cal-preset-${dir.code}`);
      if (slider) slider.value = 1.0;
      if (valEl)  valEl.textContent = "1.00×";
      if (preset) preset.value = "default";
    });
    if (!_simRunning) recomputeSignalPlan();
  });

  const cycleSlider = document.getElementById("cycle-length-slider");
  const cycleVal    = document.getElementById("cycle-length-val");
  if (cycleSlider) {
    cycleSlider.addEventListener("input", () => {
      const v = parseInt(cycleSlider.value);
      cycleVal.textContent = `${v}s`;
      SignalEngine.configure({ CYCLE_LENGTH: v });
      fetch(`${Detector.BACKEND_URL}/api/junction/${_activeJunction.id}/params`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ max_green_sec: Math.round(v * 0.4) }),
      }).catch(() => {});
      if (!_simRunning) recomputeSignalPlan();
    });
  }

  const minSlider = document.getElementById("min-green-slider");
  const minVal    = document.getElementById("min-green-val");
  if (minSlider) {
    minSlider.addEventListener("input", () => {
      const v = parseInt(minSlider.value);
      minVal.textContent = `${v}s`;
      SignalEngine.configure({ MIN_GREEN: v });
      fetch(`${Detector.BACKEND_URL}/api/junction/${_activeJunction.id}/params`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ min_green_sec: v }),
      }).catch(() => {});
      if (!_simRunning) recomputeSignalPlan();
    });
  }

  document.getElementById("clear-log-btn")?.addEventListener("click", () => Log.clear());
}

/* ════════════════════════════════════════════════════════════════════════
   BACKEND STATUS CHECK
   ════════════════════════════════════════════════════════════════════════ */
async function checkBackendStatus() {
  const indicator = document.getElementById("backend-indicator");
  const label     = document.getElementById("backend-label");

  const ok = await Detector.checkBackend();
  if (indicator) indicator.className = `status-pill ${ok ? "pill-ok" : "pill-err"}`;
  if (label)     label.textContent   = ok ? "Backend online" : "Backend offline";
}
