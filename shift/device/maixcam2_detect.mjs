import { execFile } from "node:child_process";
import { Buffer } from "node:buffer";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "../../edge-runtime/device.mjs";

const SCRIPT = fileURLToPath(new URL("./maixcam2_detect.py", import.meta.url));
const CAPTURE = fileURLToPath(new URL("./maixcam2_capture.py", import.meta.url));
const MARKER = "XIJIAN_DETECT_JSON ";
const BEGIN = "XIJIAN_DETECT_BEGIN ";
const END = "XIJIAN_DETECT_END";

export class DetectBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = "DetectBusyError";
  }
}

export const DETECTOR_DEFAULTS = Object.freeze({
  detector: "yolo11n",
  confTh: 0.18,
  iouTh: 0.45,
});

export function parseDetect(stdout) {
  const text = String(stdout || "");
  const start = text.indexOf(BEGIN);
  if (start !== -1) {
    const eol = text.indexOf("\n", start);
    if (eol === -1) throw Error("板端检测头不完整");
    const header = JSON.parse(text.slice(start + BEGIN.length, eol));
    const end = text.indexOf("\n" + END, eol);
    if (end === -1) throw Error("板端检测尾不完整");
    return { header, jpeg: Buffer.from(text.slice(eol + 1, end).trim(), "base64") };
  }
  const line = text
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.startsWith(MARKER));
  if (!line) throw Error("板端未返回检测结果");
  return { header: JSON.parse(line.slice(MARKER.length)), jpeg: null };
}

/** 把检测框整理成稳定、可测试的结构；保留像素坐标与是否落在桌区(localRoi)。 */
export function normalizeDetections(raw, { width = 640, height = 480, roi = null } = {}) {
  const objects = Array.isArray(raw)
    ? raw
        .map((item) => ({
          label: String(item.label || ""),
          class_id: Number.isInteger(item.class_id) ? item.class_id : null,
          score: Number.isFinite(item.score) ? Math.max(0, Math.min(1, item.score)) : null,
          x: Number.isFinite(item.x) ? Math.max(0, Math.min(width, Math.round(item.x))) : null,
          y: Number.isFinite(item.y) ? Math.max(0, Math.min(height, Math.round(item.y))) : null,
          w: Number.isFinite(item.w) ? Math.max(0, Math.min(width, Math.round(item.w))) : null,
          h: Number.isFinite(item.h) ? Math.max(0, Math.min(height, Math.round(item.h))) : null,
          ...(item.roi === undefined ? {} : { localRoi: !!item.roi }),
        }))
        .filter(
          (item) =>
            item.label &&
            item.score != null &&
            item.x != null &&
            item.y != null &&
            item.w != null &&
            item.h != null &&
            item.w > 0 &&
            item.h > 0,
        )
        .sort((first, second) => second.score - first.score)
    : [];
  if (Array.isArray(roi) && roi.length === 4) {
    for (const item of objects) {
      if (item.localRoi !== undefined) continue;
      const cx = item.x + item.w / 2;
      const cy = item.y + item.h / 2;
      item.localRoi = cx >= roi[0] && cx <= roi[2] && cy >= roi[1] && cy <= roi[3];
    }
  }
  return objects;
}

export function installDetectScripts({ host, user = "root" }) {
  const captureSource = readFileSync(CAPTURE);
  const detectSource = readFileSync(SCRIPT);
  const payload = captureSource.toString("base64") + "\n" + detectSource.toString("base64");
  const command = [
    "mkdir -p /tmp/xijian-maixcam2",
    "python3 - <<'PY'",
    "import base64",
    "from pathlib import Path",
    'lines = """' + payload + '""".strip().split("\\n")',
    'Path("/tmp/xijian-maixcam2/capture.py").write_bytes(base64.b64decode(lines[0]))',
    'Path("/tmp/xijian-maixcam2/detect.py").write_bytes(base64.b64decode(lines[1]))',
    "PY",
    "chmod 755 /tmp/xijian-maixcam2/capture.py /tmp/xijian-maixcam2/detect.py && echo READY",
  ].join("\n");
  return new Promise((resolve, reject) => {
    execFile(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=3",
        "-o", "LogLevel=ERROR",
        user + "@" + host,
        command,
      ],
      { timeout: 10000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error || !stdout.includes("READY"))
          reject(
            Error(
              "板端检测脚本安装失败" +
                (stderr ? ": " + stderr.trim().slice(0, 160) : ""),
            ),
          );
        else resolve(true);
      },
    );
  });
}

