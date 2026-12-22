import { createHash } from "node:crypto";

export function guard() {
  const has = (name, path) => process.permission.has(name, path);
  const permissions = {
    network: has("net"),
    child: has("child"),
    worker: has("worker"),
    legacy: has("fs.read", new URL("../../data", import.meta.url).pathname),
    simulation: has("fs.read", new URL("../sim", import.meta.url).pathname),
    externalWrite: has("fs.write", new URL("../", import.meta.url).pathname),
    credentials: Object.keys(process.env).some(
      (name) => !["TZ", "__CF_USER_TEXT_ENCODING"].includes(name),
    ),
  };
  if (Object.values(permissions).some(Boolean))
    throw Error("未满足离线隔离条件");
  return permissions;
}

const forbidden =
  /^(truth|hidden|answer|expected?|expect|expectations|invariants|scenario|future|score|schedule|token|password|authorization|image|jpeg|raw|prompt|url|endpoint|__proto__|constructor)$/i;
function validate(value) {
  if (value === null || typeof value !== "object") return;
  for (const key of Object.keys(value)) {
    if (forbidden.test(key)) throw Error("拒绝非可见字段");
    validate(value[key]);
  }
}
export function visible({ now, events, frames }) {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    !Array.isArray(events) ||
    !Array.isArray(frames)
  )
    throw Error("无效时间步");
  validate(events);
  validate(frames);
  for (const event of events) {
    if (
      event.receivedAt !== now ||
      event.occurredAt > now ||
      event.env !== "offline" ||
      typeof event.kind !== "string"
    )
      throw Error("非法投递");
  }
  return { now, events, frames };
}

const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function regions(frames) {
  const batches = new Map();
  for (const frame of frames) {
    if (Array.isArray(frame.regions)) throw Error("期望按桌分格输入");
    const {
      device,
      boot,
      frameSeq,
      capturedAt,
      regionRev,
      tableKey,
      grid,
      quality,
      observationId,
      cropDigest,
    } = frame;
    const key = JSON.stringify([device, boot, frameSeq, capturedAt, regionRev]);
    if (!batches.has(key))
      batches.set(key, {
        device,
        boot,
        frameSeq,
        capturedAt,
        regionRev,
        live: true,
        regions: [],
      });
    const batch = batches.get(key);
    if (quality === "global_light") batch.globalLight = true;
    if (quality === "moved") batch.moved = true;
    if (quality === "frozen") batch.live = false;
    if (quality === "busy") batch.busy = true;
    const valid = Array.isArray(grid) && cropDigest === digest(grid);
    batch.regions.push({
      tableKey,
      cells: grid,
      sample: observationId,
      privacySafe: ["ok", "occluded", "overlap", "out_of_bounds"].includes(
        quality,
      ),
      outOfBounds: quality === "out_of_bounds",
      occluded: quality === "occluded",
      overlap: quality === "overlap",
      ...(!valid ? { cropDigest: "invalid" } : {}),
    });
  }
  return [...batches.values()];
}
