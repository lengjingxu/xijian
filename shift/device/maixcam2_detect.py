#!/usr/bin/env python3
"""MaixCAM2 (松果 CAM) 单帧 YOLO 端侧检测。

由席间实机适配器经 SSH 调起，复用 maixcam2_capture.py 的 busy 约定：
O_EXCL 申请 /maixapp/modelbest/run/busy、只删自己的 PID、finally 释放、相机 close。
先在相机打开时完成端侧检测，再把同一张稳定帧编码成 JPEG 交付；这样回调里
仍持有相机帧上下文，不会出现 close 后图像内容失效导致的漏检/误检。

输出一行 XIJIAN_DETECT_JSON，结构：
{"ok":true,"detector":"yolo11n","conf_th":0.18,"iou_th":0.45,
 "objects":[{"label":"person","class_id":0,"score":0.83,"x":..,"y":..,"w":..,"h":..,"roi":true}],
"width":640,"height":480,"detect_ms":9,"objects_count":3,
 "camera_closed":true,"busy_acquired":true,"busy_released":true,...}
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import socket
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import maixcam2_capture as cap  # noqa: E402
except ModuleNotFoundError:
    import capture as cap  # noqa: E402

DEFAULT_MODELS = (
    ("yolo11n", "/root/models/yolo11n.mud", "YOLO11"),
    ("yolo26n", "/root/models/yolo26n.mud", "YOLO26"),
)


def _camera_frames(cam, settle: float, timeout: float, fps: float):
    """抓若干稳定帧，保留最后一帧作为交付/检测帧。"""
    started = time.monotonic()
    frames = 0
    last = None
    while time.monotonic() - started <= settle + timeout:
        try:
            frame = cam.read(block=False)
        except TypeError:
            frame = cam.read()
        if frame is None:
            time.sleep(0.005)
            continue
        frames += 1
        last = frame
        if time.monotonic() - started >= settle:
            return last, frames, round(time.monotonic() - started, 3)
        time.sleep(max(0.01, 1.0 / max(fps, 1.0)))
    return last, frames, round(time.monotonic() - started, 3)


def _scan_frames(cam, det, conf_th: float, iou_th: float, roi, settle: float, scan_seconds: float, max_frames: int = 20):
    """稳定后扫多帧实时检测。跳到板端 NPU 上下文最稳：边读边检会偶发 0 检出，
    所以检测放在采集循环内，检出即停并返回该帧；未检出则返回最后一帧。"""
    started = time.monotonic()
    frames = 0
    last = None
    scanned = 0
    detect_seconds = 0.0
    deadline = started + settle + scan_seconds
    while time.monotonic() < deadline:
        try:
            frame = cam.read(block=False)
        except TypeError:
            frame = cam.read()
        if frame is None:
            time.sleep(0.005)
            continue
        frames += 1
        last = frame
        if time.monotonic() - started < settle:
            time.sleep(0.01)
            continue
        scanned += 1
        tick = time.monotonic()
        objects = _detect(det, frame, conf_th, iou_th, roi)
        detect_seconds += time.monotonic() - tick
        if objects:
            return frame, objects, frames, scanned, round(time.monotonic() - started, 3), detect_seconds
        if scanned >= max_frames:
            break
        time.sleep(0.01)
    return last, [], frames, scanned, round(time.monotonic() - started, 3), detect_seconds


def _load_detector(nn, detector: str):
    wanted = detector.lower()
    for name, model_path, cls_name in DEFAULT_MODELS:
        if name == wanted:
            if not Path(model_path).exists():
                raise cap.CaptureError("model_missing", model_path)
            cls = getattr(nn, cls_name, None)
            if cls is None:
                raise cap.CaptureError("detector_unsupported", name)
            return name, cls(model=model_path)
    raise cap.CaptureError("detector_invalid", detector)


def _detect(det, img, conf_th: float, iou_th: float, roi):
    labels = det.labels
    raw = det.detect(img, conf_th=conf_th, iou_th=iou_th)
    objects = []
    for obj in raw:
        class_id = int(obj.class_id)
        label = str(labels[class_id]) if 0 <= class_id < len(labels) else str(class_id)
        entry = {
            "label": label,
            "class_id": class_id,
            "score": round(float(obj.score), 4),
            "x": int(obj.x),
            "y": int(obj.y),
            "w": int(obj.w),
            "h": int(obj.h),
        }
        if roi is not None:
            x0, y0, x1, y1 = roi
            cx = entry["x"] + entry["w"] / 2
            cy = entry["y"] + entry["h"] / 2
            entry["roi"] = x0 <= cx <= x1 and y0 <= cy <= y1
        objects.append(entry)
    objects.sort(key=lambda item: -item["score"])
    return objects


def _preview(img, objects, out: str):
    """可选标注图，调试用；写失败不影响检测结果。"""
    try:
        for item in objects[:20]:
            img.draw_rect(item["x"], item["y"], item["w"], item["h"])
            img.draw_string(item["x"], item["y"], f'{item["label"]} {item["score"]:.2f}')
        jpg = img.to_jpeg(80)
        Path(out).write_bytes(bytes(jpg.to_bytes()))
        return out
    except Exception:
        return None


def _detect_multi(det, img, conf_th: float, iou_th: float, roi, passes: int = 3):
    """同一稳定帧多次检测并合并去重（NPU 帧上下文/量化抖动会让单次检测偶发漏检）。"""
    merged = []
    for _ in range(max(1, passes)):
        for item in _detect(det, img, conf_th, iou_th, roi):
            duplicate = False
            for existing in merged:
                if existing["class_id"] != item["class_id"]:
                    continue
                inter_x = max(0, min(existing["x"] + existing["w"], item["x"] + item["w"]) - max(existing["x"], item["x"]))
                inter_y = max(0, min(existing["y"] + existing["h"], item["y"] + item["h"]) - max(existing["y"], item["y"]))
                inter = inter_x * inter_y
                union = existing["w"] * existing["h"] + item["w"] * item["h"] - inter
                iou = inter / union if union > 0 else 0
                if iou >= 0.55:
                    if item["score"] > existing["score"]:
                        existing.update(item)
                    existing["seen"] = existing.get("seen", 1) + 1
                    duplicate = True
                    break
            if not duplicate:
                item = dict(item)
                item["seen"] = 1
                merged.append(item)
    merged.sort(key=lambda item: -item["score"])
    return merged


def detect_once(
    width: int,
    height: int,
    quality: int,
    detector: str,
    conf_th: float,
    iou_th: float,
    settle: float,
    timeout: float,
    fps: float,
    roi,
    passes: int = 3,
    scan_seconds: float = 1.2,
):
    from maix import camera, image, nn

    cam = None
    closed = False
    frames = 0
    settle_s = None
    detect_ms = 0
    objects = []
    scanned = 0
    detector_name = None
    captured_at_ms = int(time.time() * 1000)
    jpg_bytes = b""
    preview_path = None
    try:
        try:
            cam = cap.open_camera(width, height)
        except Exception as first:
            cap.pool_reset()
            time.sleep(0.3)
            try:
                cam = cap.open_camera(width, height)
            except Exception:
                raise first from None
        detector_name, det = _load_detector(nn, detector)
        img, objects, frames, scanned, settle_s, scan_detect_s = _scan_frames(
            cam, det, conf_th, iou_th, roi, settle, scan_seconds
        )
        if img is None:
            raise cap.CaptureError("no_frame", f"frames={frames}")
        started = time.monotonic()
        if not objects:
            objects = _detect_multi(det, img, conf_th, iou_th, roi, passes=passes)
        detect_ms = round((scan_detect_s + time.monotonic() - started) * 1000, 2)
        captured_at_ms = int(time.time() * 1000)
        jpg = img.to_jpeg(quality)
        jpg_bytes = bytes(jpg.to_bytes())
    finally:
        if cam is not None:
            try:
                cam.close()
                closed = True
            except Exception:
                closed = False
            cam = None
    if roi is not None:
        width_ = width if width > 0 else 640
        height_ = height if height > 0 else 480
        if not (0 <= roi[0] < roi[2] <= width_ and 0 <= roi[1] < roi[3] <= height_):
            raise cap.CaptureError("roi_invalid", str(roi))
    return jpg_bytes, {
        "camera_closed": closed,
        "frames": frames,
        "settle_s": settle_s,
        "width": width,
        "height": height,
        "captured_at_ms": captured_at_ms,
        "detector": detector_name,
        "conf_th": conf_th,
        "iou_th": iou_th,
        "detect_ms": detect_ms,
        "scanned": scanned,
        "objects": objects,
        "objects_count": len(objects),
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="MaixCAM2 单帧 YOLO 端侧检测")
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--quality", type=int, default=80)
    parser.add_argument("--detector", default=os.environ.get("XIJIAN_DETECTOR", "yolo11n"))
    parser.add_argument("--conf", type=float, default=0.18)
    parser.add_argument("--iou", type=float, default=0.45)
    parser.add_argument("--settle", type=float, default=cap.AE_SETTLE_S)
    parser.add_argument("--timeout", type=float, default=cap.CAPTURE_TIMEOUT_S)
    parser.add_argument("--fps", type=float, default=5.0)
    parser.add_argument("--passes", type=int, default=3, help="同一稳定帧重复检测次数（合并去重）")
    parser.add_argument("--scan", type=float, default=1.2, help="稳定后实时扫描检测秒数")
    parser.add_argument("--roi", default="", help="x0,y0,x1,y1 像素 ROI，用于标记对象是否落在桌区")
    parser.add_argument("--out", default="", help="JPEG 保存路径（可选）")
    parser.add_argument("--emit", action="store_true", help="在 stdout 输出 BEGIN/END 二进制帧")
    parser.add_argument("--preview", default="", help="标注图保存路径（可选）")
    args = parser.parse_args(argv)

    roi = None
    if args.roi:
        try:
            roi = tuple(int(v) for v in args.roi.split(","))
            if len(roi) != 4:
                raise ValueError
        except ValueError:
            print(
                "XIJIAN_DETECT_JSON "
                + json.dumps({"ok": False, "error": "roi_invalid", "detail": args.roi}),
                flush=True,
            )
            return 2

    base = {
        "ok": False,
        "hostname": socket.gethostname(),
        "firmware": cap.read_boot_firmware(),
        "maixpy": cap.read_maixpy_version(),
        "pid": os.getpid(),
        "busy_acquired": False,
        "busy_released": False,
        "busy_exists_before": cap.BUSY.exists(),
        "mem_available_kb_before": cap.read_mem_available_kb(),
        "temp_mc_before": cap.read_temp_mc(),
        "started_at_ms": int(time.time() * 1000),
    }
    data = b""
    busy_owned = False
    try:
        busy = cap.acquire_busy()
        busy_owned = True
        base.update(busy)
        data, info = detect_once(
            args.width,
            args.height,
            args.quality,
            args.detector,
            args.conf,
            args.iou,
            args.settle,
            args.timeout,
            args.fps,
            roi,
            args.passes,
            args.scan,
        )
        base.update(info)
        base["sha256"] = cap.hashlib.sha256(data).hexdigest()
        base["bytes"] = len(data)
        base["quality"] = args.quality
        base["ok"] = True
    except cap.CaptureError as exc:
        base["error"] = exc.code
        base["detail"] = exc.detail
    except Exception as exc:  # 板端异常保留短类型
        base["error"] = type(exc).__name__
        base["detail"] = str(exc)[:160]
    finally:
        if busy_owned:
            base["busy_released"] = cap.release_busy()
        base["busy_exists_after"] = cap.BUSY.exists()
        base["mem_available_kb_after"] = cap.read_mem_available_kb()
        base["temp_mc_after"] = cap.read_temp_mc()
        base["finished_at_ms"] = int(time.time() * 1000)

    if data and base.get("ok") and args.out:
        try:
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            Path(args.out).write_bytes(data)
            base["saved"] = args.out
        except OSError as exc:
            base["save_error"] = type(exc).__name__

    line = json.dumps(base, ensure_ascii=False, separators=(",", ":"))
    if args.emit and base.get("ok") and data:
        sys.stdout.flush()
        sys.stdout.buffer.write(f"XIJIAN_DETECT_BEGIN {line}\n".encode("utf-8"))
        sys.stdout.buffer.write(base64.b64encode(data) + b"\n")
        sys.stdout.buffer.write(b"\nXIJIAN_DETECT_END\n")
        sys.stdout.buffer.flush()
    else:
        print("XIJIAN_DETECT_JSON " + line, flush=True)
    return 0 if base.get("ok") else 2


if __name__ == "__main__":
    raise SystemExit(main())
