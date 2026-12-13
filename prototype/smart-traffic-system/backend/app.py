#!/usr/bin/env python3
"""
Smart Traffic System — YOLO Detection Backend
Flask server serving vehicle detection using trained best.pt model.
"""
import os
import sys
import io
import base64
import tempfile
import time
import traceback
from pathlib import Path

from flask import Flask, Response, request, jsonify
from flask_cors import CORS
from PIL import Image

from signal_controller import NetworkCoordinator
from video_engine import VideoEngine

# ── locate models ─────────────────────────────────────────────────────────────
SCRIPT_DIR = Path(__file__).parent
MODEL_PATH  = SCRIPT_DIR / ".." / "best.pt"   # sibling of smart-traffic-system/
if not MODEL_PATH.exists():
    MODEL_PATH = SCRIPT_DIR / "best.pt"        # fallback: same dir
MODEL_PATH = MODEL_PATH.resolve()

COCO_MODEL_PATH = (SCRIPT_DIR / "yolov8s.pt").resolve()

# ── class definitions ─────────────────────────────────────────────────────────
CLASS_NAMES   = ["car", "biker", "auto", "truck", "heavy_vehicle", "emergency_vehicle"]
CLASS_TO_ID   = {name: idx for idx, name in enumerate(CLASS_NAMES)}
CLASS_WEIGHTS = {
    "car":               1.0,
    "biker":             0.4,
    "auto":              0.8,
    "truck":             3.0,
    "heavy_vehicle":     3.5,
    "emergency_vehicle": 5.0,   # triggers signal pre-emption on frontend
}

# COCO vehicle class IDs: 2=car, 3=motorcycle, 5=bus, 7=truck
COCO_VEHICLE_CLASSES = [2, 3, 5, 7]
COCO_TO_CLASS = {
    "car":        "car",
    "motorcycle": "biker",
    "bus":        "heavy_vehicle",
    "truck":      "truck",
}

# ── Flask setup ───────────────────────────────────────────────────────────────
app = Flask(__name__)
CORS(app, resources={r"/api/*": {"origins": "*"}})

# lazy-load models
_model = None
_coco_model = None

def get_model():
    global _model
    if _model is None:
        from ultralytics import YOLO
        print(f"[backend] Loading custom model from: {MODEL_PATH}")
        _model = YOLO(str(MODEL_PATH))
        print("[backend] Custom model loaded ✓")
    return _model


def get_coco_model():
    global _coco_model
    if _coco_model is None:
        from ultralytics import YOLO
        weights = str(COCO_MODEL_PATH) if COCO_MODEL_PATH.exists() else "yolov8s.pt"
        print(f"[backend] Loading COCO detector from: {weights}")
        _coco_model = YOLO(weights)
        print("[backend] COCO detector loaded ✓")
    return _coco_model


# ── helpers ───────────────────────────────────────────────────────────────────
def _box_iou(a, b) -> float:
    x1 = max(a[0], b[0])
    y1 = max(a[1], b[1])
    x2 = min(a[2], b[2])
    y2 = min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    if inter <= 0.0:
        return 0.0
    area_a = max(1.0, (a[2] - a[0]) * (a[3] - a[1]))
    area_b = max(1.0, (b[2] - b[0]) * (b[3] - b[1]))
    return inter / (area_a + area_b - inter)


