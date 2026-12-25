import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { hash } from "../../edge-runtime/device.mjs";
import { initial, update, sample } from "../core.mjs";
import { liveStation, createLiveService } from "./live-service.mjs";
import {
  action,
  anchor,
  chart,
  consent,
  credential,
  models,
  protocol,
  purposes,
  regions,
  reply,
  scope,
  seat,
  shot,
  tea,
  vacant,
} from "./fixtures/controlled.mjs";

async function setup(t, opts = {}) {
  let now = 1800000000000;
  const view = initial(false, now);
  const id = "T01",
    clock = () => now;
  for (const row of view.tables) row.rect = [];
  update(view, { id, type: "arrive" }, now - 1200000);
  update(view, { id, type: "greet" }, now - 1150000);
  update(view, { id, type: "order", items: sample }, now - 1080000);
  const original = structuredClone(view);
  let count = 0,
    raw = seat,
    wanted = "monitor";
  const wire = protocol({
    vision: (jpeg, options) => (opts.vision ? opts.vision(jpeg, options) : raw),
    decision: (input, options) =>
      opts.decision ? opts.decision(input, options) : action(wanted),
  });
  t.mock.method(globalThis, "fetch", wire.intercept);
  let active = true;
  const status = () =>
    active
      ? {
          source: "controlled-v2",
          device: "bound",
          regions,
          purposes: { T01: "seat", T02: "seat" },
          revision: "v",
          until: 1800000600000,
        }
      : { regions: {} };
  const camera = {
    status,
    requireRegion: status,
    revoke() {
      active = false;
    },
    calibrate(event) {
      active = event.type === "approve";
    },
    async capture(id, revision) {
      count++;
      const jpeg = Buffer.from("fixture-" + count);
      const record = {
        id,
        revision,
        seq: count,
        at: now,
        source: "controlled-v2",
        device: "bound",
        purpose: "seat",
        crop: regions[id],
        jpeg,
        digest: hash(jpeg),
      };
      return { ...record, ...opts.alter?.(record) };
    },
  };
  const service = liveStation({
    camera,
    clock,
    key: credential,
    snapshot: () => view,
  });
  await service.calibrate({ type: "approve" });
  t.after(async () => {
    await service.close();
    assert.deepEqual(wire.errors, []);
  });
  const inspect = () => service.inspect(id);
  const step = async (f = seat, d = "monitor", ms = 10000, table = "T01") => {
    now += ms;
    raw = f;
    wanted = d;
    const result = await service.refresh(table, "v");
    assert.equal(result.status, "ready", result.message);
    return service.inspect(table);
  };
  const seated = async () => {
    for (let i = 0; i < 3; i++) await step();
  };
  const away = async () => {
    await seated();
    for (let i = 0; i < 3; i++) await step(vacant, "away");
    assert.equal(inspect().review?.state, "away");
  };
  const due = async () => {
    await away();
    for (let i = 0; i < 5; i++) await step(vacant, "wait", 20000);
  };
  const publish = async () => {
    await due();
    return step(vacant, "departure", 20000);
  };
  return {
    step,
    seated,
    away,
    due,
    publish,
    inspect,
    service,
    view,
    original,
    wire,
    clock,
    advance: (ms) => (now += ms),
  };
}

test("One visit: the two exact model requests precede a single publish, withdraw and cancel", async (t) => {
  const f = await setup(t);
  const start = await f.publish();
  assert.equal(start.advice.length, 1);
  assert.ok(start.result.input.history.previouslySeated);
  assert.equal(start.result.input.review.due, true);
  assert.equal(start.result.input.facts.remains, null);
  assert.equal(start.result.input.facts.surface, "unknown");
  const id = start.advice[0].reviewId;
  assert.equal((await f.step(vacant, "departure")).advice.length, 1);
  for (let i = 0; i < 2; i++) {
    const job = await f.step(seat, "withdraw");
    assert.equal(job.advice.length, 1);
    assert.equal(job.result.final.action, "manual");
  }
  const job = await f.step(seat, "withdraw");
  assert.equal(job.result.final.action, "withdraw");
  assert.deepEqual(
    job.changes.map((c) => c.op),
    ["schedule", "publish", "withdraw", "cancel"],
  );
  assert.ok(job.changes.every((c) => c.reviewId === id));
  assert.equal(job.changes[1].adviceId, job.changes[2].adviceId);
  assert.ok(job.changes[2].at < start.advice[0].expiresAt);
  assert.deepEqual(job.advice, []);
  assert.deepEqual(job.reviews, []);
  assert.deepEqual(f.view, f.original);
  assert.equal(f.wire.calls.length, 32);
  for (let i = 0; i < f.wire.calls.length; i++)
    assert.equal(f.wire.calls[i].model, models[i % 2]);
});

