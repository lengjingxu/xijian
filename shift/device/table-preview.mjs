// Explicit local tool, deliberately absent from the server and live API.
// The protected presenter owns the window, camera lease and attempt ledger.
// No default reader, credentials, send function or calibration token.
import { isDeepStrictEqual as same } from "node:util";
import { randomUUID } from "node:crypto";
import { hash } from "../../edge-runtime/device.mjs";
import {
  tablePair,
  previewDiagnostics,
  requireTablePair,
} from "./controlled-scene.mjs";
import { controlledSource, gray, validateLayout } from "./live-calibration.mjs";
import { cropJpeg } from "./maixcam2.mjs";

const scope = Object.freeze({
  type: "local-preview",
  source: controlledSource,
  tableScene: tablePair,
  id: "T01",
  purpose: "table",
  localOnly: true,
  sendCrops: false,
});

function anchorFeature(pixels, [l, t, r, b]) {
  const points = [];
  for (let y = t; y < b; y += 2)
    for (let x = l; x < r; x += 2) points.push(pixels[y * 640 + x]);
  const mean = points.reduce((s, v) => s + v, 0) / points.length;
  const norm = Math.sqrt(points.reduce((s, v) => s + (v - mean) ** 2, 0));
  if (norm < 15 * Math.sqrt(points.length)) throw Error("预览参照不足");
  return points.map((v) => (v - mean) / norm);
}

// register and guard are trusted in-process hooks of the pinned projection.
// A guard must cover the entire exposure, not just the instant of the call.
export function createTablePreview({
  request,
  device,
  guard,
  read,
  register,
  store,
  clock = Date.now,
}) {
  if (
    !same(request, scope) ||
    typeof device !== "string" ||
    !/^maixcam2@[^#]+#[^#]+$/.test(device) ||
    [guard, read, register, store].some((fn) => typeof fn !== "function")
  )
    throw Error("仅支持受保护的 T01 本地桌心预览");
  const session = randomUUID(),
    started = clock();
  let first,
    attempts = 0,
    busy = false,
    closed = false;
  function check() {
    const elapsed = clock() - started;
    if (
      closed ||
      !Number.isSafeInteger(elapsed) ||
      elapsed < 0 ||
      elapsed >= 60000 ||
      guard() !== true
    )
      throw Error("本地预览保护已中止");
  }
  async function next() {
    if (closed || busy || attempts >= 2)
      throw Error("本地预览已结束或正在取帧");
    busy = true;
    const index = attempts++;
    let frame, pixels, crop;
    try {
      check();
      const start = clock();
      const got = await read(index);
      frame = got.frame;
      check();
      const { measured, frameId } = got,
        m = frame.telemetry;
      if (
        typeof frameId !== "string" ||
        !/^F[1-9]\d*$/.test(frameId) ||
        frame.saved ||
        frame.device !== device ||
        m?.hostname !== device.split("#")[1] ||
        !/^[a-f0-9]{64}$/.test(frame.bootId) ||
        m?.camera_closed !== true ||
        m.busy_acquired !== true ||
        m.busy_released !== true ||
        m.busy_exists_after !== false ||
        frame.width !== 640 ||
        frame.height !== 480 ||
        !Buffer.isBuffer(frame.jpeg) ||
        frame.jpeg.length > 2 * 1024 * 1024 ||
        hash(frame.jpeg) !== frame.digest ||
        !Number.isSafeInteger(frame.at) ||
        !Number.isSafeInteger(measured) ||
        measured < start ||
        measured > clock() ||
        clock() - start > 15000 ||
        (first &&
          (first.frameId === frameId ||
            frame.bootId !== first.bootId ||
            frame.at <= first.at ||
            measured <= first.measured ||
            measured - first.measured > 30000))
      )
        throw Error("预览相机、时间或来源异常");
      pixels = await gray(frame.jpeg, 640, 480);
      const {
        layout,
        m: marks,
        margin,
        ok,
      } = register(pixels, structuredClone(first?.layout));
      const { areas, anchor } = layout;
      validateLayout(areas, anchor);
      requireTablePair(areas, { T01: "table" });
      const keys = ["tl", "tr", "bl", "br", "anchor"];
      if (
        ok !== true ||
        !Number.isFinite(margin) ||
        margin < 5 ||
        (first && !same(first.layout, layout)) ||
        keys.some((k) => {
          const p = marks[k];
          return (
            !p ||
            !Number.isFinite(p.score) ||
            p.score < 0.65 ||
            ["x", "y"].some(
              (a) =>
                !Number.isInteger(p[a]) ||
                Math.abs(p[a]) >= 16 ||
                (first && Math.abs(first.marks[k][a] - p[a]) > 2),
            )
          );
        })
      )
        throw Error("预览机位错位或越界");
      const feature = anchorFeature(pixels, anchor);
      if (
        first &&
        feature.reduce((s, v, i) => s + v * first.feature[i], 0) < 0.9
      )
        throw Error("预览参照被遮挡");
      const box = areas.T01.slice();
      check();
      crop = await cropJpeg(frame.jpeg, box, { native: true });
      const decoded = await gray(crop, 276, 156);
      let error = 0;
      for (let i = 0; i < decoded.length; i++)
        error += Math.abs(
          decoded[i] -
            pixels[(box[1] + Math.floor(i / 276)) * 640 + box[0] + (i % 276)],
        );
      decoded.fill(0);
      if (error > 8 * decoded.length || hash(frame.jpeg) !== frame.digest)
        throw Error("桌心像素不符");
      const comparisons = await previewDiagnostics(crop, index);
      check();
      const receipt = {
        ...scope,
        session,
        frameId,
        measured,
        box,
        sha256: hash(crop),
        deviceBinding: hash(JSON.stringify([session, device, frame.bootId])),
        pending: true,
        sent: false,
        comparisons,
      };
      // Publish one frame before scheduling the next. Never hand the writer
      // any unselected pixels or let a later error retract this receipt.
      await store(crop, structuredClone(receipt), check);
      if (!index)
        first = structuredClone({
          frameId,
          at: frame.at,
          measured,
          bootId: frame.bootId,
          feature,
          marks,
          layout,
        });
      return receipt;
    } catch (error) {
      closed = true;
      throw error;
    } finally {
      busy = false;
      if (attempts === 2) closed = true;
      if (closed) first = undefined;
      pixels?.fill(0);
      crop?.fill(0);
      if (Buffer.isBuffer(frame?.jpeg)) frame.jpeg.fill(0);
    }
  }
  return {
    next,
    close() {
      closed = true;
      first = undefined;
    },
  };
}
