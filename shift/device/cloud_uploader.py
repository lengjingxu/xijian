#!/usr/bin/env python3
"""MaixCAM2 主动上传器（板端常驻原型）。

复用 maixcam2_capture.py 的 busy 互斥与原生取帧；只把授权桌区的帧、设备遥测和
可选人脸摘要用 HTTPS POST 到云端 /ingest，不再依赖 Mac Mini / PC 反向 SSH。
断网时帧落本地缓存，按退避重传；不打印 token，缓存目录权限 0700、文件 0600。
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import random
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import maixcam2_capture as cap
except ModuleNotFoundError:  # 板端按文件名安装时
    import capture as cap

DEFAULT_TABLES = {
    "T01": [0.08, 0.55, 0.26, 0.34],
    "T02": [0.30, 0.55, 0.26, 0.34],
    "T03": [0.52, 0.55, 0.26, 0.34],
    "T04": [0.72, 0.55, 0.26, 0.34],
}


def sha256hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def encode_frame(jpeg: bytes, *, table: str, visit: str, at_ms: int, seq: int,
                 width: int, height: int, crop=None, face=None, telemetry=None,
                 device="maixcam2") -> dict:
    if not jpeg.startswith(b"\xff\xd8"):
        raise ValueError("不是 JPEG")
    return {
        "table": table,
        "visit": visit,
        "device": device,
        "telemetry": telemetry or {},
        "face": face,
        "frame": {
            "jpeg": base64.b64encode(jpeg).decode("ascii"),
            "sha256": sha256hex(jpeg),
            "at": int(at_ms),
            "seq": int(seq),
            "width": int(width),
            "height": int(height),
            "crop": crop,
        },
    }


class Uploader:
    def __init__(self, base_url: str, token: str, device_id: str, cache_dir: str,
                 tables: dict, timeout: float = 8.0, fetch=urllib.request.urlopen):
        self.base_url = base_url.rstrip("/") + "/"
        self.token = token
        self.device_id = device_id
        self.cache_dir = Path(cache_dir)
        self.cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.tables = tables
        self.timeout = timeout
        self.fetch = fetch
        self._busy = False
        self._seq = int(time.time() * 1000)

    def _url(self, path: str) -> str:
        return self.base_url + path.lstrip("/")

    def _post(self, path: str, payload: dict) -> dict:
        data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode()
        req = urllib.request.Request(
            self._url(path), data=data, method="POST",
            headers={
                "Authorization": "Bearer " + self.token,
                "X-Device-Id": self.device_id,
                "Content-Type": "application/json",
            },
        )
        with self.fetch(req, timeout=self.timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def _cache_path(self, payload: dict) -> Path:
        return self.cache_dir / ("%s-%s.json" % (payload["table"], payload["frame"]["sha256"][:16]))

    def _save_cache(self, payload: dict) -> Path:
        path = self._cache_path(payload)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
        return path

    def upload(self, payload: dict, *, cache: bool = True) -> dict:
        if self._busy:
            raise RuntimeError("busy: 已有上传正在进行")
        self._busy = True
        try:
            if cache:
                self._save_cache(payload)
            return self._post("/ingest", payload)
        finally:
            self._busy = False

    def heartbeat(self, extra: dict | None = None) -> dict:
        return self._post("/ingest/heartbeat", extra or {})

    def drain_cache(self, max_items: int = 10) -> int:
        """断网重传：按文件名顺序重放本地缓存，成功即删，失败保留。"""
        sent = 0
        for path in sorted(self.cache_dir.glob("*.json"))[:max_items]:
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
                self._post("/ingest", payload)
                path.unlink()
                sent += 1
            except Exception:
                break
        return sent

    def capture_and_upload(self, table: str, visit: str, *, width=640, height=480,
                           quality=80, face=None, crop=None) -> dict:
        if table not in self.tables:
            raise ValueError("桌号未授权")
        if self._busy:
            raise RuntimeError("busy")
        self._busy = True
        try:
            # 复用 maixcam2_capture 的 O_EXCL busy 与相机 close 约定，不重复实现。
            busy = cap.acquire_busy()
            data = b""
            info = {}
            try:
                data, info = cap.capture_once(width, height, quality, False)
            finally:
                cap.release_busy()
            now = int(time.time() * 1000)
            self._seq = max(self._seq + 1, now)
            payload = encode_frame(
                data, table=table, visit=visit, at_ms=now, seq=self._seq,
                width=info.get("width", width), height=info.get("height", height),
                crop=crop if crop is not None else self.tables[table], face=face,
                telemetry={
                    "hostname": info.get("hostname"),
                    "firmware": info.get("firmware"),
                    "maixpy": info.get("maixpy"),
                    "busy_acquired": busy.get("busy_acquired", False),
                    "busy_released": True,
                    "camera_closed": True,
                    "temp_mc": info.get("temp_mc_after"),
                },
                device=self.device_id,
            )
            self._busy = False
            return self.upload(payload)
        finally:
            self._busy = False


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="松果 CAM 主动上传器（原型）")
    parser.add_argument("--base-url", default=os.environ.get("SHIFT_INGEST_URL", ""))
    parser.add_argument("--token", default=os.environ.get("SHIFT_DEVICE_TOKEN", ""))
    parser.add_argument("--device-id", default=os.environ.get("SHIFT_DEVICE_ID", "maixcam2"))
    parser.add_argument("--table", default="T03")
    parser.add_argument("--visit", default="empty:")
    parser.add_argument("--cache-dir", default=os.environ.get("SHIFT_UPLOAD_CACHE", "/tmp/xijian-upload-cache"))
    parser.add_argument("--interval", type=float, default=30.0)
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--image", default="", help="开发联调：上传一张本地 JPEG 而不是调用相机")
    parser.add_argument("--version", action="store_true")
    args = parser.parse_args(argv)
    if args.version:
        print("xijian-uploader 0.1.0")
        return 0
    if not args.base_url or not args.token:
        print("需要 --base-url 和 --token（或环境变量 SHIFT_INGEST_URL / SHIFT_DEVICE_TOKEN）", file=sys.stderr)
        return 2
    if not args.image and args.table not in DEFAULT_TABLES:
        print("未知桌号", file=sys.stderr)
        return 2
    tables = dict(DEFAULT_TABLES)
    uploader = Uploader(args.base_url, args.token, args.device_id, args.cache_dir, tables)
    delay = 5.0
    while True:
        started = time.time()
        try:
            if args.image:
                now = int(time.time() * 1000)
                uploader._seq += 1
                payload = encode_frame(
                    Path(args.image).read_bytes(), table=args.table, visit=args.visit,
                    at_ms=now, seq=uploader._seq, width=640, height=480,
                    crop=tables.get(args.table), device=args.device_id,
                )
                reply = uploader.upload(payload)
            else:
                reply = uploader.capture_and_upload(args.table, args.visit)
            uploader.drain_cache()
            print(json.dumps({"ok": True, "station": reply.get("station"), "at": int(time.time())},
                             ensure_ascii=False), flush=True)
            delay = 5.0
        except Exception as exc:  # 不输出 token
            print(json.dumps({"ok": False, "error": str(exc)[:160]}, ensure_ascii=False), flush=True)
            delay = min(300.0, delay * 2) * (0.8 + random.random() * 0.4)
        if args.once:
            return 0
        time.sleep(max(1.0, args.interval - (time.time() - started)) if delay == 5.0 else delay)


if __name__ == "__main__":
    raise SystemExit(main())
