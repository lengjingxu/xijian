import test from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "./index.mjs";

const remains = { visible: true, seated: false, remains: true };
const seated = { visible: true, seated: true, remains: null };

test("A7 busy, unclosed or missing camera cannot supply evidence, business deadlines stay local", async () => {
  for (const failed of [{ frame: { busy: true } }, { frame: { closed: false } }, { frames: [] }]) {
    const model = scene();
    Object.assign(model.current, { departedAt: null, paymentVerified: false });
    await model.tick(0, 0);
    await model.tick(1000);
    await model.tick(2000);
    const stopped = await model.tick(3000, 1, failed);
    assert.equal(stopped.counters.V, 0);
    assert.ok(["missing", "busy"].includes(stopped.errors.at(-1).reason));
    const due = await model.tick(60000, 1, failed);
    assert.equal(due.advice[0].action, "welcome");
    assert.equal(due.counters.D, 0);
    for (const at of [61000, 62000, 63000, 64000]) await model.tick(at);
    const view = model.agent.inspect();
    assert.equal(view.counters.V, 0);
    assert.deepEqual(
      view.reviews.map((item) => item.action),
      ["welcome"],
    );
  }
});

test("A5/A7 close before observing, then no frame at review means manual only", async () => {
  const calls = [];
  const model = scene({
    observe() {
      calls.push("V");
      return remains;
    },
    decide(input) {
      calls.push("D");
      return input;
    },
  });
  for (const at of [0, 1000, 2000]) await model.tick(at, 0, { frame: { closed: false } });
  assert.deepEqual(calls, []);
  for (const at of [3000, 4000, 5000, 6000]) {
    calls.push("close");
    await model.tick(at, Number(at > 3000), { frame: { closed: true } });
  }
  assert.deepEqual(calls.slice(-3), ["close", "V", "D"]);
  const view = await model.advance(186000);
  assert.equal(view.reviews[0].pendingReason, "manual");
  assert.equal(view.counters.V, 1);
  assert.equal(view.counters.D, 1);
  assert.equal(model.current.cleanedAt, undefined);
});

test("A7/P3 recovery discards old samples after lost authority and table reuse", async () => {
  const model = scene();
  await model.start();
  await model.tick(4000, 1, { frame: { busy: true } });
  model.snapshot.tables.T1 = { tableKey: "T1", cycle: "C2", occupancy: "O2", bindingRev: 2 };
  model.snapshot.cycles.C2 = { seatedAt: 5000 };
  await model.tick(5000, 1, { authorized: false });
  model.restart();
  for (const at of [6000, 7000, 8000, 9000]) await model.tick(at, 0, { authorized: false });
  const recovered = await model.tick(10000, 0, { authorized: true, authRev: 2 });
  assert.equal(recovered.counters.V, 1);
  assert.equal(recovered.advice.length, 0);
  assert.equal(recovered.reviews.length, 1);
  assert.equal(recovered.reviews[0].cycle, "C2");
  assert.equal(recovered.reviews[0].action, "welcome");
});

