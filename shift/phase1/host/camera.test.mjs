import test from "node:test";
import assert from "node:assert/strict";
import { startRun } from "./runtime.mjs";
import { managerView } from "./view.mjs";

const at = (time) => Date.parse("2026-12-16T" + time + "+08:00");
const due = at("12:05:03");
const review = (view) =>
  view.agent.reviews.find(
    (item) => item.cycle === "L01" && item.action === "recheck",
  );
const zone = (view) =>
  view.agent.regions.find((item) => item.tableKey === "T1");
async function compare(busy) {
  const samples = new Map();
  const run = await startRun({
    interactive: true,
    cameraBusyAt: busy ? due : undefined,
    onStep(view) {
      if (
        [
          at("12:02:05"),
          at("12:02:48"),
          at("12:04:00"),
          due - 1000,
          due,
          due + 1000,
          at("12:05:19"),
          at("12:05:20"),
          at("12:06:00"),
          at("12:10:00"),
        ].includes(view.now)
      )
        samples.set(view.now, view);
    },
  });
  try {
    while (!samples.has(at("12:10:00"))) {
      const { done } = await run.replay.next();
      assert.equal(done, false);
    }
    const initial = samples.get(at("12:02:05"));
    assert.equal(
      initial.agent.advice.find((item) => item.action === "recheck").expiresAt,
      at("12:02:48"),
    );
    assert.ok(
      !samples
        .get(at("12:02:48"))
        .agent.advice.some((item) => item.action === "recheck"),
    );
    assert.equal(review(samples.get(at("12:04:00"))).dueAt, due);
    const before = samples.get(due - 1000),
      current = samples.get(due),
      recovered = samples.get(due + 1000),
      end = samples.get(at("12:05:19"));
    assert.equal(review(before).state, "scheduled");
    assert.equal(review(current).state, "pending");
    assert.equal(review(current).checkedAt, due);
    const reason = busy ? "manual" : "due";
    assert.equal(review(current).pendingReason, reason);
    assert.equal(
      managerView(current, run.runId).reviews.find(
        (item) => item.action === "recheck",
      ).pendingReason,
      reason,
    );
    if (busy) {
      assert.equal(zone(current), undefined);
      assert.ok(
        current.agent.errors.some(
          (item) =>
            item.at === due &&
            item.reason === "missing" &&
            item.tableKey === "T1",
        ),
      );
      assert.equal(zone(recovered).round, 0);
      assert.equal(zone(recovered).armed, true);
    } else assert.equal(zone(current).capturedAt, due);
    assert.equal(zone(recovered).capturedAt, due + 1000);
    assert.equal(
      end.agent.changes.filter(
        (item) =>
          item.reviewId === review(current).reviewId && item.op === "pending",
      ).length,
      1,
    );
    for (const stage of ["V", "D"])
      assert.equal(end.agent.counters[stage] - before.agent.counters[stage], 0);
    assert.equal(end.snapshot.tables.T1.cycle, "L01");
    assert.equal(review(samples.get(at("12:05:20"))), undefined);
    assert.equal(samples.get(at("12:05:20")).snapshot.tables.T1.cycle, "L01");
    assert.equal(samples.get(at("12:06:00")).snapshot.tables.T1.cycle, null);
    const reused = samples.get(at("12:10:00")).snapshot;
    assert.equal(reused.tables.T1.cycle, "L04");
    assert.equal(reused.cycles.L04.orderKnown, null);
    return current.snapshot.lastSeq;
  } finally {
    await run.close();
  }
}

test("T1 午市 12:05:03 静止与 O5 占用独立回放，复查一次、零增量、无自动翻台", async () => {
  assert.equal(await compare(false), await compare(true));
});
