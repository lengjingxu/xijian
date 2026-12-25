import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  neutralAt,
  measureScreenResponse,
  bindScreenResponse,
} from "./screen-response.mjs";
import { checkScene } from "./controlled-scene.mjs";
const w = 154,
  h = 268,
  region = [206, 40, 360, 308],
  device = "a".repeat(64);
const metadata = {
  device,
  at: 5000,
  source: "controlled-v2",
  regions: { T01: region },
  purposes: { T01: "seat" },
};
const transfer = (v, c, x, y) =>
  Math.max(
    0,
    Math.min(
      255,
      Math.round(
        61 +
          0.64 * v +
          [6, 0, -4][c] +
          9 * Math.sin((v * Math.PI) / 255) +
          8 * (x / w - y / h),
      ),
    ),
  );
function image(fn) {
  const data = Buffer.alloc(w * h * 3);
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++)
      for (let c = 0; c < 3; c++) data[(j * w + i) * 3 + c] = fn(i, j, c);
  return data;
}
function board(second, curve = transfer) {
  return {
    device,
    at: second ? 2000 : 1000,
    rgb: image((x, y, c) =>
      curve(neutralAt(((x * 7) / w) | 0, ((y * 12) / h) | 0, second), c, x, y),
    ),
  };
}
function profile(curve = transfer) {
  return measureScreenResponse({
    region,
    first: board(false, curve),
    second: board(true, curve),
  });
}
const ff = (args, input) =>
  execFileSync("ffmpeg", ["-v", "error", ...args, "-frames:v", "1", "pipe:1"], {
    input,
  });
const jpeg = (data) =>
  ff(
    [
      "-f",
      "rawvideo",
      "-pixel_format",
      "rgb24",
      "-video_size",
      "154x268",
      "-i",
      "pipe:0",
      "-q:v",
      "2",
      "-f",
      "mjpeg",
    ],
    data,
  );
const source = (n = 0, box = "266:462:784:188") =>
  ff([
    "-i",
    fileURLToPath(new URL("../review/media/v2-" + n + ".png", import.meta.url)),
    "-vf",
    "crop=" + box + ",scale=154:268:flags=area",
    "-pix_fmt",
    "rgb24",
    "-f",
    "rawvideo",
  ]);
function render(src, curve = transfer) {
  return image((x, y, c) => curve(src[3 * (y * w + x) + c], c, x, y));
}
test("独立色阶必须通过留出验证，绑定设备、用途、区域、时效且仅能领取一次", () => {
  const p = profile();
  assert.throws(() => bindScreenResponse({ ...p }, metadata));
  bindScreenResponse(p, metadata);
  assert.throws(() => bindScreenResponse(p, metadata));
  for (const bad of [
    { device: "b".repeat(64) },
    { purposes: { T01: "both" } },
    { regions: { T02: region } },
    { source: "store-layout-v1" },
    { at: 93001 },
    { regions: { T01: [206, 42, 360, 310] } },
  ])
    assert.throws(() => bindScreenResponse(profile(), { ...metadata, ...bad }));
  for (const second of [
    board(false),
    board(true, () => 128),
    board(true, (v) => 255 - v),
    { ...board(true), device: "b".repeat(64) },
  ])
    assert.throws(() =>
      measureScreenResponse({ first: board(false), second, region }),
    );
  assert.throws(() => profile(() => 132));
});
test("固定响应只预测参考，原始 JPEG 保持不变，旧图不能跨机位复用", async () => {
  const handle = bindScreenResponse(profile(), metadata);
  for (const n of [0, 145]) {
    const j = jpeg(render(source(n))),
      copy = Buffer.from(j);
    await assert.rejects(checkScene(j, "seat", region));
    const approved = await checkScene(j, "seat", region, undefined, handle);
    assert.deepEqual(copy, j);
    await checkScene(j, "seat", region, [approved], handle);
    await assert.rejects(
      checkScene(j, "seat", region, [Buffer.alloc(approved.length)], handle),
    );
    await assert.rejects(checkScene(j, "table", region, undefined, handle));
  }
});
test("四角、侧边、贴片、聊天条、遮挡与邻座干扰在授权前拒绝", async () => {
  const handle = bindScreenResponse(profile(), metadata),
    src = render(source(145));
  const attack = (buf) =>
    assert.rejects(checkScene(jpeg(buf), "seat", region, undefined, handle));
  for (const [x, y, a, b] of [
    [0, 0, 5, 5],
    [149, 0, 5, 5],
    [0, 263, 5, 5],
    [149, 263, 5, 5],
    [0, 128, 6, 12],
    [46, 116, 30, 42],
    [7, 23, 140, 27],
  ]) {
    const data = Buffer.from(src);
    for (let j = y; j < y + b; j++)
      for (let i = x; i < x + a; i++) {
        const k = (j * w + i) * 3;
        data.set((i + j) % 5 === 0 ? [4, 6, 7] : [255, 0, 244], k);
      }
    await attack(data);
  }
  for (const n of [
    source(0, "266:462:240:188"),
    source(145, "266:462:500:188"),
    source(120),
    Buffer.alloc(w * h * 3, 125),
  ])
    await attack(render(n));
});
test("增亮、暗部、色温及局部光照均按独立校准验证，无有效响应不能使用", async () => {
  const src = source(0);
  for (const f of [
    (v) => 32 + 0.85 * v,
    (v) => 5 + 0.72 * v,
    (v, c) => 28 + 0.78 * v + [14, 5, -7][c],
    (v, c, x, y) => 35 + 0.76 * v + 12 * (x / w - y / h),
  ]) {
    const a = await checkScene(
      jpeg(render(src, f)),
      "seat",
      region,
      undefined,
      bindScreenResponse(profile(f), metadata),
    );
    assert.equal(a.length, w * h * 3);
  }
});

