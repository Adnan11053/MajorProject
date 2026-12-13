/**
 * junction.js
 * Dynamic N-way SVG junction renderer (supports 4-way, 5-way, 6-way junctions).
 * Shows live open/closed signal states, approach counts/weights, downstream spillback,
 * and clickable directional neighbor links to traverse connected junctions.
 */

const JunctionRenderer = (() => {
  const COLORS = {
    road:     "#1E2631",
    surface:  "#252E3A",
    dash:     "#2A3441",
    text:     "#E7ECF2",
    dimText:  "#8B96A5",
    go:       "#34D399",
    caution:  "#FBBF24",
    critical: "#F87171",
    accent:   "#5EA8FF",
  };

  // Angle in SVG degrees where 0 = East (right), -90 = North (up), 90 = South (down), 180 = West (left)
  const ARM_ANGLES = {
    N:  -90,
    NE: -45,
    E:    0,
    SE:  45,
    S:   90,
    SW: 135,
    W:  180,
    NW: -135,
  };

  const DIR_ARROWS = {
    N: "↑", NE: "↗", E: "→", SE: "↘",
    S: "↓", SW: "↙", W: "←", NW: "↖",
  };

  let _onNavigate = null;
  function onNavigate(cb) { _onNavigate = cb; }

  function render(container, arms = ["N", "E", "S", "W"], neighbors = {}) {
    container.innerHTML = "";

    const wrapper = document.createElement("div");
    wrapper.className = "junction-stage";

    const W = 440, H = 440, CX = 220, CY = 220;
    const ROAD = arms.length >= 6 ? 76 : (arms.length === 5 ? 84 : 96);
    const R_HUB = ROAD * 0.62;
    const ARM_LEN = 166;
    const ns = "http://www.w3.org/2000/svg";

    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("id", "junction-svg");
    svg.style.cssText = "width:100%;max-width:460px;height:auto;display:block;margin:0 auto;";

    const g = (tag, attrs = {}) => {
      const el = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      return el;
    };

    // Arrowhead def
    const defs = g("defs");
    const marker = g("marker", {
      id: "arrowhead", markerWidth: 6, markerHeight: 6, refX: 3, refY: 3, orient: "auto",
    });
    marker.appendChild(g("polygon", { points: "0 0, 6 3, 0 6", fill: "#4A5568" }));
    defs.appendChild(marker);
    svg.appendChild(defs);

    // 1. Draw all road rectangles first (rotated from CX, CY along +X then rotated to angle)
    arms.forEach(code => {
      const ang = ARM_ANGLES[code] ?? 0;
      const roadGrp = g("g", { transform: `translate(${CX},${CY}) rotate(${ang})` });
      roadGrp.appendChild(g("rect", {
        x: 0, y: -ROAD / 2, width: ARM_LEN, height: ROAD, fill: COLORS.road, rx: 4,
      }));
      roadGrp.appendChild(g("line", {
        x1: R_HUB + 14, y1: 0, x2: ARM_LEN - 8, y2: 0,
        stroke: COLORS.dash, "stroke-width": 2, "stroke-dasharray": "7 7",
      }));
      // Crosswalk stripes near hub
      for (let sy = -ROAD / 2 + 6; sy < ROAD / 2 - 8; sy += 16) {
        roadGrp.appendChild(g("rect", {
          x: R_HUB + 2, y: sy, width: 9, height: 10, fill: "#2D3A4A", rx: 1,
        }));
      }
      svg.appendChild(roadGrp);
    });

    // 2. Central intersection hub
    svg.appendChild(g("circle", { cx: CX, cy: CY, r: R_HUB + 4, fill: COLORS.surface, stroke: COLORS.dash, "stroke-width": 1.5 }));
    svg.appendChild(g("circle", { cx: CX, cy: CY, r: 17, fill: "#131922", stroke: COLORS.dash, "stroke-width": 1 }));
    const cTxt = g("text", {
      x: CX, y: CY + 4, "text-anchor": "middle", "font-size": 9,
      "font-family": "IBM Plex Mono, monospace", fill: COLORS.dimText,
    });
    cTxt.textContent = `${arms.length}-WAY`;
    svg.appendChild(cTxt);

    // 3. Per-arm stop bars, traffic lights, flow arrows, and upright labels
    arms.forEach(code => {
      const ang = ARM_ANGLES[code] ?? 0;
      const rad = (ang * Math.PI) / 180;
      const armGrp = g("g", { transform: `translate(${CX},${CY}) rotate(${ang})` });

      // Stop-line gate bar (colored by OPEN/CLOSED signal state)
      armGrp.appendChild(g("rect", {
        x: R_HUB + 14, y: -ROAD / 2 + 2, width: 10, height: ROAD - 4, rx: 3,
        fill: COLORS.critical, id: `bar-${code}`,
      }));

      // Incoming flow arrow pointing toward intersection center
      armGrp.appendChild(g("line", {
        x1: ARM_LEN - 26, y1: 0, x2: R_HUB + 30, y2: 0,
        stroke: COLORS.dimText, "stroke-width": 1.5, "stroke-dasharray": "4 4",
        id: `arrow-${code}`, "marker-end": "url(#arrowhead)",
      }));

      // Traffic signal housing beside the arm
      const tlX = R_HUB + 12;
      const tlY = ROAD / 2 + 5;
      armGrp.appendChild(g("rect", {
        x: tlX, y: tlY, width: 28, height: 12, rx: 3,
        fill: "#131922", stroke: COLORS.dash, "stroke-width": 1,
      }));
      armGrp.appendChild(g("circle", { cx: tlX + 5,  cy: tlY + 6, r: 3.8, fill: COLORS.critical, id: `sig-red-${code}`,   opacity: 1 }));
      armGrp.appendChild(g("circle", { cx: tlX + 14, cy: tlY + 6, r: 3.8, fill: COLORS.caution,  id: `sig-amb-${code}`,   opacity: 0.2 }));
      armGrp.appendChild(g("circle", { cx: tlX + 23, cy: tlY + 6, r: 3.8, fill: COLORS.go,       id: `sig-green-${code}`, opacity: 0.2 }));

      svg.appendChild(armGrp);

      // Upright vehicle count & weight labels placed along the arm axis
      const lblDist = ARM_LEN + 24;
      const lx = CX + Math.cos(rad) * lblDist;
      const ly = CY + Math.sin(rad) * lblDist;

      const badge = g("text", {
        x: lx, y: ly - 10, "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace", "font-size": 10, "font-weight": 600,
        fill: COLORS.accent,
      });
      badge.textContent = code;
      svg.appendChild(badge);

      const countText = g("text", {
        x: lx, y: ly + 6, "text-anchor": "middle",
        "font-family": "Space Grotesk, sans-serif", "font-size": 16, "font-weight": 700,
        fill: COLORS.text, id: `count-${code}`,
      });
      countText.textContent = "0";
      svg.appendChild(countText);

      const scoreText = g("text", {
        x: lx, y: ly + 19, "text-anchor": "middle",
        "font-family": "IBM Plex Mono, monospace", "font-size": 9,
        fill: COLORS.dimText, id: `score-${code}`,
      });
      scoreText.textContent = "w:0.0";
      svg.appendChild(scoreText);
    });

    wrapper.appendChild(svg);

    // 4. Directional neighbor navigation bar around the diagram
    const navEntries = Object.entries(neighbors || {});
    if (navEntries.length > 0) {
      const navRow = document.createElement("div");
      navRow.className = "junction-nav-row";
      navEntries.forEach(([armCode, link]) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn btn-ghost btn-sm junction-nav-btn";
        btn.title = `Scroll / go ${armCode} to ${link.label}`;
        btn.innerHTML = `<span class="jnav-dir">${DIR_ARROWS[armCode] || armCode}</span> <span>${armCode}: ${link.label}</span>`;
        btn.addEventListener("click", () => {
          if (_onNavigate) _onNavigate(link.target_id);
        });
        navRow.appendChild(btn);
      });
      wrapper.appendChild(navRow);
    }

    container.appendChild(wrapper);
    return svg;
  }

  function updateArm(code, { vehicle_count = 0, weighted_score = 0, downstream_queue = 0 }) {
    const ct = document.getElementById(`count-${code}`);
    if (ct) ct.textContent = vehicle_count;
    const sc = document.getElementById(`score-${code}`);
    if (sc) {
      sc.textContent = downstream_queue > 0.5
        ? `w:${weighted_score.toFixed(1)} dn:${downstream_queue.toFixed(0)}`
        : `w:${weighted_score.toFixed(1)}`;
    }
  }

  function setSignalState(code, state) {
    const redEl   = document.getElementById(`sig-red-${code}`);
    const ambEl   = document.getElementById(`sig-amb-${code}`);
    const greenEl = document.getElementById(`sig-green-${code}`);
    const barEl   = document.getElementById(`bar-${code}`);
    if (barEl) {
      const barColor =
        state === "green" ? COLORS.go :
        state === "amber" || state === "all_red" ? COLORS.caution : COLORS.critical;
      barEl.setAttribute("fill", barColor);
    }
    if (!redEl) return;
    redEl.setAttribute("opacity",   state === "red" ? 1 : 0.2);
    ambEl.setAttribute("opacity",   state === "amber" || state === "all_red" ? 1 : 0.2);
    greenEl.setAttribute("opacity", state === "green" ? 1 : 0.2);
  }

  return { render, updateArm, setSignalState, onNavigate };
})();
