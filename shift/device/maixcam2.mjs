import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "../../edge-runtime/device.mjs";
import { refineTableRect } from "../smart-crop.mjs";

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

export function cropJpeg(bytes, crop, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const [x0, y0, x1, y1] = crop;
    const filter = `crop=${x1 - x0}:${y1 - y0}:${x0}:${y0}:exact=1,scale=768:-2`;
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
      { maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs, encoding: "buffer", stdin: "pipe" },
      (error, stdout, stderr) => {
        if (error) {
          reject(Error("裁图失败" + (stderr ? ": " + stderr.toString().trim().slice(0, 120) : "")));
          return;
        }
        resolve(stdout);
      },
    );
    proc.stdin.end(bytes);
  });
}

function ssh(host, user, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(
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
      { timeout, maxBuffer: 16 * 1024 * 1024 },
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
  saveDir,
  remote = "/tmp/xijian-maixcam2/capture.py",
}) {
  const remoteScript = await ensureRemoteScript({ host, user, remote });
  const args = [
    `python3 ${remoteScript} --emit --width ${width} --height ${height} --quality ${quality}` +
      (reopen ? " --reopen-check" : ""),
  ];
  let lastError;
  for (let attempt = 0; attempt <= busyRetries; attempt++) {
    let stdout;
    try {
      stdout = await ssh(host, user, args, timeoutMs);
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
      throw CaptureBusyError(error.message);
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

export async function captureLocalVlm({
  host,
  user = "root",
  imageRemote,
  remote = "/tmp/xijian-maixcam2/local_vlm.py",
  prompt,
  timeoutMs = 90000,
}) {
  const local = fileURLToPath(new URL("./maixcam2_local_vlm.py", import.meta.url));
  const source = readFileSync(local);
  await new Promise((resolve, reject) => {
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
        `cat > ${remote} && chmod 755 ${remote} && echo READY`,
      ],
      { timeout: 8000 },
      (error, stdout, stderr) => {
        if (error || !stdout.includes("READY"))
          reject(
            Error(
              "板端本地视觉脚本安装失败" +
                (stderr ? ": " + stderr.trim().slice(0, 120) : ""),
            ),
          );
        else resolve(remote);
      },
    );
    proc.stdin.end(source);
  });
  const command =
    `python3 ${remote} ${imageRemote}` + (prompt ? ` --prompt ${JSON.stringify(prompt)}` : "");
  const stdout = await new Promise((resolve, reject) => {
    execFile(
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
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024 },
      (error, out, stderr) => {
        if (error)
          reject(
            Error(
              "板端本地视觉失败" +
                (stderr ? ": " + stderr.trim().slice(0, 160) : ""),
            ),
          );
        else resolve(out);
      },
    );
  });
  const marker = "XIJIAN_LOCAL_VLM ";
  const line = stdout.split("\n").find((item) => item.startsWith(marker));
  if (!line) throw Error("板端本地视觉无输出");
  return JSON.parse(line.slice(marker.length));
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

export async function resolveSmartCrop({
  source,
  width,
  height,
  tableRect,
  smartCrop,
  request,
  decodeFrame = null,
}) {
  const baseCrop = rectToPixels(tableRect, width, height);
  const disabled = { crop: baseCrop, rect: tableRect, tableRect, info: { enabled: false, used: false, reason: "disabled" } };
  if (!smartCrop) return disabled;
  const cfg = smartCrop === true ? {} : smartCrop;
  const candidate = request.smartCrop || smartCrop;
  let motion = [];
  let detections = [];
  try {
    if (candidate && typeof candidate.decode === "function") {
      const frames = await candidate.decode(source, request);
      if (Array.isArray(frames) && frames.length >= 2) {
        motion = seedMotionBlocks(frames, width, height, cfg);
      }
    }
    const rawDetections = candidate?.detections;
    detections = typeof rawDetections === "function" ? await rawDetections(source, request) : rawDetections;
    if (!Array.isArray(detections)) detections = [];
    if (candidate && typeof candidate.motion === "function") {
      motion = await candidate.motion(source, request);
      if (!Array.isArray(motion)) motion = [];
    } else if (Array.isArray(candidate?.motion)) {
      motion = candidate.motion;
    }
    const hasActivity = detections.length > 0 || motion.length > 0;
    const result = refineTableRect({
      tableRect,
      detections,
      motion,
      width,
      height,
      config: cfg,
      allowOutsideTable: !!candidate?.allowOutsideTable,
    });
    const useFullFrame = hasActivity && (result.reason !== "ok" || result.fullFrame);
    const fallbackRect = useFullFrame ? [0, 0, 1, 1] : tableRect;
    if (!result.rect || result.reason !== "ok") {
      const fallbackCrop = useFullFrame ? [0, 0, width, height] : baseCrop;
      return {
        crop: fallbackCrop,
        rect: fallbackRect,
        tableRect,
        info: { enabled: true, used: false, reason: result.reason || "fallback", fullFrame: useFullFrame },
      };
    }
    const crop = rectToPixels(result.rect, width, height);
    if (crop[2] <= crop[0] || crop[3] <= crop[1])
      return {
        crop: useFullFrame ? [0, 0, width, height] : baseCrop,
        rect: fallbackRect,
        tableRect,
        info: { enabled: true, used: false, reason: "degenerate", fullFrame: useFullFrame },
      };
    return {
      crop,
      rect: result.rect,
      tableRect,
      info: {
        enabled: true,
        used: true,
        reason: "ok",
        areaRatio: result.areaRatio,
        fullFrame: false,
        detections: detections.length,
        motion: motion.length,
      },
    };
  } catch {
    return { crop: baseCrop, rect: tableRect, tableRect, info: { enabled: true, used: false, reason: "error" } };
  }
}

function seedMotionBlocks(frames, width, height, cfg) {
  // Lightweight frame-difference motion blocks without extra dependencies.
  const first = frames[0], last = frames[frames.length - 1];
  if (!first || !last || first.length !== last.length) return [];
  const cols = 24, rows = 18;
  const cellW = Math.max(1, Math.floor(width / cols));
  const cellH = Math.max(1, Math.floor(height / rows));
  const total = cols * rows;
  const sums = new Float64Array(total);
  let count = 0;
  for (let i = 0; i < first.length && i < last.length; i += 3) {
    const pos = Math.floor(i / 3);
    const x = pos % width, y = Math.floor(pos / width);
    const cx = Math.min(cols - 1, Math.floor(x / cellW));
    const cy = Math.min(rows - 1, Math.floor(y / cellH));
    sums[cy * cols + cx] += Math.abs(first[i] - last[i]);
    count++;
  }
  const mean = count ? sums.reduce((a, b) => a + b, 0) / count : 0;
  const threshold = Math.max(18, mean * 2.2);
  const blocks = [];
  for (let cy = 0; cy < rows; cy++) {
    for (let cx = 0; cx < cols; cx++) {
      const value = sums[cy * cols + cx];
      if (value < threshold) continue;
      const x1 = cx * cellW, y1 = cy * cellH;
      const x2 = Math.min(width, x1 + cellW), y2 = Math.min(height, y1 + cellH);
      blocks.push([x1, y1, x2, y2]);
    }
  }
  return blocks;
}

export function createMaixcam2Adapter({
  host,
  user = "root",
  width = 640,
  height = 480,
  quality = 80,
  timeoutMs = 12000,
  busyRetries = 2,
  reopen = false,
  saveDir,
  tables = ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"],
  vision,
  smartCrop,
  clock = Date.now,
}) {
  if (!host) throw Error("需要松果 CAM 地址（--host）");
  const allowed = new Set(tables);
  const log = [];
  let seq = 0;
  let lastAt = 0;
  let lastDigest = null;
  const history = [];
  const adapter = {
    log,
    async capture(request) {
      if (!allowed.has(request.id)) throw Error("桌号未授权");
      const started = Date.now();
      const frame = await captureMaixcam2({
        host,
        user,
        width,
        height,
        quality,
        timeoutMs,
        busyRetries,
        reopen,
        saveDir,
      });
      const received = Date.now();
      const cropResult = await resolveSmartCrop({
        source: frame.jpeg,
        width: frame.width,
        height: frame.height,
        tableRect: request.rect,
        smartCrop,
        request,
      });
      const crop = cropResult.crop;
      const jpeg = await cropJpeg(frame.jpeg, crop);
      const digest = hash(jpeg);
      // 用宿主墙钟毫秒起步并保持严格递增，避免服务重启后旧游标把新帧误判为旧帧。
      seq = Math.max(seq + 1, Date.now());
      // station 用注入的宿主时钟判定帧龄；采集完成时取宿主时钟回填，板载时间单独留档。
      const at = Math.max(lastAt + 1, Math.min(clock() - 1, received));
      lastAt = at;
      lastDigest = digest;
      const entry = {
        id: request.id,
        visit: request.visit,
        regionVersion: request.regionVersion,
        rect: cropResult.rect,
        tableRect: request.rect,
        at,
        seq,
        digest,
        jpeg,
        source: "maixcam2",
        meta: {
          device: frame.device,
          boot: frame.boot,
          width: frame.width,
          height: frame.height,
          crop,
          smartCrop: cropResult.info,
          boardCapturedAt: frame.at,
          boardSha256: frame.digest,
          hostStartedAt: started,
          hostReceivedAt: received,
          telemetry: frame.telemetry,
          saved: frame.saved,
        },
      };
      history.push({ ...entry, jpeg: undefined });
      log.push({
        event: "capture",
        id: request.id,
        seq,
        at,
        digest,
        crop,
        smartCrop: cropResult.info,
        telemetry: frame.telemetry,
      });
      return entry;
    },
    async authorize(frame) {
      if (!allowed.has(frame.id)) return { allowed: false, reason: "桌号未授权" };
      if (!frame.jpeg || hash(frame.jpeg) !== frame.digest)
        return { allowed: false, reason: "帧哈希不匹配" };
      if (!frame.meta?.telemetry?.camera_closed)
        return { allowed: false, reason: "相机未确认释放" };
      if (frame.meta.telemetry.busy_exists_after)
        return { allowed: false, reason: "忙碌标记未释放" };
      return {
        allowed: true,
        source: "maixcam2",
        sample: {
          id: "maixcam2-" + frame.id,
          sha: frame.digest,
          rect: frame.rect,
          site: `maixcam2@${host}`,
        },
      };
    },
    async vision(sample, key) {
      if (sample.sha && hash(sample.jpeg) !== sample.sha) throw Error("请求图片校验失败");
      if (vision) return vision(sample, key);
      const { recognizeLive } = await import("./live-vision.mjs");
      return recognizeLive(sample.jpeg, key);
    },
    history,
    get state() {
      return { seq, lastAt, lastDigest };
    },
  };
  return adapter;
}
