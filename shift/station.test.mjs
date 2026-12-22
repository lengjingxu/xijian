import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { floor } from "./floor.mjs";
import { samples, readRecord } from "./review.mjs";
import { context, protect } from "./agent.mjs";
import { inputs, readAdvice, advise, videoPast } from "./scenarios.mjs";
import { stamp, visitOf } from "./station.mjs";
const answer = (action) => ({
  model: "test",
  raw: JSON.stringify({ action, after: 30, reason: "测试" }),
});
const facts = { visible: true, seated: true, remains: true, conflict: false };
const absent = { ...facts, seated: false };
const scene = (options = {}, db = ":memory:") => {
  let now = Date.now();
  const events = [];
  let resolve;
  const app = floor(db, "replay", undefined, () => now, {
    screen: (job) => events.push(job.token),
    decide: async (input) => answer(input.order?.overdue ? "chase" : "monitor"),
    ...options,
  });
  const row = (id = "T03") =>
    app.view().tables.find((table) => table.id === id);
  const act = (type, payload = {}, id = "T03") => {
    const table = row(id);
    return app.act({
      id,
      type,
      revision: table.revision,
      cycle: table.edge?.cycle,
      rev: table.edge?.rev,
      ...payload,
    });
  };
  const capture = (
    seq,
    digest,
    observe = () => facts,
    id = "T03",
    visit = visitOf(row(id)),
  ) => app.station.capture({ id, at: now, visit, seq, digest }, observe);
  return { app, row, act, capture, events, advance: (ms) => (now += ms) };
};
test("同图控制变量：接待状态与订单各自独立影响真实云端决策", () => {
  const frame = samples.find((item) => item.id === "v2-120");
  function result(key) {
    const input = inputs(frame, readRecord(frame), null, key);
    const saved = readAdvice(frame, input, key);
    assert.equal(saved.imageSha, frame.sha);
    return advise(frame, input, saved);
  }
  const a = result("seat-new"),
    b = result("seat-greeted"),
    c = result("order-wait"),
    d = result("order-served");
  assert.deepEqual(a.input.facts, d.input.facts);
  assert.equal(a.input.order, b.input.order);
  assert.deepEqual(c.input.seat, d.input.seat);
  assert.deepEqual(
    [a, b, c, d].map((row) => row.final.action),
    ["welcome", "wait", "chase", "monitor"],
  );
});
test("视频历史只取当前 PTS 之前，独立图不冒用订单", () => {
  for (const row of samples) {
    const previous = videoPast(row);
    if (previous) assert.ok(previous.latest < row.video.index);
    assert.equal(inputs(row, readRecord(row), null).order, null);
  }
});
test("迟到、乱序、过期建议、重复帧和重复提醒", async () => {
  let release;
  const { app, row, capture, act, advance, events } = scene({
    decide: () => new Promise((done) => (release = done)),
  });
  const first = capture(1, "one");
  await Promise.resolve();
  act("serve", { index: 0 });
  release(answer("chase"));
  assert.equal((await first).status, "stale");
  assert.equal(row().station.status, "refresh");
  advance(4000);
  await assert.rejects(capture(1, "old"));
  const second = capture(2, "two");
  await Promise.resolve();
  release(answer("monitor"));
  assert.equal((await second).status, "ready");
  advance(4000);
  assert.equal((await capture(3, "two")).status, "unchanged");
  advance(4000);
  const third = capture(4, "three");
  await Promise.resolve();
  release(answer("monitor"));
  await third;
  assert.equal(events.length, 1);
  await app.close();
});
test("订单迟到后重新评估；无订单与未同步分离；手工确认一次", async () => {
  const { app, row, act, advance } = scene();
  const id = "T02";
  assert.equal(context(row(id), Date.now() + 500).order, null);
  act("noOrder", {}, id);
  assert.equal(context(row(id), Date.now() + 500).order, "none");
  const job = await app.station.preview(id, stamp(row(id)));
  assert.equal(job.result.input.order, "none");
  advance(5000);
  act("order", { items: [{ name: "测试菜", cents: 1 }] }, id);
  assert.equal(row(id).station.status, "refresh");
  await app.tick();
  const updated = row(id);
  assert.equal(updated.station.result.input.order.pending, 1);
  assert.ok(!JSON.stringify(updated.station.result.input).includes("测试菜"));
  const ack = {
    id,
    type: "review",
    version: stamp(updated),
    visit: visitOf(updated),
    token: updated.station.token,
  };
  app.station.confirm(ack);
  assert.throws(() => app.station.confirm(ack));
  await app.close();
});
test("换桌次、回座与支付不能直接触发收台", async () => {
  const { app, row, act, capture, advance } = scene();
  const id = "T04";
  act("arrive", {}, id);
  const old = visitOf(row(id));
  act("cancel", {}, id);
  advance(1000);
  act("arrive", {}, id);
  await assert.rejects(capture(1, "old", () => facts, id, old));
  act("leave");
  await app.tick();
  advance(5000);
  act("return");
  const current = context(row(), Date.now() + 10000);
  assert.equal(current.seat.state, "seated");
  for (const f of [absent, facts]) {
    const final = protect(
      { facts: f, ...current, order: { paid: "verified" } },
      { action: "recheck", after: 30, reason: "x" },
    );
    assert.notEqual(final.action, "recheck");
    assert.equal(final.dispatch, false);
  }
  assert.equal(app.view().tasks.length, 0);
  await app.close();
});
test("断网重启保留采集游标，重连后重新取帧，拒绝非白名单图片", async () => {
  const temp = mkdtempSync(join(tmpdir(), "xj-")),
    db = join(temp, "test.sqlite");
  let calls = 0;
  const stationTools = {};
  const sample = samples.find((s) => s.id === "hall-T03");
  const adapter = {
    host: { tool: (name, run) => (stationTools[name] = run), skill() {} },
    capture: async (meta) => {
      calls++;
      assert.equal(meta.after > 0, true);
      return {
        ...meta,
        at: Date.now() + 100,
        seq: 2,
        digest: sample.sha,
        rect: sample.rect,
        jpeg: readFileSync(sample.input),
      };
    },
    vision: async () => ({ raw: readRecord(sample).raw }),
  };
  try {
    const first = scene(
      {
        decide: async () => {
          throw Error("offline");
        },
      },
      db,
    );
    assert.equal((await first.capture(1, "offline")).status, "offline");
    await first.app.close();
    const second = scene(adapter, db);
    second.advance(2000);
    assert.equal(second.row().station.status, "refresh");
    await stationTools["camera.fresh"]("T03");
    assert.equal(calls, 1);
    assert.equal(second.row().station.status, "ready");
    await second.app.close();
    const third = scene(
      {
        ...adapter,
        capture: async (meta) => ({
          ...meta,
          at: meta.after + 1,
          seq: 3,
          rect: sample.rect,
          digest: sample.sha,
          jpeg: Buffer.from("not allowed"),
        }),
      },
      db,
    );
    await assert.rejects(third.app.station.camera("T03"), /授权/);
    await third.app.close();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
test("同张空桌图只改付款标记，拒绝重复核款，不把已付款当离席", () => {
  const frame = samples.find((item) => item.id === "v1-75");
  const run = (key) => {
    const input = inputs(frame, readRecord(frame), null, key);
    return advise(frame, input, readAdvice(frame, input, key));
  };
  const away = run("away"),
    paid = run("departed"),
    unpaid = run("unpaid");
  assert.deepEqual(away.input.order, paid.input.order);
  assert.deepEqual(paid.input.seat, unpaid.input.seat);
  assert.deepEqual(
    { ...paid.input.order, paid: "unverified" },
    unpaid.input.order,
  );
  assert.equal(away.final.action, "wait");
  assert.equal(paid.decision.action, "payment");
  assert.equal(paid.final.action, "manual");
  assert.equal(unpaid.final.action, "payment");
  assert.equal(unpaid.final.dispatch, false);
});
test("到期复评需新帧号、第一次未到时间限流，不重发同一屏幕提示", async () => {
  const { app, row, capture, advance, events } = scene();
  await capture(1, "A");
  advance(1000);
  assert.equal((await capture(2, "B")).status, "limited");
  advance(31000);
  assert.equal(row().station.status, "refresh");
  await assert.rejects(capture(1, "A"));
  assert.equal((await capture(3, "A")).status, "ready");
  assert.equal(events.length, 1);
  await app.close();
});
test("缺字段、越权、未核款不能开单关单，限制复查间隔", () => {
  const seat = { state: "departed", seconds: 45 },
    order = { paid: "unverified" };
  for (const action of ["close", "dispatch", "reset", "recheck"]) {
    const final = protect(
      { facts: absent, seat, order },
      { action, after: 1, reason: "test" },
    );
    assert.ok(["wait", "manual"].includes(final.action));
    assert.equal(final.dispatch, false);
  }
  assert.equal(
    protect(
      { facts: absent, seat, order: { paid: "verified" } },
      { action: "recheck", after: 1, reason: "test" },
    ).after,
    180,
  );
});
test("实机适配器经 authorize 进入 station，不依赖历史样本哈希，未授权仍拒绝", async () => {
  let now = Date.now();
  let checks = 0;
  const rect = [0.065, 0.51, 0.305, 0.32];
  const live = {
    capture: async (meta) => ({
      ...meta,
      at: now,
      seq: 1,
      digest: "live-frame-sha",
      jpeg: Buffer.from("live-jpeg"),
      source: "maixcam2",
    }),
    authorize: async (frame) => {
      checks++;
      assert.equal(frame.id, "T03");
      assert.equal(frame.rect.join(","), rect.join(","));
      return {
        allowed: true,
        source: "maixcam2",
        sample: { id: "maixcam2-T03", sha: frame.digest, rect: frame.rect },
      };
    },
    vision: async (sample) => {
      assert.equal(sample.sha, "live-frame-sha");
      assert.equal(sample.id, "maixcam2-T03");
      return { raw: JSON.stringify({ clear: true, occupied: true, dirty: true }) };
    },
    decide: async () => ({
      model: "stub",
      raw: JSON.stringify({ action: "monitor", reason: "实时帧已授权", after: 30 }),
    }),
  };
  const app = floor(":memory:", "replay", undefined, () => now, live);
  try {
    const base = app.view().tables.find((row) => row.id === "T03");
    app.act({ id: "T03", type: "calibrate", revision: base.revision, rect });
    const saved = await app.station.camera("T03");
    assert.equal(checks, 1);
    assert.equal(saved.status, "ready");
    assert.equal(saved.source, "maixcam2");
    assert.equal(saved.result.final.dispatch, false);
    const row = app.view().tables.find((item) => item.id === "T03");
    assert.equal(row.station.status, "ready");
  } finally {
    await app.close();
  }
  const refused = floor(":memory:", "replay", undefined, () => now, {
    ...live,
    capture: async (meta) => ({ ...meta, at: now, seq: 1, digest: "x", jpeg: Buffer.from("x") }),
    authorize: async () => ({ allowed: false, reason: "只允许已授权生成选区" }),
  });
  try {
    const base = refused.view().tables.find((row) => row.id === "T03");
    refused.act({ id: "T03", type: "calibrate", revision: base.revision, rect });
    await assert.rejects(refused.station.camera("T03"), /授权/);
    const row = refused.view().tables.find((item) => item.id === "T03");
    assert.equal(row.station?.status ?? null, null);
  } finally {
    await refused.close();
  }
});

test("端侧 YOLO 与云端冲突、无变化视觉门、证据进入 facts，且均不派单", () => {
  const seat = { state: "seated", seconds: 20, welcomeDue: false, greeted: true, cleaned: false };
  const order = { state: "ordered", pending: 1, served: 0, paid: "unverified", waiting: 60, overdue: false, chased: false };
  const yoloPerson = {
    detector: "yolo11n",
    ran: true,
    count: 1,
    person: true,
    persons: 1,
    tableware: false,
    tablewareCount: 0,
    labels: ["person"],
    maxScore: 0.82,
  };
  const yoloEmpty = {
    detector: "yolo11n",
    ran: true,
    count: 0,
    person: false,
    persons: 0,
    tableware: false,
    tablewareCount: 0,
    labels: [],
    maxScore: 0,
  };

  // YOLO 看到人，但云端未确认在座（occupied=null）→ 不下结论，人工核对。
  const uncertain = protect(
    {
      facts: { visible: true, seated: null, remains: false, conflict: false, yolo: yoloPerson },
      seat,
      order,
    },
    { action: "wait", reason: "不确定", after: 30 },
  );
  assert.equal(uncertain.action, "manual");
  assert.equal(uncertain.dispatch, false);
  assert.match(uncertain.why, /端侧检测到人/);

  // 正常无端侧证据时，既有逻辑保持不变。
  const plain = protect(
    { facts: { visible: true, seated: true, remains: false, conflict: false }, seat, order },
    { action: "monitor", reason: "正常", after: 30 },
  );
  assert.equal(plain.action, "monitor");
  assert.equal(plain.why, "正常");

  // YOLO 无人且无餐具，但云端说有残留 → 降级人工核对。
  const departed = { state: "departed", seconds: 60, welcomeDue: false, greeted: true, cleaned: false };
  const paidOrder = { state: "ordered", pending: 0, served: 1, paid: "verified", waiting: 0, overdue: false, chased: false };
  const residual = protect(
    {
      facts: { visible: true, seated: false, remains: true, conflict: false, yolo: yoloEmpty },
      seat: departed,
      order: paidOrder,
    },
    { action: "recheck", reason: "以为有残留", after: 180 },
  );
  assert.equal(residual.action, "manual");
  assert.equal(residual.dispatch, false);
  assert.match(residual.why, /未见人员与餐具/);

  // 视觉门静止时，云端建议复查被降级为人工核对。
  const stillGate = protect(
    {
      facts: {
        visible: true,
        seated: false,
        remains: true,
        conflict: false,
        gate: { changed: false, score: 0, forced: false },
      },
      seat: departed,
      order: paidOrder,
    },
    { action: "recheck", reason: "以为有残留", after: 180 },
  );
  assert.equal(stillGate.action, "manual");
  assert.match(stillGate.why, /画面未见变化/);

  // 变化门放行时仍按既有 recheck 逻辑走。
  const movedGate = protect(
    {
      facts: {
        visible: true,
        seated: false,
        remains: true,
        conflict: false,
        gate: { changed: true, score: 0.02, forced: false },
      },
      seat: departed,
      order: paidOrder,
    },
    { action: "recheck", reason: "有残留", after: 180 },
  );
  assert.equal(movedGate.action, "recheck");
  assert.equal(movedGate.dispatch, false);
});

test("station 把实机帧的 detect/gate 证据挂进 facts，并与既有事实共存", async () => {
  let now = Date.now();
  const rect = [0.065, 0.51, 0.305, 0.32];
  const detect = {
    detector: "yolo11n",
    ran: true,
    count: 1,
    person: true,
    persons: 1,
    tableware: false,
    tablewareCount: 0,
    labels: ["person"],
    maxScore: 0.81,
    detectMs: 11.2,
  };
  const gate = { changed: true, score: 0.014, forced: true, at: now };
  const inputs = [];
  const live = {
    capture: async (meta) => ({
      ...meta,
      at: now,
      seq: 1,
      digest: "evidence-frame-sha",
      jpeg: Buffer.from("live-jpeg"),
      source: "maixcam2",
      detect,
      gate,
    }),
    authorize: async (frame) => ({
      allowed: true,
      source: "maixcam2",
      sample: { id: "maixcam2-T03", sha: frame.digest, rect: frame.rect },
    }),
    vision: async () => ({ raw: JSON.stringify({ clear: true, occupied: true, dirty: false }) }),
    decide: async (input) => {
      inputs.push(input);
      return {
        model: "stub",
        raw: JSON.stringify({ action: "monitor", reason: "画面稳定", after: 30 }),
      };
    },
  };
  const app = floor(":memory:", "replay", undefined, () => now, live);
  try {
    const base = app.view().tables.find((row) => row.id === "T03");
    app.act({ id: "T03", type: "calibrate", revision: base.revision, rect });
    const saved = await app.station.camera("T03");
    assert.equal(saved.status, "ready");
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].facts.yolo.person, true);
    assert.equal(inputs[0].facts.gate.changed, true);
    assert.equal(inputs[0].facts.seated, true);
    assert.equal(saved.result.input.facts.yolo.detectMs, 11.2);
    assert.equal(saved.result.final.dispatch, false);
  } finally {
    await app.close();
  }
});
