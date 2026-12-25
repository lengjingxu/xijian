#!/usr/bin/env python3
"""MaixCAM2 (松果 CAM) 单帧原生采集。

由席间实机适配器经 SSH 调起，也可用 MaixPy helper 的 run 直接运行。
只读写 /maixapp/modelbest/run/busy，不改预装目录和系统配置；不读取任何凭证。
相机独占：先 Camera 后取帧，取完立刻 close()，再交付 JPEG。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import socket
import sys
import time
from pathlib import Path

BUSY = Path(os.environ.get("MODELBEST_BUSY_FILE", "/maixapp/modelbest/run/busy"))
FIRMWARE = Path("/boot/ver")
AE_SETTLE_S = 1.2
CAPTURE_TIMEOUT_S = 4.0


class CaptureError(RuntimeError):
    def __init__(self, code: str, detail: str = ""):
        super().__init__(code if not detail else f"{code}: {detail}")
        self.code = code
        self.detail = detail


def read_boot_firmware() -> str:
    try:
        return FIRMWARE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def read_mem_available_kb() -> int | None:
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1])
    except (OSError, ValueError, IndexError):
        pass
    return None


def read_maixpy_version() -> str:
    try:
        import maix

        return str(getattr(maix, "__version__", "") or "")
    except Exception:
        return ""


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
        raise CaptureError("busy", "existing marker")
    BUSY.parent.mkdir(parents=True, exist_ok=True)
    try:
        fd = os.open(str(BUSY), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
    except FileExistsError:
        raise CaptureError("busy", "marker appeared during acquire") from None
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
    # set_fps 会把曝光切到手动并拉高增益，立刻恢复自动曝光（见预装应用 camera_feed）。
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
    first = None
    frames = 0
    img = None
    while time.monotonic() - started <= settle + timeout:
        try:
            frame = cam.read(block=False)
        except TypeError:
            frame = cam.read()
        if frame is None:
            time.sleep(0.005)
            continue
        frames += 1
        elapsed = time.monotonic() - started
        if first is None:
            first = frame
            continue
        if elapsed >= settle:
            img = frame
            break
        time.sleep(0.01)
    if img is None:
        raise CaptureError("no_frame", f"frames={frames}")
    return img, frames, round(time.monotonic() - started, 3)


def pool_reset():
    """vi init 失败后释放残留的媒体池，再重试一次打开相机（尽力而为，不保证 vendor 支持）。"""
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


def capture_once(width: int, height: int, quality: int, reopen_check: bool, local_seat=False) -> tuple[bytes, dict]:
    cam = None
    closed = False
    frames = 0
    settle_s = None
    reopened_closed = None
    try:
        try:
            cam = open_camera(width, height)
        except Exception as first:
            if local_seat:
                # Never reset a shared pool or remove a different owner's marker.
                detail = str(first).lower()
                if any(x in detail for x in ("busy", "occupied", "in use")):
                    raise
                if not any(x in detail for x in ("vi init", "vi_init", "vi open", "init vi",
                                                  "vi failed", "vi module", "pool", "0x800b")):
                    raise
                if BUSY.read_text().strip() != str(os.getpid()):
                    raise
                for path in Path("/proc").glob("[0-9]*/comm"):
                    if path.exists() and any(k in path.read_text().lower() for k in
                                             ("camera", "rtsp", "video", "capture", "map_")):
                        raise
            else:
                pool_reset()
            time.sleep(0.3)
            if local_seat and BUSY.read_text().strip() != str(os.getpid()):
                raise
            try:
                cam = open_camera(width, height)
            except Exception:
                raise first from None
        img, frames, settle_s = grab_settled(cam)
        captured_at_ms = int(time.time() * 1000)
        jpg = img.to_jpeg(quality)
        data = bytes(jpg.to_bytes())
        w, h = img.width(), img.height()
    finally:
        if cam is not None:
            try:
                cam.close()
                closed = True
            except Exception:
                closed = False
            cam = None
    if not data:
        raise CaptureError("empty_jpeg")
    if not (data[:2] == b"\xff\xd8" and data[-2:] == b"\xff\xd9"):
        raise CaptureError("invalid_jpeg")
    if reopen_check:
        # 只有调试时才做一次重开，验证 close 后 AX media pool 可再次初始化。
        second = None
        try:
            second = open_camera(width, height)
            grab_settled(second, settle=0.3, timeout=2.0)
        finally:
            if second is not None:
                try:
                    second.close()
                    reopened_closed = True
                except Exception:
                    reopened_closed = False
    return data, {
        "camera_closed": closed,
        "reopen_closed": reopened_closed,
        "frames": frames,
        "settle_s": settle_s,
        "width": w,
        "height": h,
        "captured_at_ms": captured_at_ms,
        "sha256": hashlib.sha256(data).hexdigest(),
        "bytes": len(data),
        "quality": quality,
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="MaixCAM2 单帧采集")
    parser.add_argument("--width", type=int, default=640)
    parser.add_argument("--height", type=int, default=480)
    parser.add_argument("--quality", type=int, default=80)
    parser.add_argument("--out", default="")
    parser.add_argument("--emit", action="store_true", help="在 stdout 输出 BEGIN/END 二进制帧")
    parser.add_argument("--reopen-check", action="store_true")
    parser.add_argument("--local-seat", action="store_true")
    args = parser.parse_args(argv)

    base = {
        "ok": False,
        "hostname": socket.gethostname(),
        "boot_id_sha256": hashlib.sha256(Path("/proc/sys/kernel/random/boot_id").read_bytes()).hexdigest(),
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
    data = b""
    busy_owned = False
    try:
        busy = acquire_busy()
        busy_owned = True
        base.update(busy)
        data, info = capture_once(args.width, args.height, args.quality, args.reopen_check, args.local_seat)
        base.update(info)
        base["ok"] = True
    except CaptureError as exc:
        base["error"] = exc.code
        base["detail"] = exc.detail
    except Exception as exc:  # 板端异常保留短类型，避免输出敏感信息
        base["error"] = type(exc).__name__
        base["detail"] = str(exc)[:160]
    finally:
        if busy_owned:
            base["busy_released"] = release_busy()
        base["busy_exists_after"] = BUSY.exists()
        base["mem_available_kb_after"] = read_mem_available_kb()
        base["temp_mc_after"] = read_temp_mc()
        base["finished_at_ms"] = int(time.time() * 1000)

    if data and base.get("ok"):
        out = args.out
        if out:
            try:
                Path(out).parent.mkdir(parents=True, exist_ok=True)
                Path(out).write_bytes(data)
                base["saved"] = out
            except OSError as exc:
                base["save_error"] = type(exc).__name__

    line = json.dumps(base, ensure_ascii=False, separators=(",", ":"))
    if args.emit and base.get("ok"):
        sys.stdout.flush()
        sys.stdout.buffer.write(f"XIJIAN_CAPTURE_BEGIN {line}\n".encode("utf-8"))
        sys.stdout.buffer.write(base64.b64encode(data) + b"\n")
        sys.stdout.buffer.write(b"\nXIJIAN_CAPTURE_END\n")
        sys.stdout.buffer.flush()
    else:
        print("XIJIAN_CAPTURE_JSON " + line, flush=True)
    return 0 if base.get("ok") else 2


if __name__ == "__main__":
    raise SystemExit(main())
