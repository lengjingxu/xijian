import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "../../edge-runtime/device.mjs";
import { floor } from "../floor.mjs";
import { gray, validateLayout, tableIds } from "./live-calibration.mjs";
import { createLiveService, liveStation } from "./live-service.mjs";
import { livePayload } from "./live-vision.mjs";
import { initial } from "../core.mjs";

const regions = { T01: [32, 128, 160, 256], T02: [176, 128, 304, 256] },
  anchor = [16, 16, 96, 96];
function chart(neighbor = 160, move = false) {
  const input = Buffer.alloc(640 * 480, 48);
  for (let y = 0; y < 480; y++)
    for (let x = 0; x < 640; x++) {
      if (y < 112)
        input[y * 640 + x] =
          ((x >> 4) + (y >> 4) + Number(move)) % 2 ? 20 : 240;
      if (y >= 128 && y < 256 && x >= 32 && x < 160)
        input[y * 640 + x] = x < 96 ? 70 : 120;
      if (y >= 128 && y < 256 && x >= 176 && x < 304)
        input[y * 640 + x] = neighbor;
    }
  return execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-s",
      "640x480",
      "-pix_fmt",
      "gray",
      "-f",
      "rawvideo",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-q:v",
      "2",
      "-f",
      "mjpeg",
      "pipe:1",
    ],
    { input },
  );
}
const base = chart();
function shot(jpeg, at) {
  return {
    jpeg,
    at,
    width: 640,
    height: 480,
    device: "test",
    bootId: hash("boot"),
    digest: hash(jpeg),
    telemetry: {
      camera_closed: true,
      busy_acquired: true,
      busy_released: true,
      busy_exists_after: false,
    },
  };
}
const decide = async () => ({
  model: "offline",
  raw: JSON.stringify({ action: "monitor", after: 30, reason: "观察" }),
});
const vision = async (jpeg) => ({
  model: "stub",
  sentSha: hash(jpeg),
  facts: { clear: true, occupied: true, dirty: false },
});
function fixture(t, opts = {}) {
  let now = 1800000000000,
    reads = 0;
  const sent = [];
  const clock = () => now;
  const live = createLiveService({
    host: "stub",
    clock,
    key: "offline-only",
    readCamera: async (args) => {
      assert.ok(!("saveDir" in args));
      return shot(base, ++reads);
    },
    visionRun: async (jpeg) => {
      const body = livePayload(jpeg);
      sent.push(
        Buffer.from(
          body.messages[0].content[0].image_url.url.split(",")[1],
          "base64",
        ),
      );
      return vision(jpeg);
    },
    decide,
    ...opts,
  });
  const app = floor(":memory:", "live", undefined, clock, { live });
  t.after(() => app.close());
  const { calibrate, frame } = app.station;
  const baseline = () => calibrate({ type: "baseline", localOnly: true });
  const review = async () =>
    calibrate({
      type: "review",
      token: (await baseline()).token,
      anchor,
      regions,
    });
  const approve = async () =>
    calibrate({
      type: "approve",
      token: (await review()).token,
      authorize: true,
    });
  return {
    app,
    frame,
    baseline,
    review,
    approve,
    calibrate,
    sent,
    advance: (ms) => (now += ms),
    reads: () => reads,
  };
}

test("Reject unknown, odd, malformed, full, intersecting, touching or nearby ROIs", () => {
  validateLayout(regions, anchor);
  for (const box of [
    [0, 0, 640, 480],
    [31, 128, 160, 256],
    [32, 128, 160, 256],
    [160, 128, 300, 256],
    [166, 128, 300, 256],
    [180, 240, 300, 220],
    [200, 130, 642, 256],
    anchor,
  ])
    assert.throws(() => validateLayout({ ...regions, T02: box }, anchor));
  assert.throws(() => validateLayout({ T09: regions.T01 }, anchor));
  assert.throws(() => validateLayout({}, anchor));
});

test("No sample, old calibration, missing consent, wrong region or version can start capture", async (t) => {
  const f = fixture(t);
  await assert.rejects(f.app.refresh("T01"), /标定/);
  assert.equal(f.reads(), 0);
  assert.equal(f.app.station.preview, undefined);
  assert.throws(
    () =>
      f.app.act({
        type: "calibrate",
        id: "T01",
        revision: 0,
        rect: [0, 0, 1, 1],
      }),
    /标定/,
  );
  const draft = await f.review();
  await assert.rejects(
    f.calibrate({ type: "approve", token: draft.token }),
    /授权/,
  );
  f.advance(120001);
  await assert.rejects(
    f.calibrate({ type: "approve", authorize: true, token: draft.token }),
    /过期/,
  );
  const { revision } = await f.approve();
  await assert.rejects(f.app.refresh("T01", "old"), /版本/);
  await assert.rejects(f.app.refresh("T03", revision), /标定/);
  assert.equal(f.reads(), 4);
  assert.equal(f.sent.length, 0);
});