function sshRun(host, user, command, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=3",
        "-o", "LogLevel=ERROR",
        user + "@" + host,
        command,
      ],
      { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          if (stdout && stdout.includes(MARKER)) {
            resolve(stdout);
            return;
          }
          reject(
            new DetectBusyError(
              error.killed || error.code === "ETIMEDOUT"
                ? "板端检测超时"
                : "板端检测失败" +
                    (stderr ? ": " + stderr.trim().slice(0, 160) : ""),
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * 在板上单帧采集 + 端侧 YOLO 检测。
 * 复用 capture.py 的 busy 约定；检测在相机打开时完成，close 后再交付。
 */
export async function detectMaixcam2({
  host,
  user = "root",
  width = 640,
  height = 480,
  quality = 80,
  detector = process.env.XIJIAN_DETECTOR || DETECTOR_DEFAULTS.detector,
  confTh = Number(process.env.XIJIAN_YOLO_CONF || DETECTOR_DEFAULTS.confTh),
  iouTh = Number(process.env.XIJIAN_YOLO_IOU || DETECTOR_DEFAULTS.iouTh),
  passes = Number(process.env.XIJIAN_YOLO_PASSES || 3),
  settle = 0.8,
  timeoutMs = 12000,
  busyRetries = 2,
  retryMs = 800,
  roi = null,
  saveDir,
  install = true,
} = {}) {
  if (!host) throw Error("需要松果 CAM 地址");
  if (install) await installDetectScripts({ host, user });
  const roiArg = Array.isArray(roi) && roi.length === 4 ? " --roi " + roi.join(",") : "";
  let lastError;
  for (let attempt = 0; attempt <= busyRetries; attempt++) {
    let stdout;
    try {
      stdout = await sshRun(
        host,
        user,
        "python3 /tmp/xijian-maixcam2/detect.py --detector " +
          detector +
          " --width " + width +
          " --height " + height +
          " --quality " + quality +
          " --conf " + confTh +
          " --iou " + iouTh +
          " --settle " + settle +
          " --passes " + passes +
          " --emit" +
          roiArg,
        timeoutMs,
      );
    } catch (error) {
      lastError = error;
      if (/busy/.test(error.message) && attempt < busyRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }
      throw error;
    }
    const { header, jpeg: emitted } = parseDetect(stdout);
    if (!header.ok) {
      const error = new DetectBusyError(
        header.error === "busy"
          ? "busy: " + (header.detail || "设备忙")
          : "detect: " + (header.error || "unknown") + (header.detail ? ": " + header.detail : ""),
      );
      if (header.error === "busy" && attempt < busyRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }
      throw error;
    }
    if (!header.camera_closed) throw Error("相机未确认释放");
    if (header.busy_acquired && !header.busy_released) throw Error("忙碌标记未释放");
    if (header.busy_exists_after) throw Error("忙碌标记仍存在");

    let jpeg = emitted || null;
    let digest = header.sha256 || null;
    if (jpeg) {
      if (digest && hash(jpeg) !== digest) throw Error("板端检测帧哈希不一致");
      digest = hash(jpeg);
    }
    if (jpeg && saveDir) {
      mkdirSync(saveDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(saveDir, "maixcam2-" + header.captured_at_ms + "-" + digest.slice(0, 12) + ".jpg"), jpeg, { mode: 0o600 });
    }
    return {
      jpeg,
      digest,
      at: header.captured_at_ms,
      width: header.width,
      height: header.height,
      device: "maixcam2@" + host + "#" + header.hostname,
      boot: header.firmware || "unknown",
      detector: header.detector || detector,
      confTh: header.conf_th ?? confTh,
      iouTh: header.iou_th ?? iouTh,
      detectMs: header.detect_ms ?? null,
      objects: normalizeDetections(header.objects, { width: header.width, height: header.height, roi }),
      telemetry: {
        hostname: header.hostname,
        firmware: header.firmware,
        maixpy: header.maixpy,
        pid: header.pid,
        frames: header.frames,
        settle_s: header.settle_s,
        camera_closed: header.camera_closed,
        busy_acquired: header.busy_acquired,
        busy_released: header.busy_released,
        busy_exists_after: header.busy_exists_after,
        bytes: header.bytes,
        quality: header.quality,
        mem_available_kb_before: header.mem_available_kb_before,
        mem_available_kb_after: header.mem_available_kb_after,
        temp_mc_before: header.temp_mc_before,
        temp_mc_after: header.temp_mc_after,
        started_at_ms: header.started_at_ms,
        finished_at_ms: header.finished_at_ms,
      },
    };
  }
  throw lastError || Error("板端检测失败");
}
