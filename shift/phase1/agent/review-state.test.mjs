import test from "node:test";
import assert from "node:assert/strict";
import { createReviewState, REVIEW_DEFAULTS } from "./review-state.mjs";

test("track 状态机：none → pending → 确认 → 重审周期与 inflight 节流", () => {
  let now = 0;
  const reviews = createReviewState({ clock: () => now, recheckMs: 10_000, firstRecheckMs: 2_000 });
  assert.equal(reviews.statusOfTrack("T1"), null);
  assert.equal(reviews.promote("T1", now).status, "pending");
  assert.equal(reviews.needsRecheck("T1", now), true);
  assert.equal(reviews.beginRecheck("T1", now), true);
  assert.equal(reviews.beginRecheck("T1", now), false);
  assert.equal(reviews.needsRecheck("T1", now), false);
  assert.equal(reviews.recordRecheck("T1", now, "consistent", 0.9), true);
  assert.equal(reviews.statusOfTrack("T1").status, "confirmed");
  assert.equal(reviews.needsRecheck("T1", 5_000), false);
  assert.equal(reviews.needsRecheck("T1", 10_000), true);
});

test("confirmed 状态重审：弃权不断言、矛盾 hysteresis 才退回 pending", () => {
  let now = 0;
  const reviews = createReviewState({ clock: () => now, recheckMs: 1_000, hysteresis: 2 });
  reviews.promote("T1", 0);
  reviews.beginRecheck("T1", 0);
  reviews.recordRecheck("T1", 0, "consistent", 0.9);
  assert.equal(reviews.statusOfTrack("T1").status, "confirmed");

  now = 1_000;
  assert.equal(reviews.beginRecheck("T1", now), true);
  assert.equal(reviews.recordRecheck("T1", now, "abstain", 0.2), false);
  assert.equal(reviews.statusOfTrack("T1").mismatches, 0);

  now = 2_000;
  reviews.beginRecheck("T1", now);
  assert.equal(reviews.recordRecheck("T1", now, "contradiction", 0.9), false);
  assert.equal(reviews.statusOfTrack("T1").mismatches, 1);
  assert.equal(reviews.statusOfTrack("T1").status, "confirmed");

  now = 3_000;
  reviews.beginRecheck("T1", now);
  assert.equal(reviews.recordRecheck("T1", now, "contradiction", 0.9), true);
  assert.equal(reviews.statusOfTrack("T1").status, "pending");
  assert.equal(reviews.needsRecheck("T1", now), true);
});

test("unknown 首次重审走较短间隔，pending 超时落定 unknown", () => {
  let now = 0;
  const reviews = createReviewState({
    clock: () => now,
    recheckMs: 10_000,
    firstRecheckMs: 2_000,
    pendingTimeoutMs: 5_000,
  });
  reviews.promote("T1", 0);
  now = 5_000;
  assert.equal(reviews.trackTimeout("T1", now), true);
  assert.equal(reviews.statusOfTrack("T1").status, "unknown");
  assert.equal(reviews.needsRecheck("T1", now), true);
  reviews.beginRecheck("T1", now);
  reviews.recordRecheck("T1", now, "abstain");
  assert.equal(reviews.needsRecheck("T1", now + 1_999), false);
  assert.equal(reviews.needsRecheck("T1", now + 2_000), false);
  assert.equal(reviews.needsRecheck("T1", now + 10_000), true);
  now += 10_000;
  reviews.beginRecheck("T1", now);
  reviews.recordRecheck("T1", now, "abstain");
  assert.equal(reviews.needsRecheck("T1", now + 10_000), true);
});

