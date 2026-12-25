import { cropJpeg } from "./maixcam2.mjs";
import { hash } from "../../edge-runtime/device.mjs";
import { createTablePreview } from "./table-preview.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { calibratedCamera } from "./live-calibration.mjs";
import { tablePair } from "./controlled-scene.mjs";
import { shot, scope, anchor, consent } from "./fixtures/controlled.mjs";
const regions = { T01: [190, 116, 466, 272] },
  purposes = { T01: "table" };
const base = { type: "baseline", scope, localOnly: true };
function frame(name, patch = "") {
  return execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    "frames/T01-" + name + ".jpg",
    "-vf",
    "crop=276:156:456:218,pad=640:480:190:116" +
      patch +
      ",drawbox=x=16:y=16:w=40:h=80:t=fill:c=white",
    "-frames:v",
    "1",
    "-q:v",
    "2",
    "-f",
    "mjpeg",
    "pipe:1",
  ]);
}
const a = frame("clean"),
  b = frame("left");
function camera(sequence, opt = { tableScene: tablePair }) {
  let n = 0;
  const cam = calibratedCamera({
    ...opt,
    readCamera: async () => shot(sequence[n++], n),
  });
  return {
    cam,
    review: async (extra = {}) => {
      const first = await cam.calibrate(base);
      return cam.calibrate({
        type: "review",
        scope,
        anchor,
        regions,
        purposes,
        token: first.token,
        ...extra,
      });
    },
  };
}
test("only the isolated table pair admits the two distinct centers, never sends on review", async () => {
  const { cam, review } = camera([
    a,
    b,
    b,
    frame("clean", ",drawbox=x=190:y=116:w=6:h=6:c=white:t=fill"),
  ]);
  const pair = await review();
  assert.deepEqual(cam.status().regions, {});
  await assert.rejects(
    cam.calibrate({
      type: "approve",
      token: pair.token,
      scope,
      authorize: true,
    }),
    /明确授权/,
  );
  const s = await cam.calibrate({
    type: "approve",
    token: pair.token,
    ...consent,
  });
  assert.equal(s.tableScene, tablePair);
  assert.equal((await cam.capture("T01", s.revision)).purpose, "table");
  await assert.rejects(cam.capture("T02", s.revision), /未标定/);
  await assert.rejects(cam.capture("T01", s.revision), /校验未通过/);
  assert.deepEqual(cam.status().regions, {});
});
test("no camera policy from HTTP, no reuse of default, seat or another table", async () => {
  assert.throws(() => camera([], { tableScene: "unknown" }), /不支持/);
  assert.throws(
    () => camera([], { tableScene: tablePair, screenProfile: {} }),
    /不支持/,
  );
  await assert.rejects(
    camera([]).cam.calibrate({ ...base, tableScene: tablePair }),
    /新版/,
  );
  await assert.rejects(camera([a, b], {}).review(), /不匹配/);
  for (const extra of [
    { purposes: { T01: "seat" } },
    { purposes: { T01: "both" } },
    { regions: { T02: regions.T01 }, purposes: { T02: "table" } },
    { regions: { T01: [190, 116, 468, 272] } },
  ]) {
    await assert.rejects(camera([a]).review(extra), /仅限 T01/);
  }
});
test("repeated, reversed and occluded tabletop references are rejected", async () => {
  for (const seq of [
    [a, a],
    [b, a],
    [a, frame("left", ",drawbox=x=340:y=158:w=66:h=68:t=fill:c=white")],
  ]) {
    await assert.rejects(camera(seq).review(), /内容或双帧/);
  }
});

const local = {
  type: "local-preview",
  source: "controlled-v2",
  tableScene: tablePair,
  id: "T01",
  purpose: "table",
  localOnly: true,
  sendCrops: false,
};
const device = "maixcam2@fixture#fixture";
function localRun(images, options = {}) {
  const writes = [];
  let reads = 0;
  const preview = createTablePreview({
    request: local,
    device,
    guard: () => true,
    read: async (index) => {
      reads++;
      const frame = shot(Buffer.from(images[index]), index + 1);
      frame.device = device;
      frame.telemetry.hostname = "fixture";
      return { frame, frameId: "F" + (index + 1), measured: Date.now() };
    },
    register: () => ({
      ok: true,
      margin: 12,
      layout: { areas: regions, anchor },
      m: Object.fromEntries(
        ["tl", "tr", "bl", "br", "anchor"].map((k) => [
          k,
          { x: 0, y: 0, score: 0.91 },
        ]),
      ),
    }),
    store: (bytes, receipt, check) => {
      check();
      assert.equal(hash(bytes), receipt.sha256);
      writes.push({ bytes: Buffer.from(bytes), receipt });
    },
    ...options,
  });
  return { preview, writes, readCount: () => reads };
}

