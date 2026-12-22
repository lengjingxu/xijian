import { hash } from "../../edge-runtime/device.mjs";

export function createCloudAdapter({ tables = ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"], vision, clock = Date.now } = {}) {
  const allowed = new Set(tables);
  let seq = 0;
  let lastAt = 0;
  let lastDigest = null;
  const history = [];
  const frames = new Map();

  function authorize(frame) {
    if (!allowed.has(frame.id)) return { allowed: false, reason: "桌号未授权" };
    if (!frame.jpeg || hash(frame.jpeg) !== frame.digest)
      return { allowed: false, reason: "帧哈希不匹配" };
    const telemetry = frame.telemetry || {};
    if (telemetry.camera_closed === false)
      return { allowed: false, reason: "相机未确认释放" };
    if (telemetry.busy_exists_after === true)
      return { allowed: false, reason: "忙碌标记未释放" };
    return {
      allowed: true,
      source: "maixcam2",
      sample: {
        id: "maixcam2-" + frame.id,
        sha: frame.digest,
        rect: frame.rect,
        site: frame.device || "cloud-upload",
      },
    };
  }

  return {
    allowed,
    authorize,
    async ingest(frame, run, options = {}) {
      const started = clock();
      const check = authorize(frame);
      if (!check.allowed) throw Error(check.reason);
      if (!frame.jpeg || hash(frame.jpeg) !== frame.digest)
        throw Error("帧哈希不匹配");
      const crop = Array.isArray(frame.rect) && frame.rect.length === 4
        ? frame.rect.map((value) => Math.round(value * (frame.width || 1)))
        : null;
      seq = Math.max(seq + 1, frame.seq || clock());
      const at = Math.max(lastAt + 1, Math.min(clock() - 1, frame.at));
      lastAt = at;
      lastDigest = frame.digest;
      const entry = {
        ...frame,
        at,
        seq,
        rect: crop,
        source: "maixcam2",
        meta: {
          device: check.sample.site,
          width: frame.width,
          height: frame.height,
          crop,
          boardCapturedAt: frame.at,
          hostStartedAt: started,
          telemetry: frame.telemetry || null,
        },
      };
      const result = await run(entry, options);
      history.push({ ...entry, jpeg: undefined });
      frames.set(entry.id, { ...entry });
      return result;
    },
    async vision(sample, key) {
      if (sample.sha && hash(sample.jpeg) !== sample.sha)
        throw Error("请求图片校验失败");
      if (vision) {
        const reply = await vision(sample, key);
        return reply;
      }
      const { recognizeLive } = await import("./live-vision.mjs");
      const record = await recognizeLive(sample.jpeg, key);
      if (record.error) return { raw: null, model: null, ms: record.ms, error: record.error };
      return { raw: record.raw, model: record.responseModel || record.model, ms: record.ms };
    },
    frame(id) {
      return frames.get(id) || null;
    },
    state() {
      const tables = {};
      for (const [id, frame] of frames) {
        tables[id] = {
          digest: frame.digest,
          at: frame.at,
          seq: frame.seq,
          width: frame.width,
          height: frame.height,
          crop: frame.rect,
          device: frame.device,
          temperature_c: frame.telemetry?.temp_mc != null ? frame.telemetry.temp_mc / 1000 : null,
          vision: null,
        };
      }
      return { camera: "maixcam2", host: "cloud", hasKey: true, tables };
    },
    history,
  };
}