test("No model departure or no model withdrawal: never manufacture the event from a deadline", async (t) => {
  const f = await setup(t);
  await f.due();
  assert.equal((await f.step(vacant, "wait", 20000)).advice.length, 0);
  const card = await f.step(vacant, "departure");
  assert.equal(card.advice.length, 1);
  for (let i = 0; i < 3; i++) await f.step(seat, "monitor");
  assert.equal(f.inspect().advice.length, 1);
  f.advance(15000);
  f.service.timer();
  const result = f.inspect();
  assert.deepEqual(
    result.changes.map((c) => c.op),
    ["schedule", "publish", "expire"],
  );
  assert.equal(result.review.state, "expired");
  assert.equal(result.reviews[0].reviewId, card.advice[0].reviewId);
});

test("No preceding seat, wrong chair, occlusion, passing and missing samples break continuity", async (t) => {
  const f = await setup(t);
  for (let i = 0; i < 3; i++) await f.step(vacant, "away");
  assert.equal(f.inspect().reviews.length, 0);
  await f.away();
  const pass = {
    ...seat,
    occupied: null,
    posture: "standing",
    relation: "uncertain",
  };
  const obscured = { ...pass, posture: "unknown", clear: false };
  for (const facts of [pass, obscured]) {
    const res = await f.step(facts, "withdraw");
    assert.equal(res.result.final.action, "manual");
    assert.equal(res.review.state, "away");
  }
  await f.step(seat, "withdraw", 10000, "T02");
  for (let i = 0; i < 4; ++i) await f.step(vacant, "departure", 30000);
  assert.equal(f.inspect().advice.length, 0);
  assert.equal(f.inspect().result.input.history.emptySeconds, 90);
  await f.step(vacant, "departure", 45000);
  assert.equal(f.inspect().advice.length, 0);
  assert.equal(f.inspect().result.input.history.previouslySeated, false);
});

test("A different visit or withdrawn grant cannot carry forward a review", async (t) => {
  const f = await setup(t);
  await f.publish();
  f.view.tables[0].arrived++;
  f.service.timer();
  assert.equal(f.inspect(), null);
  const next = await f.step(seat, "withdraw");
  assert.deepEqual(next.changes, []);
  await f.service.calibrate({ type: "revoke" });
  assert.equal(f.inspect(), null);
});
for (const [field, patch] of Object.entries({
  id: { id: "T02" },
  device: { device: "other" },
  source: { source: "store-layout-v1" },
  missingSource: { source: undefined },
  scope: { purpose: "both" },
  digest: { digest: "wrong" },
  crop: { crop: regions.T02 },
  revision: { revision: "gone" },
  timestamp: { at: 0 },
}))
  test("Rejected before transmission: " + field, async (t) => {
    const f = await setup(t, { alter: () => patch });
    assert.equal((await f.service.refresh("T01", "v")).status, "offline");
    assert.equal(f.wire.calls.length, 0);
  });

for (const [name, bad] of Object.entries({
  mismatch: () => reply("different", seat),
  relation: () => ({ ...seat, relation: "vacant" }),
  scope: () => tea,
  extra: () => ({ ...seat, tableKey: "T02" }),
  forged: () => ({ ...seat, stable: true }),
  missing: () => ({ ...seat, seatEvidence: null }),
  incomplete: () => reply(models[0], seat, "length"),
  malformed: () => new Response("bad"),
  budget: () => new Response(null, { status: 429 }),
  timeout: () => {
    throw new DOMException("test", "TimeoutError");
  },
}))
  test(
    "Vision " + name + ": no decision request or inferred action",
    async (t) => {
      const f = await setup(t, { vision: bad });
      assert.equal((await f.service.refresh("T01", "v")).status, "offline");
      assert.equal(f.inspect().stage, "视觉");
      assert.equal(f.wire.calls.length, 1);
      assert.equal(f.inspect().result, undefined);
      f.advance(1000);
      f.service.timer();
      assert.equal(f.wire.calls.length, 1);
    },
  );
for (const [name, bad] of Object.entries({
  mismatch: () => reply("different", action("monitor")),
  array: () => action(["away"]),
  invalid: () => action("close"),
  extra: () => ({ ...action("wait"), order: "private" }),
  timeout: () => {
    throw new DOMException("test", "TimeoutError");
  },
  incomplete: () => reply(models[1], action("monitor"), "length"),
  server: () => new Response(null, { status: 500 }),
}))
  test("Decision " + name + ": no substitute or implicit replay", async (t) => {
    const f = await setup(t, { decision: bad });
    assert.equal((await f.service.refresh("T01", "v")).status, "offline");
    assert.equal(f.wire.calls.length, 2);
    assert.equal(f.inspect().stage, "决策");
    assert.equal(f.inspect().result, undefined);
    assert.deepEqual(f.inspect().changes, []);
  });

