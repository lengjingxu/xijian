import { hash } from "../../edge-runtime/device.mjs";

export function createCloudAdapter({ tables = ["T01", "T02", "T03", "T04", "T05", "T06", "T07", "T08"], vision, clock = Date.now } = {}) {
  const allowed = new Set(tables);
  let seq = 0;
  let lastAt = 0;
  let lastDigest = null;
  const history = [];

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
      return result;
    },
    async vision(sample, key) {
      if (sample.sha && hash(sample.jpeg) !== sample.sha)
        throw Error("请求图片校验失败");
      if (vision) return vision(sample, key);
      const { recognizeLive } = await import("./live-vision.mjs");
      return recognizeLive(sample.jpeg, key);
    },
    history,
    get state() {
      return { seq, lastAt, lastDigest };
    },
  };
}