test("No key, no live capture or outbound calls", async (t) => {
  const f = fixture(t, { key: "" });
  const { revision } = await f.approve();
  await assert.rejects(f.app.refresh("T01", revision), /未配置/);
  assert.equal(f.reads(), 2);
  assert.equal(f.sent.length, 0);
});

test("Real JPEG crop: outbound bytes match published digest, independent neighboring table", async (t) => {
  let seq = 0,
    jpeg = base;
  const f = fixture(t, { readCamera: async () => shot(jpeg, ++seq) });
  const { revision } = await f.approve();
  const fetchTable = async (id) => {
    f.advance(4000);
    const res = await f.app.refresh(id, revision);
    assert.equal(res.status, "ready");
    const frame = f.frame(id, res.token);
    assert.deepEqual(f.sent.at(-1), frame);
    assert.equal(f.frame(id === "T01" ? "T02" : "T01", res.token), null);
    assert.equal(f.frame(id, null), null);
    const meta = f.app.view().camera.tables[id];
    assert.equal(meta.digest, hash(frame));
    assert.equal(meta.vision.sentSha, meta.digest);
    return {
      token: res.token,
      digest: meta.digest,
      pixels: await gray(frame, 128, 128),
    };
  };
  const left = await fetchTable("T01"),
    right = await fetchTable("T02");
  assert.ok(left.pixels[0] < left.pixels[127]);
  jpeg = chart(225);
  f.advance(31000);
  assert.equal((await fetchTable("T01")).digest, left.digest);
  assert.notEqual((await fetchTable("T02")).digest, right.digest);
  assert.equal(f.frame("T01", left.token), null);
  assert.equal(JSON.stringify(f.app.view()).includes("jpeg"), false);
});

test("Wrong device, resolution, landmark, corrupt digest or replay cannot reach vision", async (t) => {
  let seq = 0,
    change = {};
  const f = fixture(t, {
    readCamera: async () => ({ ...shot(base, ++seq), ...change }),
  });
  for (const patch of [
    { device: "other" },
    { bootId: hash("other") },
    { width: 600 },
    { ...shot(chart(160, true), 1000) },
    { digest: "bad" },
    { at: 1 },
  ]) {
    change = {};
    const { revision } = await f.approve();
    change = patch;
    f.advance(5000);
    assert.notEqual((await f.app.refresh("T01", revision)).status, "ready");
    assert.equal(f.sent.length, 0);
  }
  await assert.rejects(gray(base, 640, 400), /分辨率/);
});

test("Delayed vision and changed visit, revision or revoked approval never publish", async (t) => {
  let release, waiting;
  const f = fixture(t, {
    visionRun: async (jpeg) => {
      release = Promise.withResolvers();
      waiting.resolve();
      await release.promise;
      return vision(jpeg);
    },
  });
  const { revision } = await f.approve();
  for (const change of [
    () => f.app.act({ type: "arrive", id: "T01", revision: 0 }),
    () => f.calibrate({ type: "revoke" }),
  ]) {
    waiting = Promise.withResolvers();
    f.advance(4000);
    const pending = f.app.refresh("T01", revision);
    await waiting.promise;
    assert.equal(f.app.view().camera.tables.T01, undefined);
    await change();
    release.resolve();
    assert.equal((await pending).status, "stale");
    assert.equal(f.app.view().camera.tables.T01, undefined);
  }
});

test("Old URL immediately expires on order update, cancellation, recalibration or expiry", async (t) => {
  const f = fixture(t);
  let { revision } = await f.approve();
  for (const change of [
    () => f.app.act({ type: "arrive", id: "T01", revision: 0 }),
    () => f.app.act({ type: "cancel", id: "T01", revision: 1 }),
    () => f.advance(45000),
    () => f.baseline(),
  ]) {
    f.advance(4000);
    const { token } = await f.app.refresh("T01", revision);
    assert.ok(f.frame("T01", token));
    await change();
    assert.equal(f.frame("T01", token), null);
  }
});

test("Identity handoff, repeated frame suppression and bounded offline state", async (t) => {
  const f = fixture(t);
  const { revision } = await f.approve();
  const first = await f.app.refresh("T01", revision);
  assert.equal((await f.app.refresh("T01", revision)).status, "limited");
  f.advance(4000);
  assert.equal((await f.app.refresh("T01", revision)).status, "unchanged");
  assert.equal(f.sent.length, 1);
  assert.ok(f.frame("T01", first.token));
  await f.calibrate({ type: "revoke" });
  assert.equal(f.frame("T01", first.token), null);
});

