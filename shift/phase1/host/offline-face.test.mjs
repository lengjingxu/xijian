import test from "node:test";
import assert from "node:assert/strict";
import { createOfflineFace, loadOfflineFaceSamples } from "./offline-face.mjs";
import { startRun } from "./runtime.mjs";
import { managerView } from "./view.mjs";
import { at } from "../sim/events.mjs";

const visit = (cycle, action = "welcome") => [
  {
    adviceId: "A-" + cycle,
    version: 1,
    tableKey: "T1",
    cycle,
    occupancy: "O-" + cycle,
    bindingRev: 1,
    audience: "manager_only",
    action,
    reason: "测试",
    expiresAt: at("13:30:00"),
    dueAt: at("13:00:00"),
    evidence: ["E1"],
  },
];
const snapshot = (cycle, ended = false) => ({
  tables: { T1: { tableKey: "T1", cycle, occupancy: "O-" + cycle, bindingRev: 1 } },
  cycles: { [cycle]: { endedAt: ended ? 1 : null } },
});

function spec() {
  return {
    threshold: 0.72,
    samples: [
      { atMs: at("11:31:00"), tableKey: "T1", visit: "L01", embedding: [1, 0, 0] },
      { atMs: at("11:31:30"), tableKey: "T1", visit: "L01", embedding: [0.99, 0.05, 0] },
      { atMs: at("12:10:00"), tableKey: "T1", visit: "L04", embedding: [0.98, 0.1, 0] },
    ],
  };
}

test("离线回放人脸：新客 → 同次到访不重复 → 第二次回头客，并只投安全摘要", () => {
  const face = createOfflineFace({ spec: spec() });
  const firstCard = visit("L01");
  face.apply(snapshot("L01"), { advice: firstCard }, at("11:31:00"));
  const first = face.resolve(firstCard[0]);
  assert.equal(first.isNew, true);
  assert.equal(first.visitCount, 1);
  assert.equal(first.label, "新客");
  assert.ok(!JSON.stringify(first).includes("embedding"));

  face.apply(snapshot("L01"), { advice: firstCard }, at("11:31:30"));
  assert.equal(face.resolve(firstCard[0]).visitCount, 1);
  assert.equal(face.resolve(firstCard[0]).visitIncremented, false);

  const secondCard = visit("L04");
  face.apply(snapshot("L04"), { advice: secondCard }, at("12:10:00"));
  const second = face.resolve(secondCard[0]);
  assert.equal(second.personId, first.personId);
  assert.equal(second.visitCount, 2);
  assert.equal(second.isReturning, true);
  assert.equal(second.label, "回头客 第 2 次到访");
  assert.equal(face.resolve(firstCard[0]).visitCount, 1);
});

test("离线人脸样本缺失/损坏/过期降级，不阻断与解析 cycle", () => {
  const missing = loadOfflineFaceSamples("/tmp/not-there-xijian-face.json", () => {});
  assert.equal(missing.samples.length, 0);
  const broken = loadOfflineFaceSamples("{bad", () => {});
  assert.equal(broken.samples.length, 0);

  let resolved = false;
  const face = createOfflineFace({
    spec: spec(),
    resolveCycle: (_table, sample) => {
      resolved = sample.visit;
      return sample.visit;
    },
  });
  const card = visit("L01");
  face.apply({ tables: {}, cycles: {} }, { advice: card }, at("11:31:00"));
  assert.equal(resolved, "L01");
  assert.equal(face.stats().applied, 1);
  const ended = visit("L01");
  face.apply(snapshot("L01", true), { advice: ended }, at("11:31:00"));
  assert.equal(face.stats().visitors, 1);
});

test("离线店长回放端到端：首访新客、二访回头客，只提示不改派单/回执", async (context) => {
  const offlineFace = createOfflineFace({ spec: spec() });
  const run = await startRun({ interactive: true });
  context.after(() => run.close());
  const seen = [];
  while (true) {
    const step = await run.replay.next();
    const state = run.inspect();
    if (state) {
      offlineFace.apply(state.snapshot, state.agent, state.now);
      const view = managerView(state, run.runId, {
        faceOf: (item) => offlineFace.resolve(item),
      });
      for (const card of view.advice) {
        if (card.face)
          seen.push({
            action: card.action,
            cycle: card.cycle,
            face: card.face,
          });
      }
    }
    if (step.done) break;
    if (seen.some((entry) => entry.cycle === "L01") && seen.some((entry) => entry.cycle === "L04"))
      break;
  }
  const first = seen.find((entry) => entry.cycle === "L01");
  const second = seen.find((entry) => entry.cycle === "L04");
  assert.ok(first, "L01 首访缺少人脸提示");
  assert.equal(first.face.visitCount, 1);
  assert.equal(first.face.isReturning, false);
  assert.ok(second, "L04 二访缺少人脸提示");
  assert.equal(second.face.visitCount, 2);
  assert.equal(second.face.isReturning, true);
  assert.equal(second.face.label, "回头客 第 2 次到访");
  assert.equal(second.face.personId, first.face.personId);
  assert.ok(seen.every((entry) => !JSON.stringify(entry).includes("embedding")));
  assert.equal(second.action, "recheck");
});