test("local preview publishes each original center independently; color diagnostic never authorizes sending", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", () => {
    calls++;
    throw Error("forbidden");
  });
  const bright = frame("left", ",lut=y='val+36'");
  const { preview, writes } = localRun([a, bright]);
  const first = await preview.next();
  assert.equal(writes.length, 1);
  const second = await preview.next();
  assert.ok(second.comparisons[1].mae > 30);
  assert.equal(second.comparisons[1].matches, false);
  assert.equal(first.session, second.session);
  assert.equal(writes.length, 2);
  for (const [i, item] of writes.entries()) {
    assert.deepEqual(
      item.bytes,
      await cropJpeg([a, bright][i], regions.T01, { native: true }),
    );
    assert.equal(item.receipt.pending, true);
    assert.equal(item.receipt.sent, false);
    assert.equal(item.receipt.token, undefined);
  }
  await assert.rejects(preview.next(), /结束/);
  const live = camera([a, bright]);
  await assert.rejects(live.review(), /双帧/);
  await assert.rejects(
    live.cam.calibrate({ ...consent, type: "approve", token: second.session }),
    /标定/,
  );
  await assert.rejects(live.cam.capture("T01", first.session), /标定/);
  assert.equal(calls, 0);
});

test("local preview fails closed on occlusion, displacement, border or wrong view without removing frame one", async () => {
  for (const patch of [
    ",drawbox=x=292:y=145:w=46:h=38:c=white:t=fill",
    ",drawbox=x=190:y=116:w=12:h=12:c=white:t=fill",
    ",drawbox=x=454:y=260:w=12:h=12:c=black:t=fill",
    ",crop=628:480:12:0,pad=640:480:0:0",
  ]) {
    const { preview, writes } = localRun([a, frame("left", patch)]);
    await preview.next();
    await assert.rejects(preview.next(), /结构|遮挡/);
    assert.equal(writes.length, 1);
  }
  const wrong = localRun([b]);
  await assert.rejects(wrong.preview.next(), /结构/);
  assert.equal(wrong.writes.length, 0);
});

test("local preview refuses authorization changes, wrong camera, unsafe screen, misregistration and crop expansion", async () => {
  for (const change of [
    { id: "T02" },
    { purpose: "seat" },
    { sendCrops: true },
    { type: "review" },
    { authorize: true },
    { localOnly: false },
  ]) {
    assert.throws(
      () => localRun([], { request: { ...local, ...change } }),
      /仅支持/,
    );
  }
  let safe = true;
  const lost = localRun([a], { guard: () => safe });
  await lost.preview.next();
  safe = false;
  await assert.rejects(lost.preview.next(), /保护/);
  assert.equal(lost.readCount(), 1);
  assert.equal(lost.writes.length, 1);
  for (const opt of [
    { device: "maixcam2@other#other" },
    { guard: () => false },
    ...[
      { areas: { T01: [380, 116, 656, 272] }, anchor },
      { areas: { T01: [188, 116, 466, 272] }, anchor },
      { areas: regions, anchor },
    ].map((layout) => ({ register: () => ({ ok: true, margin: 4, layout }) })),
  ]) {
    const x = localRun([a], opt);
    await assert.rejects(x.preview.next(), /来源|保护|越界|仅限/);
    await assert.rejects(x.preview.next(), /结束/);
    assert.equal(x.writes.length, 0);
  }
});

test("closing local preview during acquisition suppresses that frame and prevents a retry", async () => {
  const wait = Promise.withResolvers();
  const x = localRun([a], {
    read: async () => {
      await wait.promise;
      return { frame: shot(Buffer.from(a), 1) };
    },
  });
  const reading = x.preview.next();
  await assert.rejects(x.preview.next(), /正在取帧/);
  x.preview.close();
  wait.resolve();
  await assert.rejects(reading, /已中止/);
  assert.equal(x.writes.length, 0);
  await assert.rejects(x.preview.next(), /结束/);
});

test("review deadline starts at baseline; approval needs the live token, never local receipts", async () => {
  let now = 1800000000000;
  const create = () =>
    camera([a, b], { tableScene: tablePair, clock: () => now });
  const first = create(),
    start = now;
  const draft = await first.cam.calibrate(base);
  now += 18000;
  const reviewed = await first.cam.calibrate({
    scope,
    type: "review",
    token: draft.token,
    regions,
    purposes,
    anchor,
  });
  assert.equal(reviewed.until, start + 120000);
  now = reviewed.until;
  await assert.rejects(
    first.cam.calibrate({ ...consent, type: "approve", token: reviewed.token }),
    /过期/,
  );
  const other = create();
  const review = await other.review();
  const grant = await other.cam.calibrate({
    ...consent,
    type: "approve",
    token: review.token,
  });
  assert.equal(grant.until, now + 600000);
  now = grant.until;
  assert.equal(other.cam.status().revision, undefined);
});
