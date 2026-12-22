import test from "node:test";
import assert from "node:assert/strict";
import { createGate, cropDigest } from "./gate.mjs";

const frame = (seq, count = 0, extra = {}, flags = {}) => ({
  device: "D1",
  boot: "b1",
  regionRev: 1,
  frameSeq: seq,
  capturedAt: seq * 1000,
  live: true,
  regions: ["T1", "T2"].map((tableKey) => ({
    tableKey,
    privacySafe: true,
    excluded: [20],
    cells: Array.from({ length: 21 }, (_, index) =>
      index === 20 ? (seq % 2) * 200 : tableKey === "T1" && index < count ? 180 : 80,
    ),
    ...extra,
  })),
  ...flags,
});

test("A2/A3 empty baselines, aisle, flash, independent rounds and restoration", () => {
  const gate = createGate();
  const rounds = [];
  const samples = [0, 20, 0, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 0, 0, 0];
  for (const [seq, count] of samples.entries()) {
    const results = gate.sample(frame(seq, count), seq * 1000);
    if (!seq) assert.ok(results.every((item) => item.status === "baseline"));
    for (const result of results) if (result.changed) rounds.push([seq, result.tableKey, result.round]);
  }
  assert.deepEqual(rounds, [
    [8, "T1", 1],
    [15, "T1", 2],
  ]);
  assert.equal(gate.inspect()[1].round, 0);
});

test("A3 common brightness compensation, global jump and move require new calibration", () => {
  const gate = createGate();
  for (let seq = 0; seq < 4; seq++) {
    const background = seq * 10;
    assert.ok(
      gate
        .sample(frame(seq, 0, { cells: Array(21).fill(80 + background) }, { background }), seq * 1000)
        .every((row) => !row.changed),
    );
  }
  assert.equal(gate.sample(frame(4, 0, {}, { background: 90 }), 4000)[0].reason, "light");
  gate.sample(frame(5, 0, {}, { moved: true }), 5000);
  assert.equal(gate.sample(frame(6, 0, {}, { boot: "b2" }), 6000)[0].reason, "moved");
  assert.equal(gate.sample(frame(7, 0, {}, { boot: "b2", regionRev: 2 }), 7000)[0].status, "baseline");
  assert.equal(gate.sample(frame(8, 0, {}, { boot: "b2" }), 8000)[0].reason, "retired");
});

test("A6/A8 stale, replayed, missing liveness, unsafe or uncalibrated regions fail closed", () => {
  for (const [bad, reason] of [
    [{ live: false }, "frozen"],
    [{ cached: true }, "frozen"],
    [{ frameSeq: 0 }, "frozen"],
    [{ capturedAt: 0 }, "frozen"],
    [{ capturedAt: 1001 }, "age"],
    [{ orientation: 90 }, "orientation"],
  ]) {
    const gate = createGate();
    gate.sample(frame(0), 0);
    assert.equal(gate.sample(frame(1, 0, {}, bad), 1000)[0].reason, reason);
    assert.equal(gate.sample(frame(2), 2000)[0].status, "baseline");
  }
  const gate = createGate();
  assert.equal(gate.sample(frame(0), 15001)[0].reason, "age");
  let seq = 0;
  for (const bad of [
    { regionRev: 2 },
    { cropDigest: "wrong" },
    { overlap: true },
    { outOfBounds: true },
    { occluded: true },
    { overexposed: true },
    { reflection: true },
    { receipt: true },
    { privacySafe: null },
    { cells: [500] },
  ]) {
    const input = frame(++seq, 0, bad);
    assert.ok(gate.sample(input, seq * 1000).every((row) => row.reason));
  }
  // build a fresh gate for the positive checks so rejected inputs cannot move its baseline
  const liveGate = createGate();
  liveGate.sample(frame(0), 0);
  const faceAllowed = frame(1, 0, { face: true });
  assert.equal(liveGate.sample(faceAllowed, 1000)[0].status, "sampling");
  const input = frame(2);
  input.regions[0].cropDigest = cropDigest(input, input.regions[0]);
  assert.equal(liveGate.sample(input, 2000)[0].status, "sampling");
  const restored = createGate({ cursors: liveGate.cursors() });
  assert.equal(restored.sample(frame(2), 3000)[0].reason, "frozen");
  assert.equal(
    restored.sample(frame(++seq, 0, {}, { boot: "b2", frameSeq: 0 }), seq * 1000)[0].status,
    "baseline",
  );
  assert.equal(restored.sample(frame(++seq), seq * 1000)[0].reason, "retired");
});
