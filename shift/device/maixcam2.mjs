import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "../../edge-runtime/device.mjs";

const SCRIPT = fileURLToPath(new URL("./maixcam2_capture.py", import.meta.url));
const BEGIN = "XIJIAN_CAPTURE_BEGIN ";
const END = "XIJIAN_CAPTURE_END";

export class CaptureBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = "CaptureBusyError";
  }
}

export function parseCapture(stdout) {
  const start = stdout.indexOf(BEGIN);
  if (start === -1) {
    const marker = stdout.indexOf("XIJIAN_CAPTURE_JSON ");
    if (marker !== -1) {
      const line = stdout.slice(marker + "XIJIAN_CAPTURE_JSON ".length).split("\n")[0];
      return { header: JSON.parse(line), jpeg: null };
    }
    throw Error("板端未返回采集结果");
  }
  const eol = stdout.indexOf("\n", start);
  if (eol === -1) throw Error("板端采集头不完整");
  const header = JSON.parse(stdout.slice(start + BEGIN.length, eol));
  const end = stdout.indexOf("\n" + END, eol);
  if (end === -1) throw Error("板端采集尾不完整");
  const payload = stdout.slice(eol + 1, end).trim();
  const jpeg = Buffer.from(payload, "base64");
  return { header, jpeg };
}

export function cropJpeg(bytes, crop, { timeoutMs = 5000, native = false } = {}) {
  return new Promise((resolve, reject) => {
    const [x0, y0, x1, y1] = crop;
    const filter = `crop=${x1 - x0}:${y1 - y0}:${x0}:${y0}:exact=1` + (native ? "" : ",scale=768:-2");
    const proc = execFile(
      "ffmpeg",
      [
        "-v", "error",
        "-i", "pipe:0",
        "-vf", filter,
        "-frames:v", "1",
        "-map_metadata", "-1",
        "-f", "image2pipe",
        "-vcodec", "mjpeg",
        "-q:v", "3",
        "pipe:1",
      ],
      { env: {PATH: process.env.PATH}, maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, encoding: "buffer", stdin: "pipe" },
      (error, stdout, stderr) => {
        if (error) {
          reject(Error("裁图失败" + (stderr ? ": " + stderr.toString().trim().slice(0, 120) : "")));
          return;
        }
        resolve(stdout);
      },
    );
    proc.stdin.on("error", reject);
    proc.stdin.end(bytes);
  });
}