def _is_ambulance_beacon(hsv, box) -> bool:
    """Detect white emergency vehicle body via roof lightbar (red+blue) or single beacon + medical livery."""
    import numpy as np
    x1, y1, x2, y2 = [int(v) for v in box]
    bw, bh = x2 - x1, y2 - y1
    if bw < 24 or bh < 24:
        return False
    crop_hsv = hsv[y1:y2, x1:x2]
    if crop_hsv.size == 0:
        return False
    white_frac = float(np.mean((crop_hsv[:, :, 1] < 65) & (crop_hsv[:, :, 2] > 140)))
    if white_frac < 0.30:
        return False

    def _red_blue_frac(arr):
        if arr.size == 0:
            return 0.0, 0.0
        r = float(np.mean(
            ((arr[:, :, 0] <= 10) | (arr[:, :, 0] >= 165))
            & (arr[:, :, 1] > 110)
            & (arr[:, :, 2] > 100)
        ))
        b = float(np.mean(
            (arr[:, :, 0] >= 100)
            & (arr[:, :, 0] <= 130)
            & (arr[:, :, 1] > 110)
            & (arr[:, :, 2] > 100)
        ))
        return r, b

    # 1) Dual red+blue roof lightbar across top 25%
    top_y2 = y1 + max(1, int(bh * 0.25))
    pad_x = int(bw * 0.12)
    top_hsv = hsv[y1:top_y2, x1 + pad_x:max(x1 + pad_x + 1, x2 - pad_x)]
    red_top, blue_top = _red_blue_frac(top_hsv)
    if red_top >= 0.010 and blue_top >= 0.010:
        return True

    # 2) Single center-roof beacon (top 22%, middle 60% width) + red/blue emergency stripe/cross on body
    roof_y2 = y1 + max(1, int(bh * 0.22))
    rx1 = x1 + int(bw * 0.20)
    rx2 = max(rx1 + 1, x2 - int(bw * 0.20))
    red_roof, blue_roof = _red_blue_frac(hsv[y1:roof_y2, rx1:rx2])

    by1 = y1 + int(bh * 0.25)
    by2 = max(by1 + 1, y1 + int(bh * 0.85))
    bx1 = x1 + int(bw * 0.08)
    bx2 = max(bx1 + 1, x2 - int(bw * 0.08))
    red_body, blue_body = _red_blue_frac(hsv[by1:by2, bx1:bx2])

    if blue_roof >= 0.015 and red_body >= 0.008:
        return True
    if red_roof >= 0.015 and (blue_body >= 0.008 or (white_frac >= 0.45 and red_body >= 0.015)):
        return True
    return False


def _is_auto_rickshaw_visual(hsv, box, img_area: float) -> bool:
    """Detect Indian auto-rickshaw canopy color & compact aspect ratio signature."""
    import numpy as np
    x1, y1, x2, y2 = [int(v) for v in box]
    bw, bh = x2 - x1, y2 - y1
    if bw < 16 or bh < 16:
        return False
    ar = bw / bh
    area_frac = (bw * bh) / max(1.0, img_area)
    if not (0.60 <= ar <= 1.45 and area_frac <= 0.12):
        return False
    top_hsv = hsv[y1:y1 + max(1, int(bh * 0.45)), x1:x2]
    bot_hsv = hsv[y1 + int(bh * 0.50):y2, x1:x2]
    crop_hsv = hsv[y1:y2, x1:x2]
    if top_hsv.size == 0 or bot_hsv.size == 0:
        return False
    yel_top = float(np.mean(
        (top_hsv[:, :, 0] >= 15) & (top_hsv[:, :, 0] <= 38)
        & (top_hsv[:, :, 1] > 70) & (top_hsv[:, :, 2] > 80)
    ))
    grn_bot = float(np.mean(
        (bot_hsv[:, :, 0] >= 38) & (bot_hsv[:, :, 0] <= 88)
        & (bot_hsv[:, :, 1] > 55) & (bot_hsv[:, :, 2] > 35)
    ))
    yel_all = float(np.mean(
        (crop_hsv[:, :, 0] >= 15) & (crop_hsv[:, :, 0] <= 38)
        & (crop_hsv[:, :, 1] > 70) & (crop_hsv[:, :, 2] > 80)
    ))
    return (yel_top >= 0.08 and grn_bot >= 0.10) or (yel_top >= 0.18 and yel_all >= 0.14)


