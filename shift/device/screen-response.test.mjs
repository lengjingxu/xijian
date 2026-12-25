import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  neutralAt,
  diagnoseNeutralBoards,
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
function neutralPair() {
  return {
    source: "controlled-v2",
    table: "T01",
    purpose: "seat",
    region,
    first: { ...board(false, (v) => v), kind: "neutral-fit" },
    second: { ...board(true, (v) => v), kind: "neutral-held" },
  };
}
// Independent, fixed pixel windows. Boundaries are exclusive.
function offset(data, left, top, channel, delta) {
  for (let y = top; y < top + 8; y++)
    for (let x = left; x < left + 8; x++)
      data.rgb[(y * w + x) * 3 + channel] += delta;
}
test("最差点保留两张板的行列、通道和带符号误差，首板超限仍独立诊断第二板", () => {
  const pair = neutralPair();
  // Top left: train black. Bottom right: held gray 192.
  offset(pair.first, 7, 7, 0, 33);
  offset(pair.second, 139, 252, 2, 35);
  const stats = diagnoseNeutralBoards(pair);
  const [a, b] = stats.checks;
  assert.deepEqual(a.worst, {
    row: 1,
    column: 1,
    gray: 0,
    channel: "R",
    signedError: 33,
  });
  assert.deepEqual(b.worst, {
    row: 12,
    column: 7,
    gray: 192,
    channel: "B",
    signedError: 35,
  });
  for (const s of stats.checks) {
    assert.equal(s.overPeak, 1);
    assert.equal(s.ties, 1);
    assert.equal(s.meanError, s.peakError / 252);
  }
  assert.throws(() => measureScreenResponse(pair), /独立灰阶/);
  assert.throws(() => bindScreenResponse(stats, metadata), /独立灰阶/);
});
test("等于峰值上限时保留并列数，留出板多偏一个采样值就拒绝", () => {
  const pair = neutralPair();
  offset(pair.second, 7, 7, 1, -32);
  offset(pair.second, 7, 7, 2, -32);
  const a = diagnoseNeutralBoards(pair),
    measured = measureScreenResponse(pair);
  assert.deepEqual(
    a.checks.map((c) => ({ avg: c.meanError, peak: c.peakError })),
    measured.errors,
  );
  assert.equal(a.checks[1].ties, 2);
  assert.equal(a.checks[1].overPeak, 0);
  assert.equal(a.checks[1].worst.signedError, -32);
  pair.second.rgb[(7 * w + 7) * 3 + 2]--;
  const b = diagnoseNeutralBoards(pair);
  assert.deepEqual(b.checks[0], a.checks[0]);
  assert.equal(b.checks[1].overPeak, 1);
  assert.deepEqual(b.checks[1].worst, {
    row: 1,
    column: 1,
    channel: "B",
    gray: 192,
    signedError: -32 - 1 / 64,
  });
  assert.throws(() => measureScreenResponse(pair), /独立灰阶/);
});
test("受控灰阶诊断只给本地摘要，错误来源、帧序、机位或尺寸不产生输出", () => {
  const p = neutralPair();
  for (const invalid of [
    { source: "store-layout-v1" },
    { table: "T02" },
    { purpose: "both" },
    { first: { ...p.first, kind: "seat" } },
    { second: { ...p.second, kind: "neutral-fit" } },
    { second: { ...p.second, device: "b".repeat(64) } },
    { second: { ...p.second, at: 1000 } },
    { second: { ...p.second, rgb: Buffer.alloc(1) } },
    { region: [206, 40, 361, 308] },
  ])
    assert.throws(
      () => diagnoseNeutralBoards({ ...p, ...invalid }),
      /独立灰阶/,
    );
  p.first.rgb[(7 * w + 7) * 3] = 255;
  offset(p.second, 7, 7, 0, 40);
  const stats = diagnoseNeutralBoards(p);
  assert.deepEqual(stats.checks[0].noisiest, {
    row: 1,
    column: 1,
    channel: "R",
    gray: 0,
  });
  assert.deepEqual(stats.checks[1].widestGap, {
    row: 1,
    column: 1,
    channel: "R",
    lowChannel: "G",
    gray: 192,
  });
  assert.doesNotMatch(
    JSON.stringify(stats),
    /rgb|device|curves|lut|at":|region|Buffer|\[\d/,
  );
  assert.throws(() => measureScreenResponse(p), /独立灰阶/);
});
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
