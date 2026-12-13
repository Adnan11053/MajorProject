/**
 * sim-engine.js
 * Dual-World Multi-Junction Traffic Simulation Engine
 *
 * Runs TWO synchronized simulations on the EXACT same incoming traffic stream:
 *   1. Adaptive AI System (Algorithm.py / signal_controller.py):
 *      - Hybrid YOLO class-weighted queue scoring
 *      - Max-Pressure: P(a) = w_veh * Q(a) - w_down * Q_down(a) + w_age * Wait(a)
 *      - Downstream spillback avoidance
 *      - Empty-lane skipping & Actuated gap-out timing
 *      - Hard starvation cap (provably bounded wait)
 *      - All-red safety clearance
 *      - Emergency vehicle preemption + immediate exit drop & cooldown
 *
 *   2. Traditional Fixed-Time System:
 *      - Blind round-robin phase rotation (fixed green duration per arm)
 *      - Serves empty lanes for full fixed timer (wasted green)
 *      - Blind to downstream congestion (feeds spillback & network gridlock)
 *      - No emergency vehicle preemption
 */

const SimEngine = (() => {
  /* ── Vehicle classes matching backend/app.py & Algorithm.py ── */
  const VEHICLE_CLASSES = {
    car:               { label: "Car",       weight: 1.0, color: "#34D399", icon: "🚗" },
    biker:             { label: "Biker",     weight: 0.4, color: "#60A5FA", icon: "🛵" },
    auto:              { label: "Auto",      weight: 0.8, color: "#A78BFA", icon: "🛺" },
    truck:             { label: "Truck",     weight: 3.0, color: "#FBBF24", icon: "🚛" },
    heavy_vehicle:     { label: "Bus/Heavy", weight: 3.5, color: "#F87171", icon: "🚌" },
    emergency_vehicle: { label: "Ambulance", weight: 5.0, color: "#FF3B3B", icon: "🚑" },
  };

  const ARM_ANGLES = {
    N: -90, NE: -45, E: 0, SE: 45, S: 90, SW: 135, W: 180, NW: -135,
  };

  /* ── Schematic normalized [0..1] positions for all 11 South Mumbai junctions ── */
  const JUNCTION_LAYOUT = {
    "worli-naka":      { x: 0.30, y: 0.09, short: "Worli" },
    "haji-ali":        { x: 0.21, y: 0.24, short: "Haji Ali" },
    "jj-flyover":      { x: 0.58, y: 0.22, short: "JJ Jxn" },
    "marine-lines":    { x: 0.17, y: 0.47, short: "Marine L." },
    "crawford-market": { x: 0.56, y: 0.40, short: "Crawford" },
    "masjid-bunder":   { x: 0.83, y: 0.39, short: "Masjid B." },
    "csmt":            { x: 0.54, y: 0.60, short: "CSMT (6w)" },
    "churchgate":      { x: 0.20, y: 0.72, short: "Churchgate" },
    "flora-fountain":  { x: 0.50, y: 0.78, short: "Flora (5w)" },
    "horniman-circle": { x: 0.82, y: 0.74, short: "Horniman" },
    "regal-colaba":    { x: 0.50, y: 0.93, short: "Regal" },
  };

  /* ── Exact South Mumbai network graph (mirrors south_mumbai_graph.py) ── */
  const JUNCTION_GRAPH = (typeof MUMBAI_JUNCTIONS !== "undefined" ? MUMBAI_JUNCTIONS : [
    { id: "churchgate", name: "Churchgate Junction", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "marine-lines", target_arm: "S", label: "Marine Lines" }, E: { target_id: "flora-fountain", target_arm: "W", label: "Flora Fountain" }, S: { target_id: "regal-colaba", target_arm: "W", label: "Regal Circle" } } },
    { id: "marine-lines", name: "Marine Lines Junction", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "haji-ali", target_arm: "S", label: "Haji Ali" }, E: { target_id: "csmt", target_arm: "NW", label: "CSMT Junction" }, S: { target_id: "churchgate", target_arm: "N", label: "Churchgate" } } },
    { id: "flora-fountain", name: "Flora Fountain (Hutatma Chowk)", ways: 5, arms: ["N", "NE", "E", "S", "W"], neighbors: { N: { target_id: "csmt", target_arm: "S", label: "CSMT Junction" }, NE: { target_id: "horniman-circle", target_arm: "W", label: "Horniman Circle" }, E: { target_id: "horniman-circle", target_arm: "SW", label: "Horniman Circle" }, S: { target_id: "regal-colaba", target_arm: "N", label: "Regal Circle" }, W: { target_id: "churchgate", target_arm: "E", label: "Churchgate" } } },
    { id: "csmt", name: "CSMT Junction", ways: 6, arms: ["N", "NE", "SE", "S", "SW", "NW"], neighbors: { N: { target_id: "crawford-market", target_arm: "S", label: "Crawford Market" }, NE: { target_id: "masjid-bunder", target_arm: "S", label: "Masjid Bunder" }, SE: { target_id: "horniman-circle", target_arm: "N", label: "Horniman Circle" }, S: { target_id: "flora-fountain", target_arm: "N", label: "Flora Fountain" }, SW: { target_id: "churchgate", target_arm: "E", label: "Churchgate" }, NW: { target_id: "marine-lines", target_arm: "E", label: "Marine Lines" } } },
    { id: "horniman-circle", name: "Horniman Circle (Fort)", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "csmt", target_arm: "SE", label: "CSMT Junction" }, S: { target_id: "regal-colaba", target_arm: "E", label: "Regal Circle" }, W: { target_id: "flora-fountain", target_arm: "NE", label: "Flora Fountain" } } },
    { id: "regal-colaba", name: "Regal Circle (Colaba)", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "flora-fountain", target_arm: "S", label: "Flora Fountain" }, E: { target_id: "horniman-circle", target_arm: "S", label: "Horniman Circle" }, W: { target_id: "churchgate", target_arm: "S", label: "Churchgate" } } },
    { id: "crawford-market", name: "Crawford Market Junction", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "jj-flyover", target_arm: "S", label: "JJ Flyover" }, E: { target_id: "masjid-bunder", target_arm: "W", label: "Masjid Bunder" }, S: { target_id: "csmt", target_arm: "N", label: "CSMT Junction" }, W: { target_id: "marine-lines", target_arm: "N", label: "Marine Lines" } } },
    { id: "masjid-bunder", name: "Masjid Bunder Junction", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "jj-flyover", target_arm: "E", label: "JJ Flyover" }, S: { target_id: "csmt", target_arm: "NE", label: "CSMT Junction" }, W: { target_id: "crawford-market", target_arm: "E", label: "Crawford Market" } } },
    { id: "jj-flyover", name: "JJ Junction (Nagpada)", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "haji-ali", target_arm: "E", label: "Haji Ali" }, E: { target_id: "masjid-bunder", target_arm: "N", label: "Masjid Bunder" }, S: { target_id: "crawford-market", target_arm: "N", label: "Crawford Market" } } },
    { id: "haji-ali", name: "Haji Ali Junction", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { N: { target_id: "worli-naka", target_arm: "S", label: "Worli Naka" }, E: { target_id: "jj-flyover", target_arm: "N", label: "JJ Junction" }, S: { target_id: "marine-lines", target_arm: "N", label: "Marine Lines" } } },
    { id: "worli-naka", name: "Worli Naka", ways: 4, arms: ["N", "E", "S", "W"], neighbors: { S: { target_id: "haji-ali", target_arm: "N", label: "Haji Ali" } } },
  ]).map(j => ({
    ...j,
    layout: JUNCTION_LAYOUT[j.id] || { x: 0.5, y: 0.5, short: j.name },
  }));

  const JUNCTION_MAP = Object.fromEntries(JUNCTION_GRAPH.map(j => [j.id, j]));

  /* ── Tunable Control Parameters (Algorithm.py + Traditional baseline) ── */
  const defaultParams = () => ({
    w_veh: 1.0,
    w_down: 0.8,
    w_age: 0.25,
    w_max_wait_sec: 50.0,
    min_green_sec: 6.0,
    max_green_sec: 32.0,
    all_red_clearance_sec: 2.0,
    gap_out_threshold_sec: 2.5,
    saturation_flow_rate: 3.4,     // weighted units discharged per green second (multi-lane arterial)
    max_preemption_hold_sec: 35.0,
    post_emergency_cooldown_sec: 7.0,
    low_traffic_after_emerg: 10.0,
    traditional_fixed_green: 14.0, // Traditional fixed green timer per arm
    link_jam_capacity: 20,         // Physical max vehicles an arm holds before gridlock spillback
  });

  let params = defaultParams();

  /* ── Deterministic Seeded PRNG (Mulberry32) so both worlds get identical arrivals ── */
  function createRng(seed = 1337) {
    let a = seed >>> 0;
    return function () {
      let t = (a += 0x6D2B79F5);
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /* ── Opposite exit arm (exact port of signal_controller.py _opposite_exit_arm) ── */
  function oppositeExitArm(arms, inArm) {
    if (!(inArm in ARM_ANGLES) || arms.length < 2) return null;
    const targetAngle = ((ARM_ANGLES[inArm] + 180 + 180) % 360) - 180;
    let bestArm = null;
    let bestDiff = 999;
    for (const candidate of arms) {
      if (candidate === inArm || !(candidate in ARM_ANGLES)) continue;
      const diff = Math.abs((((ARM_ANGLES[candidate] - targetAngle + 180) % 360) + 360) % 360 - 180);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestArm = candidate;
      }
    }
    return bestArm;
  }

  /* ── Scenarios ── */
  const SCENARIOS = {
    asymmetric_mumbai: {
      id: "asymmetric_mumbai",
      name: "Normal Mixed Flow",
      subtitle: "Realistic asymmetric South Mumbai arterial + side-street mix",
      description:
        "Heavy N/S arterial flow along Worli → Haji Ali → Marine Lines → Churchgate → Flora Fountain → CSMT with moderate cross-traffic. Adaptive scales green times proportionally to class-weighted demand.",
    },
    empty_lanes_rush: {
      id: "empty_lanes_rush",
      name: "Peak Rush + Empty Side-Lanes",
      subtitle: "Demonstrates Empty-Lane Skipping & Actuated Gap-Out vs Fixed-Timer waste",
      description:
        "Main avenues are slammed while minor arms stay mostly empty. Adaptive skips empty lanes and gaps out early; Traditional blindly burns 20s green on empty asphalt every cycle.",
    },
    spillback_gridlock: {
      id: "spillback_gridlock",
      name: "Downstream Spillback / Gridlock",
      subtitle: "CSMT bottleneck tests -w_down·Q_down spillback guard",
      description:
        "CSMT suffers a downstream bottleneck. Adaptive detects rising downstream_queue, throttles upstream feeders, and clears unblocked cross-streets. Traditional blindly feeds the jam until gridlock spreads.",
    },
    emergency_corridor: {
      id: "emergency_corridor",
      name: "🚑 Emergency Corridor Preemption",
      subtitle: "Ambulance green-wave across Regal → Flora → CSMT → Crawford → JJ",
      description:
        "An ambulance enters Regal Circle heading north through 4 connected junctions. Adaptive preempts immediately (after 2s all-red safety clearance) and drops early once the EV clears.",
    },
    starvation_guard: {
      id: "starvation_guard",
      name: "⏱️ Starvation Guard Test",
      subtitle: "Heavy arterial vs trickle side street proves bounded wait cap",
      description:
        "Continuous heavy N/S traffic tries to monopolize signals while a few vehicles wait on W/E arms. Aging (+w_age·Wait) and Hard Starvation Cap guarantee bounded worst-case wait.",
    },
  };

  /* ── Shared Helper: Build Initial World State ── */
  function createWorld(mode) {
    const junctions = {};
    for (const meta of JUNCTION_GRAPH) {
      const approaches = {};
      for (const arm of meta.arms) {
        approaches[arm] = {
          arm,
          queue: [],                // array of Vehicle objects
          upstream_inflow: 0,       // weighted units transferred from upstream
          downstream_queue: 0,      // computed from neighbor target_arm
          wait_since_green: 0,
          cooldown_until: -1,
          pressure: 0,
          last_decision: "Idle",
          blocked: false,           // manual roadblock / bottleneck simulation
        };
      }
      junctions[meta.id] = {
        id: meta.id,
        meta,
        approaches,
        active_arm: meta.arms[0],
        active_idx: 0,
        phase_state: "green",       // "green" | "all_red"
        phase_elapsed: 0,
        computed_duration: mode === "adaptive" ? params.min_green_sec : params.traditional_fixed_green,
        last_arrival_time: 0,
        discharge_budget: 0,        // fractional discharge accumulator
        preempted: false,
        preemption_start: 0,
        prev_ev_arms: new Set(),
        active_rule: mode === "adaptive" ? "MAX_PRESSURE" : "FIXED_ROTATION",
        pending_rule: mode === "adaptive" ? "MAX_PRESSURE" : "FIXED_ROTATION",
        spillback_stalled: false,
        total_cleared: 0,
        wasted_green_sec: 0,
      };
    }

    return {
      mode,                         // "adaptive" | "traditional"
      simTime: 0,
      junctions,
      inTransit: [],                // moving vehicles between connected junctions
      events: [],
      stats: {
        totalArrived: 0,
        totalCleared: 0,
        totalWaitSum: 0,            // sum of completed vehicle wait times
        completedCount: 0,
        wastedGreenSec: 0,
        spillbackStalls: 0,
        evCompleted: 0,
        evWaitSum: 0,
        evTransitSamples: [],
        starvationForcedCount: 0,
        emptySkippedCount: 0,
        gapOutCount: 0,
        preemptionsCount: 0,
      },
    };
  }

  /* ── Compute queue stats for an approach ── */
  function getApproachMetrics(app) {
    let weighted = 0;
    let hasEV = false;
    const classCounts = {};
    for (const v of app.queue) {
      weighted += v.weight;
      classCounts[v.type] = (classCounts[v.type] || 0) + 1;
      if (v.type === "emergency_vehicle") hasEV = true;
    }
    return {
      count: app.queue.length,
      weighted: Math.round(weighted * 100) / 100,
      hasEV,
      classCounts,
    };
  }

  /* ── Helper: Check if an approach's exit path is physically blocked/jammed ── */
  function isArmDownstreamBlocked(world, j, arm) {
    const app = j.approaches[arm];
    if (!app) return false;
    if (app.blocked) return true;
    const exitArm = oppositeExitArm(j.meta.arms, arm);
    const nbrLink = exitArm && j.meta.neighbors ? j.meta.neighbors[exitArm] : null;
    const nbrApp =
      nbrLink && world.junctions[nbrLink.target_id]
        ? world.junctions[nbrLink.target_id].approaches[nbrLink.target_arm]
        : null;
    return Boolean(nbrApp && (nbrApp.blocked || nbrApp.queue.length >= params.link_jam_capacity));
  }

  /* ── Compute Adaptive Max-Pressure (exact formula from Algorithm.py / signal_controller.py) ── */
  function computeAdaptivePressure(app, simTime) {
    const m = getApproachMetrics(app);
    if (m.count === 0 && !m.hasEV) return -1e6;
    if (simTime < app.cooldown_until && !m.hasEV) {
      return -500 + params.w_age * app.wait_since_green;
    }
    return (
      params.w_veh * m.weighted
      - params.w_down * app.downstream_queue
      + params.w_age * app.wait_since_green
    );
  }

  function logWorldEvent(world, jid, message, kind = "info") {
    const short = JUNCTION_MAP[jid]?.layout?.short || jid;
    world.events.unshift({
      t: world.simTime.toFixed(1),
      jid,
      short,
      kind,
      message,
    });
    if (world.events.length > 60) world.events.length = 60;
  }

  /* ── Sync Downstream Queues across connected network ── */
  function syncDownstreamQueues(world) {
    for (const jid of Object.keys(world.junctions)) {
      const j = world.junctions[jid];
      const neighbors = j.meta.neighbors || {};
      for (const arm of j.meta.arms) {
        const app = j.approaches[arm];
        const exitArm = oppositeExitArm(j.meta.arms, arm);
        let downQ = 0;
        if (exitArm && neighbors[exitArm]) {
          const link = neighbors[exitArm];
          const nbr = world.junctions[link.target_id];
          if (nbr && nbr.approaches[link.target_arm]) {
            const nbrApp = nbr.approaches[link.target_arm];
            const nbrMetrics = getApproachMetrics(nbrApp);
            downQ = nbrMetrics.weighted;
            const softWarn = Math.floor(params.link_jam_capacity * 0.65);
            if (nbrApp.queue.length >= softWarn) {
              downQ += (nbrApp.queue.length - softWarn + 1) * 2.5;
            }
            if (nbrApp.blocked || nbrApp.queue.length >= params.link_jam_capacity) {
              downQ += 32.0; // heavy bottleneck / gridlock saturation penalty
            }
          }
        }
        if (app.blocked) downQ += 25.0;
        app.downstream_queue = Math.round(downQ * 100) / 100;
        app.pressure =
          world.mode === "adaptive"
            ? Math.round(computeAdaptivePressure(app, world.simTime) * 100) / 100
            : 0;
      }
    }
  }

  /* ── Spawn a vehicle into BOTH worlds identically ── */
  let _vehSeq = 1;
  function createVehicleObj(type, simTime, route = null) {
    const cls = VEHICLE_CLASSES[type] || VEHICLE_CLASSES.car;
    return {
      id: _vehSeq++,
      type,
      weight: cls.weight,
      color: cls.color,
      isEmergency: type === "emergency_vehicle",
      arrivedAt: simTime,
      spawnedAt: simTime,
      hasRoute: Boolean(route),
      route, // optional fixed path for emergency corridor demos
    };
  }

  function enqueueVehicle(world, jid, arm, veh, isOverflow = false) {
    const j = world.junctions[jid];
    if (!j || !j.approaches[arm]) return false;
    const app = j.approaches[arm];
    app.queue.push(veh);
    if (!isOverflow) {
      world.stats.totalArrived += 1;
    } else {
      app.upstream_inflow = Math.round((app.upstream_inflow + veh.weight) * 100) / 100;
    }
    // If this arm is currently green, refresh actuated gap-out arrival timestamp
    if (j.active_arm === arm && j.phase_state === "green") {
      j.last_arrival_time = world.simTime;
    }
    return true;
  }

  /* ── Propagate a discharged vehicle to its connected downstream neighbor (or exit network) ── */
  function dispatchVehicleOut(world, j, fromArm, veh) {
    const exitArm = oppositeExitArm(j.meta.arms, fromArm);
    const neighbors = j.meta.neighbors || {};

    // If vehicle is an ambulance with an explicit corridor route, follow it!
    let targetLink = null;
    if (veh.hasRoute) {
      if (veh.route && veh.route.length > 0) {
        const nextStep = veh.route[0];
        if (nextStep.from === j.id) {
          veh.route = veh.route.slice(1);
          targetLink = { target_id: nextStep.to, target_arm: nextStep.toArm };
        }
      }
    } else if (exitArm && neighbors[exitArm]) {
      // Deterministic per-(vehicle, junction, arm) turn-off probability (~50% continue downstream, ~50% turn off locally)
      const hopHash = (veh.id * 31 + j.id.length * 17 + fromArm.charCodeAt(0) * 7) % 10;
      const candidateLink = neighbors[exitArm];
      const nbrJ = world.junctions[candidateLink.target_id];
      const nbrApp = nbrJ?.approaches[candidateLink.target_arm];
      // Prevent piling unbounded inTransit backlog onto an already-jammed downstream arm
      const nbrNearFull = nbrApp && (nbrApp.blocked || nbrApp.queue.length >= params.link_jam_capacity + 2);
      if (hopHash < 5 && !nbrNearFull) {
        targetLink = candidateLink;
      }
    }

    if (targetLink && world.junctions[targetLink.target_id]) {
      const fromPos = j.meta.layout;
      const toJ = world.junctions[targetLink.target_id];
      const toPos = toJ.meta.layout;
      const dist = Math.hypot(toPos.x - fromPos.x, toPos.y - fromPos.y);
      const travelSec = Math.max(1.4, dist * (veh.isEmergency ? 4.5 : 7.0));
      world.inTransit.push({
        veh: { ...veh, arrivedAt: world.simTime + travelSec },
        fromId: j.id,
        toId: targetLink.target_id,
        toArm: targetLink.target_arm,
        progress: 0,
        duration: travelSec,
      });
    } else if (veh.isEmergency) {
      // Completed entire emergency corridor!
      world.stats.evCompleted += 1;
      const totalEvTime = world.simTime - veh.spawnedAt;
      world.stats.evWaitSum += totalEvTime;
      world.stats.evTransitSamples.push(Math.round(totalEvTime * 10) / 10);
      logWorldEvent(world, j.id, `🚑 Ambulance cleared corridor in ${totalEvTime.toFixed(1)}s`, "emerg");
    }
  }

  /* ── Step in-transit particles moving along roads between junctions ── */
  function stepTransit(world, dt) {
    const remaining = [];
    for (const item of world.inTransit) {
      item.progress += dt / item.duration;
      if (item.progress >= 1.0) {
        item.veh.arrivedAt = world.simTime;
        enqueueVehicle(world, item.toId, item.toArm, item.veh, true);
      } else {
        remaining.push(item);
      }
    }
    world.inTransit = remaining;
  }

  /* ── Adaptive Junction Tick (faithfully mirrors signal_controller.py) ── */
  function tickAdaptiveJunction(world, j, dt) {
    const now = world.simTime;
    const arms = j.meta.arms;

    const evArms = new Set(
      arms.filter(a => j.approaches[a].queue.some(v => v.isEmergency))
    );
    const exitedEvArms = new Set([...j.prev_ev_arms].filter(a => !evArms.has(a)));
    j.prev_ev_arms = evArms;

    const transitionTo = (targetArm, rule, reason, kind = "phase") => {
      if (j.active_arm === targetArm && j.phase_state === "green") return;
      j.approaches[targetArm].wait_since_green = 0;
      j.active_arm = targetArm;
      j.phase_state = "all_red";
      j.phase_elapsed = 0;
      j.last_arrival_time = now;
      j.pending_rule = rule;
      j.active_rule = "ALL_RED_CLEARANCE";
      const m = getApproachMetrics(j.approaches[targetArm]);
      const raw = params.min_green_sec + m.weighted / Math.max(0.3, params.saturation_flow_rate);
      j.computed_duration = Math.round(Math.max(params.min_green_sec, Math.min(params.max_green_sec, raw)) * 10) / 10;
      if (reason) logWorldEvent(world, j.id, reason, kind);
    };

    const selectNextArm = (excludeArm = null) => {
      const nonEmptyArms = arms.filter(a => {
        if (a === excludeArm) return false;
        const m = getApproachMetrics(j.approaches[a]);
        return m.count > 0 || m.hasEV;
      });
      const unblockedNonEmpty = nonEmptyArms.filter(a => !isArmDownstreamBlocked(world, j, a));
      const pool = unblockedNonEmpty.length > 0 ? unblockedNonEmpty : (nonEmptyArms.length > 0 ? nonEmptyArms : arms);

      // 1. Hard Starvation Cap (only for non-empty, non-blocked approaches if any unblocked exist)
      const starved = pool.filter(a => j.approaches[a].wait_since_green > params.w_max_wait_sec);
      if (starved.length > 0) {
        starved.sort((a, b) => j.approaches[b].wait_since_green - j.approaches[a].wait_since_green);
        const chosen = starved[0];
        world.stats.starvationForcedCount += 1;
        return {
          arm: chosen,
          rule: "STARVATION_CAP",
          reason: `⏱️ Starvation cap forced ${chosen} (waited ${j.approaches[chosen].wait_since_green.toFixed(0)}s)`,
          kind: "warn",
        };
      }

      // 2. Max-Pressure selection over candidate pool
      let bestArm = pool[0];
      let bestP = -Infinity;
      for (const a of pool) {
        const p = computeAdaptivePressure(j.approaches[a], now);
        if (p > bestP) {
          bestP = p;
          bestArm = a;
        }
      }
      return {
        arm: bestArm,
        rule: "MAX_PRESSURE",
        reason: null,
        kind: "phase",
      };
    };

    // 0. All-Red Safety Clearance
    if (j.phase_state === "all_red") {
      j.phase_elapsed += dt;
      j.active_rule = "ALL_RED_CLEARANCE";
      if (j.phase_elapsed >= params.all_red_clearance_sec) {
        j.phase_state = "green";
        j.phase_elapsed = 0;
        j.last_arrival_time = now;
        j.active_rule = j.pending_rule || "MAX_PRESSURE";
      }
      return;
    }

    j.phase_elapsed += dt;

    // 1. Emergency Preemption
    if (evArms.size > 0) {
      let bestEv = null;
      let bestEvP = -Infinity;
      for (const a of evArms) {
        const p = computeAdaptivePressure(j.approaches[a], now);
        if (p > bestEvP) {
          bestEvP = p;
          bestEv = a;
        }
      }
      if (j.active_arm !== bestEv) {
        world.stats.preemptionsCount += 1;
        transitionTo(bestEv, "EV_PREEMPTION", `🚨 EV Preemption → ${bestEv}`, "emerg");
        j.preempted = true;
        j.preemption_start = now;
        return;
      }
      j.preempted = true;
      j.active_rule = "EV_PREEMPTION";
      if (j.preemption_start === 0) j.preemption_start = now;
      if (now - j.preemption_start > params.max_preemption_hold_sec && evArms.size === 1) {
        const otherStarving = arms.some(a =>
          !evArms.has(a) &&
          j.approaches[a].wait_since_green > params.w_max_wait_sec &&
          j.approaches[a].queue.length > 0
        );
        if (otherStarving) {
          j.preempted = false;
          const nxt = selectNextArm(bestEv);
          transitionTo(nxt.arm, nxt.rule, "Max EV hold exceeded → switching", "warn");
          return;
        }
      }
    }

    // 2. Immediate Emergency Exit Drop + Cooldown
    if (j.preempted && evArms.size === 0) {
      const actApp = j.approaches[j.active_arm];
      const actM = getApproachMetrics(actApp);
      if (exitedEvArms.has(j.active_arm) || !actM.hasEV) {
        j.preempted = false;
        const otherBusy = arms.some(a => a !== j.active_arm && j.approaches[a].queue.length > 0);
        if (otherBusy && actM.weighted < params.low_traffic_after_emerg) {
          actApp.cooldown_until = now + params.post_emergency_cooldown_sec;
          actApp.wait_since_green = 0;
          const nxt = selectNextArm(j.active_arm);
          transitionTo(
            nxt.arm,
            "EV_EXIT_DROP",
            `🚑 EV exited ${j.active_arm} (low q=${actM.weighted.toFixed(1)}) → switched to ${nxt.arm}`,
            "info"
          );
          return;
        }
      }
    }

    // 3. Discharge vehicles while green (respecting downstream jam capacity)
    const activeApp = j.approaches[j.active_arm];
    const exitArm = oppositeExitArm(arms, j.active_arm);
    const nbrLink = exitArm && j.meta.neighbors ? j.meta.neighbors[exitArm] : null;
    const nbrApp =
      nbrLink && world.junctions[nbrLink.target_id]
        ? world.junctions[nbrLink.target_id].approaches[nbrLink.target_arm]
        : null;

    const downstreamFull =
      activeApp.blocked ||
      (nbrApp && (nbrApp.blocked || nbrApp.queue.length >= params.link_jam_capacity));

    j.spillback_stalled = false;
    if (activeApp.queue.length > 0 && !downstreamFull) {
      j.last_arrival_time = now;
      const activeHasEv = activeApp.queue.some(v => v.isEmergency);
      const flowRate = activeHasEv ? params.saturation_flow_rate * 1.6 : params.saturation_flow_rate;
      j.discharge_budget += flowRate * dt;
      while (activeApp.queue.length > 0 && j.discharge_budget >= activeApp.queue[0].weight) {
        const veh = activeApp.queue.shift();
        j.discharge_budget -= veh.weight;
        j.total_cleared += 1;
        world.stats.totalCleared += 1;
        const waited = Math.max(0, now - veh.arrivedAt);
        world.stats.totalWaitSum += waited;
        world.stats.completedCount += 1;
        if (activeApp.upstream_inflow > 0) {
          activeApp.upstream_inflow = Math.max(0, Math.round((activeApp.upstream_inflow - veh.weight) * 100) / 100);
        }
        dispatchVehicleOut(world, j, j.active_arm, veh);
      }
    } else if (activeApp.queue.length === 0) {
      j.discharge_budget = 0;
      const otherWaiting = arms.some(a => a !== j.active_arm && j.approaches[a].queue.length > 0);
      if (otherWaiting) {
        j.wasted_green_sec += dt;
        world.stats.wastedGreenSec += dt;
      }
    } else if (downstreamFull && activeApp.queue.length > 0) {
      j.spillback_stalled = true;
      world.stats.spillbackStalls += dt;
    }

    // 4. Phase termination check: Empty-Lane Skip / Gap-Out / Max Duration / Spillback Guard
    const otherHasTraffic = arms.some(
      a => a !== j.active_arm && (j.approaches[a].queue.length > 0)
    );
    const otherHasUnblockedTraffic = arms.some(
      a => a !== j.active_arm && j.approaches[a].queue.length > 0 && !isArmDownstreamBlocked(world, j, a)
    );
    const activeMetrics = getApproachMetrics(activeApp);
    const emptyAndOthersWaiting =
      activeMetrics.count === 0 && otherHasTraffic && j.phase_elapsed >= 1.5;
    const gappedOut =
      j.phase_elapsed >= params.min_green_sec &&
      now - j.last_arrival_time >= params.gap_out_threshold_sec &&
      otherHasTraffic;
    const maxReached = j.phase_elapsed >= j.computed_duration && otherHasTraffic;
    const spillbackDivert =
      j.spillback_stalled &&
      j.phase_elapsed >= 1.5 &&
      otherHasUnblockedTraffic;

    // Prevent single-active-arm or idle standby hubs from clamping countdown to 0s
    if (!otherHasTraffic && j.phase_elapsed >= j.computed_duration) {
      j.phase_elapsed = Math.max(0, j.computed_duration - params.min_green_sec);
    }

    if (evArms.size === 0 && (emptyAndOthersWaiting || gappedOut || maxReached || spillbackDivert)) {
      activeApp.wait_since_green = 0;
      const nxt = selectNextArm();
      if (nxt.arm !== j.active_arm) {
        let rule = nxt.rule;
        let reason = nxt.reason;
        let kind = nxt.kind;
        if (emptyAndOthersWaiting) {
          rule = "EMPTY_SKIP";
          world.stats.emptySkippedCount += 1;
          reason = `⚡ ${j.active_arm} empty — skipped to ${nxt.arm}`;
          kind = "info";
        } else if (spillbackDivert) {
          rule = "SPILLBACK_GUARD";
          reason = `🛡️ Downstream jam on ${j.active_arm} — diverted to ${nxt.arm}`;
          kind = "warn";
        } else if (gappedOut) {
          rule = "GAP_OUT";
          world.stats.gapOutCount += 1;
          reason = `⏱️ ${j.active_arm} gapped out (${j.phase_elapsed.toFixed(1)}s) → ${nxt.arm}`;
          kind = "phase";
        } else if (!reason) {
          reason = `Signal → ${nxt.arm} (P=${computeAdaptivePressure(j.approaches[nxt.arm], now).toFixed(1)})`;
        }
        transitionTo(nxt.arm, rule, reason, kind);
        return;
      }
    }

    // 5. Age all non-green non-empty approaches
    for (const a of arms) {
      if (a !== j.active_arm) {
        if (j.approaches[a].queue.length > 0) {
          j.approaches[a].wait_since_green += dt;
        } else {
          j.approaches[a].wait_since_green = 0;
        }
      } else {
        j.approaches[a].wait_since_green = 0;
      }
    }
  }

  /* ── Traditional Fixed-Time Junction Tick ── */
  function tickTraditionalJunction(world, j, dt) {
    const now = world.simTime;
    const arms = j.meta.arms;

    if (j.phase_state === "all_red") {
      j.phase_elapsed += dt;
      j.active_rule = "ALL_RED_CLEARANCE";
      if (j.phase_elapsed >= params.all_red_clearance_sec) {
        j.phase_state = "green";
        j.phase_elapsed = 0;
      }
      return;
    }

    j.phase_elapsed += dt;
    j.computed_duration = params.traditional_fixed_green;
    j.active_rule = "FIXED_ROTATION";

    const activeApp = j.approaches[j.active_arm];
    const exitArm = oppositeExitArm(arms, j.active_arm);
    const nbrLink = exitArm && j.meta.neighbors ? j.meta.neighbors[exitArm] : null;
    const nbrApp =
      nbrLink && world.junctions[nbrLink.target_id]
        ? world.junctions[nbrLink.target_id].approaches[nbrLink.target_arm]
        : null;

    // Traditional is blind to downstream queues until physical road jam capacity is hit!
    const physicallyGridlocked =
      activeApp.blocked ||
      (nbrApp && (nbrApp.blocked || nbrApp.queue.length >= params.link_jam_capacity));

    j.spillback_stalled = false;
    if (activeApp.queue.length > 0 && !physicallyGridlocked) {
      j.discharge_budget += params.saturation_flow_rate * dt;
      while (activeApp.queue.length > 0 && j.discharge_budget >= activeApp.queue[0].weight) {
        const veh = activeApp.queue.shift();
        j.discharge_budget -= veh.weight;
        j.total_cleared += 1;
        world.stats.totalCleared += 1;
        const waited = Math.max(0, now - veh.arrivedAt);
        world.stats.totalWaitSum += waited;
        world.stats.completedCount += 1;
        if (activeApp.upstream_inflow > 0) {
          activeApp.upstream_inflow = Math.max(0, Math.round((activeApp.upstream_inflow - veh.weight) * 100) / 100);
        }
        dispatchVehicleOut(world, j, j.active_arm, veh);
      }
    } else if (activeApp.queue.length === 0) {
      j.discharge_budget = 0;
      // Traditional wastes green time whenever active lane is empty while others wait
      const otherWaiting = arms.some(a => a !== j.active_arm && j.approaches[a].queue.length > 0);
      if (otherWaiting) {
        j.wasted_green_sec += dt;
        world.stats.wastedGreenSec += dt;
      }
    } else if (physicallyGridlocked && activeApp.queue.length > 0) {
      j.spillback_stalled = true;
      world.stats.spillbackStalls += dt;
      j.wasted_green_sec += dt;
      world.stats.wastedGreenSec += dt;
    }

    // Fixed timer expiry -> blindly rotate to next arm in static index order
    if (j.phase_elapsed >= params.traditional_fixed_green) {
      const nextIdx = (j.active_idx + 1) % arms.length;
      const nextArm = arms[nextIdx];
      const nextEmpty = j.approaches[nextArm].queue.length === 0;
      const otherBusy = arms.some(a => j.approaches[a].queue.length > 0);
      if (nextEmpty && otherBusy) {
        logWorldEvent(world, j.id, `Fixed cycle → empty ${nextArm} (${params.traditional_fixed_green}s wasted)`, "warn");
      } else if (j.spillback_stalled) {
        logWorldEvent(world, j.id, `Gridlock stalled ${j.active_arm}; rotating to ${nextArm}`, "emerg");
      }
      j.active_idx = nextIdx;
      j.active_arm = nextArm;
      j.approaches[nextArm].wait_since_green = 0;
      j.phase_state = "all_red";
      j.phase_elapsed = 0;
      j.discharge_budget = 0;
    }

    for (const a of arms) {
      if (a !== j.active_arm) {
        if (j.approaches[a].queue.length > 0) {
          j.approaches[a].wait_since_green += dt;
        } else {
          j.approaches[a].wait_since_green = 0;
        }
      } else {
        j.approaches[a].wait_since_green = 0;
      }
    }
  }

  /* ── Dual Simulation Manager ── */
  class DualSimulation {
    constructor() {
      this.scenario = "asymmetric_mumbai";
      this.rng = createRng(42);
      this.adaptive = createWorld("adaptive");
      this.traditional = createWorld("traditional");
      this.spawnAccumulator = 0;
      this.history = []; // time-series samples for analytics charts
      this.lastHistoryTime = -5;
      this.seedScenarioInitialState();
    }

    reset(scenarioId = this.scenario) {
      this.scenario = scenarioId;
      _vehSeq = 1;
      this.rng = createRng(42 + scenarioId.length * 101);
      this.adaptive = createWorld("adaptive");
      this.traditional = createWorld("traditional");
      this.spawnAccumulator = 0;
      this.history = [];
      this.lastHistoryTime = -5;
      this.seedScenarioInitialState();
      syncDownstreamQueues(this.adaptive);
      syncDownstreamQueues(this.traditional);
      this.recordHistory();
    }

    /* Spawn identical vehicle into BOTH worlds */
    spawnIdentical(jid, arm, type, route = null) {
      const vA = createVehicleObj(type, this.adaptive.simTime, route ? route.map(r => ({ ...r })) : null);
      const vT = { ...vA, route: route ? route.map(r => ({ ...r })) : null };
      enqueueVehicle(this.adaptive, jid, arm, vA, false);
      enqueueVehicle(this.traditional, jid, arm, vT, false);
    }

    seedScenarioInitialState() {
      if (this.scenario === "asymmetric_mumbai") {
        // Heavy N/S corridor + varied mixed classes
        const seeds = [
          ["churchgate", "N", ["car", "car", "auto", "heavy_vehicle", "biker"]],
          ["churchgate", "E", ["car", "auto", "biker"]],
          ["churchgate", "W", ["car"]],
          ["flora-fountain", "S", ["car", "heavy_vehicle", "auto", "car", "biker", "truck"]],
          ["flora-fountain", "W", ["car", "auto", "car"]],
          ["csmt", "S", ["heavy_vehicle", "car", "car", "auto", "biker", "truck", "car"]],
          ["csmt", "NW", ["car", "auto", "biker", "car"]],
          ["csmt", "N", ["car", "truck", "car"]],
          ["marine-lines", "N", ["car", "heavy_vehicle", "car", "biker"]],
          ["haji-ali", "N", ["car", "car", "heavy_vehicle", "auto"]],
          ["crawford-market", "N", ["truck", "auto", "car", "biker"]],
          ["regal-colaba", "S", ["car", "auto", "car"]],
        ];
        for (const [jid, arm, types] of seeds) {
          for (const t of types) this.spawnIdentical(jid, arm, t);
        }
        logWorldEvent(this.adaptive, "csmt", "Adaptive Max-Pressure initialized across 11 junctions", "info");
        logWorldEvent(this.traditional, "csmt", "Traditional Fixed-Timer (20s/arm) initialized", "info");
      } else if (this.scenario === "empty_lanes_rush") {
        // Heavily loaded S & W arms, empty N/E/NE/SE arms
        const heavyArms = [
          ["churchgate", "S", 9],
          ["flora-fountain", "S", 10],
          ["csmt", "S", 11],
          ["csmt", "NW", 8],
          ["marine-lines", "N", 8],
          ["crawford-market", "S", 7],
        ];
        const types = ["car", "heavy_vehicle", "auto", "truck", "biker"];
        for (const [jid, arm, cnt] of heavyArms) {
          for (let i = 0; i < cnt; i++) {
            this.spawnIdentical(jid, arm, types[i % types.length]);
          }
        }
        logWorldEvent(this.adaptive, "flora-fountain", "Empty-lane skipping + Gap-out active", "info");
        logWorldEvent(this.traditional, "flora-fountain", "Fixed 20s cycle will serve empty arms blindly", "warn");
      } else if (this.scenario === "spillback_gridlock") {
        // Block CSMT's S & N exits slightly + load CSMT & feeders heavily
        for (const a of ["N", "S", "NW", "NE"]) {
          for (let i = 0; i < 10; i++) {
            this.spawnIdentical("csmt", a, i % 3 === 0 ? "heavy_vehicle" : "car");
          }
        }
        // Bottleneck on CSMT S exit & N arm
        this.adaptive.junctions["csmt"].approaches["S"].blocked = true;
        this.traditional.junctions["csmt"].approaches["S"].blocked = true;
        for (let i = 0; i < 8; i++) {
          this.spawnIdentical("flora-fountain", "S", i % 2 === 0 ? "truck" : "car");
          this.spawnIdentical("flora-fountain", "W", "car");
          this.spawnIdentical("crawford-market", "N", "car");
          this.spawnIdentical("crawford-market", "E", "auto");
        }
        logWorldEvent(this.adaptive, "csmt", "🛡️ CSMT-S bottleneck active — Spillback guard engaged", "warn");
        logWorldEvent(this.traditional, "csmt", "CSMT-S bottleneck active — Traditional unaware", "emerg");
      } else if (this.scenario === "emergency_corridor") {
        // Queue vehicles ahead of ambulance across the corridor
        for (const [jid, arm] of [["regal-colaba", "S"], ["flora-fountain", "S"], ["csmt", "S"], ["crawford-market", "S"]]) {
          for (let i = 0; i < 5; i++) this.spawnIdentical(jid, arm, i === 0 ? "heavy_vehicle" : "car");
          // Put traffic on competing arms too so Traditional gets stuck on red!
          const otherArm = JUNCTION_MAP[jid].arms.find(a => a !== arm);
          for (let i = 0; i < 4; i++) this.spawnIdentical(jid, otherArm, "car");
        }
        // Force Traditional onto competing arm so ambulance hits red immediately
        for (const jid of ["regal-colaba", "flora-fountain", "csmt", "crawford-market"]) {
          const tj = this.traditional.junctions[jid];
          tj.active_idx = 1;
          tj.active_arm = tj.meta.arms[1];
          tj.phase_elapsed = 2;
        }
        this.spawnEmergencyCorridor();
      } else if (this.scenario === "starvation_guard") {
        // Heavy continuous arterial + 2 waiting vehicles on W side street
        for (const jid of ["churchgate", "csmt", "marine-lines"]) {
          for (let i = 0; i < 9; i++) this.spawnIdentical(jid, "N", i % 2 === 0 ? "heavy_vehicle" : "car");
          for (let i = 0; i < 9; i++) this.spawnIdentical(jid, "S", "truck");
          const sideArm = JUNCTION_MAP[jid].arms.includes("W") ? "W" : "SW";
          this.spawnIdentical(jid, sideArm, "car");
          this.spawnIdentical(jid, sideArm, "biker");
          // Pre-age the side arm slightly so user sees starvation cap trigger quickly
          this.adaptive.junctions[jid].approaches[sideArm].wait_since_green = 28;
          this.traditional.junctions[jid].approaches[sideArm].wait_since_green = 28;
        }
        logWorldEvent(this.adaptive, "churchgate", "⏱️ Starvation guard monitoring W/SW side arms", "info");
      }
    }

    spawnEmergencyCorridor() {
      const route = [
        { from: "regal-colaba", to: "flora-fountain", toArm: "S" },
        { from: "flora-fountain", to: "csmt", toArm: "S" },
        { from: "csmt", to: "crawford-market", toArm: "S" },
        { from: "crawford-market", to: "jj-flyover", toArm: "S" },
      ];
      this.spawnIdentical("regal-colaba", "S", "emergency_vehicle", route);
      logWorldEvent(this.adaptive, "regal-colaba", "🚑 Ambulance dispatched: Regal → Flora → CSMT → Crawford → JJ", "emerg");
      logWorldEvent(this.traditional, "regal-colaba", "🚑 Ambulance entered Regal-S queue (no preemption)", "emerg");
    }

    spawnSurge(jid = "csmt") {
      const meta = JUNCTION_MAP[jid];
      if (!meta) return;
      const arm = meta.arms[Math.floor(this.rng() * meta.arms.length)];
      const types = ["car", "heavy_vehicle", "truck", "auto", "car", "biker", "car"];
      for (const t of types) this.spawnIdentical(jid, arm, t);
      logWorldEvent(this.adaptive, jid, `🌊 Traffic surge (+7 veh) injected on ${arm}`, "warn");
      logWorldEvent(this.traditional, jid, `🌊 Traffic surge (+7 veh) injected on ${arm}`, "warn");
    }

    toggleBottleneck(jid = "csmt", arm = "S") {
      const aApp = this.adaptive.junctions[jid]?.approaches[arm];
      const tApp = this.traditional.junctions[jid]?.approaches[arm];
      if (!aApp || !tApp) return false;
      const next = !aApp.blocked;
      aApp.blocked = next;
      tApp.blocked = next;
      const msg = next
        ? `🚧 Roadblock / bottleneck enabled on ${arm}`
        : `✅ Bottleneck cleared on ${arm}`;
      logWorldEvent(this.adaptive, jid, msg, next ? "warn" : "info");
      logWorldEvent(this.traditional, jid, msg, next ? "warn" : "info");
      return next;
    }

    /* Generate identical background arrivals based on scenario */
    generateArrivals(dt) {
      this.spawnAccumulator += dt;
      if (this.spawnAccumulator < 1.0) return;
      this.spawnAccumulator -= 1.0;

      const pickType = () => {
        const r = this.rng();
        if (r < 0.42) return "car";
        if (r < 0.65) return "biker";
        if (r < 0.82) return "auto";
        if (r < 0.92) return "truck";
        return "heavy_vehicle";
      };

      const entryFeeds = [
        ["worli-naka", "N", 0.40],
        ["haji-ali", "W", 0.28],
        ["regal-colaba", "S", 0.38],
        ["churchgate", "W", 0.24],
        ["masjid-bunder", "E", 0.24],
        ["horniman-circle", "E", 0.20],
        ["flora-fountain", "W", 0.24],
        ["csmt", "S", 0.28],
        ["marine-lines", "W", 0.18],
        ["jj-flyover", "N", 0.24],
        ["crawford-market", "W", 0.18],
      ];

      for (const [jid, arm, baseProb] of entryFeeds) {
        const aApp = this.adaptive.junctions[jid]?.approaches[arm];
        if (aApp?.blocked && aApp.queue.length >= params.link_jam_capacity) {
          continue;
        }
        let p = baseProb;
        if (this.scenario === "empty_lanes_rush") {
          p = arm === "S" || arm === "N" ? 0.56 : 0.03;
        } else if (this.scenario === "spillback_gridlock") {
          p = jid === "flora-fountain" || jid === "crawford-market" || jid === "csmt" ? 0.52 : 0.20;
        } else if (this.scenario === "starvation_guard") {
          p = arm === "N" || arm === "S" ? 0.72 : 0.07;
        } else if (this.scenario === "emergency_corridor") {
          p = 0.25;
        }
        if (this.rng() < p) {
          this.spawnIdentical(jid, arm, pickType());
        }
      }

      // Periodically spawn an ambulance in emergency_corridor scenario
      if (
        this.scenario === "emergency_corridor" &&
        Math.floor(this.adaptive.simTime) > 0 &&
        Math.floor(this.adaptive.simTime) % 38 === 0
      ) {
        this.spawnEmergencyCorridor();
      }
    }

    step(dt = 0.25) {
      this.generateArrivals(dt);

      this.adaptive.simTime += dt;
      this.traditional.simTime += dt;

      syncDownstreamQueues(this.adaptive);
      syncDownstreamQueues(this.traditional);

      for (const jid of Object.keys(this.adaptive.junctions)) {
        tickAdaptiveJunction(this.adaptive, this.adaptive.junctions[jid], dt);
        tickTraditionalJunction(this.traditional, this.traditional.junctions[jid], dt);
      }

      stepTransit(this.adaptive, dt);
      stepTransit(this.traditional, dt);

      if (this.adaptive.simTime - this.lastHistoryTime >= 2.0) {
        this.lastHistoryTime = this.adaptive.simTime;
        this.recordHistory();
      }
    }

    computeSummary(world) {
      let queuedCount = 0;
      let queuedWeight = 0;
      let currentWaitSum = 0;
      let maxWait = 0;
      let jammedArms = 0;
      for (const j of Object.values(world.junctions)) {
        for (const app of Object.values(j.approaches)) {
          queuedCount += app.queue.length;
          if (app.queue.length >= params.link_jam_capacity - 1) jammedArms += 1;
          for (const v of app.queue) {
            queuedWeight += v.weight;
            const w = world.simTime - v.arrivedAt;
            currentWaitSum += w;
            if (w > maxWait) maxWait = w;
          }
        }
      }
      const totalWaitAll = world.stats.totalWaitSum + currentWaitSum;
      const denom = world.stats.completedCount + queuedCount;
      const avgWait = denom > 0 ? totalWaitAll / denom : 0;
      const avgEvTime =
        world.stats.evCompleted > 0
          ? world.stats.evWaitSum / world.stats.evCompleted
          : null;

      return {
        queuedCount,
        queuedWeight: Math.round(queuedWeight * 10) / 10,
        cleared: world.stats.totalCleared,
        avgWait: Math.round(avgWait * 10) / 10,
        maxWait: Math.round(maxWait * 10) / 10,
        wastedGreen: Math.round(world.stats.wastedGreenSec * 10) / 10,
        spillbackStalls: Math.round(world.stats.spillbackStalls * 10) / 10,
        jammedArms,
        evCompleted: world.stats.evCompleted,
        avgEvTime: avgEvTime !== null ? Math.round(avgEvTime * 10) / 10 : null,
      };
    }

    recordHistory() {
      const a = this.computeSummary(this.adaptive);
      const t = this.computeSummary(this.traditional);
      this.history.push({
        t: Math.round(this.adaptive.simTime),
        aQueue: a.queuedCount,
        tQueue: t.queuedCount,
        aWait: a.avgWait,
        tWait: t.avgWait,
        aCleared: a.cleared,
        tCleared: t.cleared,
      });
      if (this.history.length > 90) this.history.shift();
    }
  }

  return {
    VEHICLE_CLASSES,
    ARM_ANGLES,
    JUNCTION_GRAPH,
    JUNCTION_MAP,
    SCENARIOS,
    params,
    defaultParams,
    oppositeExitArm,
    getApproachMetrics,
    computeAdaptivePressure,
    DualSimulation,
  };
})();
