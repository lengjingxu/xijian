import { useRef, useState, useEffect } from "react";
import { Button } from "./button";
import jsQR from "jsqr";
import { Camera, ScanLine, Play, Square } from "lucide-react";
function capture(source, [x, y, w, h] = [0, 0, 1, 1]) {
  const width = source.videoWidth || source.naturalWidth,
    height = source.videoHeight || source.naturalHeight;
  if (!width) throw Error("等待画面");
  const canvas = document.createElement("canvas");
  canvas.width = Math.min(960, Math.round(width * w));
  canvas.height = Math.round((canvas.width * height * h) / (width * w));
  canvas
    .getContext("2d")
    .drawImage(
      source,
      width * x,
      height * y,
      width * w,
      height * h,
      0,
      0,
      canvas.width,
      canvas.height,
    );
  return canvas;
}
export function CameraPanel({ state, id, select, request, sync, notify }) {
  const source = useRef(),
    start = useRef(),
    stream = useRef(),
    table = state.tables.find((row) => row.id === id);
  const [src, setSrc] = useState("s1-01"),
    [box, mark] = useState(table.rect),
    [disabled, lock] = useState(false),
    [bound, bind] = useState(true);
  const [x, y, w, h] = box,
    cam = src === "camera";
  function stop() {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  }
  useEffect(() => stop, []);
  useEffect(() => {
    mark(table.rect);
    bind(true);
  }, [id, src]);
  async function open() {
    try {
      stream.current = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 1920 }, facingMode: { ideal: "environment" } },
      });
      setSrc("camera");
    } catch {
      notify("请检查摄像头权限或连接 USB 机位");
    }
  }
  function code() {
    try {
      const canvas = capture(source.current),
        pixels = canvas
          .getContext("2d")
          .getImageData(0, 0, canvas.width, canvas.height),
        data = jsQR(pixels.data, pixels.width, pixels.height)?.data;
      const found = state.tables.find((row) => data === "SHIFT:" + row.id);
      if (!found) throw Error("请让一张席间桌牌正对镜头");
      select(found.id);
      notify("已识别 " + found.id);
    } catch (error) {
      notify(error.message);
    }
  }
  function point(event) {
    const rect = event.currentTarget.getBoundingClientRect(),
      clamp = (value) => Math.min(1, Math.max(0, value));
    return [
      clamp((event.clientX - rect.left) / rect.width),
      clamp((event.clientY - rect.top) / rect.height),
    ];
  }
  return (
    <div className="layout cam">
      <article className="panel">
        <div className="line">
          <h2>
            <ScanLine />
            机位标定
          </h2>
          <Button
            variant="secondary"
            disabled={disabled}
            onClick={
              cam
                ? () => {
                    stop();
                    setSrc("s1-01");
                  }
                : open
            }
          >
            <Camera />
            {cam ? "断开摄像头" : "连接摄像头"}
          </Button>
        </div>
        <div
          className="feed"
          onPointerDown={(event) => {
            if (!src || disabled) return;
            start.current = point(event);
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (!start.current) return;
            const [a, b] = start.current,
              [c, d] = point(event);
            if (Math.abs(c - a) > 0.08 && Math.abs(d - b) > 0.08) {
              mark([
                Math.min(a, c),
                Math.min(b, d),
                Math.abs(a - c),
                Math.abs(b - d),
              ]);
              bind(false);
            }
          }}
          onPointerUp={() => (start.current = null)}
          onPointerCancel={() => (start.current = null)}
        >
          {cam ? (
            <video
              autoPlay
              muted
              playsInline
              ref={(element) => {
                source.current = element;
                if (element && element.srcObject !== stream.current)
                  element.srcObject = stream.current;
              }}
            />
          ) : src ? (
            <img
              draggable="false"
              ref={source}
              key={id}
              alt="机位标定示例"
              src={
                state.mode === "replay" ? "/calibration/" + id : "/s1-01.jpg"
              }
            />
          ) : (
            <span>等待机位连接</span>
          )}
          {src && (
            <div
              className="roi"
              style={{
                left: x * 100 + "%",
                top: y * 100 + "%",
                width: w * 100 + "%",
                height: h * 100 + "%",
              }}
            >
              <b>{id}</b>
            </div>
          )}
        </div>
        <div className="line">
          <small>
            {cam
              ? "本机画面 · 拖动框选单桌"
              : state.mode === "replay"
                ? "模拟机位 · 拖动框选单桌"
                : "S1 生成样本 · 拖动框选单桌"}{" "}
          </small>
          <Button
            variant="ghost"
            disabled={!src || disabled}
            onClick={() => {
              mark([0, 0, 1, 1]);
              bind(false);
            }}
          >
            重置选框
          </Button>
        </div>
      </article>
      <aside className="panel">
        <div className="line">
          <h2>桌号绑定</h2>
          <Button variant="outline" disabled={disabled || !src} onClick={code}>
            <ScanLine />
            扫桌牌
          </Button>
        </div>
        <div className="choose">
          {state.tables.map((row) => (
            <button
              disabled={disabled}
              aria-pressed={row.id === id}
              key={row.id}
              onClick={() => select(row.id)}
            >
              {row.id}
            </button>
          ))}
        </div>
        <Button
          disabled={disabled || bound}
          onClick={async () => {
            lock(true);
            try {
              sync(
                await request({
                  id,
                  type: "calibrate",
                  revision: table.revision,
                  cycle: table.edge?.cycle,
                  rev: table.edge?.rev,
                  rect: box,
                }),
              );
              bind(true);
              notify("已保存 " + id);
            } catch (error) {
              notify(error.message);
            } finally {
              lock(false);
            }
          }}
        >
          {bound ? "已保存区域" : "保存 " + id + " 选框"}
        </Button>
        <h2>端侧 Harness</h2>
        <p>摄像头仅供本机扫码与标定。收台检查使用白名单生成样本。</p>
        <p>
          {state.mode === "cloud"
            ? "ModelBest · MiniCPM-V 35B + MiniCPM5 15B"
            : "固定事实回放 · 无模型调用"}
        </p>
      </aside>
    </div>
  );
}