test("A6/R2 scene decision must cite exact temporary references and may never dispatch or acknowledge", async () => {
  for (const answer of [
    { action: "dispatch" },
    { action: "ack" },
    { after: 1 },
    { evidence: ["E1"] },
    { tool: "write" },
  ]) {
    const model = scene({ decide: (input) => ({ ...input, ...answer }) });
    const view = await model.start();
    assert.equal(view.requests.at(-1).status, "invalid");
    assert.equal(view.advice.length, 0);
    assert.equal(view.receipts.length, 0);
  }
});
function scene(options = {}) {
  let now = 0,
    seq = 0;
  const snapshot = { storeKey: "lunch", runId: "demo", tables: {}, cycles: {}, bills: {} };
  const current = { seatedAt: 0, departedAt: 0, paymentVerified: true, evidence: ["E1"] };
  snapshot.cycles.C = current;
  snapshot.tables.T1 = { cycle: "C", tableKey: "T1", occupancy: "O", bindingRev: 1 };
  const config = {
    clock: () => now,
    observe: () => remains,
    decide: ({ action, after, evidence }) => ({ action, after, evidence }),
    ...options,
  };
  let agent = createAgent(config);
  const tick = (at, level = 1, { count = 1, region, frame, ...controls } = {}) => {
    now = at;
    const frameSeq = ++seq;
    const regions = Array.from({ length: count }, (_, index) => ({
      tableKey: "T" + (index + 1),
      privacySafe: true,
      sample: "s" + frameSeq + "-" + index,
      cells: Array.from({ length: 20 }, (_, cell) => (cell < 5 ? 80 + 40 * level : 80)),
      ...region,
    }));
    return agent.tick({
      now,
      snapshot,
      frames: [
        {
          device: "D1",
          boot: "b1",
          regionRev: 1,
          live: true,
          capturedAt: now,
          frameSeq,
          regions,
          ...frame,
        },
      ],
      ...controls,
    });
  };
  return {
    snapshot,
    current,
    tick,
    advance: (at) => agent.tick({ now: (now = at), snapshot }),
    get agent() {
      return agent;
    },
    restart() {
      agent = createAgent({ ...config, checkpoint: agent.checkpoint() });
    },
    async start(count = 1) {
      for (let index = 0; index <= 3; index++) await tick(index * 1000, Number(index > 0), { count });
      return agent.inspect();
    },
  };
}

