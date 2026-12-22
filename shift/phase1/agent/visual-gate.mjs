/**
 * Miloco 风格的轻量视觉门（帧差分）。
 *
 * 参考 miloco home_core/perception/engine/gate/visual_gate.py：
 *   - 下采样到 448×448 灰度；
 *   - 逐像素 absdiff > 25 的像素占比作为变化分数；
 *   - 阈值默认 0.005；
 *   - prev_frame 取“上一个窗口末次被检帧”，把跨窗口边界的变化也纳入；
 *   - 冷启动（prev_frame 为空）强制 changed=true 以建立基准。
 *
 * 这里的输入是合成亮度格（Uint8Array，按 row-major 铺到 448×448 网格即可），
 * 不依赖原生 OpenCV，方便离线测试和 Host 隔离运行。
 */

export const VISUAL_GATE_DEFAULTS = Object.freeze({
  size: 448,
  pixelThreshold: 25,
  changeThreshold: 0.005,
});

const gray = (value) => Number.isInteger(value) && value >= 0 && value <= 255;

function validateCells(cells, size) {
  if (!Array.isArray(cells) || !cells.length) throw Error("invalid_frame");
  if (!cells.every(gray)) throw Error("invalid_frame");
  return cells;
}

/** 把任意长度的灰度格均匀铺到 size×size（最近邻），再整体视为灰度图。 */
export function preprocess(cells, size = VISUAL_GATE_DEFAULTS.size) {
  const values = validateCells(cells, size);
  if (!Number.isInteger(size) || size < 2 || size > 1024) throw Error("invalid_size");
  const grid = new Uint8Array(size * size);
  const length = values.length;
  if (length === size * size) {
    grid.set(values);
    return grid;
  }
  for (let index = 0; index < grid.length; index++) {
    const src = Math.min(length - 1, Math.floor((index * length) / grid.length));
    grid[index] = values[src];
  }
  return grid;
}

/** 两张预处理灰度图之间 absdiff>pixelThreshold 的像素占比。 */
export function diffRatio(before, after, pixelThreshold = VISUAL_GATE_DEFAULTS.pixelThreshold) {
  if (!(before instanceof Uint8Array) || !(after instanceof Uint8Array)) throw Error("invalid_frame");
  if (before.length !== after.length || !before.length) throw Error("invalid_frame");
  let changed = 0;
  for (let index = 0; index < before.length; index++) {
    if (Math.abs(before[index] - after[index]) > pixelThreshold) changed++;
  }
  return changed / before.length;
}

export function computeFrameDiff(firstCells, secondCells, options = {}) {
  const size = options.size ?? VISUAL_GATE_DEFAULTS.size;
  const threshold = options.pixelThreshold ?? VISUAL_GATE_DEFAULTS.pixelThreshold;
  if (!firstCells?.length || !secondCells?.length) return 0;
  return diffRatio(preprocess(firstCells, size), preprocess(secondCells, size), threshold);
}

/**
 * 评估一个窗口的帧序列。
 * frames: 每帧可以是灰度数组（cells）或已预处理 Uint8Array。
 */
export function evaluateVisual(frames, config = {}, inputFps = 1, prevFrame = null) {
  const cfg = { ...VISUAL_GATE_DEFAULTS, ...config };
  if (!Array.isArray(frames) || !frames.length)
    return { changed: false, maxScore: 0, intraMax: 0, crossMax: 0, lastChecked: null };
  const checkFps = cfg.checkFps ?? inputFps;
  const interval = Math.max(1, Math.round(inputFps / Math.max(1, checkFps)));
  const picked = [];
  for (let index = 0; index < frames.length; index += interval) picked.push(frames[index]);
  if (picked.length < 2 && frames.length >= 2) picked.push(frames[frames.length - 1]);
  const processed = [];
  for (const frame of picked) {
    if (frame instanceof Uint8Array) processed.push(frame);
    else if (Array.isArray(frame) && frame.length) processed.push(preprocess(frame, cfg.size));
  }
  if (!processed.length)
    return { changed: false, maxScore: 0, intraMax: 0, crossMax: 0, lastChecked: null };
  const lastChecked = processed[processed.length - 1];
  const crossMax = prevFrame ? diffRatio(prevFrame, processed[0], cfg.pixelThreshold) : 0;
  let intraMax = 0;
  for (let index = 0; index < processed.length - 1; index++) {
    intraMax = Math.max(intraMax, diffRatio(processed[index], processed[index + 1], cfg.pixelThreshold));
  }
  const maxScore = Math.max(crossMax, intraMax);
  const changed = prevFrame == null || maxScore >= cfg.changeThreshold;
  return { changed, maxScore, intraMax, crossMax, lastChecked };
}

