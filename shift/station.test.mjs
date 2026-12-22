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
import { CircuitBreaker, CircuitState } from "./circuit-breaker.mjs";
import { createSemanticDeduper, textSimilarity } from "./semantic-dedup.mjs";

const answer = (action) => ({
  model: "test",
  raw: JSON.stringify({ action, after: 30, reason: "测试" }),
});
const facts = { visible: true, seated: true, remains: true, conflict: false };
const absent = { ...facts, seated: false };
const scene = (options = {}, db = ":memory:") => {
  let now = Date.now();
  const events = [];
  let release;
  const { initialNow, ...floorOptions } = options;
  if (Number.isFinite(initialNow)) now = initialNow;
  const app = floor(db, "replay", undefined, () => now, {
    screen: (job) => events.push(job.token),
    decide: async (input) => answer(input.order?.overdue ? "chase" : "monitor"),
    ...floorOptions,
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
  return { app, row, act, capture, events, advance: (ms) => (now += ms), now: () => now };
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
  await Promise.resolve();
  act("serve", { index: 0 });
  release(answer("chase"));
  assert.equal((await first).status, "stale");
  assert.equal(row().station.status, "refresh");
  advance(4000);
  await assert.rejects(capture(1, "old"));
  const second = capture(2, "two");
  await Promise.resolve();
  await Promise.resolve();
  release(answer("monitor"));
  assert.equal((await second).status, "ready");
  advance(4000);
  assert.equal((await capture(3, "two")).status, "unchanged");
  advance(4000);
  const third = capture(4, "three");
  await Promise.resolve();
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
  let job;
  for (let i = 0; i < 5 && !job; i++) {
    advance(4000);
    job = await app.station.preview(id, stamp(row(id)));
  }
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

test("两桌同时 ready 时云端并行、互不阻塞；同 IP 取帧仍在全局间隔排队", async () => {
  let now = Date.now();
  const order = [];
  const gates = new Map();
  let active = 0;
  let maxActive = 0;
  const sampleFor = (id) => samples.find((s) => s.id === "hall-" + id);
  const adapter = {
    capture: async (meta) => {
      const sample = sampleFor(meta.id);
      order.push(meta.id);
      return {
        ...meta,
        at: now,
        seq: order.length,
        digest: sample.sha,
        rect: sample.rect,
        jpeg: readFileSync(sample.input),
      };
    },
    vision: async (sample) => ({ raw: readRecord(sampleFor(sample.id.split("-")[1])).raw }),
    decide: (input) => {
      active++;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => {
        gates.set(input.order?.table || active, () => {
          active--;
          resolve(answer("monitor"));
        });
      });
    },
  };
  const app = floor(":memory:", "replay", undefined, () => now, {
    ...adapter,
    cameraIntervalMs: 5000,
    cloudIntervalMs: 3000,
  });
  try {
    const a = app.station.camera("T01");
    const b = app.station.camera("T02");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(order, ["T01"]);
    assert.equal(active, 1);
    now += 5000;
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(order, ["T01", "T02"]);
    assert.equal(maxActive, 2);
    for (const release of gates.values()) release();
    const [one, two] = await Promise.all([a, b]);
    assert.equal(one.status, "ready");
    assert.equal(two.status, "ready");
  } finally {
    await app.close();
  }
});

test("熔断器四态：临时故障开路、半开探测恢复，401 配置故障单独剥离", async () => {
  let now = 0;
  const cb = new CircuitBreaker({
    clock: () => now,
    consecutiveThreshold: 2,
    backoffStartMs: 1000,
    configProbeIntervalMs: 60000,
  });
  assert.equal(cb.state, CircuitState.CLOSED);
  cb.recordFailure(Error("HTTP 503"));
  cb.recordFailure(Error("HTTP 503"));
  assert.equal(cb.state, CircuitState.OPEN_RECOVERABLE);
  await assert.rejects(() => cb.run(async () => "x"), /云端|熔断/);
  now = 1001;
  assert.equal(cb.tryArmProbe(), true);
  cb.markHalfOpen();
  assert.equal(cb.state, CircuitState.HALF_OPEN);
  cb.recordProbeResult(true);
  assert.equal(cb.state, CircuitState.CLOSED);
  cb.recordFailure(Error("HTTP 401"));
  cb.recordFailure(Error("HTTP 401"));
  assert.equal(cb.state, CircuitState.OPEN_CONFIG);
  now += 60001;
  assert.equal(cb.tryArmProbe(), true);
  cb.markHalfOpen();
  cb.recordProbeResult(false, Error("HTTP 401"));
  assert.equal(cb.state, CircuitState.OPEN_CONFIG);
});

test("语义去重：措辞漂移仍识别同事件，不同事件不复用", () => {
  const clock = () => 1000;
  const deduper = createSemanticDeduper({ threshold: 0.45, clock, ttlMs: 60000 });
  const first = deduper.seen("T03/new", "新客落座，请安排接待", { now: clock() });
  assert.equal(first.duplicate, false);
  const second = deduper.seen("T03/new", "新客已经落座了，请尽快安排接待", { now: clock() });
  assert.equal(second.duplicate, true);
  const other = deduper.seen("T03/kitchen", "首菜超时，请跟进出菜", { now: clock() });
  assert.equal(other.duplicate, false);
  assert.ok(textSimilarity("新客落座请安排接待", "新客已经落座请尽快安排接待") > 0.4);
});


test("Smart Crop 动态选区：非对称外扩、最小/最大面积、超限回退且永远包住主体", async () => {
  const { computeSmartCrop, refineTableRect } = await import("./smart-crop.mjs");
  const ok = computeSmartCrop({
    width: 640,
    height: 480,
    detections: [[200, 160, 280, 260]],
    motion: [[250, 220, 300, 280]],
  });
  assert.equal(ok.reason, "ok");
  assert.ok(ok.areaRatio >= 0.1 && ok.areaRatio <= 0.49);
  const [x1, y1, x2, y2] = ok.region;
  assert.ok(x1 <= 200 && y1 <= 160 && x2 >= 300 && y2 >= 280);
  const tooLarge = computeSmartCrop({
    width: 640,
    height: 480,
    detections: [[10, 10, 630, 470]],
  });
  assert.equal(tooLarge.region, null);
  assert.equal(tooLarge.reason, "area_too_large");
  const fallback = refineTableRect({
    tableRect: [0.1, 0.1, 0.5, 0.5],
    detections: [[10 / 640, 10 / 480, 620 / 640, 460 / 480]],
    width: 640,
    height: 480,
  });
  assert.deepEqual(fallback.rect, [0, 0, 1, 1]);
  assert.equal(fallback.reason, "area_too_large");
  const noActivity = refineTableRect({
    tableRect: [0.1, 0.1, 0.5, 0.5],
    width: 640,
    height: 480,
  });
  assert.deepEqual(noActivity.rect, [0.1, 0.1, 0.5, 0.5]);
  assert.equal(noActivity.reason, "no_activity");
  const stayInside = refineTableRect({
    tableRect: [0.1, 0.1, 0.5, 0.5],
    detections: [[0.2, 0.2, 0.2, 0.2]],
    width: 640,
    height: 480,
  });
  assert.equal(stayInside.reason, "ok");
});

test("熔断接入 station：临时 5xx 开路后不再打云端，配置变更可恢复", async () => {
  let calls = 0;
  const { app, capture, advance, now } = scene({
    initialNow: 100000,
    breakerOptions: { consecutiveThreshold: 2, backoffStartMs: 10000, configProbeIntervalMs: 60000 },
    cloudIntervalMs: 0,
    decide: async () => {
      calls++;
      throw Error("HTTP 503");
    },
  });
  const cb = app.station.circuit;
  cb.clock = now;
  await capture(1, "a");
  advance(5000);
  await capture(2, "b");
  assert.equal(calls, 2);
  assert.equal(cb.state, CircuitState.OPEN_RECOVERABLE);
  advance(1000);
  const blocked = await capture(3, "c");
  assert.equal(blocked.status, "limited");
  assert.equal(calls, 2);
  cb.resetOnConfigChange();
  advance(20000);
  const next = await capture(4, "d");
  assert.equal(calls, 3);
  assert.equal(next.status, "offline");
  await app.close();
});

test("Smart Crop 接入实机服务：有检测框用动态选区，无检测回退原桌区", async () => {
  const { createLiveService } = await import("./device/live-service.mjs");
  const { resolveSmartCrop } = await import("./device/maixcam2.mjs");
  const sample = samples.find((s) => s.id === "hall-T03");
  const tableRect = [
    sample.rect[0] / sample.width,
    sample.rect[1] / sample.height,
    sample.rect[2] / sample.width,
    sample.rect[3] / sample.height,
  ];
  let seq = 0;
  const adapterFactory = () => ({
    async capture(request) {
      seq++;
      const raw = {
        jpeg: Buffer.from(`frame-${seq}`),
        width: 640,
        height: 480,
        device: "maixcam2@10.0.0.9#test",
        telemetry: { camera_closed: true, busy_exists_after: false },
      };
      const cropResult = await resolveSmartCrop({
        source: raw.jpeg,
        width: 640,
        height: 480,
        tableRect: request.rect,
        smartCrop: request.smartCrop,
        request,
      });
      return {
        ...request,
        at: 1000,
        seq,
        digest: `sha-${seq}`,
        jpeg: raw.jpeg,
        width: 640,
        height: 480,
        rect: cropResult.rect,
        tableRect: request.rect,
        source: "maixcam2",
        meta: {
          width: 640,
          height: 480,
          crop: cropResult.crop,
          smartCrop: cropResult.info,
          device: raw.device,
          telemetry: raw.telemetry,
        },
      };
    },
    async authorize(frame) {
      return { allowed: true, sample: { id: "maixcam2-T03", sha: frame.digest, rect: frame.rect } };
    },
    async vision() {
      return { raw: JSON.stringify({ clear: true, occupied: true, dirty: false }) };
    },
  });
  const live = createLiveService({
    host: "10.0.0.9",
    key: "k",
    width: 640,
    height: 480,
    adapterFactory,
    smartCrop: { detections: [[0.3125, 0.3333, 0.125, 0.2083]] },
  });
  try {
    const frame = await live.capture({ id: "T03", rect: tableRect, visit: "v", regionVersion: "r", after: 0 });
    assert.notDeepEqual(frame.rect, tableRect);
    assert.equal(frame.meta.smartCrop.used, true);
    assert.deepEqual(live.state().tables.T03.smartCrop, frame.meta.smartCrop);
    const fallback = await live.capture({ id: "T03", rect: tableRect, visit: "v", regionVersion: "r", after: 0, detections: [] });
    assert.equal(fallback.meta.smartCrop.used, false);
    assert.equal(fallback.meta.smartCrop.reason, "no_activity");
    assert.deepEqual(fallback.rect, tableRect);
  } finally {
    live.capture = null;
  }
});


test("离线退避按桌独立：一桌失败不挡另一桌，取帧仍按相机全局间隔串行", async () => {
  let now = Date.now();
  const order = [];
  const counts = new Map();
  const sampleFor = (id) => samples.find((s) => s.id === "hall-" + id);
  const adapter = {
    capture: async (meta) => {
      order.push(meta.id);
      const sample = sampleFor(meta.id);
      const n = (counts.get(meta.id) || 0) + 1;
      counts.set(meta.id, n);
      return {
        ...meta,
        at: now,
        seq: n,
        digest: sample.sha,
        rect: sample.rect,
        jpeg: readFileSync(sample.input),
      };
    },
    vision: async (sample) => {
      const id = sample.id.split("-")[1];
      return { raw: readRecord(sampleFor(id)).raw };
    },
    decide: async () => {
      throw Error("HTTP 503");
    },
  };
  const app = floor(":memory:", "replay", undefined, () => now, {
    ...adapter,
    cameraIntervalMs: 5000,
    cloudIntervalMs: 0,
  });
  try {
    const first = await app.station.camera("T01");
    assert.equal(first.status, "offline");
    assert.equal(first.attempt, 1);
    now += 5000;
    const second = await app.station.camera("T02");
    assert.equal(second.status, "offline");
    assert.equal(app.station.inspect("T01").status, "offline");
    assert.equal(app.station.inspect("T02").status, "offline");
    assert.ok(app.station.inspect("T01").next >= now);
    assert.ok(app.station.inspect("T02").next > now);
    assert.deepEqual(order, ["T01", "T02"]);
    // 一桌离线不挡另一桌，取帧按相机全局间隔串行，互不共用退避游标
    now += 1000;
    assert.equal(app.station.inspect("T01").status, "offline");
    now += 4000;
    const third = await app.station.camera("T01");
    assert.equal(third.status, "offline");
    assert.equal(third.attempt, 2);
    assert.deepEqual(order, ["T01", "T02", "T01"]);
  } finally {
    await app.close();
  }
});

test("语义去重接入 station：同一事件措辞漂移不重复提醒，不同动作不受影响", async () => {
  let now = Date.now();
  let sequence = 0;
  const proofs = [];
  const app = floor(":memory:", "replay", undefined, () => now, {
    semanticDedup: true,
    semanticThreshold: 0.5,
    semanticTtlMs: 600000,
    cloudIntervalMs: 0,
    screen: (job) => proofs.push(job.token),
    decide: async () => {
      sequence++;
      if (sequence === 1)
        return { model: "test", raw: JSON.stringify({ action: "welcome", reason: "新客落座，请安排接待", after: 30 }) };
      return { model: "test", raw: JSON.stringify({ action: "welcome", reason: "新客已经落座了，请尽快安排接待", after: 30 }) };
    },
  });
  try {
    const base = app.view().tables.find((row) => row.id === "T04");
    app.act({ id: "T04", type: "arrive", revision: base.revision, cycle: base.edge?.cycle, rev: base.edge?.rev });
    now += 70000;
    const afterArrive = app.view().tables.find((row) => row.id === "T04");
    app.act({ id: "T04", type: "noOrder", revision: afterArrive.revision, cycle: afterArrive.edge?.cycle, rev: afterArrive.edge?.rev });
    const arrived = app.view().tables.find((row) => row.id === "T04");
    const visit = visitOf(arrived);
    const facts = { visible: true, seated: true, remains: true, conflict: false };
    const first = await app.station.capture({ id: "T04", at: now, visit, seq: 1, digest: "a" }, () => facts);
    assert.equal(first.status, "ready");
    assert.equal(proofs.length, 1);
    now += 1000;
    const second = await app.station.capture({ id: "T04", at: now, visit, seq: 2, digest: "b" }, () => facts);
    assert.equal(second.status, "ready");
    assert.equal(second.token, first.token);
    assert.equal(second.result.semantic?.duplicate, true);
    assert.equal(second.semantic?.duplicate, true);
    assert.equal(proofs.length, 1);
  } finally {
    await app.close();
  }
});
