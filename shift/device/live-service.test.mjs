import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "../../edge-runtime/device.mjs";
import { floor } from "../floor.mjs";
import { gray, validateLayout, tableIds } from "./live-calibration.mjs";
import { createLiveService } from "./live-service.mjs";

import {
  chart,
  shot,
  anchor,
  regions,
  consent,
  scope,
  purposes,
  protocol,
  credential,
  tea,
  action,
} from "./fixtures/controlled.mjs";
const base = chart();
function fixture(t, opts = {}) {
  let now = 1800000000000,
    reads = 0;
  const sent = [];
  const clock = () => now;
  const wire = protocol({
    vision: async (jpeg, options) => {
      sent.push(jpeg);
      return opts.vision ? opts.vision(jpeg, options) : tea;
    },
    decision: opts.decision,
  });
  t.mock.method(globalThis, "fetch", wire.intercept);
  t.after(() => assert.deepEqual(wire.errors, []));
  const live = createLiveService({
    host: "stub",
    clock,
    key: opts.key ?? credential,
    readCamera:
      opts.readCamera ??
      (async (args) => {
        assert.ok(!("saveDir" in args));
        assert.equal(args.exclusive, true);
        return shot(base, ++reads);
      }),
  });
  const app = floor(":memory:", "live", undefined, clock, { live });
  t.after(() => app.close());
  const { frame } = app.station;
  const calibrate = (event) =>
    app.station.calibrate({ scope, purposes, ...event });
  const baseline = () => calibrate({ type: "baseline", localOnly: true });
  const review = async () =>
    calibrate({
      type: "review",
      token: (await baseline()).token,
      anchor,
      regions,
    });
  const approve = async () =>
    calibrate({ type: "approve", token: (await review()).token, ...consent });
  return {
    app,
    frame,
    baseline,
    review,
    approve,
    calibrate,
    sent,
    wire,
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
  const draft = await f.baseline();
  jpeg = chart({ right: 145 });
  const review = await f.calibrate({
    type: "review",
    token: draft.token,
    anchor,
    regions,
  });
  const { revision } = await f.calibrate({
    type: "approve",
    token: review.token,
    ...consent,
  });
  jpeg = base;
  const fetchTable = async (id) => {
    f.advance(5000);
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
  assert.equal(left.pixels.length, 128 * 128);
  jpeg = chart({ right: 145, variation: 1 });
  f.advance(31000);
  jpeg = chart({ right: 145 });
  assert.equal((await f.app.refresh("T01", revision)).status, "unchanged");
  assert.equal(f.app.view().camera.tables.T01.digest, left.digest);
  jpeg = chart({ right: 145, variation: 1 });
  assert.notEqual((await fetchTable("T01")).digest, left.digest);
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
    { ...shot(chart({ move: true }), 1000) },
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
    vision: async (jpeg) => {
      release = Promise.withResolvers();
      waiting.resolve();
      await release.promise;
      return tea;
    },
  });
  const { revision } = await f.approve();
  for (const change of [
    () => f.app.act({ type: "arrive", id: "T01", revision: 0 }),
    () => f.calibrate({ type: "revoke" }),
  ]) {
    waiting = Promise.withResolvers();
    f.advance(5000);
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
  let count = 0;
  const f = fixture(t, {
    readCamera: async () => shot(chart({ variation: count }), ++count),
  });
  let { revision } = await f.approve();
  for (const change of [
    () => f.app.act({ type: "arrive", id: "T01", revision: 0 }),
    () => f.app.act({ type: "cancel", id: "T01", revision: 1 }),
    () => f.advance(45000),
    () => f.baseline(),
  ]) {
    f.advance(5000);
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
  f.advance(5000);
  assert.equal((await f.app.refresh("T01", revision)).status, "unchanged");
  assert.equal(f.sent.length, 1);
  assert.ok(f.frame("T01", first.token));
  await f.calibrate({ type: "revoke" });
  assert.equal(f.frame("T01", first.token), null);
});

test("Digest corruption never reaches either model", async (t) => {
  let seq = 0;
  const f = fixture(t, {
    readCamera: async () => ({
      ...shot(base, ++seq),
      ...(seq === 3 ? { digest: "wrong" } : {}),
    }),
  });
  const { revision } = await f.approve();
  assert.notEqual((await f.app.refresh("T01", revision)).status, "ready");
  assert.equal(f.wire.calls.length, 0);
});

test("2000 timer ticks on 8 active tables cannot start an observation", async (t) => {
  const f = fixture(t);
  const { revision } = await f.approve();
  for (const id of tableIds) f.app.act({ id, type: "arrive", revision: 0 });
  for (let n = 0; n < 2000; n++) {
    f.advance(100);
    f.app.station.timer();
  }
  assert.equal(f.reads(), 2);
  assert.equal(f.wire.calls.length, 0);
  const { ticket } = await f.app.refresh("T01", revision, { action: "start" });
  assert.ok(ticket);
  await assert.rejects(
    f.app.refresh("T02", revision, { action: "next", ticket }),
  );
  await assert.rejects(
    f.app.refresh("T01", revision, { action: "next", ticket: "wrong" }),
  );
  assert.equal(f.reads(), 2);
  const pending = f.app.refresh("T01", revision, { action: "next", ticket });
  assert.equal(
    (await f.app.refresh("T01", revision, { action: "next", ticket })).status,
    "limited",
  );
  assert.equal((await pending).status, "ready");
  f.advance(300000);
  await assert.rejects(
    f.app.refresh("T01", revision, { action: "next", ticket }),
  );
  assert.equal(f.reads(), 3);
  assert.equal(f.wire.calls.length, 2);
});

test("Continuous run has a shared hard cap and suppresses duplicate paid calls", async (t) => {
  const f = fixture(t);
  const { revision } = await f.approve();
  const { ticket } = await f.app.refresh("T01", revision, { action: "start" });
  for (let n = 0; n < 24; n++) {
    const result = await f.app.refresh("T01", revision, {
      action: "next",
      ticket,
    });
    assert.equal(result.status, n ? "unchanged" : "ready");
    assert.equal(result.remaining, 23 - n);
    assert.equal(result.continuing, n < 23);
    f.advance(10100);
  }
  assert.equal(f.wire.calls.length, 2);
  assert.equal(f.reads(), 26);
  await assert.rejects(f.app.refresh("T02", revision), /次数/);
  assert.equal(f.app.view().camera.tables.T01, undefined);
});

test("A stalled observation blocks parallel calls and is discarded after 45s", async (t) => {
  const wait = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const f = fixture(t, {
    vision: async () => {
      entered.resolve();
      await wait.promise;
      return tea;
    },
  });
  const { revision } = await f.approve();
  const first = f.app.refresh("T01", revision);
  await entered.promise;
  f.advance(46000);
  assert.equal((await f.app.refresh("T02", revision)).status, "limited");
  wait.resolve();
  assert.equal((await first).status, "offline");
  assert.equal(f.wire.calls.length, 1);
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
    decision: async () => {
      called.resolve();
      await release.promise;
      return action("monitor");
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

test("Publication URLs cannot cross tables even with identical JPEG bytes", async (t) => {
  const f = fixture(t);
  const { revision } = await f.approve();
  const a = await f.app.refresh("T01", revision);
  f.advance(5000);
  const b = await f.app.refresh("T02", revision);
  assert.equal(a.status, "ready");
  assert.equal(b.status, "ready");
  assert.deepEqual(f.sent[0], f.sent[1]);
  assert.notEqual(a.token, b.token);
  assert.equal(f.frame("T01", b.token), null);
  assert.equal(f.frame("T02", a.token), null);
});

test("No extra live data on disk across success, failure and shutdown", async (t) => {
  const { mkdtempSync, readdirSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "live-no-retention-"));
  try {
    let seq = 0;
    t.mock.method(globalThis, "fetch", protocol().intercept);
    const live = createLiveService({
      host: "test",
      key: credential,
      saveDir: dir,
      readCamera: async (options) => {
        assert.ok(!options.saveDir);
        return shot(base, ++seq);
      },
    });
    const app = floor(":memory:", "live", undefined, Date.now, { live });
    try {
      const calibrate = (event) =>
        app.station.calibrate({ scope, purposes, ...event });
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
        ...consent,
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
