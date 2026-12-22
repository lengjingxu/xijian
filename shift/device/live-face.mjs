import { faceMaixcam2 } from "./maixcam2-face.mjs";

function rank(item) {
  let value = 0;
  if (item.isReturning) value += 4;
  if (item.personId) value += 2;
  value += Math.max(-1, Math.min(1, Number(item.score) || 0));
  return value;
}

export function createLiveFace({
  faces,
  faceRunner = faceMaixcam2,
  host,
  user = "root",
  clock = Date.now,
  maxFaces = 4,
  timeoutMs = 6000,
  busyRetries = 0,
  useFrameImage = false,
  frameImage = null,
} = {}) {
  if (!faces) throw Error("需要人脸库实例");
  if (!host) throw Error("需要松果 CAM 地址");
  if (typeof faceRunner !== "function") throw Error("invalid_face_runner");
  async function run({ id, visit, frame } = {}) {
    const at = clock();
    let result;
    let imagePath = null;
    try {
      if (useFrameImage && typeof frameImage === "function" && frame?.jpeg?.length) {
        try {
          imagePath = await frameImage(frame, { id, visit });
        } catch {
          imagePath = null;
        }
      }
      const options = { host, user, conf: 0.5, timeoutMs, busyRetries };
      if (imagePath) options.image = imagePath;
      result = await faceRunner(options);
    } catch (error) {
      return {
        at,
        tableKey: id || null,
        visit: visit || null,
        detected: 0,
        faces: [],
        summary: null,
        telemetry: null,
        error: String(error?.message || error).slice(0, 160),
        degraded: true,
      };
    }
    const rawFaces = Array.isArray(result?.faces) ? result.faces : [];
    const candidates = rawFaces
      .filter((face) => Array.isArray(face.embedding) && face.embedding.length >= 2)
      .slice(0, Math.max(1, maxFaces));
    const identified = [];
    for (const face of candidates) {
      try {
        const match = faces.identify(face.embedding, {
          at,
          tableKey: id || null,
          visitId: visit || undefined,
        });
        identified.push({
          ...face,
          personId: match.personId,
          score: match.score,
          isReturning: match.isReturning,
          visitCount: match.visitCount,
          label: match.label,
          visitIncremented: match.visitIncremented,
          isNew: match.isNew,
        });
      } catch {
        // 单张坏 embedding 跳过，不影响同一帧其他人脸或主取帧流程。
      }
    }
    let summary = null;
    if (identified.length) {
      const picked = identified.reduce((best, item) =>
        rank(item) > rank(best) ? item : best,
      );
      summary = {
        personId: picked.personId,
        score: picked.score,
        isReturning: picked.isReturning,
        visitCount: picked.visitCount,
        label: picked.label,
        visitIncremented: picked.visitIncremented,
        isNew: picked.isNew,
        tableKey: id || null,
        visit: visit || null,
        at,
      };
    }
    return {
      at: result?.at || at,
      tableKey: id || null,
      visit: visit || null,
      detected: rawFaces.length,
      faces: identified,
      summary,
      telemetry: result?.telemetry || null,
    };
  }
  return { run };
}
