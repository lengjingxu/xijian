import test from "node:test";
import assert from "node:assert/strict";
import { startRun } from "./runtime.mjs";
import { isolate } from "./isolate.mjs";
import { managerView } from "./view.mjs";
import { createHash } from "node:crypto";

async function play(scenario, options = {}) {
  const run = await startRun({ scenario, ...options });
  try {
    assert.ok(!Object.values(run.permissions).some(Boolean));
    return await run.replay.play();
  } finally {
    await run.close();
  }
}

test("17 条跨日投递，核实划菜、撤回、旧单、反结、次日退款和未知订单", async () => {
  const result = await play("messages17");
  const entries = result.timeline.filter((row) => row.events.length);
  assert.equal(entries.length, 17);
  assert.equal(entries[3].view.receipts[0].status, "duplicate");
  assert.equal(
    entries[4].view.snapshot.bills["sim-A"].lines[0].confirmedServed,
    0,
  );
  assert.equal(
    entries[5].view.snapshot.bills["sim-A"].lines[0].confirmedServed,
    1,
  );
  assert.ok(
    !entries[5].view.agent.reviews.some((row) => row.action === "chase"),
  );
  assert.equal(entries[9].view.receipts[0].status, "stale");
  assert.equal(entries[13].view.snapshot.cycles.C1.paymentReview, true);
  const final = entries.at(-1).view.snapshot;
  assert.equal(final.refunds["refund-1"].refundBusinessDay, "2026-12-17");
  assert.equal(final.tables.T2.cycle, null);
  assert.equal(final.cycles.C2.orderKnown, null);
  assert.deepEqual(
    result.modelAudit.calls.map((row) => row.stage),
    ["D", "D"],
  );
});

test("模拟 O5 视频独占三类设备时无图仍处理接待，真人已阅幂等，越权、陈旧及跨运行拒绝", async (context) => {
  const worker = isolate(
    "engine.mjs",
    ["boundary.mjs", "resources.mjs", "../memory", "../agent"],
    { submit: () => assert.fail("不应推理") },
    true,
  );
  context.after(() => worker.close());
  await worker.call("open", { storeKey: "lunch", runId: "one" });
  const step = (now, events = []) => {
    const grid = Array(16).fill(now === 0 ? 60 : 160);
    const frame = {
      device: "D1",
      boot: "b1",
      regionRev: 1,
      tableKey: "T1",
      frameSeq: now + 1,
      grid,
      quality: "ok",
      capturedAt: now,
      cropDigest: createHash("sha256")
        .update(JSON.stringify(grid))
        .digest("hex"),
    };
    return worker.call("step", {
      batch: {
        now,
        events: events.map((event) => ({
          env: "offline",
          storeKey: "lunch",
          cycle: "C1",
          tableKey: "T1",
          occurredAt: now,
          receivedAt: now,
          ...event,
        })),
        frames: [frame],
      },
      replies: [],
    });
  };
  await step(0, [
    { eventId: "s1", kind: "host_confirmed_seating" },
    { eventId: "o5", kind: "sim.o5", active: true },
  ]);
  for (const now of [1000, 2000, 3000]) await step(now);
  const initial = await step(60000);
  const card = managerView(initial, "one").advice[0];
  assert.equal(card.action, "welcome");
  assert.equal(initial.agent.counters.V, 0);
  assert.equal(initial.agent.counters.D, 0);
  const ack = (runId) => worker.call("ack", { ...card, runId });
  assert.equal((await ack("different")).status, "denied");
  assert.equal((await ack("one")).status, "accepted");
  assert.equal((await ack("one")).status, "duplicate");
  const seen = await step(61000);
  assert.equal(seen.agent.receipts.length, 1);
  assert.deepEqual(seen.agent.reviews, initial.agent.reviews);
  assert.equal(seen.snapshot.lastSeq, initial.snapshot.lastSeq);
  const resolved = await step(62000, [
    { kind: "manager_confirmed_greeting", eventId: "g1" },
  ]);
  assert.deepEqual(resolved.agent.advice, []);
  assert.equal((await ack("one")).status, "expired");
  const revoked = await step(63000, [
    { kind: "sim.authorization", allowed: false },
  ]);
  assert.throws(() => managerView(revoked, "one"));
  assert.equal((await ack("one")).status, "denied");
});

test("R1 事务回滚与重启，损坏投影重建，已发送请求不再投递", async () => {
  const original = await play("R1-base");
  for (const point of ["before", "after", "sent", "corrupt"]) {
    const result = await play("R1-" + point);
    const last = result.timeline.at(-1).view;
    assert.deepEqual(
      last.snapshot.bills,
      original.timeline.at(-1).view.snapshot.bills,
    );
    if (point === "before")
      assert.ok(result.timeline.some((row) => row.view.rolledBack));
    if (point === "after") assert.equal(result.modelAudit.calls.length, 0);
    if (point === "sent")
      assert.equal(last.agent.requests[0].status, "interrupted");
    assert.ok(result.modelAudit.calls.length <= 1);
  }
});

test("R3 同一种子逐步与连续播放的封存摘要一致", async (context) => {
  const actual = await play("R3");
  const run = await startRun({ scenario: "R3" });
  context.after(() => run.close());
  for (let step = 0; step < actual.steps; step++) await run.replay.next();
  assert.equal(run.replay.result().outputDigest, actual.outputDigest);
  assert.equal(run.replay.result().inputDigest, actual.inputDigest);
});

test("R2 冲突桌不发决策请求，T1 越权候选只留拒绝记录", async () => {
  const result = await play("R2");
  const calls = result.modelAudit.calls.filter((call) => call.stage === "D");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].tableKey, "T1");
  const agent = result.timeline.at(-1).view.agent;
  assert.equal(
    agent.requests.find((item) => item.stage === "D").status,
    "invalid",
  );
  assert.ok(
    !agent.changes.some(
      (item) => item.tableKey === "T1" && item.op === "publish",
    ),
  );
  assert.ok(!JSON.stringify(agent).includes("dispatch"));
});