import { calibratedCamera } from "./live-calibration.mjs";
import { hash } from "../../edge-runtime/device.mjs";
test("正式双帧绑定独立标板，撤权后禁止复用，网页不能提供响应", async () => {
  let t = 9000,
    seq = 0;
  const bootId = "1".repeat(64),
    name = "unit",
    device = hash(JSON.stringify([name, bootId]));
  const frames = [0, 145].map((n) => {
    const seat = render(source(n));
    const raw = Buffer.alloc(640 * 480 * 3, 140);
    for (let j = 0; j < h; j++)
      seat.copy(raw, ((40 + j) * 640 + 206) * 3, j * w * 3, (j + 1) * w * 3);
    for (let y = 64; y < 150; y++)
      for (let x = 70; x < 126; x++)
        raw.fill(
          (x ^ y) & 8 ? 225 : 20,
          (640 * y + x) * 3,
          (640 * y + x + 1) * 3,
        );
    return ff(
      [
        "-f",
        "rawvideo",
        "-pixel_format",
        "rgb24",
        "-video_size",
        "640x480",
        "-i",
        "pipe:0",
        "-q:v",
        "2",
        "-f",
        "mjpeg",
      ],
      raw,
    );
  });
  const screenProfile = measureScreenResponse({
    first: { ...board(false), device },
    second: { ...board(true), device },
    region,
  });
  const cam = calibratedCamera({
    clock: () => t,
    screenProfile,
    readCamera: async () => {
      const jpeg = frames[seq++ % 2];
      return {
        device: name,
        bootId,
        jpeg,
        digest: hash(jpeg),
        width: 640,
        height: 480,
        at: ++t,
        telemetry: {
          camera_closed: true,
          busy_acquired: true,
          busy_released: true,
          busy_exists_after: false,
        },
      };
    },
  });
  const send = (type, data) =>
    cam.calibrate({ type, scope: "controlled-v1", ...data });
  await assert.rejects(send("baseline", { localOnly: true, screenProfile }));
  async function review() {
    const a = await send("baseline", { localOnly: true });
    return send("review", {
      token: a.token,
      regions: { T01: region },
      anchor: [70, 64, 126, 150],
      purposes: { T01: "seat" },
    });
  }
  const b = await review();
  const grant = await send("approve", {
    token: b.token,
    controlled: true,
    authorize: true,
    sendCrops: true,
  });
  assert(!JSON.stringify(grant).includes("curves"));
  assert.equal((await cam.capture("T01", grant.revision)).purpose, "seat");
  await send("revoke", {});
  await assert.rejects(cam.capture("T01", grant.revision));
  await assert.rejects(review(), /独立灰阶/);
  await send("revoke", {});
});