test("Mismatched transmission digest never reaches decision", async (t) => {
  let calls = 0;
  const f = fixture(t, {
    visionRun: async (jpeg) => ({ ...(await vision(jpeg)), sentSha: "wrong" }),
    decide: async () => calls++,
  });
  const { revision } = await f.approve();
  assert.equal((await f.app.refresh("T01", revision)).status, "offline");
  assert.equal(calls, 0);
});

async function simulate(count, slow = false) {
  let now = 1800000000000,
    seq = 0;
  const start = now,
    clock = () => now,
    rooms = initial(false, now);
  const regions = Object.fromEntries(
    tableIds.map((id, i) => [id, [i * 64, 0, i * 64 + 48, 48]]),
  );
  for (const row of rooms.tables) {
    row.arrived = now;
    row.rect = [];
  }
  const status = () => ({ device: "cam", revision: "rev", regions });
  const times = tableIds.map(() => []),
    waiting = [],
    bytes = Buffer.from("synthetic");
  let peak = 0;
  const failed = new Set();
  const station = liveStation({
    camera: {
      status,
      requireRegion: status,
      revoke() {},
      capture: async (id, revision) => {
        times[tableIds.indexOf(id)].push(now - start);
        return {
          id,
          revision,
          at: now,
          seq: ++seq,
          device: "cam",
          crop: regions[id],
          jpeg: bytes,
          digest: hash(bytes),
        };
      },
    },
    snapshot: () => rooms,
    key: "stub",
    clock,
    decide,
    visionRun: (jpeg) =>
      new Promise((resolve) => {
        waiting.push({
          at: now + (slow && times[0].at(-1) === now - start ? 46000 : 6500),
          resolve: () => resolve(vision(jpeg)),
        });
        peak = Math.max(peak, waiting.length);
      }),
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  while (seq < count && now - start < count * 10000) {
    for (const item of waiting.filter((item) => item.at <= now)) {
      waiting.splice(waiting.indexOf(item), 1);
      item.resolve();
    }
    await flush();
    const job = station.inspect("T01");
    if (job?.status === "offline") failed.add(job.next);
    station.timer();
    await flush();
    now += 500;
  }
  for (const item of waiting.sort((a, b) => a.at - b.at)) {
    now = item.at;
    item.resolve();
    await flush();
    const job = station.inspect("T01");
    if (job?.status === "offline") failed.add(job.next);
  }
  assert.ok(
    Object.keys(
      station.state(
        rooms.tables.map((r) => ({ ...r, station: station.inspect(r.id) })),
      ).tables,
    ).length <= 8,
  );
  await station.close();
  const gaps = times.flatMap((row) =>
    row.slice(1).map((value, i) => value - row[i]),
  );
  return {
    counts: times.map((row) => row.length),
    first: Math.max(...times.map((row) => row[0])),
    maxGap: Math.max(...gaps),
    healthyMaxGap: Math.max(
      ...times
        .slice(1)
        .flatMap((row) => row.slice(1).map((value, i) => value - row[i])),
    ),
    elapsed: now - start,
    late: Math.max(0, ...gaps.map((n) => n - 36500)),
    peak,
    expired: failed.size,
  };
}

test("100 captures: 8 tables, 6.5s vision, 30s review, 500ms ticks", async () => {
  const result = await simulate(100);
  console.log("fairness", JSON.stringify(result));
  assert.deepEqual(result.counts, [13, 13, 13, 13, 12, 12, 12, 12]);
  assert.equal(result.first, 21000);
  assert.equal(result.late, 0);
  assert.equal(result.expired, 0);
  assert.equal(result.peak, 3);
});
test("Slow table times out without publishing stale results or starving peers", async () => {
  const result = await simulate(100, true);
  console.log("slow", JSON.stringify(result));
  assert.ok(result.expired > 0 && result.counts.slice(1).every((x) => x >= 10));
});
test("Long run with 2000 captures retains at most eight live publications", async () => {
  const result = await simulate(2000);
  assert.equal(
    result.counts.reduce((x, y) => x + y),
    2000,
  );
});

test("Capture timeout and busy failures are bounded and cannot reuse an earlier frame", async (t) => {
  let seq = 0;
  const f = fixture(t, {
    readCamera: async () => {
      if (seq === 3) {
        seq++;
        throw Error("busy");
      }
      if (seq === 4) f.advance(16000);
      return shot(base, ++seq);
    },
  });
  const { revision } = await f.approve();
  const first = await f.app.refresh("T01", revision);
  assert.equal(first.status, "ready");
  for (let attempt = 0; attempt < 2; attempt++) {
    f.advance(31000);
    assert.equal((await f.app.refresh("T01", revision)).status, "offline");
    assert.equal(f.frame("T01", first.token), null);
    assert.equal(f.app.view().camera.tables.T01, undefined);
  }
  assert.equal(f.sent.length, 1);
});

test("Outstanding decision cannot reappear after a new version of identical boxes", async (t) => {
  const called = Promise.withResolvers(),
    release = Promise.withResolvers();
  const f = fixture(t, {
    decide: async () => {
      called.resolve();
      await release.promise;
      return decide();
    },
  });
  const before = await f.approve();
  const pending = f.app.refresh("T01", before.revision);
  await called.promise;
  const after = await f.approve();
  assert.notEqual(before.revision, after.revision);
  release.resolve();
  assert.equal((await pending).status, "stale");
  assert.equal(f.app.view().camera.tables.T01, undefined);
});

test("Publication URLs cannot cross tables even with identical JPEG bytes", async () => {
  let now = 1800000000000;
  const rooms = initial(false, now);
  for (const row of rooms.tables) row.rect = [];
  const status = () => ({ revision: "rev", device: "cam", regions });
  const station = liveStation({
    camera: {
      status,
      requireRegion: status,
      revoke() {},
      capture: async (id, revision) => ({
        id,
        revision,
        at: now,
        seq: now,
        device: "cam",
        crop: regions[id],
        jpeg: base,
        digest: hash(base),
      }),
    },
    snapshot: () => rooms,
    key: "stub",
    clock: () => now,
    decide,
    visionRun: vision,
  });
  const a = await station.refresh("T01", "rev");
  now += 4000;
  const b = await station.refresh("T02", "rev");
  assert.equal(a.status, "ready");
  assert.equal(b.status, "ready");
  assert.notEqual(a.token, b.token);
  assert.equal(station.frame("T01", b.token), null);
  assert.equal(station.frame("T02", a.token), null);
  await station.close();
});

test("No extra live data on disk across success, failure and shutdown", async (t) => {
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "live-no-retention-"));
  try {
    let seq = 0;
    const live = createLiveService({
      host: "test",
      key: "offline",
      saveDir: dir,
      decide,
      visionRun: vision,
      readCamera: async (options) => {
        assert.ok(!options.saveDir);
        return shot(base, ++seq);
      },
    });
    const app = floor(":memory:", "live", undefined, Date.now, { live });
    try {
      const { calibrate } = app.station;
      const draft = await calibrate({ type: "baseline", localOnly: true });
      const review = await calibrate({
        type: "review",
        token: draft.token,
        anchor,
        regions,
      });
      const { revision } = await calibrate({
        type: "approve",
        token: review.token,
        authorize: true,
      });
      assert.equal((await app.refresh("T01", revision)).status, "ready");
      await assert.rejects(app.refresh("T01", "old"), /版本/);
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      await app.close();
    }
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

// Offline negative fixtures only. Source: hall-on-screen-projection.json,
// hall1 (91865921c813) and hall3 (3dd05583595a), single-frame fit, 11 points.
test("Projected hall: reject undersized, occluded and close tables without expanding bounds", async (t) => {
  const f = fixture(t);
  const { token } = await f.baseline();
  const hall1 = [
    [135, 173, 190, 203],
    [128, 205, 205, 248],
    [129, 129, 183, 146],
    [215, 101, 264, 120],
    [310, 77, 358, 87],
    [332, 108, 400, 122],
    [399, 72, 445, 94],
    [407, 145, 514, 211],
  ];
  const hall3 = [
    [131, 179, 179, 206],
    [124, 207, 192, 245],
    [126, 140, 173, 155],
    [200, 117, 243, 133],
    [283, 97, 323, 106],
    [301, 124, 358, 136],
    [358, 94, 396, 112],
    [364, 156, 453, 213],
  ];
  const inward = ([l, u, r, b], margin = 0) => [
    2 * Math.ceil((l + margin) / 2),
    2 * Math.ceil((u + margin) / 2),
    2 * Math.floor((r - margin) / 2),
    2 * Math.floor((b - margin) / 2),
  ];
  for (const boxes of [hall1, hall3]) {
    for (const i of [0, 2, 3, 4, 5, 6]) {
      const id = tableIds[i];
      await assert.rejects(
        f.calibrate({
          type: "review",
          token,
          anchor,
          regions: { [id]: inward(boxes[i]) },
        }),
        /32×32/,
      );
    }
    const narrow = inward(boxes[4], Math.ceil(4.46));
    assert.ok(narrow[3] <= narrow[1]);
    assert.throws(() => validateLayout({ T05: narrow }, anchor), /32×32/);
  }
  // Isolate spacing from minimum height: retain T01's lower edge and T02's upper edge.
  assert.equal(hall1[1][1] - hall1[0][3], 2);
  assert.throws(
    () =>
      validateLayout(
        { T01: [136, 166, 190, 202], T02: inward(hall1[1]) },
        anchor,
      ),
    /间隔/,
  );
  assert.equal(f.reads(), 1);
  assert.equal(f.sent.length, 0);
});
