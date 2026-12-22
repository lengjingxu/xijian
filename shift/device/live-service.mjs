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

function publicFaceSummary(summary) {
  if (!summary || typeof summary !== "object") return null;
  const score = Number.isFinite(summary.score)
    ? Math.max(-1, Math.min(1, summary.score))
    : null;
  return {
    personId: typeof summary.personId === "string" ? summary.personId : null,
    score,
    isReturning: !!summary.isReturning,
    visitCount: Number.isInteger(summary.visitCount) ? summary.visitCount : 0,
    label:
      typeof summary.label === "string" && summary.label.trim()
        ? summary.label.trim().slice(0, 64)
        : summary.personId
          ? "已识别访客"
          : "新客",
    visitIncremented: !!summary.visitIncremented,
    isNew: !!summary.isNew,
    tableKey: summary.tableKey ?? null,
    visit: summary.visit ?? null,
    at: Number.isFinite(summary.at) ? summary.at : null,
  };
}

function publicFaceRecord(record) {
  if (!record || typeof record !== "object") return null;
  const faces = Array.isArray(record.faces)
    ? record.faces.slice(0, 16).map((face) => ({
        x: Number.isFinite(face?.x) ? Math.round(face.x) : null,
        y: Number.isFinite(face?.y) ? Math.round(face.y) : null,
        w: Number.isFinite(face?.w) ? Math.round(face.w) : null,
        h: Number.isFinite(face?.h) ? Math.round(face.h) : null,
        score: Number.isFinite(face?.score) ? Math.round(face.score * 1000) / 1000 : null,
        label: typeof face?.label === "string" ? face.label.slice(0, 64) : null,
        personId: typeof face?.personId === "string" ? face.personId : null,
      }))
    : [];
  return {
    status: record.status,
    at: Number.isFinite(record.at) ? record.at : null,
    tableKey: record.tableKey ?? null,
    visit: record.visit ?? null,
    error: record.error ?? null,
    faces,
    detected: Number.isInteger(record.detected)
      ? record.detected
      : Number.isInteger(record.faceCount)
        ? record.faceCount
        : faces.length,
    summary: publicFaceSummary(record.summary),
    telemetry: record.telemetry
      ? {
          hostname: record.telemetry.hostname ?? null,
          firmware: record.telemetry.firmware ?? null,
          camera_closed: record.telemetry.camera_closed ?? null,
          busy_acquired: record.telemetry.busy_acquired ?? null,
          busy_released: record.telemetry.busy_released ?? null,
          busy_exists_after: record.telemetry.busy_exists_after ?? null,
          temp_mc_after: record.telemetry.temp_mc_after ?? null,
          detect_attempts: record.telemetry.detect_attempts ?? null,
        }
      : null,
  };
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
  faceRun = null,
  faceTables = null,
  store = null,
} = {}) {
  if (!host) throw Error("需要松果 CAM 地址");
  const allowed = new Set(tables);
  let cameraChain = Promise.resolve();
  function withCamera(task) {
    const run = cameraChain.then(task, task);
    cameraChain = run.catch(() => {});
    return run;
  }
  const frames = new Map(),
    visionRecords = new Map(),
    faceRecords = new Map(),
    faceInFlight = new Map(),
    faceTablesAllowed = faceTables ? new Set(faceTables) : allowed;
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
  async function runFace(id, request) {
    if (typeof faceRun !== "function") return null;
    if (!faceTablesAllowed.has(id)) return null;
    const inflightKey = id + ":" + (request?.visit || "");
    if (faceInFlight.get(inflightKey)) return faceInFlight.get(inflightKey);
    const task = (async () => {
      const key = id + ":" + (request?.visit || "");
      const running = {
        status: "running",
        at: Date.now(),
        tableKey: id,
        visit: request?.visit || null,
        error: null,
        faces: [],
        summary: null,
      };
      faceRecords.set(key, running);
      try {
        const result = await withCamera(() =>
          faceRun({ id, visit: request?.visit || null, request, frame: frames.get(id) || null }),
        );
        const faces = Array.isArray(result?.faces) ? result.faces : [];
        const summary = publicFaceSummary(result?.summary || result?.face || null);
        const next = {
          status: "ok",
          at: result?.at || Date.now(),
          tableKey: id,
          visit: request?.visit || null,
          error: null,
          faces,
          detected: Number.isInteger(result?.detected) ? result.detected : faces.length,
          summary,
          telemetry: result?.telemetry || null,
        };
        faceRecords.set(key, next);
        if (summary && request?.visit) {
          try {
            const target = typeof store === "function" ? store() : store;
            target?.attachFace?.(id, summary, request.visit);
          } catch {}
        }
        return next;
      } catch (error) {
        const failed = {
          status: "failed",
          at: Date.now(),
          tableKey: id,
          visit: request?.visit || null,
          error: String(error?.message || error).slice(0, 160),
          faces: [],
          summary: null,
        };
        faceRecords.set(key, failed);
        return failed;
      }
    })();
    faceInFlight.set(inflightKey, task);
    try {
      return await task;
    } finally {
      faceInFlight.delete(inflightKey);
    }
  }
  async function capture(request) {
    if (!allowed.has(request.id)) throw Error("桌号未授权");
    const frame = await withCamera(() => inner.capture(request));
    const faceVisit = frame.visit ?? request.visit ?? null;
    frames.set(request.id, {
      visit: faceVisit,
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
    });
    if (typeof faceRun === "function" && faceTablesAllowed.has(frame.id)) {
      const prior = faceRecords.get(frame.id + ":" + (faceVisit || ""));
      if (!prior || prior.status !== "running") void runFace(frame.id, { ...request, visit: faceVisit });
    }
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
    face(id) {
      const entries = [...faceRecords.entries()]
        .filter(([key]) => key.startsWith(id + ":"))
        .map((entry) => entry[1]);
      return publicFaceRecord(entries.at(-1) || null);
    },
    state() {
      const list = {};
      for (const [id, frame] of frames) {
        if (!allowed.has(id)) continue;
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
          face: publicFaceRecord(faceRecords.get(id + ":" + (frame.visit || "")) || null),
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
