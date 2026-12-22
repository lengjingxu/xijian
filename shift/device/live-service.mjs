import { createMaixcam2Adapter } from "./maixcam2.mjs";
import { recognizeLive } from "./live-vision.mjs";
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
  clock,
  adapterFactory = createMaixcam2Adapter,
  visionRun = recognizeLive,
  smartCrop = false,
  detections,
  motion,
  decode,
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
    smartCrop,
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
  async function capture(request) {
    if (!allowed.has(request.id)) throw Error("桌号未授权");
    const configured =
      smartCrop && typeof smartCrop === "object" && !Array.isArray(smartCrop)
        ? smartCrop
        : {};
    const smartSettings =
      smartCrop === true || (smartCrop && typeof smartCrop === "object")
        ? {
            ...configured,
            detections:
              detections ??
              request.detections ??
              request.yolo ??
              configured.detections ??
              null,
            motion: motion ?? request.motion ?? configured.motion ?? null,
            decode: decode ?? configured.decode ?? null,
          }
        : smartCrop;
    const frame = await inner.capture(
      smartSettings ? { ...request, smartCrop: smartSettings } : request,
    );
    frames.set(request.id, {
      jpeg: frame.jpeg,
      at: frame.at,
      seq: frame.seq,
      digest: frame.digest,
      rect: frame.rect,
      width: frame.width,
      height: frame.height,
      crop: frame.meta?.crop || null,
      smartCrop: frame.meta?.smartCrop || null,
      tableRect: frame.tableRect || frame.meta?.tableRect || frame.rect,
      device: frame.meta?.device || null,
      telemetry: frame.meta?.telemetry || null,
      source: frame.source || "maixcam2",
    });
    return frame;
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
          smartCrop: frame.smartCrop,
          tableRect: frame.tableRect,
          device: frame.device,
          firmware: frame.telemetry?.firmware || null,
          temperature_c: frame.telemetry?.temp_mc_after != null ? frame.telemetry.temp_mc_after / 1000 : null,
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
          ";";
      }
      return value;
    },
  };
}
