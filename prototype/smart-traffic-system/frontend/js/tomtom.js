/**
 * tomtom.js
 * TomTom Maps SDK v6 integration:
 *  - Maps all connected South Mumbai junctions + road links
 *  - Clicking any junction marker navigates to that junction
 *  - Fetches Traffic Flow API (speed, free-flow, congestionFactor) & pushes to backend
 */

const TomTomModule = (() => {
  const API_KEY = "Qx47lCBXmLrYwqEm10FHf6lJQtcXiHtM";
  const BACKEND_URL = "http://localhost:5050";
  let _map = null;
  let _markers = {};
  let _refreshTimer = null;
  let _currentJid = "churchgate";
  let _currentLat = 18.9351;
  let _currentLon = 72.8330;
  let _onSelectJunction = null;

  function onSelectJunction(cb) { _onSelectJunction = cb; }

  function _buildNetworkGeoJSON() {
    const features = [];
    const seenPairs = new Set();
    const byId = {};
    MUMBAI_JUNCTIONS.forEach(j => { byId[j.id] = j; });

    MUMBAI_JUNCTIONS.forEach(j => {
      Object.values(j.neighbors || {}).forEach(link => {
        const nbr = byId[link.target_id];
        if (!nbr) return;
        const pair = [j.id, nbr.id].sort().join("--");
        if (seenPairs.has(pair)) return;
        seenPairs.add(pair);
        features.push({
          type: "Feature",
          geometry: {
            type: "LineString",
            coordinates: [[j.lon, j.lat], [nbr.lon, nbr.lat]],
          },
          properties: { pair },
        });
      });
    });
    return { type: "FeatureCollection", features };
  }

  function _renderNetworkMarkers() {
    Object.values(_markers).forEach(m => { try { m.remove(); } catch (e) {} });
    _markers = {};

    MUMBAI_JUNCTIONS.forEach(j => {
      const isActive = j.id === _currentJid;
      const el = document.createElement("div");
      el.className = "tt-jxn-pin";
      el.title = `${j.name} (${j.ways}-way)`;
      el.style.cssText = [
        `width:${isActive ? 18 : 12}px`,
        `height:${isActive ? 18 : 12}px`,
        "border-radius:50%",
        `background:${isActive ? "#34D399" : "#5EA8FF"}`,
        `border:2px solid ${isActive ? "#FFFFFF" : "#0F141B"}`,
        `box-shadow:0 0 ${isActive ? 12 : 4}px ${isActive ? "rgba(52,211,153,.9)" : "rgba(94,168,255,.5)"}`,
        "cursor:pointer",
      ].join(";");

      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (_onSelectJunction) _onSelectJunction(j.id);
      });

      const marker = new tt.Marker({ element: el }).setLngLat([j.lon, j.lat]).addTo(_map);
      _markers[j.id] = marker;
    });
  }

  function initMap(lat, lon, jid = "churchgate") {
    try {
      if (_map) { try { _map.remove(); } catch (e) {} }

      _currentLat = lat;
      _currentLon = lon;
      _currentJid = jid;

      _map = tt.map({
        key:       API_KEY,
        container: "map",
        center:    [lon, lat],
        zoom:      14,
        style: "https://api.tomtom.com/style/1/style/22.2.1-9?map=basic_night&traffic_incidents=incidents_night&traffic_flow=flow_relative0",
      });

      _renderNetworkMarkers();

      _map.on("load", () => {
        try {
          _map.addLayer({
            id:   "tt-flow-overlay",
            type: "raster",
            source: {
              type:     "raster",
              tiles:    [`https://api.tomtom.com/traffic/map/4/tile/flow/relative0/{z}/{x}/{y}.png?key=${API_KEY}`],
              tileSize: 256,
            },
            paint: { "raster-opacity": 0.55 },
          });
        } catch (e) { console.warn("Traffic overlay unavailable:", e); }

        try {
          _map.addSource("south-mumbai-links", {
            type: "geojson",
            data: _buildNetworkGeoJSON(),
          });
          _map.addLayer({
            id: "south-mumbai-corridors",
            type: "line",
            source: "south-mumbai-links",
            paint: {
              "line-color": "#5EA8FF",
              "line-width": 2,
              "line-dasharray": [2, 2],
              "line-opacity": 0.75,
            },
          });
        } catch (e) { console.warn("Corridor overlay unavailable:", e); }
      });

      if (_refreshTimer) clearInterval(_refreshTimer);
      _refreshTimer = setInterval(() => fetchFlow(_currentLat, _currentLon, _currentJid), 60000);
    } catch (err) {
      console.error("TomTom map init failed:", err);
      const mapEl = document.getElementById("map");
      if (mapEl) mapEl.innerHTML = `<div class="map-error">
        <p>Map unavailable — check API key and network connection.</p>
        <code>${err.message}</code></div>`;
    }
  }

  async function fetchFlow(lat, lon, jid = _currentJid) {
    const url = `https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute/10/json?point=${lat},${lon}&key=${API_KEY}`;
    const speedEl    = document.getElementById("tt-speed");
    const freeflowEl = document.getElementById("tt-freeflow");
    const confEl     = document.getElementById("tt-conf");
    const barEl      = document.getElementById("tt-bar");
    const trendEl    = document.getElementById("tt-trend");

    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const f    = data.flowSegmentData;

      const ratio = f.freeFlowSpeed > 0
        ? Math.min(100, Math.round((f.currentSpeed / f.freeFlowSpeed) * 100))
        : 0;

      if (speedEl)    speedEl.textContent    = `${f.currentSpeed} km/h`;
      if (freeflowEl) freeflowEl.textContent = `${f.freeFlowSpeed} km/h`;
      if (confEl)     confEl.textContent     = `${Math.round(f.confidence * 100)}%`;
      if (barEl) {
        barEl.style.width = `${ratio}%`;
        barEl.style.background =
          ratio > 70 ? "#34D399" :
          ratio > 40 ? "#FBBF24" : "#F87171";
      }

      const congestionFactor = ratio < 40 ? 1.3 : ratio < 70 ? 1.0 : 0.85;
      if (trendEl) {
        const icon  = ratio > 70 ? "↑ Free flow" : ratio > 40 ? "~ Moderate" : "↓ Congested";
        trendEl.textContent = `${icon} (${congestionFactor.toFixed(2)}×)`;
        trendEl.className   = `tt-trend ${ratio > 70 ? "go" : ratio > 40 ? "caution" : "critical"}`;
      }

      const payload = { currentSpeed: f.currentSpeed, freeFlowSpeed: f.freeFlowSpeed, ratio, congestionFactor };
      // Push TomTom congestion factor to backend Algorithm.py controller
      if (jid) {
        fetch(`${BACKEND_URL}/api/junction/${jid}/tomtom`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }).catch(() => {});
      }

      return payload;
    } catch (err) {
      if (speedEl) speedEl.textContent = "unavailable";
      if (freeflowEl) freeflowEl.textContent = "—";
      if (confEl) confEl.textContent = "—";
      console.warn("TomTom flow fetch failed:", err);
      return null;
    }
  }

  function panTo(lat, lon, jid = _currentJid) {
    _currentLat = lat;
    _currentLon = lon;
    _currentJid = jid;
    if (_map) {
      _map.flyTo({ center: [lon, lat], zoom: 14.5, speed: 1.4 });
      _renderNetworkMarkers();
    }
    fetchFlow(lat, lon, jid);
  }

  return { initMap, fetchFlow, panTo, onSelectJunction };
})();
