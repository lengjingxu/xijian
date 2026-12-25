import { cropJpeg } from "./maixcam2.mjs";
import { hash } from "../../edge-runtime/device.mjs";
import { createTablePreview } from "./table-preview.mjs";
import { privatePreviewFiles } from "./table-preview-files.mjs";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
      ",drawbox=x=16:y=16:w=40:h=80:t=fill:c=white,drawbox=x=102:y=68:w=18:h=86:t=fill:c=white",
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
  ownerOnly: true,
  source: "controlled-v2",
  tableScene: tablePair,
  id: "T01",
  purpose: "table",
  localOnly: true,
  sendCrops: false,
};
const device = "maixcam2@fixture#fixture";
function registration() {
  return {
    ok: true,
    margin: 14,
    layout: { areas: structuredClone(regions), anchor: [82, 68, 120, 154] },
    m: Object.fromEntries(
      ["tl", "tr", "bl", "br", "anchor"].map((k) => [
        k,
        { x: 0, y: 0, score: 0.91 },
      ]),
    ),
  };
}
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
    register: registration,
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

test("owner can inspect different dishes or unknown structure without certifying either frame", async () => {
  // Real, distinct project fixtures in the opposite order to the references.
  const { preview, writes } = localRun([b, a]);
  for (const i of [0, 1]) {
    const item = await preview.next();
    assert.equal(item.referenceIndex, i);
    assert.equal(item.ownerOnly, true);
    assert.equal(item.contentStatus, "unverified");
    assert.equal(item.exportAllowed, false);
    assert.equal(item.sent, false);
    assert.equal(item.pending, true);
    assert.equal(item.comparisons[i].matches, false);
    assert.equal(item.comparisons[1 - i].matches, true);
    assert.deepEqual(
      item.anomalies.filter((x) => x !== "色差"),
      ["缩略纹理", "横向结构", "纵向结构", "参照匹配"],
    );
    assert.deepEqual(item, writes[i].receipt);
    assert.deepEqual(
      writes[i].bytes,
      await cropJpeg([b, a][i], regions.T01, { native: true }),
    );
  }
  await assert.rejects(camera([b, a]).review(), /内容或双帧/);
  for (const patch of [
    ",drawbox=x=292:y=145:w=46:h=38:c=white:t=fill",
    ",drawbox=x=190:y=116:w=12:h=12:c=white:t=fill",
    ",drawbox=x=454:y=260:w=12:h=12:c=black:t=fill",
  ]) {
    const run = localRun([a, frame("left", patch)]);
    await run.preview.next();
    const changed = await run.preview.next();
    assert.ok(changed.anomalies.length);
    assert.equal(changed.contentStatus, "unverified");
    assert.equal(changed.exportAllowed, false);
    assert.equal(run.writes.length, 2);
  }
});

test("untrusted position or lost reference stops preview even with identical table pixels", async () => {
  for (const tamper of [
    (x) => (x.layout.areas.T01 = [194, 116, 470, 272]),
    (x) => (x.layout.anchor = anchor),
    (x) => (x.m.tl.score = 0.64),
    (x) => (x.m.br.x = 16),
    (x) => (x.m.tl.x = 12),
    (x) => (x.m.tr.x = -4),
    (x) => (x.ok = false),
  ]) {
    let n = 0;
    const run = localRun([a, b], {
      register: () => {
        const x = registration();
        if (n++) tamper(x);
        return x;
      },
    });
    await run.preview.next();
    await assert.rejects(run.preview.next(), /错位|越界/);
    assert.equal(run.writes.length, 1);
    await assert.rejects(run.preview.next(), /结束/);
  }
  // A first-frame wrong box cannot become the new baseline.
  const x = localRun([a], {
    register: () => {
      const r = registration();
      r.layout.areas.T01 = [192, 116, 468, 272];
      return r;
    },
  });
  await assert.rejects(x.preview.next(), /错位/);
  assert.equal(x.writes.length, 0);
});

test("replayed or forged write requests and digest changes cannot leave files", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "t01-preview-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, "private"),
    store = privatePreviewFiles(dir);
  for (const tamper of [
    (b, r, c) => store(b, structuredClone(r), c),
    (b, r, c) => store(b, r, () => true),
    (b, r, c) => {
      r.exportAllowed = true;
      return store(b, r, c);
    },
    (b, r, c) => {
      b[0] ^= 1;
      r.sha256 = hash(b);
      return store(b, r, c);
    },
  ]) {
    const x = localRun([a], { store: tamper });
    await assert.rejects(x.preview.next(), /凭据/);
  }
  const replay = localRun([a]);
  const receipt = await replay.preview.next();
  await assert.rejects(
    store(replay.writes[0].bytes, receipt, () => true),
    /凭据/,
  );
  assert.deepEqual(readdirSync(dir), []);
});

test("lost window after reading, invalid JPEG or forged capture metadata never reach storage", async () => {
  for (const change of [
    (f) => (f.digest = hash("other")),
    (f) => (f.telemetry.camera_closed = false),
    (f) => (f.saved = true),
    (f) => {
      f.jpeg = Buffer.from("not jpeg");
      f.digest = hash(f.jpeg);
    },
    (f) => (f.at = NaN),
  ]) {
    const x = localRun([], {
      read: async () => {
        const f = shot(Buffer.from(a), 1);
        f.device = device;
        f.telemetry.hostname = "fixture";
        change(f);
        return { frame: f, frameId: "F1", measured: Date.now() };
      },
    });
    await assert.rejects(x.preview.next());
    assert.equal(x.writes.length, 0);
  }
  let protectedWindow = true;
  const lost = localRun([a], {
    guard: () => protectedWindow,
    register: () => {
      protectedWindow = false;
      return registration();
    },
  });
  await assert.rejects(lost.preview.next(), /保护/);
  assert.equal(lost.writes.length, 0);
});

test("local preview refuses authorization changes, wrong camera, unsafe screen, misregistration and crop expansion", async () => {
  for (const change of [
    { id: "T02" },
    { purpose: "seat" },
    { sendCrops: true },
    { ownerOnly: false },
    { ownerOnly: undefined },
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