def _custom_crop_matches(custom_model, pil_image: Image.Image, box, use_tta: bool) -> list:
    """Run custom best.pt on a padded crop around box and return overlapping class predictions."""
    w, h = pil_image.size
    x1, y1, x2, y2 = box
    bw, bh = x2 - x1, y2 - y1
    px1, py1 = max(0.0, x1 - bw * 0.20), max(0.0, y1 - bh * 0.20)
    px2, py2 = min(float(w), x2 + bw * 0.20), min(float(h), y2 + bh * 0.20)
    crop = pil_image.crop((px1, py1, px2, py2))
    rc = custom_model.predict(
        source=crop, imgsz=320, conf=0.20, augment=use_tta, verbose=False
    )[0]
    matched = []
    for cb in rc.boxes:
        cx1, cy1, cx2, cy2 = cb.xyxy[0].tolist()
        abs_box = [cx1 + px1, cy1 + py1, cx2 + px1, cy2 + py1]
        if _box_iou(box, abs_box) >= 0.35:
            cid = int(cb.cls[0])
            cname = CLASS_NAMES[cid] if cid < len(CLASS_NAMES) else f"class_{cid}"
            matched.append((cname, float(cb.conf[0])))
    return matched


def run_detect(pil_image: Image.Image, fast: bool = False) -> dict:
    """
    Run hybrid YOLO inference (COCO vehicle proposal + custom best.pt refinement
    and visual auto/emergency cues) on a PIL image.
    """
    import cv2
    import numpy as np
    import torch
    import torchvision

    custom_model = get_model()
    coco_model = get_coco_model()

    w, h = pil_image.size
    img_area = float(w * h)
    np_rgb = np.array(pil_image.convert("RGB"))
    hsv = cv2.cvtColor(np_rgb, cv2.COLOR_RGB2HSV)
    use_tta = not fast

    # 1) Propose vehicle bounding boxes with COCO (handles dense/distant buses, trucks, cars, bikes)
    coco_res = coco_model.predict(
        source=pil_image,
        imgsz=640 if fast else 960,
        conf=0.22,
        augment=use_tta,
        agnostic_nms=True,
        classes=COCO_VEHICLE_CLASSES,
        verbose=False,
    )[0]

    # Run class-agnostic NMS across TTA scales to eliminate duplicate boxes
    raw_boxes = []
    raw_scores = []
    raw_coco_names = []
    for box in coco_res.boxes:
        x1, y1, x2, y2 = box.xyxy[0].tolist()
        bw, bh = x2 - x1, y2 - y1
        if bw < 14 or bh < 14 or (bw / max(1.0, bh)) < 0.25:
            continue
        raw_boxes.append([x1, y1, x2, y2])
        raw_scores.append(float(box.conf[0]))
        raw_coco_names.append(coco_model.names[int(box.cls[0])])

    candidates = []
    if raw_boxes:
        keep_idx = torchvision.ops.nms(
            torch.tensor(raw_boxes, dtype=torch.float32),
            torch.tensor(raw_scores, dtype=torch.float32),
            0.50,
        ).tolist()
        for idx in keep_idx:
            candidates.append((raw_boxes[idx], raw_scores[idx], raw_coco_names[idx]))

    # 2) Also run custom best.pt on full image to catch anything COCO missed
    cust_res = custom_model.predict(source=pil_image, imgsz=640, conf=0.25, verbose=False)[0]

    detections = []
    for box, conf, coco_cls in candidates:
        cls_name = COCO_TO_CLASS.get(coco_cls, "car")
        matched_custom = (
            _custom_crop_matches(custom_model, pil_image, box, use_tta)
            if coco_cls in ("car", "truck", "bus")
            else []
        )

        # Refine class using emergency beacon, auto-rickshaw cues, and custom model crops
        if _is_ambulance_beacon(hsv, box) or any(
            c == "emergency_vehicle" and cf >= 0.30 for c, cf in matched_custom
        ):
            cls_name = "emergency_vehicle"
        elif any(c == "auto" and cf >= 0.30 for c, cf in matched_custom) or (
            coco_cls in ("car", "truck", "bus") and _is_auto_rickshaw_visual(hsv, box, img_area)
        ):
            cls_name = "auto"
        elif coco_cls == "truck" and any(
            c == "heavy_vehicle" and cf >= 0.25 for c, cf in matched_custom
        ):
            cls_name = "heavy_vehicle"

        cls_id = CLASS_TO_ID.get(cls_name, 0)
        weight = CLASS_WEIGHTS.get(cls_name, 1.0)
        detections.append({
            "class": cls_name,
            "class_id": cls_id,
            "confidence": round(conf, 3),
            "weight": weight,
            "bbox": [round(v, 1) for v in box],
        })

    # Merge full-image custom detections (and upgrade overlapping COCO boxes if custom sees emergency_vehicle)
    for cb in cust_res.boxes:
        cbox = cb.xyxy[0].tolist()
        cid = int(cb.cls[0])
        cname = CLASS_NAMES[cid] if cid < len(CLASS_NAMES) else f"class_{cid}"
        cconf = float(cb.conf[0])
        overlapping = [d for d in detections if _box_iou(cbox, d["bbox"]) > 0.35]
        if overlapping:
            if cname == "emergency_vehicle" and cconf >= 0.25:
                for d in overlapping:
                    d["class"] = "emergency_vehicle"
                    d["class_id"] = CLASS_TO_ID["emergency_vehicle"]
                    d["weight"] = CLASS_WEIGHTS["emergency_vehicle"]
                    d["confidence"] = round(max(d["confidence"], cconf), 3)
            continue
        weight = CLASS_WEIGHTS.get(cname, 1.0)
        detections.append({
            "class": cname,
            "class_id": cid,
            "confidence": round(cconf, 3),
            "weight": weight,
            "bbox": [round(v, 1) for v in cbox],
        })

    class_counts = {}
    weighted_score = 0.0
    has_emergency = False
    for det in detections:
        cname = det["class"]
        class_counts[cname] = class_counts.get(cname, 0) + 1
        weighted_score += det["weight"]
        if cname == "emergency_vehicle":
            has_emergency = True

    return {
        "detections": detections,
        "class_counts": class_counts,
        "vehicle_count": len(detections),
        "weighted_score": round(weighted_score, 2),
        "has_emergency": has_emergency,
        "image_size": [w, h],
    }