test("The same anchor cannot authorize a blank window or a new overlay", async (t) => {
  const wire = protocol();
  t.mock.method(globalThis, "fetch", wire.intercept);
  for (const altered of [{ blank: true }, { overlay: true }, { left: 145 }]) {
    let count = 0;
    const live = createLiveService({
      host: "fixture",
      key: credential,
      readCamera: async () => shot(chart(count >= 2 ? altered : {}), ++count),
    });
    const s = live.connect(() => ({
      tables: [{ id: "T01", rect: [], revision: 0, log: [], items: [] }],
    }));
    const start = await s.calibrate({
      type: "baseline",
      scope,
      localOnly: true,
    });
    const second = await s.calibrate({
      type: "review",
      scope,
      token: start.token,
      regions,
      anchor,
      purposes,
    });
    await assert.rejects(
      s.calibrate({
        type: "approve",
        scope,
        token: second.token,
        authorize: true,
      }),
      /明确授权/,
    );
    const grant = await s.calibrate({
      type: "approve",
      ...consent,
      token: second.token,
    });
    assert.equal((await s.refresh("T01", grant.revision)).status, "stale");
    assert.equal(s.state([]).calibration.revision, undefined);
    assert.equal(wire.calls.length, 0);
    await s.close();
  }
});

test("Retired local-seat config terminates before opening the database or listener", () => {
  const child = spawnSync(process.execPath, ["server.mjs"], {
    encoding: "utf8",
    timeout: 3000,
    env: {
      PATH: process.env.PATH,
      SHIFT_MODE: "live",
      SHIFT_VISION: "local-seat",
      PORT: "0",
      STORE_DB: ":memory:",
    },
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /local-seat 已停用.*重新标定/);
  assert.equal(child.stdout, "");
});

test("A withdrawal arriving at expiry only expires the card and cannot cancel its review", async (t) => {
  const delay = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const f = await setup(t, {
    decision({ facts, history, review }) {
      if (!history.stable) return action("wait");
      if (facts.seated && review) {
        delay.resolve();
        return resume.promise;
      }
      if (facts.seated) return action("monitor");
      return action(!review ? "away" : review.due ? "departure" : "wait");
    },
  });
  const card = await f.publish();
  await f.step(seat);
  await f.step(seat);
  f.advance(10000);
  const pending = f.service.refresh("T01", "v");
  await delay.promise;
  f.advance(card.advice[0].expiresAt - f.clock());
  resume.resolve(action("withdraw"));
  assert.equal((await pending).status, "offline");
  assert.deepEqual(
    f.inspect().changes.map((e) => e.op),
    ["schedule", "publish", "expire"],
  );
  assert.equal(f.inspect().reviews.length, 1);
  const last = f.service.state([]).recent.at(-1);
  assert.equal(last.failure, "已过期");
  assert.equal(last.stage, "决策");
  assert.equal(last.completedAt, card.advice[0].expiresAt);
});

test("A table-only grant cannot claim seat facts or publish departure", async (t) => {
  let n = 0,
    now = 1800000000000;
  const view = initial(false, now);
  view.tables[0].rect = [];
  update(view, { type: "arrive", id: "T01" }, now);
  update(view, { type: "order", items: sample, id: "T01" }, now);
  const facts = {
    ...tea,
    posture: "unknown",
    relation: null,
    occupied: null,
    seatEvidence: null,
  };
  let response = facts;
  const wire = protocol({
    vision: () => response,
    decision: () => action("departure"),
  });
  t.mock.method(globalThis, "fetch", wire.intercept);
  const jpeg = chart({ purpose: "table" });
  const app = createLiveService({
    host: "fixture",
    key: credential,
    clock: () => now,
    readCamera: async () =>
      shot(n >= 3 ? chart({ purpose: "table", variation: 2 }) : jpeg, ++n),
  }).connect(() => view);
  t.after(() => app.close());
  const draft = await app.calibrate({
    type: "baseline",
    scope,
    localOnly: true,
  });
  const check = await app.calibrate({
    type: "review",
    scope,
    token: draft.token,
    anchor,
    regions: { T01: regions.T01 },
    purposes: { T01: "table" },
  });
  const grant = await app.calibrate({
    type: "approve",
    token: check.token,
    ...consent,
  });
  assert.equal((await app.refresh("T01", grant.revision)).status, "ready");
  assert.equal(app.inspect("T01").result.input.facts.seated, null);
  assert.equal(app.inspect("T01").result.final.action, "manual");
  assert.deepEqual(app.inspect("T01").changes, []);
  response = tea;
  now += 6000;
  assert.equal((await app.refresh("T01", grant.revision)).status, "offline");
  assert.deepEqual(
    wire.calls.map((c) => c.model),
    [...models, models[0]],
  );
  assert.deepEqual(wire.errors, []);
});

test("Cancelling foreground observation aborts vision and blocks the decision", async (t) => {
  const called = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const f = await setup(t, {
    vision: (_, options) => {
      called.resolve(options.signal);
      return resume.promise;
    },
  });
  const { ticket } = await f.service.refresh("T01", "v", { action: "start" });
  const pending = f.service.refresh("T01", "v", { action: "next", ticket });
  const signal = await called.promise;
  await f.service.refresh("T01", "v", { action: "stop", ticket });
  assert.equal(signal.aborted, true);
  resume.resolve(seat);
  assert.equal((await pending).status, "stale");
  assert.equal(f.wire.calls.length, 1);
  assert.equal(f.inspect().status, "offline");
  assert.equal(f.service.state([]).watching, undefined);
});
