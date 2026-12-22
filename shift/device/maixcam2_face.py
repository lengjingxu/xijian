#!/usr/bin/env python3
"""MaixCAM2 (松果 CAM) 板端人脸检测与特征提取。

沿用 maixcam2_capture.py 的相机/模型占用约定：
  - 以 O_EXCL 创建 /maixapp/modelbest/run/busy，已有标记一律拒绝且不删除；
  - finally 中只删除自己 PID 写入的标记；
  - 相机读完立刻 close()；
  - 输出人脸框、label/score 与 512 维 embedding JSON。

支持两种输入：
  - 默认打开相机取一帧（需要相机空闲）；
  - --image PATH 直接对板上图片推理（无真人时可测空画面/照片）。
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import time
from pathlib import Path

BUSY = Path(os.environ.get("MODELBEST_BUSY_FILE", "/maixapp/modelbest/run/busy"))
FIRMWARE = Path("/boot/ver")
AE_SETTLE_S = 1.0
CAPTURE_TIMEOUT_S = 4.0
DEFAULT_DETECT = "/root/models/yolo11s_face.mud"
DEFAULT_FEATURE = "/root/models/insghtface_webface_r50.mud"


class FaceError(RuntimeError):
    def __init__(self, code: str, detail: str = ""):
        super().__init__(code if not detail else f"{code}: {detail}")
        self.code = code
        self.detail = detail


def read_boot_firmware() -> str:
    try:
        return FIRMWARE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def read_maixpy_version() -> str:
    try:
        import maix

        return str(getattr(maix, "__version__", "") or "")
    except Exception:
        return ""


def read_mem_available_kb() -> int | None:
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def read_temp_mc() -> int | None:
    for path in (
        Path("/sys/class/thermal/thermal_zone0/temp"),
        Path("/sys/devices/virtual/thermal/thermal_zone0/temp"),
    ):
        try:
            return int(path.read_text(encoding="utf-8").strip())
        except (OSError, ValueError):
            continue
    return None


def acquire_busy() -> dict:
    """原子认领 busy 文件。已有标记（无论新旧）一律不删，先报告占用。"""
    if BUSY.exists():
        raise FaceError("busy", "existing marker")
    BUSY.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(str(BUSY), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except FileExistsError:
        raise FaceError("busy", "marker appeared during acquire") from None
    try:
        os.write(fd, str(os.getpid()).encode("ascii"))
    finally:
        os.close(fd)
    return {"busy_acquired": True, "busy_pid": os.getpid()}


def release_busy() -> bool:
    """只清理自己写入且 PID 仍匹配的标记。"""
    try:
        if BUSY.read_text(encoding="utf-8").strip() != str(os.getpid()):
            return False
        BUSY.unlink()
        return True
    except OSError:
        return False


def open_camera(width: int, height: int):
    from maix import camera, image

    try:
        cam = camera.Camera(width, height, image.Format.FMT_RGB888, fps=5)
    except TypeError:
        cam = camera.Camera(width, height, image.Format.FMT_RGB888)
    try:
        cam.set_fps(30)
        try:
            from maix._maix.camera import AeMode

            cam.exp_mode(AeMode.Auto)
        except Exception:
            pass
    except Exception:
        pass
    return cam


def grab_settled(cam, settle: float = AE_SETTLE_S, timeout: float = CAPTURE_TIMEOUT_S):
    started = time.monotonic()
    img = None
    frames = 0
    while time.monotonic() - started <= settle + timeout:
        try:
            frame = cam.read(block=False)
        except TypeError:
            frame = cam.read()
        if frame is None:
            time.sleep(0.005)
            continue
        frames += 1
        if time.monotonic() - started >= settle:
            img = frame.copy()
            break
        time.sleep(0.01)
    if img is None:
        raise FaceError("no_frame", f"frames={frames}")
    return img, frames, round(time.monotonic() - started, 3)


def pool_reset() -> bool:
    try:
        from maix import comm

        comm.send_req_resp(
            comm.CommBase.MSG_CUSTOM,
            {"cmd": "reset_pool", "params": {}},
            timeout=1000,
        )
    except Exception:
        return False
    return True


def capture_frame(width: int, height: int):
    cam = None
    closed = False
    frames = 0
    settle_s = None
    try:
        try:
            cam = open_camera(width, height)
        except Exception as first:
            pool_reset()
            time.sleep(0.3)
            try:
                cam = open_camera(width, height)
            except Exception:
                raise first from None
        img, frames, settle_s = grab_settled(cam)
        captured_at_ms = int(time.time() * 1000)
    finally:
        if cam is not None:
            try:
                cam.close()
                closed = True
            except Exception:
                closed = False
            cam = None
    return img, {
        "source": "camera",
        "camera_closed": closed,
        "frames": frames,
        "settle_s": settle_s,
        "captured_at_ms": captured_at_ms,
    }


def load_image(path: str):
    from maix import image

    target = Path(path)
    if not target.exists():
        raise FaceError("image_missing", path)
    return image.load(str(target)), {
        "source": "image",
        "image_path": str(target),
        "camera_closed": None,
        "captured_at_ms": int(time.time() * 1000),
    }


def ensure_recognizer(detect_model: str, feature_model: str):
    from maix import nn

    for path in (detect_model, feature_model):
        if not Path(path).exists():
            raise FaceError("model_missing", path)
    return nn.FaceRecognizer(
        detect_model=detect_model,
        feature_model=feature_model,
        dual_buff=True,
    )


def detect_faces(recognizer, img, conf: float, iou: float, compare: float, get_face: bool):
    """运行识别；首帧或 NPU 预热可能出现 0 结果，重试一次。"""
    faces = []
    attempts = 0
    for attempt in range(2):
        attempts = attempt + 1
        try:
            faces = recognizer.recognize(img, conf, iou, compare, True, get_face)
        except Exception:
            faces = []
        if len(faces) > 0:
            break
    return faces, attempts


def face_to_dict(face, labels, include_embedding: bool, digits: int = 6) -> dict:
    class_id = int(getattr(face, "class_id", 0))
    label = labels[class_id] if 0 <= class_id < len(labels) else f"class_{class_id}"
    feature = getattr(face, "feature", None)
    embedding = None
    if include_embedding and feature is not None:
        try:
            embedding = [round(float(value), digits) for value in feature]
        except Exception:
            embedding = None
    try:
        score = float(getattr(face, "score", 0.0))
    except Exception:
        score = 0.0
    return {
        "x": int(face.x),
        "y": int(face.y),
        "w": int(face.w),
        "h": int(face.h),
        "score": round(score, 6),
        "class_id": class_id,
        "label": label,
        "known": class_id != 0,
        "embedding": embedding,
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="MaixCAM2 人脸检测与特征提取")
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--image", default="", help="对指定图片推理（不打开相机）")
    parser.add_argument("--detect-model", default=DEFAULT_DETECT)
    parser.add_argument("--feature-model", default=DEFAULT_FEATURE)
    parser.add_argument("--conf", type=float, default=0.5)
    parser.add_argument("--iou", type=float, default=0.45)
    parser.add_argument("--compare", type=float, default=0.85)
    parser.add_argument("--faces", default="", help="可选：加载板端人脸库 .bin")
    parser.add_argument("--save-faces", default="", help="可选：把识别结果人脸库保存到路径")
    parser.add_argument("--enroll", default="", help="可选：把第一个未知人脸登记为该标签")
    parser.add_argument("--no-embedding", action="store_true")
    parser.add_argument("--digits", type=int, default=6)
    parser.add_argument("--get-face", action="store_true", help="同时拷贝人脸小图（更慢）")
    args = parser.parse_args(argv)

    base = {
        "ok": False,
        "hostname": socket.gethostname(),
        "firmware": read_boot_firmware(),
        "maixpy": read_maixpy_version(),
        "pid": os.getpid(),
        "busy_acquired": False,
        "busy_released": False,
        "busy_exists_before": BUSY.exists(),
        "mem_available_kb_before": read_mem_available_kb(),
        "temp_mc_before": read_temp_mc(),
        "started_at_ms": int(time.time() * 1000),
    }
    busy_owned = False
    cam_closed = None
    img = None
    try:
        busy = acquire_busy()
        busy_owned = True
        base.update(busy)
        if args.image:
            img, info = load_image(args.image)
        else:
            img, info = capture_frame(args.width, args.height)
            cam_closed = info.get("camera_closed")
        base.update(info)
        if img is None:
            raise FaceError("no_frame", "capture returned none")
        recognizer = ensure_recognizer(args.detect_model, args.feature_model)
        labels = list(getattr(recognizer, "labels", ["unknown"]))
        base["model_input"] = {
            "width": int(recognizer.input_width()),
            "height": int(recognizer.input_height()),
        }
        if args.faces:
            if Path(args.faces).exists():
                base["faces_file"] = args.faces
                try:
                    result = recognizer.load_faces(args.faces)
                    base["faces_loaded"] = str(result)
                    labels = list(getattr(recognizer, "labels", labels))
                except Exception as exc:
                    base["faces_load_error"] = type(exc).__name__
            else:
                base["faces_load_error"] = "missing"
        faces, attempts = detect_faces(
            recognizer, img, args.conf, args.iou, args.compare, args.get_face
        )
        base["detect_attempts"] = attempts
        base["width"] = int(img.width())
        base["height"] = int(img.height())
        records = [
            face_to_dict(face, labels, not args.no_embedding, max(0, min(9, args.digits)))
            for face in faces
        ]
        if args.enroll:
            for face, record in zip(faces, records):
                if record["class_id"] == 0:
                    try:
                        result = recognizer.add_face(face, args.enroll)
                        base["enrolled"] = {"label": args.enroll, "result": str(result)}
                    except Exception as exc:
                        base["enroll_error"] = type(exc).__name__
                    break
            labels = list(getattr(recognizer, "labels", labels))
            for record in records:
                if 0 <= record["class_id"] < len(labels):
                    record["label"] = labels[record["class_id"]]
        if args.save_faces:
            try:
                result = recognizer.save_faces(args.save_faces)
                base["faces_saved"] = {"path": args.save_faces, "result": str(result)}
            except Exception as exc:
                base["faces_save_error"] = type(exc).__name__
        base["labels"] = list(getattr(recognizer, "labels", labels))
        base["count"] = len(records)
        base["faces"] = records
        base["ok"] = True
    except FaceError as exc:
        base["error"] = exc.code
        base["detail"] = exc.detail
    except Exception as exc:
        base["error"] = type(exc).__name__
        base["detail"] = str(exc)[:160]
    finally:
        if busy_owned:
            base["busy_released"] = release_busy()
        base["busy_exists_after"] = BUSY.exists()
        base["mem_available_kb_after"] = read_mem_available_kb()
        base["temp_mc_after"] = read_temp_mc()
        base["finished_at_ms"] = int(time.time() * 1000)
        if cam_closed is not None:
            base["camera_closed"] = cam_closed

    print("XIJIAN_FACE_JSON " + json.dumps(base, ensure_ascii=False, separators=(",", ":")), flush=True)
    return 0 if base.get("ok") else 2


if __name__ == "__main__":
    raise SystemExit(main())
