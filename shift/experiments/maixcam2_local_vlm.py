#!/usr/bin/env python3
"""板端本地视觉理解（SmolVLM-256M）一次推理。用于没有云端 Key 时验证板载 NPU 视觉能力。

输入 JPEG 路径，输出一行 JSON：ok/model/ms/raw。只读图，不发送网络。
"""
import argparse
import json
import sys
import time


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("image")
    parser.add_argument("--prompt", default="Describe the main table in one short English sentence.")
    parser.add_argument("--model", default="/root/models/smolvlm-256m-instruct-maixcam2/model.mud")
    args = parser.parse_args()
    result = {"ok": False, "model": "smolvlm-256m", "image": args.image}
    started = time.monotonic()
    vlm = None
    try:
        from maix import image, nn

        img = image.load(args.image)
        if img is None:
            raise RuntimeError("image_load_failed")
        result["image_size"] = [img.width(), img.height()]
        vlm = nn.SmolVLM(args.model)
        vlm.set_system_prompt("You are a helpful vision-to-text assistant.")
        ready = getattr(vlm, "is_ready", None)
        if callable(ready):
            deadline = time.monotonic() + 60
            while not ready():
                if time.monotonic() > deadline:
                    raise TimeoutError("vlm_not_ready")
                time.sleep(0.2)
        result["load_s"] = round(time.monotonic() - started, 2)
        vlm.set_image(img, image.Fit.FIT_CONTAIN)
        chunks = []

        def on_reply(_obj, resp):
            text = getattr(resp, "msg_new", None) or getattr(resp, "msg", None) or ""
            if text:
                chunks.append(str(text))

        setter = getattr(vlm, "set_reply_callback", None)
        if callable(setter):
            setter(on_reply)
        response = vlm.send(args.prompt)
        final = str(getattr(response, "msg", response) or "")
        result["raw"] = final or "".join(chunks)
        result["ok"] = True
    except Exception as exc:
        result["error"] = type(exc).__name__
        result["detail"] = str(exc)[:160]
    finally:
        if vlm is not None:
            try:
                vlm.unload()
            except Exception:
                pass
    result["ms"] = round((time.monotonic() - started) * 1000)
    print("XIJIAN_LOCAL_VLM " + json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