def annotate_image(pil_image: Image.Image, detections: list) -> str:
    """Draw bounding boxes on image, return base64-encoded JPEG."""
    from PIL import ImageDraw, ImageFont

    img = pil_image.copy().convert("RGB")
    draw = ImageDraw.Draw(img)

    COLOR_MAP = {
        "car":               "#34D399",
        "biker":             "#60A5FA",
        "auto":              "#A78BFA",
        "truck":             "#FBBF24",
        "heavy_vehicle":     "#F87171",
        "emergency_vehicle": "#FF0000",
    }

    font_size = max(11, int(min(img.width, img.height) / 36))
    font = None
    for font_candidate in [
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "C:/Windows/Fonts/arialbd.ttf",
        "C:/Windows/Fonts/consolab.ttf",
    ]:
        try:
            font = ImageFont.truetype(font_candidate, font_size)
            break
        except Exception:
            continue
    if font is None:
        font = ImageFont.load_default()

    for det in detections:
        x1, y1, x2, y2 = det["bbox"]
        color = COLOR_MAP.get(det["class"], "#E7ECF2")
        lw    = max(2, int(min(img.width, img.height) / 180))
        draw.rectangle([x1, y1, x2, y2], outline=color, width=lw)

        label = f"{det['class']} {int(det['confidence']*100)}%"
        ty = max(0, y1 - font_size - 4)
        bbox_text = draw.textbbox((x1, ty), label, font=font)
        draw.rectangle(bbox_text, fill=color)
        draw.text((x1, ty), label, fill="#0B0F14", font=font)

    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=85)
    return base64.b64encode(buf.getvalue()).decode("utf-8")