test("unknown 遇到 consistent 回到 confirmed，touchTrack 在轨迹移动时解除 unknown", () => {
  let now = 0;
  const reviews = createReviewState({
    clock: () => now,
    recheckMs: 10_000,
    firstRecheckMs: 1_000,
    pendingTimeoutMs: 1_000,
  });
  reviews.promote("T1", 0);
  now = 1_000;
  assert.equal(reviews.trackTimeout("T1", now), true);
  assert.equal(reviews.touchTrack("T1", now).status, "pending");
  assert.equal(reviews.needsRecheck("T1", now), true);
  reviews.beginRecheck("T1", now);
  reviews.recordRecheck("T1", now, "consistent", 0.8);
  assert.equal(reviews.statusOfTrack("T1").status, "confirmed");

  reviews.promote("T2", 0);
  now = 2_000;
  reviews.trackTimeout("T2", now);
  assert.equal(reviews.statusOfTrack("T2").status, "unknown");
  now = 5_000;
  reviews.beginRecheck("T2", now);
  reviews.recordRecheck("T2", now, "abstain");
  assert.equal(reviews.statusOfTrack("T2").firstReview, false);
});

test("淘汰长时间未见轨迹，保留最近见到的轨迹", () => {
  let now = 0;
  const reviews = createReviewState({ clock: () => now, trackTtlMs: 5_000 });
  reviews.promote("T1", 0);
  reviews.promote("T2", 0);
  now = 3_000;
  reviews.touchTrack("T2", now);
  now = 6_000;
  assert.deepEqual(reviews.expireTracks(now), ["T1"]);
  assert.equal(reviews.statusOfTrack("T1"), null);
  assert.ok(reviews.statusOfTrack("T2"));
  assert.equal(reviews.removeTrack("T2"), true);
});

test("同桌同现象节流：pending 短间隔、confirmed 长间隔、inflight 与 changed hysteresis", () => {
  let now = 0;
  const reviews = createReviewState({
    clock: () => now,
    phenomenonMs: 15_000,
    phenomenonFirstMs: 5_000,
    confirmCount: 2,
    hysteresis: 2,
  });
  const key = "T1:residue";
  assert.equal(reviews.phenomenonDue(key, now), true);
  assert.equal(reviews.beginPhenomenon(key, now), true);
  assert.equal(reviews.beginPhenomenon(key, now), false);
  assert.equal(reviews.finishPhenomenon(key, now, "same"), false);
  assert.equal(reviews.statusOfPhenomenon(key).status, "pending");
  assert.equal(reviews.phenomenonDue(key, 4_999), false);

  now = 5_000;
  assert.equal(reviews.beginPhenomenon(key, now), true);
  assert.equal(reviews.finishPhenomenon(key, now, "same"), true);
  assert.equal(reviews.statusOfPhenomenon(key).status, "confirmed");
  assert.equal(reviews.phenomenonDue(key, 19_999), false);

  now = 20_000;
  reviews.beginPhenomenon(key, now);
  assert.equal(reviews.finishPhenomenon(key, now, "changed"), false);
  assert.equal(reviews.statusOfPhenomenon(key).status, "confirmed");
  assert.equal(reviews.phenomenonDue(key, 24_999), false);

  now = 25_000;
  reviews.beginPhenomenon(key, now);
  assert.equal(reviews.finishPhenomenon(key, now, "changed"), true);
  assert.equal(reviews.statusOfPhenomenon(key).status, "pending");
});

test("状态机 checkpoint 往返与非法输入拒绝", () => {
  const reviews = createReviewState({ clock: () => 0, recheckMs: 1_000 });
  reviews.promote("T1", 0);
  const restored = createReviewState({ clock: () => 0, checkpoint: reviews.snapshot() });
  assert.equal(restored.statusOfTrack("T1").status, "pending");
  assert.throws(() => createReviewState({ checkpoint: { version: 2 } }), /invalid_review_checkpoint/);
  assert.throws(() => reviews.promote("bad id", 0), /invalid_track_id/);
  assert.throws(() => reviews.beginPhenomenon("", 0), /invalid_phenomenon/);
  assert.throws(() => reviews.promote("T1", Number.NaN), /invalid_time/);
  assert.ok(Object.isFrozen(REVIEW_DEFAULTS));
});
