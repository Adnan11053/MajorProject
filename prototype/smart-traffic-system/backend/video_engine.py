"""
Live video feed manager & synthetic traffic-video generator from approach images.
Handles persistent per-(junction, arm) media, MP4 synthesis with moving traffic
and emergency-vehicle exit progression, continuous stream playback, and MJPEG output.
"""
from __future__ import annotations

import base64
import io
import os
import shutil
import threading
import time
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import cv2
import numpy as np
from PIL import Image

MEDIA_ROOT = Path(__file__).parent / "media_store"
MEDIA_ROOT.mkdir(parents=True, exist_ok=True)


class ArmStream:
    """Holds media, live frame buffer, and playback state for one (junction_id, arm)."""

    def __init__(self, jid: str, arm: str):
        self.jid = jid
        self.arm = arm
        self.media_dir = MEDIA_ROOT / jid / arm
        self.media_dir.mkdir(parents=True, exist_ok=True)

        self.source_type: str = "none"         # "none" | "image" | "video" | "generated"
        self.image_path: Optional[Path] = None
        self.video_path: Optional[Path] = None
        self.frame_timeline: List[dict] = []   # optional cached per-frame detections for smooth playback
        self.frame_idx: int = 0
        self.total_frames: int = 0
        self.fps: float = 5.0
        self.latest_annotated_jpeg: Optional[bytes] = None
        self.latest_result: Optional[dict] = None
        self.lock = threading.Lock()


