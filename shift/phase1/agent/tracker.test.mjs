import test from "node:test";
import assert from "node:assert/strict";
import { createTracker, bboxIou, TRACKER_DEFAULTS } from "./tracker.mjs";

const box = (x, y, w = 100, h = 200, extra = {}) => ({ x, y, w, h, ...extra });

test("IoU 边界：相交、不相交和退化框", () => {
  assert.equal(bboxIou(box(0, 0), box(0, 0)), 1);
  assert.ok(Math.abs(bboxIou(box(0, 0), box(50, 0)) - 1 / 3) < 1e-9);
  assert.equal(bboxIou(box(0, 0), box(200, 0)), 0);
  assert.equal(bboxIou({ x: 0, y: 0, w: 0, h: 0 }, box(0, 0)), 0);
});

test("最近邻 + IoU 匹配、确认门限与短时轨迹", () => {
  let now = 0;
  const tracker = createTracker({ clock: () => now, confirmHits: 2 });
  const first = tracker.update([box(100, 100, 80, 160, { confidence: 0.9 })], now);
  assert.equal(first.tracks.length, 1);
  assert.equal(first.tracks[0].state, "tentative");
  assert.equal(first.tracks[0].id, 1);
  assert.ok(first.events.some((event) => event.type === "created"));

  now = 200;
  const second = tracker.update([box(115, 105, 80, 160, { confidence: 0.95 })], now);
  assert.equal(second.tracks[0].id, 1);
  assert.equal(second.tracks[0].state, "confirmed");
  assert.equal(second.tracks[0].hits, 2);
  assert.equal(second.tracks[0].bbox.x, 115);
  assert.equal(second.tracks[0].history.length, 2);
  assert.ok(second.events.some((event) => event.type === "confirmed" && event.id === 1));
});

test("短暂丢失保留轨迹并在重新出现时复用 ID，超过最大丢失时间后删除", () => {
  let now = 0;
  const tracker = createTracker({ clock: () => now, maxLostMs: 1200, confirmHits: 1 });
  tracker.update([box(100, 100)], now);
  now = 400;
  const lost = tracker.update([], now);
  assert.equal(lost.tracks.length, 1);
  assert.equal(lost.tracks[0].detected, false);
  assert.equal(lost.tracks[0].lostMs, 400);
  assert.ok(lost.events.some((event) => event.type === "lost"));

  now = 800;
  const back = tracker.update([box(108, 100)], now);
  assert.equal(back.tracks[0].id, 1);
  assert.equal(back.tracks[0].detected, true);
  assert.equal(back.tracks[0].lostSince, null);
  assert.ok(back.events.some((event) => event.type === "reappeared" && event.id === 1));

  now = 2001;
  const gone = tracker.update([], now);
  assert.equal(gone.tracks.length, 0);
  assert.ok(gone.events.some((event) => event.type === "removed" && event.reason === "timeout"));

  now = 2200;
  const fresh = tracker.update([box(50, 50)], now);
  assert.equal(fresh.tracks[0].id, 2);
});

test("最近邻门限与类别过滤避免错误关联", () => {
  let now = 0;
  const tracker = createTracker({ clock: () => now, confirmHits: 1, classes: null });
  tracker.update(
    [
      box(100, 100, 60, 120, { classId: 0 }),
      box(400, 100, 60, 120, { classId: 0 }),
    ],
    now,
  );
  now = 100;
  const next = tracker.update(
    [
      box(100, 100, 60, 120, { classId: 1 }),
      box(390, 104, 60, 120, { classId: 0 }),
    ],
    now,
  );
  assert.equal(next.tracks.filter((track) => track.classId === 0).length, 2);
  assert.equal(next.tracks.find((track) => track.classId === 0 && track.bbox.x === 390)?.id, 2);
  assert.ok(next.tracks.some((track) => track.classId === 1));
});

test("无检测输入降级为不跟踪，并清空旧轨迹", () => {
  let now = 0;
  const tracker = createTracker({ clock: () => now, confirmHits: 1 });
  tracker.update([box(10, 10)], now);
  now = 50;
  const degraded = tracker.update(null, now);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.tracks.length, 0);
  assert.deepEqual(degraded.events, [
    { type: "degraded", at: 50 },
    {
      type: "removed",
      id: 1,
      at: 50,
      reason: "degraded",
      confirmed: true,
      firstSeenAt: 0,
      lastSeenAt: 0,
      durationMs: 0,
    },
  ]);
  now = 100;
  const resumed = tracker.update([box(10, 10)], now);
  assert.equal(resumed.tracks[0].id, 2);
});

test("检测框输入容错：置信度、非法框和 x1y1x2y2 格式", () => {
  let now = 0;
  const tracker = createTracker({ clock: () => now, confirmHits: 1, minConfidence: 0.5 });
  const result = tracker.update(
    [
      { x1: 0, y1: 0, x2: 50, y2: 100, confidence: 0.8 },
      box(200, 200, -10, 10),
      box(300, 300, 20, 20, { confidence: 0.2 }),
      null,
    ],
    now,
  );
  assert.equal(result.tracks.length, 1);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.tracks[0].bbox, { x: 0, y: 0, w: 50, h: 100 });
});

test("最大轨迹数与输入/时钟校验", () => {
  let now = 0;
  const tracker = createTracker({ clock: () => now, confirmHits: 1, maxTracks: 2 });
  const result = tracker.update(
    [box(0, 0, 30, 60), box(200, 0, 30, 60), box(400, 0, 30, 60)],
    now,
  );
  assert.equal(result.tracks.length, 2);
  assert.throws(() => tracker.update([], Number.NaN), /invalid_time/);
  assert.throws(() => createTracker({ minConfidence: 2 }), /invalid_tracker_config/);
  assert.ok(Object.isFrozen(TRACKER_DEFAULTS));
});