test("A2 600 seconds including 45/180/300 deadlines, restart and light noise add no V/D", async () => {
  const model = scene();
  const initial = await model.start();
  assert.equal(initial.counters.V, 1);
  assert.equal(initial.counters.D, 1);
  assert.equal(initial.advice[0].action, "recheck");
  assert.equal(initial.advice[0].expiresAt, 48000);
  assert.equal(initial.advice[0].dueAt, 183000);
  for (let second = 4; second <= 603; second++) {
    if (second === 120) model.restart();
    const view = await model.tick(second * 1000, 1, {
      region: { cells: Array.from({ length: 20 }, (_, cell) => (cell < 5 ? 120 : 80) + (second % 5)) },
    });
    assert.deepEqual(view.counters, initial.counters);
    assert.equal(view.advice.length, Number(second < 48));
    assert.equal(view.reviews[0].state, second < 183 ? "scheduled" : "pending");
  }
  const view = model.agent.inspect();
  assert.equal(view.changes.filter((item) => item.op === "pending").length, 1);
  assert.doesNotMatch(JSON.stringify(model.agent.checkpoint()), /cells|sample"|s4-0|remains|visible/);
  model.current.cleanedAt = 604000;
  assert.equal((await model.tick(604000)).reviews.length, 0);
  assert.ok(model.snapshot.tables.T1.cycle);
});

for (const branch of ["static", "change", "obstructed", "return"])
  test("A5 179999/180000 ms " + branch, async () => {
    const model = scene();
    await model.start();
    await model.tick(4000);
    await model.tick(5000);
    const level = branch === "change" ? 0 : 1;
    await model.tick(181000, level);
    await model.tick(182000, level);
    const before = await model.advance(182999);
    assert.equal(before.reviews[0].state, "scheduled");
    assert.equal(before.counters.V, 1);
    assert.ok(!before.changes.some((item) => item.op === "pending"));
    if (branch === "return")
      Object.assign(model.current, { departedAt: null, returnedAt: 183000, greeted: true });
    const at = await model.tick(183000, level, { region: { occluded: branch === "obstructed" } });
    assert.equal(at.counters.V, branch === "change" ? 2 : 1);
    assert.equal(at.counters.D, at.counters.V);
    if (branch === "return") assert.equal(at.reviews.length, 0);
    else if (branch === "change") assert.equal(at.advice[0].version, 2);
    else assert.equal(at.reviews[0].pendingReason, branch === "obstructed" ? "manual" : "due");
  });

test("temporary absence from a new observation or independent report never proves departure", async () => {
  for (const manual of [true, false]) {
    const model = scene();
    Object.assign(model.current, { departedAt: null, greeted: true, awayAt: manual ? 1000 : null });
    const start = await model.start();
    const due = manual ? 121000 : 123000;
    assert.equal(start.reviews[0].action, "away");
    assert.equal(start.reviews[0].dueAt, due);
    const view = await model.tick(due);
    assert.equal(view.advice[0].action, "departure");
    assert.equal(view.counters.D, 0);
    assert.equal((await model.tick(due + 120000)).reviews[0].state, "pending");
    Object.assign(model.current, { awayAt: null, returnedAt: due + 121000 });
    assert.equal((await model.tick(due + 121000)).reviews.length, 0);
    assert.equal(model.current.departedAt, null);
  }
});

test("A6/A8 unsafe, contradictory and late visual replies cannot reach D", async () => {
  for (const reply of [
    { ...remains, conflict: true },
    seated,
    { ...remains, visible: false },
    { visible: true },
    { ...remains, command: "execute" },
  ]) {
    const model = scene({ observe: () => reply });
    const view = await model.start();
    assert.equal(view.counters.D, 0);
    assert.equal(view.advice.length, 0);
  }
  for (const mode of ["privacy", "late", "revoked", "rebind"]) {
    const deferred = Promise.withResolvers();
    const model = scene({ observe: () => deferred.promise });
    await model.tick(0, 0);
    await model.tick(1000);
    await model.tick(2000);
    const old = model.tick(3000);
    if (mode === "rebind") model.snapshot.tables.T1.bindingRev++;
    await model.tick(mode === "late" ? 48000 : 4000, 1, {
      authorized: mode !== "revoked",
      region: { privacySafe: mode !== "privacy" },
    });
    deferred.resolve(remains);
    const result = await old;
    assert.equal(result.counters.D, 0);
    assert.equal(result.requests[0].status, "stale");
  }
});

test("R2 eight simultaneous tables queue only reasons, sample again at 3 second intervals", async () => {
  const model = scene({ observe: () => seated });
  model.snapshot.tables = {};
  const first = await model.start(8);
  assert.equal(first.queue.length, 7);
  assert.doesNotMatch(JSON.stringify(first.queue), /sample|cells|frameSeq/);
  for (let second = 4; second <= 24; second++) await model.tick(second * 1000, 1, { count: 8 });
  const view = model.agent.inspect();
  assert.equal(view.counters.V, 8);
  assert.equal(view.counters.D, 0);
  assert.deepEqual(
    view.requests.map((item) => item.frameSeq),
    [4, 7, 10, 13, 16, 19, 22, 25],
  );
  assert.equal(view.requests.at(-1).wait, 21000);
  assert.ok(view.requests.every((item) => item.frameAge === 0));
});

test("R2 high priority ranks first, waiting table gets fourth turn, replaced occupants lose queued jobs", async () => {
  const model = scene({ observe: () => seated });
  for (let index = 3; index <= 8; index++) {
    const tableKey = "T" + index;
    model.snapshot.tables[tableKey] = {
      tableKey,
      cycle: "C" + index,
      occupancy: "O" + index,
      bindingRev: 1,
    };
    model.snapshot.cycles["C" + index] = { ...model.current };
  }
  delete model.snapshot.tables.T1;
  await model.start(8);
  model.snapshot.tables.T8.bindingRev++;
  for (let second = 4; second <= 24; second++) await model.tick(second * 1000, 1, { count: 8 });
  const requests = model.agent.inspect().requests;
  assert.deepEqual(
    requests.slice(0, 4).map((item) => item.tableKey),
    ["T3", "T4", "T5", "T1"],
  );
  assert.ok(!requests.some((item) => item.tableKey === "T8"));
});

test("二级视觉门：首窗建立基准，静帧不排 V，变化帧放行并标注 f-motion", async () => {
  const model = scene();
  await model.start();
  const first = model.agent.inspect();
  assert.equal(first.counters.V, 1);
  // 第 4 秒起带显式 changed=false（静帧），不再排 V。
  for (const at of [4000, 5000, 6000, 7000]) {
    await model.tick(at, 1, { frame: { changed: false, visualScore: 0 } });
  }
  const still = model.agent.inspect();
  assert.equal(still.counters.V, 1);
  // 变化帧 + 静帧之后真正变化：gate 需要连续 3 个采样确认稳定，再允许排 V。
  let changed = null;
  for (const at of [210000, 211000, 212000]) {
    changed = await model.tick(at, 0, { frame: { changed: true, visualScore: 0.2 } });
  }
  assert.equal(changed.counters.V, 2);
});
