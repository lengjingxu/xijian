import { bindScreenResponse } from "./screen-response.mjs";
import {
  checkScene,
  checkTablePair,
  tablePair,
  requireTablePair,
} from "./controlled-scene.mjs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { hash } from "../../edge-runtime/device.mjs";
import { captureMaixcam2, cropJpeg } from "./maixcam2.mjs";

// Server assigned. The controlled-v1 wire protocol does not select a policy.
export const controlledSource = "controlled-v2";
const fields = new Set([
  "type",
  "scope",
  "token",
  "anchor",
  "purposes",
  "regions",
  "localOnly",
  "authorize",
  "controlled",
  "sendCrops",
]);
export const tableIds = Array.from({ length: 8 }, (_, i) => "T0" + (i + 1));
const ttl = 120000;
const width = 640,
  height = 480;

// Integer half-open pixel bounds, aligned to JPEG chroma samples. Never enlarge a box.
export function validateLayout(regions, anchor) {
  if (
    !regions ||
    typeof regions !== "object" ||
    Array.isArray(regions) ||
    !Object.keys(regions).length
  )
    throw Error("请至少框选一桌");
  const seen = [];
  for (const [id, box] of [["固定参照", anchor], ...Object.entries(regions)]) {
    if (seen.length && !tableIds.includes(id)) throw Error("桌号未授权");
    if (
      !Array.isArray(box) ||
      box.length !== 4 ||
      !box.every((x) => Number.isInteger(x) && x % 2 === 0)
    )
      throw Error(id + " 需要偶数像素边界");
    const [x, y, r, b] = box;
    if (
      x < 0 ||
      y < 0 ||
      r > width ||
      b > height ||
      r - x < 32 ||
      b - y < 32 ||
      (r - x) * (b - y) > width * height * (seen.length ? 0.35 : 0.1)
    )
      throw Error(
        id + " 越界或大小不合适，最小 32×32，参照最多占 10%，单桌最多占 35%",
      );
    for (const [other, [l, t, u, v]] of seen)
      if (x < u + 8 && r + 8 > l && y < v + 8 && b + 8 > t)
        throw Error(id + " 与 " + other + " 须间隔至少 8 像素");
    seen.push([id, box]);
  }
}

// Decode in memory. PGM carries the actual decoded dimensions, independent of board metadata.
export function gray(jpeg, w, h) {
  return new Promise((resolve, reject) => {
    const proc = execFile(
      "ffmpeg",
      [
        "-v",
        "error",
        "-f",
        "mjpeg",
        "-i",
        "pipe:0",
        "-frames:v",
        "1",
        "-f",
        "image2pipe",
        "-vcodec",
        "pgm",
        "pipe:1",
      ],
      {
        env: { PATH: process.env.PATH },
        encoding: "buffer",
        timeout: 5000,
        maxBuffer: width * height + 128,
      },
      (error, data) => {
        const header = Buffer.from("P5\n" + w + " " + h + "\n255\n");
        if (
          error ||
          data.length !== header.length + w * h ||
          !data.subarray(0, header.length).equals(header)
        )
          return reject(Error("实帧解码或分辨率不符"));
        resolve(data.subarray(header.length));
      },
    );
    proc.stdin.on("error", () => reject(Error("画面解码失败")));
    proc.stdin.end(jpeg);
  });
}

// Keep only a normalized feature vector for a user-selected fixed landmark.
function signature(pixels, [x, y, r, b]) {
  const values = [];
  for (let j = y; j < b; j += 2)
    for (let i = x; i < r; i += 2) values.push(pixels[j * width + i]);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const norm = Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0));
  if (norm < 15 * Math.sqrt(values.length))
    throw Error("固定参照缺少纹理，请重新标定");
  return values.map((v) => (v - mean) / norm);
}
function match(pixels, layout) {
  const next = signature(pixels, layout.anchor);
  if (next.reduce((sum, v, i) => sum + v * layout.vector[i], 0) < 0.9)
    throw Error("机位偏移或固定参照被遮挡，请重新标定");
}