def pil_from_file_bytes(data: bytes, filename: str = "") -> Image.Image:
    """Open PIL image from raw bytes."""
    return Image.open(io.BytesIO(data)).convert("RGB")


# ── routes ────────────────────────────────────────────────────────────────────
@app.route("/api/status", methods=["GET"])
def status():
    model_loaded = _model is not None
    return jsonify({
        "status": "ok",
        "model_loaded": model_loaded,
        "model_path": str(MODEL_PATH),
        "classes": CLASS_NAMES,
        "class_weights": CLASS_WEIGHTS,
    })


@app.route("/api/preload", methods=["POST"])
def preload():
    """Force-load the model (call once on startup to warm up)."""
    try:
        get_model()
        return jsonify({"status": "ok", "message": "Model loaded successfully."})
    except Exception as e:
        return jsonify({"status": "error", "message": str(e)}), 500


@app.route("/api/detect/image", methods=["POST"])
def detect_image():
    """
    Detect vehicles in an uploaded image.
    Accepts: multipart/form-data with field 'file'
    Returns: JSON with detections + base64-annotated image
    """
    if "file" not in request.files:
        return jsonify({"error": "No file field in request"}), 400

    f = request.files["file"]
    try:
        img = pil_from_file_bytes(f.read(), f.filename)
    except Exception as e:
        return jsonify({"error": f"Could not decode image: {e}"}), 400

    try:
        result = run_detect(img)
        result["annotated_image"] = annotate_image(img, result["detections"])
        result["source_type"] = "image"
        return jsonify(result)
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


