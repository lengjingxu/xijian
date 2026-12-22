import { createMaixcam2Adapter, rectToPixels } from "./maixcam2.mjs";
import { recognizeLive, summarizeDetections } from "./live-vision.mjs";
import { createVisualGate, decodeGray } from "../phase1/agent/visual-gate.mjs";
import { samples } from "../review.mjs";

export const defaultTables = ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"];

export function deviceRegions(tables = defaultTables) {
  const regions = {};
  for (const id of tables) {
    const sample = samples.find((item) => item.id === "hall-" + id);
    if (!sample) continue;
    const [x, y, width, height] = sample.rect;
    regions[id] = [
      x / sample.width,
      y / sample.height,
      width / sample.width,
      height / sample.height,
    ];
  }
  return regions;
}

function errorText(error) {
  return String(error?.message || error || "unknown").slice(0, 120);
}

/**
 * 实机服务：取帧 + 板端 YOLO 粗筛 + 视觉门，再在 station 侧把证据挂到 facts。
 * detectRun / decodeRun 可注入用于单测；不注入时跳过对应证据，原有取帧链路不变。
 */
export function createLiveService({
  host = process.env.SHIFT_CAMERA_HOST || "10.228.11.1",
  user = process.env.SHIFT_CAMERA_USER || "root",
  key = process.env.MODELBEST_API_KEY || "",
  width = 640,
  height = 480,
  quality = 80,
  timeoutMs = Number(process.env.SHIFT_CAMERA_TIMEOUT || 20000),
  busyRetries = 2,
  saveDir,
  tables = defaultTables,
  clock = () => Date.now(),
  adapterFactory = createMaixcam2Adapter,
  visionRun = recognizeLive,
  detectRun = null,
  decodeRun = decodeGray,
  visualGate = createVisualGate(),
} = {}) {
  if (!host) throw Error("需要松果 CAM 地址");
  const frames = new Map(),
    visionRecords = new Map(),
    allowed = new Set(tables);
  const inner = adapterFactory({
    host,
    user,
    width,
    height,
    quality,
    timeoutMs,
    busyRetries,
    saveDir,
    tables,
    clock,
    vision: async (sample, realKey) => {
      if (!realKey) return { raw: null, model: null, error: "MODELBEST_API_KEY 未配置" };
      const record = await visionRun(sample.jpeg, realKey);
      const entry = {
        model: record.responseModel || record.model || null,
        ms: record.ms ?? null,
        facts: record.facts || null,
        error: record.error || null,
        sentSha: record.sentSha || null,
        at: Date.now(),
      };
      visionRecords.set(sample.sha, entry);
      if (record.error) return { raw: null, model: null, error: record.error, ms: record.ms };
      return { raw: record.raw, model: entry.model, ms: entry.ms };
    },
  });
  async function detectEvidence(frame, request) {
    if (!detectRun) return null;
    try {
      const roi = rectToPixels(request.rect, frame.width || width, frame.height || height);
      const result = await detectRun({
        host,
        user,
        width: frame.width || width,
        height: frame.height || height,
        quality,
        timeoutMs,
        busyRetries,
        saveDir,
        roi,
      });
      const summary = summarizeDetections(result.objects, {
        detector: result.detector,
        detectMs: result.detectMs,
        at: result.at,
        cameraClosed: result.telemetry?.camera_closed,
        busyReleased: result.telemetry?.busy_released,
        busyExistsAfter: result.telemetry?.busy_exists_after,
      });
      return {
        ...summary,
        objects: result.objects,
        detectMs: result.detectMs ?? null,
        at: result.at ?? null,
        cameraClosed: result.telemetry?.camera_closed === true,
        busyReleased: result.telemetry?.busy_released === true,
        busyExistsAfter: result.telemetry?.busy_exists_after === true,
      };
    } catch (error) {
      return {
        detector: null,
        ran: false,
        error: errorText(error),
        at: clock(),
      };
    }
  }
  async function gateEvidence(frame, request) {
    if (!decodeRun || typeof visualGate?.sample !== "function") return null;
    try {
      const cells = await decodeRun(frame.jpeg);
      const result = visualGate.sample(
        {
          device: `${frame.device || host}#${request.id}`,
          cells,
          busy: false,
          closed: true,
        },
        clock(),
      );
      return {
        changed: result.changed,
        score: Number(Number(result.score || 0).toFixed(6)),
        forced: result.forced,
        at: clock(),
      };
    } catch (error) {
      return { error: errorText(error), at: clock() };
    }
  }
  async function capture(request) {
    if (!allowed.has(request.id)) throw Error("桌号未授权");
    const frame = await inner.capture(request);
    const detect = await detectEvidence(frame, request);
    const gate = await gateEvidence(frame, request);
    const evidence = {
      ...frame,
      ...(detect ? { detect } : {}),
      ...(gate ? { gate } : {}),
    };
    frames.set(request.id, {
      jpeg: frame.jpeg,
      at: frame.at,
      seq: frame.seq,
      digest: frame.digest,
      rect: frame.rect,
      width: frame.width,
      height: frame.height,
      crop: frame.meta?.crop || null,
      device: frame.meta?.device || null,
      telemetry: frame.meta?.telemetry || null,
      source: frame.source || "maixcam2",
      detect,
      gate,
    });
    return evidence;
  }
  return {
    host,
    regions: deviceRegions(tables),
    label: "MaixCAM2",
    camera: "maixcam2",
    capture,
    authorize: inner.authorize,
    vision: inner.vision,
    frame(id) {
      return frames.get(id) || null;
    },
    state() {
      const list = {};
      for (const [id, frame] of frames) {
        const vision = visionRecords.get(frame.digest) || null;
        list[id] = {
          digest: frame.digest,
          at: frame.at,
          seq: frame.seq,
          width: frame.width,
          height: frame.height,
          crop: frame.crop,
          device: frame.device,
          firmware: frame.telemetry?.firmware || null,
          temperature_c: frame.telemetry?.temp_mc_after != null ? frame.telemetry.temp_mc_after / 1000 : null,
          detect: frame.detect || null,
          gate: frame.gate || null,
          vision: vision
            ? {
                model: vision.model,
                ms: vision.ms,
                facts: vision.facts,
                error: vision.error,
                sentSha: vision.sentSha,
                at: vision.at,
              }
            : null,
        };
      }
      return { camera: "maixcam2", host, hasKey: !!key, tables: list };
    },
    fingerprint() {
      let value = "";
      for (const [id, frame] of frames) {
        const vision = visionRecords.get(frame.digest);
        value +=
          id +
          ":" +
          frame.digest.slice(0, 12) +
          ":" +
          frame.at +
          ":" +
          (vision?.at || 0) +
          ":" +
          (frame.detect?.at || 0) +
          ":" +
          (frame.gate?.at || 0) +
          ";";
      }
      return value;
    },
  };
}
