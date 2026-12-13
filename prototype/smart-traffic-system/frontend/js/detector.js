/**
 * detector.js
 * Handles file upload → persistent per-junction backend YOLO detection & live stream delivery.
 * Backend: Flask server at localhost:5050
 */

const Detector = (() => {
  const BACKEND_URL = "http://localhost:5050";
  let _backendAvailable = null;
  let _onResult = null;
  let _onProgress = null;
  let _activeJunctionId = "churchgate";

  function setActiveJunction(jid) { _activeJunctionId = jid; }
  function onResult(cb)   { _onResult   = cb; }
  function onProgress(cb) { _onProgress = cb; }

  function progress(code, msg) {
    if (_onProgress) _onProgress(code, msg);
  }

  async function checkBackend() {
    try {
      const res = await fetch(`${BACKEND_URL}/api/status`, { signal: AbortSignal.timeout(3000) });
      _backendAvailable = res.ok;
    } catch (e) { _backendAvailable = false; }
    return _backendAvailable;
  }

  async function processFile(code, file) {
    const available = await checkBackend();
    if (!available) {
      progress(code, `⚠ Backend offline — start app.py first`);
      showBackendOfflineWarning();
      return;
    }

    const fd = new FormData();
    fd.append("file", file);
    const jid = _activeJunctionId;
    const isVideo = (file.type || "").startsWith("video/");
    progress(code, isVideo ? "Sampling & indexing video feed…" : "Running YOLO detection…");

    try {
      const res = await fetch(`${BACKEND_URL}/api/junction/${jid}/upload/${code}`, {
        method: "POST",
        body: fd,
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        progress(code, `Detection failed: ${err.error || res.status}`);
        return;
      }
      const data = await res.json();
      deliverResult(jid, code, file.name, data.source_type || (isVideo ? "video" : "image"), data);
    } catch (e) {
      progress(code, `Error: ${e.message}`);
    }
  }

  function deliverResult(jid, code, filename, type, raw) {
    const result = {
      jid,
      code,
      filename,
      source_type:     type,
      vehicle_count:   raw.vehicle_count   ?? 0,
      weighted_score:  raw.weighted_score  ?? 0,
      class_counts:    raw.class_counts    ?? {},
      detections:      raw.detections      ?? [],
      has_emergency:   raw.has_emergency   ?? false,
      annotated_image: raw.annotated_image ?? null,
    };

    if (result.annotated_image) {
      displayAnnotatedImage(code, result.annotated_image);
    }

    const msg = type === "video" || type === "generated"
      ? `Live stream ready — ${result.vehicle_count} vehicles, w:${result.weighted_score.toFixed(1)}`
      : `Done — ${result.vehicle_count} vehicles, w:${result.weighted_score.toFixed(1)}`;
    progress(code, msg);

    if (_onResult) _onResult(code, result);
  }

  function displayAnnotatedImage(code, base64Jpeg) {
    const wrap = document.getElementById(`canvas-wrap-${code}`);
    const canvas = document.getElementById(`canvas-${code}`);
    const streamImg = document.getElementById(`stream-img-${code}`);
    if (!wrap || !canvas) return;
    wrap.style.display = "block";
    if (streamImg) streamImg.style.display = "none";
    canvas.style.display = "block";

    const img = new Image();
    img.onload = () => {
      canvas.width  = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0);
    };
    img.src = `data:image/jpeg;base64,${base64Jpeg}`;
  }

  function showLiveStream(jid, code) {
    const wrap = document.getElementById(`canvas-wrap-${code}`);
    const canvas = document.getElementById(`canvas-${code}`);
    const streamImg = document.getElementById(`stream-img-${code}`);
    if (!wrap || !streamImg) return;
    wrap.style.display = "block";
    if (canvas) canvas.style.display = "none";
    streamImg.style.display = "block";
    const targetSrc = `${BACKEND_URL}/api/stream/${jid}/${code}?t=${Date.now()}`;
    if (!streamImg.dataset.jid || streamImg.dataset.jid !== `${jid}:${code}` || streamImg.dataset.live !== "1") {
      streamImg.src = targetSrc;
      streamImg.dataset.jid = `${jid}:${code}`;
      streamImg.dataset.live = "1";
    }
  }

  function showSnapshotFrame(jid, code) {
    const wrap = document.getElementById(`canvas-wrap-${code}`);
    const canvas = document.getElementById(`canvas-${code}`);
    const streamImg = document.getElementById(`stream-img-${code}`);
    if (!wrap || !streamImg) return;
    wrap.style.display = "block";
    if (canvas) canvas.style.display = "none";
    streamImg.style.display = "block";
    streamImg.dataset.live = "0";
    streamImg.src = `${BACKEND_URL}/api/frame/${jid}/${code}?t=${Date.now()}`;
  }

  function showBackendOfflineWarning() {
    const existing = document.getElementById("backend-warning");
    if (existing) return;
    const banner = document.createElement("div");
    banner.id = "backend-warning";
    banner.className = "backend-offline-banner";
    banner.innerHTML = `
      <div class="boff-icon">⚡</div>
      <div>
        <strong>Detection backend not running</strong><br>
        Start <code>prototype/smart-traffic-system/backend/app.py</code> on port 5050
      </div>
      <button onclick="this.parentElement.remove()" class="boff-close">✕</button>
    `;
    document.body.prepend(banner);
  }

  return {
    BACKEND_URL,
    setActiveJunction,
    processFile,
    onResult,
    onProgress,
    checkBackend,
    displayAnnotatedImage,
    showLiveStream,
    showSnapshotFrame,
  };
})();