class VideoEngine:
    def __init__(self, coordinator, detect_fn: Callable, annotate_fn: Callable):
        self.coordinator = coordinator
        self.detect_fn = detect_fn
        self.annotate_fn = annotate_fn
        self.streams: Dict[Tuple[str, str], ArmStream] = {}
        self.lock = threading.Lock()
        self._worker_thread: Optional[threading.Thread] = None
        self._stop_event = threading.Event()
        self.active_junction_id: str = "churchgate"

        # Pre-initialize streams for all junctions in coordinator
        for jid, ctrl in self.coordinator.controllers.items():
            for arm in ctrl.arms:
                self.streams[(jid, arm)] = ArmStream(jid, arm)

    def get_stream(self, jid: str, arm: str) -> Optional[ArmStream]:
        return self.streams.get((jid, arm))

    def _apply_result_to_controller(self, jid: str, arm: str, res: dict, media_type: str) -> None:
        ctrl = self.coordinator.get_controller(jid)
        if not ctrl:
            return
        ctrl.update_state(
            arm,
            vehicle_count=res.get("vehicle_count", 0),
            queue_length=float(res.get("weighted_score", 0.0)),
            emergency_vehicle_present=bool(res.get("has_emergency", False)),
            class_counts=res.get("class_counts", {}),
            has_media=True,
            media_type=media_type,
        )

    def _overlay_signal_badge(self, jpeg_bytes: bytes, jid: str, arm: str) -> bytes:
        """Draw live OPEN/CLOSED signal badge on top-left of JPEG frame."""
        ctrl = self.coordinator.get_controller(jid)
        if not ctrl:
            return jpeg_bytes
        arr = np.frombuffer(jpeg_bytes, dtype=np.uint8)
        frame = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if frame is None:
            return jpeg_bytes

        active_arm = next(iter(ctrl.current_phase.movements)) if ctrl.current_phase else None
        is_green = active_arm == arm and ctrl.phase_state == "green"
        is_all_red = active_arm == arm and ctrl.phase_state == "all_red"
        color = (153, 211, 52) if is_green else ((36, 191, 251) if is_all_red else (113, 113, 248))
        label = f"{arm}: {'OPEN' if is_green else ('WAIT' if is_all_red else 'CLOSED')}"
        cv2.rectangle(frame, (6, 6), (138, 30), (15, 20, 27), -1)
        cv2.rectangle(frame, (6, 6), (138, 30), color, 2)
        cv2.putText(frame, label, (12, 23), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 2, cv2.LINE_AA)
        ok, buf = cv2.imencode(".jpg", frame, [cv2.IMWRITE_JPEG_QUALITY, 82])
        return buf.tobytes() if ok else jpeg_bytes

    def handle_image_upload(self, jid: str, arm: str, raw_bytes: bytes, filename: str) -> dict:
        stream = self.get_stream(jid, arm)
        if not stream:
            raise ValueError(f"Unknown junction/arm {jid}:{arm}")

        img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
        img_path = stream.media_dir / "source.jpg"
        img.save(img_path, format="JPEG", quality=92)

        res = self.detect_fn(img, fast=False)
        ann_b64 = self.annotate_fn(img, res["detections"])
        ann_bytes = base64.b64decode(ann_b64)

        with stream.lock:
            stream.source_type = "image"
            stream.image_path = img_path
            stream.video_path = None
            stream.frame_timeline = []
            stream.frame_idx = 0
            stream.total_frames = 1
            stream.latest_result = res
            stream.latest_annotated_jpeg = ann_bytes

        self._apply_result_to_controller(jid, arm, res, "image")
        res_out = dict(res)
        res_out["annotated_image"] = ann_b64
        res_out["source_type"] = "image"
        return res_out

    def handle_video_upload(self, jid: str, arm: str, raw_bytes: bytes, filename: str, n_keyframes: int = 12) -> dict:
        stream = self.get_stream(jid, arm)
        if not stream:
            raise ValueError(f"Unknown junction/arm {jid}:{arm}")

        suffix = Path(filename).suffix or ".mp4"
        vid_path = stream.media_dir / f"source{suffix}"
        vid_path.write_bytes(raw_bytes)

        cap = cv2.VideoCapture(str(vid_path))
        if not cap.isOpened():
            raise ValueError("Could not decode uploaded video file.")

        total_frames = max(1, int(cap.get(cv2.CAP_PROP_FRAME_COUNT)))
        fps = float(cap.get(cv2.CAP_PROP_FPS) or 15.0)
        step = max(1, total_frames // n_keyframes)

        timeline = []
        peak_res = None
        peak_img = None

        for i in range(n_keyframes):
            f_idx = min(i * step, total_frames - 1)
            cap.set(cv2.CAP_PROP_POS_FRAMES, f_idx)
            ret, frame = cap.read()
            if not ret:
                continue
            pil_img = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
            res = self.detect_fn(pil_img, fast=True)
            ann_b64 = self.annotate_fn(pil_img, res["detections"])
            timeline.append({
                "frame_idx": f_idx,
                "result": res,
                "annotated_jpeg": base64.b64decode(ann_b64),
            })
            if peak_res is None or res["weighted_score"] > peak_res["weighted_score"]:
                peak_res = dict(res)
                peak_res["annotated_image"] = ann_b64
                peak_img = pil_img

        cap.release()
        if not timeline:
            raise ValueError("No readable frames in uploaded video.")

        first = timeline[0]
        with stream.lock:
            stream.source_type = "video"
            stream.video_path = vid_path
            stream.frame_timeline = timeline
            stream.frame_idx = 0
            stream.total_frames = len(timeline)
            stream.fps = 2.0
            stream.latest_result = first["result"]
            stream.latest_annotated_jpeg = first["annotated_jpeg"]

        self._apply_result_to_controller(jid, arm, first["result"], "video")
        return {
            "source_type": "video",
            "frames_sampled": len(timeline),
            "total_frames": total_frames,
            "peak": peak_res,
            **first["result"],
            "annotated_image": base64.b64encode(first["annotated_jpeg"]).decode("utf-8"),
        }

    def generate_traffic_video_from_image(self, jid: str, arm: str) -> Optional[dict]:
        """
        Synthesize a multi-stage running traffic MP4 video from the arm's uploaded image.
        Simulates:
          Stage 1 (frames 0..19): full uploaded scene arriving/moving slightly
          Stage 2 (frames 20..39): vehicles advance; if an emergency vehicle was present,
                                   it exits the lane leaving residual traffic
          Stage 3 (frames 40..59): lighter residual flow / lane clearing
        """
        stream = self.get_stream(jid, arm)
        if not stream or not stream.image_path or not stream.image_path.exists():
            return None

        base_pil = Image.open(stream.image_path).convert("RGB")
        base_res = stream.latest_result or self.detect_fn(base_pil, fast=False)
        w, h = base_pil.size
        base_bgr = cv2.cvtColor(np.array(base_pil), cv2.COLOR_RGB2BGR)

        ev_boxes = [d["bbox"] for d in base_res.get("detections", []) if d["class"] == "emergency_vehicle"]
        all_boxes = [d["bbox"] for d in base_res.get("detections", [])]

        vid_path = stream.media_dir / "generated_traffic.mp4"
        fourcc = cv2.VideoWriter_fourcc(*"mp4v")
        fps = 5.0
        n_frames = 45
        writer = cv2.VideoWriter(str(vid_path), fourcc, fps, (w, h))

        timeline = []
        sample_indices = set(range(0, n_frames, 5))

        for fi in range(n_frames):
            frame = base_bgr.copy()
            progress = fi / max(1, n_frames - 1)

            # Subtle forward lane motion
            shift_y = int(4 * np.sin(fi * 0.45))
            if shift_y != 0:
                M = np.float32([[1, 0, 0], [0, 1, shift_y]])
                frame = cv2.warpAffine(frame, M, (w, h), borderMode=cv2.BORDER_REPLICATE)

            # Stage 2+: if emergency vehicle was present, animate it exiting upward,
            # leaving lighter road/traffic behind so live YOLO sees EV exit!
            if ev_boxes and fi >= 15:
                ev_progress = min(1.0, (fi - 15) / 10.0)
                for bx1, by1, bx2, by2 in ev_boxes:
                    x1, y1, x2, y2 = int(bx1), int(by1), int(bx2), int(by2)
                    bw, bh = max(1, x2 - x1), max(1, y2 - y1)
                    patch = base_bgr[max(0, y1):min(h, y2), max(0, x1):min(w, x2)].copy()
                    # Clear original EV location to neutral asphalt
                    cv2.rectangle(frame, (x1, y1), (x2, y2), (56, 62, 70), -1)
                    cv2.line(frame, ((x1 + x2) // 2, y1), ((x1 + x2) // 2, y2), (90, 96, 105), 2)
                    # Move EV upward until it exits top of frame
                    ny1 = int(y1 - ev_progress * (y2 + 20))
                    ny2 = ny1 + bh
                    if ny2 > 0 and ev_progress < 0.95:
                        sy1 = max(0, -ny1)
                        dy1 = max(0, ny1)
                        dy2 = min(h, ny2)
                        sh = dy2 - dy1
                        if sh > 4 and sy1 + sh <= patch.shape[0]:
                            frame[dy1:dy2, max(0, x1):min(w, x2)] = patch[sy1:sy1 + sh, :min(w, x2) - max(0, x1)]

            # Stage 3 (frames 30+): gradually clear foreground vehicles to simulate green discharge
            if fi >= 30 and all_boxes:
                clear_frac = min(0.65, (fi - 30) / 20.0)
                n_clear = int(len(all_boxes) * clear_frac)
                for bx1, by1, bx2, by2 in all_boxes[:n_clear]:
                    cv2.rectangle(frame, (int(bx1), int(by1)), (int(bx2), int(by2)), (52, 58, 66), -1)

            writer.write(frame)

            if fi in sample_indices:
                pil_f = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
                det_res = self.detect_fn(pil_f, fast=True)
                ann_b64 = self.annotate_fn(pil_f, det_res["detections"])
                timeline.append({
                    "frame_idx": fi,
                    "result": det_res,
                    "annotated_jpeg": base64.b64decode(ann_b64),
                })

        writer.release()

        if not timeline:
            return None

        first = timeline[0]
        with stream.lock:
            stream.source_type = "generated"
            stream.video_path = vid_path
            stream.frame_timeline = timeline
            stream.frame_idx = 0
            stream.total_frames = len(timeline)
            stream.fps = 1.5
            stream.latest_result = first["result"]
            stream.latest_annotated_jpeg = first["annotated_jpeg"]

        self._apply_result_to_controller(jid, arm, first["result"], "generated")
        return {
            "arm": arm,
            "frames": n_frames,
            "keyframes": len(timeline),
            "video_path": str(vid_path),
            "initial": first["result"],
        }

    def replicate_junction_media(self, src_jid: str, target_jids: Optional[List[str]] = None) -> List[str]:
        """Replicate all arm images/videos/timelines from src_jid to connected neighbors (or targets)."""
        src_ctrl = self.coordinator.get_controller(src_jid)
        if not src_ctrl:
            return []

        if target_jids is None:
            target_jids = list({
                link["target_id"] for link in src_ctrl.meta.get("neighbors", {}).values()
            })

        replicated = []
        for dst_jid in target_jids:
            dst_ctrl = self.coordinator.get_controller(dst_jid)
            if not dst_ctrl:
                continue
            src_arms = [a for a in src_ctrl.arms if self.streams[(src_jid, a)].latest_result is not None]
            if not src_arms:
                continue

            for idx, dst_arm in enumerate(dst_ctrl.arms):
                # Map matching arm code if present, else cycle through uploaded arms
                src_arm = dst_arm if dst_arm in src_arms else src_arms[idx % len(src_arms)]
                s_stream = self.streams[(src_jid, src_arm)]
                d_stream = self.streams[(dst_jid, dst_arm)]

                with s_stream.lock, d_stream.lock:
                    d_stream.source_type = s_stream.source_type
                    if s_stream.image_path and s_stream.image_path.exists():
                        dst_img = d_stream.media_dir / "source.jpg"
                        shutil.copy2(s_stream.image_path, dst_img)
                        d_stream.image_path = dst_img
                    if s_stream.video_path and s_stream.video_path.exists():
                        dst_vid = d_stream.media_dir / s_stream.video_path.name
                        shutil.copy2(s_stream.video_path, dst_vid)
                        d_stream.video_path = dst_vid
                    d_stream.frame_timeline = [
                        {
                            "frame_idx": item["frame_idx"],
                            "result": dict(item["result"]),
                            "annotated_jpeg": item["annotated_jpeg"],
                        }
                        for item in s_stream.frame_timeline
                    ]
                    d_stream.frame_idx = 0
                    d_stream.total_frames = s_stream.total_frames
                    d_stream.fps = s_stream.fps
                    d_stream.latest_result = dict(s_stream.latest_result) if s_stream.latest_result else None
                    d_stream.latest_annotated_jpeg = s_stream.latest_annotated_jpeg

                if d_stream.latest_result:
                    self._apply_result_to_controller(dst_jid, dst_arm, d_stream.latest_result, d_stream.source_type)
            replicated.append(dst_jid)

        return replicated

    def start_loop(self) -> None:
        if self._worker_thread and self._worker_thread.is_alive():
            self.coordinator.sim_running = True
            return
        self._stop_event.clear()
        self.coordinator.sim_running = True
        self._worker_thread = threading.Thread(target=self._run_loop, daemon=True)
        self._worker_thread.start()

    def stop_loop(self) -> None:
        self.coordinator.sim_running = False
        self._stop_event.set()

    def _run_loop(self) -> None:
        tick_count = 0
        while not self._stop_event.is_set():
            t0 = time.time()
            if self.coordinator.sim_running:
                tick_count += 1
                # Advance video frames every 2 ticks (~2s per keyframe) for active streams
                if tick_count % 2 == 0:
                    for (jid, arm), stream in self.streams.items():
                        with stream.lock:
                            if stream.frame_timeline:
                                stream.frame_idx = (stream.frame_idx + 1) % len(stream.frame_timeline)
                                kf = stream.frame_timeline[stream.frame_idx]
                                stream.latest_result = kf["result"]
                                stream.latest_annotated_jpeg = kf["annotated_jpeg"]
                                res = kf["result"]
                                mtype = stream.source_type
                            else:
                                res = None
                                mtype = stream.source_type
                        if res is not None:
                            self._apply_result_to_controller(jid, arm, res, mtype)

                self.coordinator.step_all(dt=1.0)

            elapsed = time.time() - t0
            time.sleep(max(0.1, 1.0 - elapsed))

    def get_stream_jpeg(self, jid: str, arm: str) -> Optional[bytes]:
        stream = self.get_stream(jid, arm)
        if not stream:
            return None
        with stream.lock:
            raw = stream.latest_annotated_jpeg
        if raw is None:
            return None
        return self._overlay_signal_badge(raw, jid, arm)