/**
 * 有状态的视觉门：按设备保存上一窗末次被检帧。
 * sample(frame) 接受 { device, boot, cells?, frame?, changed? }。
 * 兼容两种输入：直接给 cells，或给已经算好的 changed/score。
 */
export function createVisualGate(config = {}) {
  const cfg = { ...VISUAL_GATE_DEFAULTS, ...config };
  const bases = new Map();
  function reset(device) {
    if (device) bases.delete(device);
    else bases.clear();
  }
  function sample(frame, now = 0) {
    if (!frame || typeof frame !== "object") throw Error("invalid_frame");
    const device = frame.device || "default";
    if (frame.busy || frame.closed === false) {
      bases.delete(device);
      return { changed: false, score: 0, intraMax: 0, crossMax: 0, forced: false, reason: "busy" };
    }
    const prior = bases.get(device) || null;
    let cells = null;
    if (Array.isArray(frame.cells)) cells = frame.cells;
    else if (Array.isArray(frame.frames) && frame.frames.length) cells = frame.frames;
    if (!cells) {
      if (typeof frame.changed === "boolean") {
        const forced = prior == null;
        const changed = forced || frame.changed === true;
        if (forced) bases.set(device, { lastChecked: null, at: now });
        return {
          changed,
          score: Number.isFinite(frame.score) ? frame.score : 0,
          intraMax: Number.isFinite(frame.intraMax) ? frame.intraMax : 0,
          crossMax: Number.isFinite(frame.crossMax) ? frame.crossMax : 0,
          forced,
          ...(frame.reason ? { reason: frame.reason } : {}),
        };
      }
      throw Error("invalid_frame");
    }
    const list = Array.isArray(cells[0]) ? cells : [cells];
    const result = evaluateVisual(list, cfg, frame.fps ?? 1, prior?.lastChecked || null);
    if (result.lastChecked) bases.set(device, { lastChecked: result.lastChecked, at: now });
    return {
      changed: result.changed,
      score: result.maxScore,
      intraMax: result.intraMax,
      crossMax: result.crossMax,
      forced: prior == null,
    };
  }
  return {
    sample,
    reset,
    inspect: () => Array.from(bases.keys()),
  };
}

/** 从 JPEG 取像素做差分（测试/宿主用，FFmpeg 解码到 448×448 灰度）。 */
export async function decodeGray(jpeg, { size = VISUAL_GATE_DEFAULTS.size, execFile } = {}) {
  const { execFile: run } = execFile
    ? { execFile }
    : await import("node:child_process");
  return new Promise((resolve, reject) => {
    const proc = run(
      "ffmpeg",
      [
        "-v", "error",
        "-i", "pipe:0",
        "-vf", `scale=${size}:${size}:flags=area,format=gray`,
        "-frames:v", "1",
        "-f", "rawvideo",
        "-pix_fmt", "gray",
        "pipe:1",
      ],
      { maxBuffer: 4 * 1024 * 1024, encoding: "buffer" },
      (error, stdout) => {
        if (error) reject(Error("解码帧失败"));
        else resolve(Array.from(stdout));
      },
    );
    proc.stdin.end(jpeg);
  });
}