function ssh(host, user, args, timeout, source) {
  return new Promise((resolve, reject) => {
    const proc = execFile(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=3",
        "-o",
        "LogLevel=ERROR",
        `${user}@${host}`,
        ...args,
      ],
      { env: { PATH:process.env.PATH, HOME:process.env.HOME, SSH_AUTH_SOCK:process.env.SSH_AUTH_SOCK }, timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          // 非零退出码也可能带着板端 JSON（例如 busy），交给 parseCapture 判定。
          if (
            stdout &&
            (stdout.includes(BEGIN) || stdout.includes("XIJIAN_CAPTURE_JSON "))
          ) {
            resolve(stdout);
            return;
          }
          const detail = (stderr || "").trim().slice(0, 160);
          reject(
            new CaptureBusyError(
              error.killed || error.code === "ETIMEDOUT"
                ? "板端采集超时"
                : "板端采集失败" + (detail ? ": " + detail : ""),
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
    if (source) {
      proc.stdin.on("error", () => reject(Error("无法传入采集程序")));
      proc.stdin.end(source);
    }
  });
}

export function ensureRemoteScript({ host, user, remote = "/tmp/xijian-maixcam2/capture.py" }) {
  const source = readFileSync(SCRIPT);
  const text = source.toString("utf8");
  const command = `mkdir -p /tmp/xijian-maixcam2 && cat > ${remote} && chmod 755 ${remote} && echo READY`;
  return new Promise((resolve, reject) => {
    const proc = execFile(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=3",
        "-o",
        "LogLevel=ERROR",
        `${user}@${host}`,
        command,
      ],
      { timeout: 8000 },
      (error, stdout, stderr) => {
        if (error || !stdout.includes("READY"))
          reject(Error("板端脚本安装失败" + (stderr ? ": " + stderr.trim().slice(0, 120) : "")));
        else resolve(remote);
      },
    );
    proc.stdin.end(source);
  });
}

export async function captureMaixcam2({
  host,
  user = "root",
  width = 640,
  height = 480,
  quality = 80,
  timeoutMs = 12000,
  busyRetries = 2,
  retryMs = 800,
  reopen = false,
  exclusive = false,
  saveDir,
  remote = "/tmp/xijian-maixcam2/capture.py",
}) {
  if (exclusive && saveDir) throw Error("独占采集禁止留图");
  const remoteScript = exclusive ? "-" : await ensureRemoteScript({ host, user, remote });
  const args = [
    `python3 ${remoteScript} --emit --width ${width} --height ${height} --quality ${quality}` +
      (reopen ? " --reopen-check" : "") + (exclusive ? " --exclusive" : ""),
  ];
  let lastError;
  for (let attempt = 0; attempt <= busyRetries; attempt++) {
    let stdout;
    try {
      stdout = await ssh(host, user, args, timeoutMs, exclusive ? readFileSync(SCRIPT) : undefined);
    } catch (error) {
      lastError = error;
      if (/busy/.test(error.message)) {
        if (attempt < busyRetries) {
          await new Promise((resolve) => setTimeout(resolve, retryMs));
          continue;
        }
        throw error;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = parseCapture(stdout);
    } catch (error) {
      throw new CaptureBusyError(error.message);
    }
    const { header, jpeg } = parsed;
    if (!header.ok) {
      const error = new CaptureBusyError(
        header.error === "busy"
          ? `busy: ${header.detail || "设备忙"}`
          : `capture: ${header.error || "unknown"}${header.detail ? ": " + header.detail : ""}`,
      );
      if (header.error === "busy" && attempt < busyRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }
      throw error;
    }
    if (!jpeg) throw Error("板端未返回图像数据");
    const digest = hash(jpeg);
    if (header.sha256 !== digest) throw Error("板端采集哈希不一致");
    if (!header.camera_closed) throw Error("相机未确认释放");
    if (header.busy_acquired && !header.busy_released)
      throw Error("忙碌标记未释放");
    if (header.busy_exists_after) throw Error("忙碌标记仍存在");
    let saved = null;
    if (saveDir) {
      mkdirSync(saveDir, { recursive: true, mode: 0o700 });
      saved = join(saveDir, `maixcam2-${header.captured_at_ms}-${digest.slice(0, 12)}.jpg`);
      writeFileSync(saved, jpeg, { mode: 0o600 });
    }
    return {
      jpeg,
      digest,
      at: header.captured_at_ms,
      width: header.width,
      height: header.height,
      device: `maixcam2@${host}#${header.hostname}`,
      bootId: header.boot_id_sha256,
      boot: header.firmware || "unknown",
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
        reopen_closed: header.reopen_closed,
        mem_available_kb_before: header.mem_available_kb_before,
        mem_available_kb_after: header.mem_available_kb_after,
        temp_mc_before: header.temp_mc_before,
        temp_mc_after: header.temp_mc_after,
        started_at_ms: header.started_at_ms,
        finished_at_ms: header.finished_at_ms,
      },
      saved,
    };
  }
  throw lastError || Error("板端采集失败");
}

export function rectToPixels(rect, width, height) {
  if (!Array.isArray(rect) || rect.length !== 4) throw Error("选区无效");
  const [x, y, w, h] = rect;
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 1.001 || y + h > 1.001)
    throw Error("选区越界");
  return [
    Math.round(x * width),
    Math.round(y * height),
    Math.round((x + w) * width),
    Math.round((y + h) * height),
  ];
}