export function calibratedCamera({
  host,
  user,
  clock = Date.now,
  readCamera = captureMaixcam2,
  timeoutMs = 20000,
  screenProfile,
  tableScene,
}) {
  if (
    tableScene !== undefined &&
    (tableScene !== tablePair || screenProfile !== undefined)
  )
    throw Error("不支持的桌心素材或座位校准组合");
  let draft,
    expiry,
    active,
    busy = false,
    lastBoardAt = 0,
    seq = 0,
    reason = "请先在机位页标定松果 CAM";
  const clearDraft = () => {
    clearTimeout(expiry);
    draft = null;
  };
  function revoke(message = "授权已撤销，请重新标定") {
    clearDraft();
    active = null;
    reason = message;
  }
  function status() {
    if (active && (clock() < active.approvedAt || clock() >= active.until))
      revoke("本次授权已过期，请重新标定");
    return active
      ? {
          source: active.source,
          ...(tableScene ? { tableScene } : {}),
          revision: active.revision,
          device: active.device,
          width,
          height,
          regions: structuredClone(active.regions),
          anchor: active.anchor.slice(),
          purposes: { ...active.purposes },
          until: active.until,
          baseline: active.baseline,
          review: active.review,
        }
      : { reason, regions: {} };
  }
  async function read(expected) {
    if (busy) throw Error("相机正在取帧");
    busy = true;
    const at = clock();
    try {
      const frame = await Promise.resolve()
        .then(() =>
          readCamera({
            host,
            user,
            width,
            height,
            quality: 80,
            timeoutMs,
            busyRetries: 0,
            exclusive: true,
          }),
        )
        .catch((err) => {
          if (/^busy(:|$)/.test(err?.message)) throw Error("设备忙，未采集");
          if (err?.message === "板端采集超时") throw Error("板端采集超时");
          throw Error("本机取帧失败，未发送");
        });
      const meta = frame.telemetry;
      if (
        !frame.device ||
        !/^[a-f0-9]{64}$/.test(frame.bootId) ||
        !meta?.camera_closed ||
        !meta.busy_acquired ||
        !meta.busy_released ||
        meta.busy_exists_after !== false ||
        !Buffer.isBuffer(frame.jpeg) ||
        frame.jpeg.length > 2 * 1024 * 1024 ||
        hash(frame.jpeg) !== frame.digest
      )
        throw Error("相机身份、释放状态或帧校验失败");
      const device = hash(JSON.stringify([frame.device, frame.bootId]));
      if (
        (expected && device !== expected.device) ||
        frame.width !== width ||
        frame.height !== height
      )
        throw Error("机位或分辨率已改变，请重新标定");
      if (
        !Number.isSafeInteger(frame.at) ||
        frame.at <= lastBoardAt ||
        clock() < at ||
        clock() - at > 15000
      )
        throw Error("相机返回过期或乱序画面");
      lastBoardAt = frame.at;
      const pixels = await gray(frame.jpeg, width, height);
      return {
        device,
        temperature_c: Number.isFinite(meta.temp_mc_after)
          ? meta.temp_mc_after / 1000
          : null,
        at,
        pixels,
        jpeg: frame.jpeg,
        digest: frame.digest,
        seq: ++seq,
      };
    } finally {
      busy = false;
    }
  }
  function checkDraft(token, stage) {
    if (
      !draft ||
      draft.token !== token ||
      draft.stage !== stage ||
      clock() >= draft.until ||
      clock() < draft.at
    )
      throw Error("标定已过期或被替换，请重新取帧");
    return draft;
  }
  async function calibrate(event) {
    if (event.type === "revoke") {
      revoke();
      return status();
    }
    if (
      event.scope !== "controlled-v1" ||
      Object.keys(event).some((k) => !fields.has(k))
    )
      throw Error("请在新版机位页核对模拟餐厅授权范围");
    if (event.type === "baseline") {
      if (busy || event.localOnly !== true)
        throw Error("请确认仅本机取帧，或等待相机释放");
      revoke("标定中，巡检已暂停");
      lastBoardAt = 0;
      const session = {};
      draft = session;
      const frame = await read();
      if (session !== draft) throw Error("标定已撤销");
      draft = {
        stage: "baseline",
        token: randomUUID(),
        at: frame.at,
        until: frame.at + ttl,
        device: frame.device,
        pixels: frame.pixels,
        jpeg: frame.jpeg,
        baseline: frame.digest,
      };
      expiry = setTimeout(
        clearDraft,
        Math.max(0, draft.until - clock()),
      ).unref();
      return { ...image(frame), token: draft.token, until: draft.until };
    }
    if (event.type === "review") {
      const start = checkDraft(event.token, "baseline");
      const { regions, anchor, purposes } = structuredClone(event);
      validateLayout(regions, anchor);
      if (
        !purposes ||
        Object.keys(purposes).length !== Object.keys(regions).length ||
        Object.keys(regions).some(
          (id) => !["seat", "table", "both"].includes(purposes[id]),
        )
      )
        throw Error("逐桌选择座位、桌心或明确同框授权");
      if (tableScene) requireTablePair(regions, purposes);
      const layout = {
        source: controlledSource,
        purposes,
        approved: {},
        device: start.device,
        baseline: start.baseline,
        regions,
        anchor,
        vector: signature(start.pixels, anchor),
      };
      if (screenProfile !== undefined)
        layout.response = bindScreenResponse(screenProfile, {
          ...layout,
          at: start.at,
        });
      const frame = await read(layout);
      checkDraft(event.token, "baseline");
      match(frame.pixels, layout);
      for (const [id, box] of Object.entries(regions)) {
        const pair = [];
        for (const source of [start.jpeg, frame.jpeg]) {
          const bytes = await cropJpeg(source, box, { native: true }).catch(
            () => {
              throw Error("本机裁剪失败，未发送");
            },
          );
          pair.push(
            tableScene
              ? await checkTablePair(bytes, box, { index: pair.length })
              : await checkScene(
                  bytes,
                  purposes[id],
                  box,
                  undefined,
                  layout.response,
                ),
          );
          checkDraft(event.token, "baseline");
        }
        layout.approved[id] = pair;
      }
      draft = {
        stage: "review",
        token: randomUUID(),
        at: start.at,
        until: start.until,
        layout: { ...layout, review: frame.digest },
      };
      return {
        ...image(frame),
        purposes,
        regions,
        anchor,
        token: draft.token,
        until: draft.until,
      };
    }
    if (event.type !== "approve" || event.authorize !== true)
      throw Error("需明确授权当前桌区");
    const { layout } = checkDraft(event.token, "review");
    if (event.controlled !== true || event.sendCrops !== true)
      throw Error("请核对两帧受控画面并明确授权发送选区");
    clearDraft();
    active = {
      ...layout,
      revision: randomUUID(),
      approvedAt: clock(),
      until: clock() + 600000,
    };
    return status();
  }
  function image(frame) {
    return {
      width,
      height,
      device: frame.device,
      digest: frame.digest,
      jpeg: frame.jpeg.toString("base64"),
    };
  }
  function requireRegion(id, revision) {
    status();
    if (!active) throw Error(reason);
    if (!tableIds.includes(id) || !active.regions[id])
      throw Error("本桌尚未标定授权");
    if (revision !== active.revision) throw Error("标定版本已变化");
    return active;
  }
  async function capture(id, revision) {
    const layout = requireRegion(id, revision);
    let frame;
    try {
      frame = await read(layout);
      requireRegion(id, revision);
      match(frame.pixels, layout);
    } catch (error) {
      if (layout === active && /机位|参照|身份|分辨率/.test(error.message))
        revoke(error.message);
      throw error;
    }
    const crop = layout.regions[id].slice();
    const jpeg = await cropJpeg(frame.jpeg, crop, { native: true });
    // Compare decoded luma of the actual outgoing JPEG to the authorized
    // source pixels. Lossy re-encoding precludes byte equality with the source.
    const [x, y, r, b] = crop;
    const decoded = await gray(jpeg, r - x, b - y);
    let error = 0;
    for (let j = y; j < b; j++)
      for (let i = x; i < r; i++)
        error += Math.abs(
          frame.pixels[j * width + i] - decoded[(j - y) * (r - x) + i - x],
        );
    if (error > 8 * decoded.length) throw Error("实帧裁图与授权像素不符");
    try {
      if (tableScene)
        await checkTablePair(jpeg, crop, { approved: layout.approved[id] });
      else
        await checkScene(
          jpeg,
          layout.purposes[id],
          crop,
          layout.approved[id],
          layout.response,
        );
    } catch {
      if (layout === active)
        revoke("受控模拟场景丢失或内容未通过复核，已撤销授权");
      throw Error("受控区域校验未通过，未发送");
    }
    requireRegion(id, revision);
    return {
      source: layout.source,
      purpose: layout.purposes[id],
      id,
      revision,
      device: layout.device,
      temperature_c: frame.temperature_c,
      seq: frame.seq,
      at: frame.at,
      crop,
      jpeg,
      digest: hash(jpeg),
    };
  }
  return {
    status,
    calibrate,
    capture,
    requireRegion,
    revoke,
    get busy() {
      return busy;
    },
  };
}