@app.route("/api/detect/video", methods=["POST"])
def detect_video():
    """
    Sample N frames from an uploaded video and return peak + per-frame results.
    Accepts: multipart/form-data with field 'file'
    Query param: frames (default 10)
    """
    if "file" not in request.files:
        return jsonify({"error": "No file field in request"}), 400

    f        = request.files["file"]
    n_frames = int(request.args.get("frames", 10))

    # Save to temp file (cv2 needs a real path)
    suffix = Path(f.filename).suffix or ".mp4"
    try:
        with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
            tmp_path = tmp.name
            f.save(tmp_path)
    except Exception as e:
        return jsonify({"error": f"Could not save video: {e}"}), 500

    try:
        import cv2
        cap = cv2.VideoCapture(tmp_path)
        if not cap.isOpened():
            return jsonify({"error": "Could not open video file. Ensure OpenCV supports this codec."}), 400

        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        if total_frames < 1:
            total_frames = n_frames  # fallback for streams
        fps     = cap.get(cv2.CAP_PROP_FPS) or 25
        step    = max(1, total_frames // n_frames)

        frame_results = []
        peak_result   = None

        for i in range(n_frames):
            frame_idx = min(i * step, total_frames - 1)
            cap.set(cv2.CAP_PROP_POS_FRAMES, frame_idx)
            ret, frame = cap.read()
            if not ret:
                continue
            frame_rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            pil_img   = Image.fromarray(frame_rgb)
            res       = run_detect(pil_img, fast=True)
            res["frame_index"] = frame_idx
            res["timestamp_s"] = round(frame_idx / fps, 2)

            # annotate only peak frame
            if peak_result is None or res["weighted_score"] > peak_result["weighted_score"]:
                peak_result = res
                peak_result["annotated_image"] = annotate_image(pil_img, res["detections"])

            frame_results.append({
                "frame_index":    res["frame_index"],
                "timestamp_s":    res["timestamp_s"],
                "vehicle_count":  res["vehicle_count"],
                "weighted_score": res["weighted_score"],
                "class_counts":   res["class_counts"],
                "has_emergency":  res["has_emergency"],
            })

        cap.release()

        return jsonify({
            "source_type":    "video",
            "frames_sampled": len(frame_results),
            "total_frames":   total_frames,
            "frame_results":  frame_results,
            "peak":           peak_result,
        })

    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500
    finally:
        try:
            os.unlink(tmp_path)
        except Exception:
            pass


# ── main ──────────────────────────────────────────────────────────────────────
coordinator = NetworkCoordinator()
video_engine = VideoEngine(coordinator, run_detect, annotate_image)


@app.route("/api/network", methods=["GET"])
def api_network():
    """Return full connected South Mumbai junction network + live controller states."""
    return jsonify(coordinator.get_network_summary())


@app.route("/api/junction/<jid>", methods=["GET"])
def api_junction(jid: str):
    """Return live controller state, pressures, timers, and arms for one junction."""
    ctrl = coordinator.get_controller(jid)
    if not ctrl:
        return jsonify({"error": f"Unknown junction: {jid}"}), 404
    with coordinator.lock:
        coordinator._sync_downstream_queues()
        snap = ctrl.get_snapshot()
        snap["sim_running"] = coordinator.sim_running
        return jsonify(snap)


@app.route("/api/junction/<jid>/upload/<arm>", methods=["POST"])
def api_junction_upload(jid: str, arm: str):
    """Upload image or video for a specific (junction, arm) and persist it."""
    if "file" not in request.files:
        return jsonify({"error": "No file field in request"}), 400
    f = request.files["file"]
    raw = f.read()
    mime = (f.mimetype or "").split("/")[0]
    ext = Path(f.filename or "").suffix.lower()
    is_video = mime == "video" or ext in {".mp4", ".avi", ".mov", ".mkv", ".webm"}
    try:
        if is_video:
            res = video_engine.handle_video_upload(jid, arm, raw, f.filename or "feed.mp4")
        else:
            res = video_engine.handle_image_upload(jid, arm, raw, f.filename or "feed.jpg")
        with coordinator.lock:
            coordinator._sync_downstream_queues()
            ctrl = coordinator.get_controller(jid)
            if ctrl:
                ctrl.log_event(
                    f"Uploaded {res.get('source_type')} on {arm} ({res.get('vehicle_count', 0)} vehicles, w:{res.get('weighted_score', 0)})",
                    "info",
                )
        return jsonify(res)
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


@app.route("/api/junction/<jid>/generate_video", methods=["POST"])
def api_junction_generate_video(jid: str):
    """Generate running traffic MP4 videos from all uploaded approach images of a junction."""
    ctrl = coordinator.get_controller(jid)
    if not ctrl:
        return jsonify({"error": f"Unknown junction: {jid}"}), 404
    body = request.get_json(silent=True) or {}
    replicate = bool(body.get("replicate", False))
    auto_start = bool(body.get("auto_start", True))

    generated = []
    try:
        for arm in ctrl.arms:
            out = video_engine.generate_traffic_video_from_image(jid, arm)
            if out:
                generated.append(out)
        if not generated:
            return jsonify({"error": "Upload at least one approach image first."}), 400

        ctrl.log_event(f"Generated running traffic videos for {len(generated)} approach(es)", "info")
        replicated = []
        if replicate:
            replicated = video_engine.replicate_junction_media(jid)
            if replicated:
                ctrl.log_event(f"Replicated feeds to {len(replicated)} connected junction(s)", "info")

        if auto_start:
            video_engine.start_loop()

        return jsonify({
            "status": "ok",
            "generated": generated,
            "replicated_to": replicated,
            "sim_running": coordinator.sim_running,
        })
    except Exception as e:
        traceback.print_exc()
        return jsonify({"error": str(e)}), 500


@app.route("/api/junction/<jid>/replicate", methods=["POST"])
def api_junction_replicate(jid: str):
    """Replicate a junction's uploaded images/videos to connected neighbors or all junctions."""
    ctrl = coordinator.get_controller(jid)
    if not ctrl:
        return jsonify({"error": f"Unknown junction: {jid}"}), 404
    body = request.get_json(silent=True) or {}
    target_scope = body.get("scope", "neighbors")
    targets = list(coordinator.controllers.keys()) if target_scope == "all" else None
    if targets and jid in targets:
        targets.remove(jid)
    replicated = video_engine.replicate_junction_media(jid, target_jids=targets)
    if not replicated:
        return jsonify({"error": "Upload at least one image/video on this junction first."}), 400
    ctrl.log_event(f"Replicated traffic feeds to {', '.join(replicated)}", "info")
    return jsonify({"status": "ok", "replicated_to": replicated})


@app.route("/api/junction/<jid>/tomtom", methods=["POST"])
def api_junction_tomtom(jid: str):
    """Update TomTom macro flow speed & congestion weight for a junction."""
    ctrl = coordinator.get_controller(jid)
    if not ctrl:
        return jsonify({"error": f"Unknown junction: {jid}"}), 404
    data = request.get_json(silent=True) or {}
    with coordinator.lock:
        ctrl.tomtom_data = {
            "current_speed": data.get("currentSpeed"),
            "free_flow_speed": data.get("freeFlowSpeed"),
            "ratio": data.get("ratio", 100),
            "congestion_factor": float(data.get("congestionFactor", 1.0)),
            "updated_at": time.strftime("%H:%M:%S"),
        }
    return jsonify({"status": "ok", "tomtom": ctrl.tomtom_data})


@app.route("/api/junction/<jid>/params", methods=["POST"])
def api_junction_params(jid: str):
    """Update controller timing parameters for a junction."""
    ctrl = coordinator.get_controller(jid)
    if not ctrl:
        return jsonify({"error": f"Unknown junction: {jid}"}), 404
    data = request.get_json(silent=True) or {}
    with coordinator.lock:
        if "min_green_sec" in data:
            ctrl.params.min_green_sec = max(3.0, float(data["min_green_sec"]))
        if "max_green_sec" in data:
            ctrl.params.max_green_sec = max(ctrl.params.min_green_sec + 5.0, float(data["max_green_sec"]))
        if "w_max_wait_sec" in data:
            ctrl.params.w_max_wait_sec = max(15.0, float(data["w_max_wait_sec"]))
    return jsonify({"status": "ok"})


@app.route("/api/network/sim/start", methods=["POST"])
def api_sim_start():
    video_engine.start_loop()
    return jsonify({"status": "ok", "sim_running": True})


@app.route("/api/network/sim/stop", methods=["POST"])
def api_sim_stop():
    video_engine.stop_loop()
    return jsonify({"status": "ok", "sim_running": False})


@app.route("/api/frame/<jid>/<arm>", methods=["GET"])
def api_frame(jid: str, arm: str):
    """Return latest annotated JPEG frame for an arm."""
    jpeg = video_engine.get_stream_jpeg(jid, arm)
    if jpeg is None:
        return jsonify({"error": "No frame available"}), 404
    return Response(jpeg, mimetype="image/jpeg", headers={"Cache-Control": "no-store"})


@app.route("/api/stream/<jid>/<arm>", methods=["GET"])
def api_stream(jid: str, arm: str):
    """Live MJPEG stream of annotated video frames with OPEN/CLOSED signal badge."""
    def gen():
        while True:
            jpeg = video_engine.get_stream_jpeg(jid, arm)
            if jpeg is not None:
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n\r\n" + jpeg + b"\r\n"
                )
            time.sleep(0.5)

    return Response(gen(), mimetype="multipart/x-mixed-replace; boundary=frame")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 5050))
    print(f"[backend] Starting on http://localhost:{port}")
    print(f"[backend] Model path: {MODEL_PATH}")
    # Pre-load models on startup so first detection is fast
    try:
        get_model()
        get_coco_model()
    except Exception as e:
        print(f"[backend] WARNING: Model preload failed: {e}")
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
