import { test } from "node:test";
import assert from "node:assert/strict";
import { seatTracker } from "./seat-tracker.mjs";
import { seatStation } from "./local-seat.mjs";
import { hash } from "../phase1/agent/gate.mjs";

const pattern = Array.from({ length: 100 }, (_, i) => (i % 2 ? 50 : 160));
const opposite = pattern.map((n) => 210 - n);
let counter = 0;
const make = (occupied, extra = {}) => ({
  digest: hash(++counter),
  response: {
    people: occupied ? 0.85 : 0.1,
    full: occupied ? [[0.72, 0.44, 0.1, 0.9, 0.93]] : [],
    upper: [],
    mirrorFull: [],
    mirrorUpper: [],
    upright: false,
    joints: 0,
    ...extra,
  },
  features: {
    back: Array.from(
      { length: 280 },
      (_, i) => (occupied ? opposite : pattern)[i % 100],
    ),
    seat: Array.from(
      { length: 144 },
      (_, i) => (occupied ? opposite : pattern)[i % 100],
    ),
    edge: pattern,
    cells: Array.from({ length: 144 }, () => (occupied ? 50 : 100)),
    background: 50,
  },
});
test("空座恢复和回座都要求三帧八秒。单个人体框、未检出、路过与遮挡不足", () => {
  const t = seatTracker();
  let n = 0;
  const run = (v) => t(v, (n += 4100));
  for (let i = 0; i < 4; i++) assert.equal(run(make(false)).facts.seated, null);
  for (const extra of [
    { upright: true },
    { full: [[0.76, 0.36, 0, 0.6, 0.59]] },
    { full: [[0.8, 0, 0, 0.2, 0.99]] },
    {
      full: [
        [0.91, 0.45, 0.11, 0.9, 0.98],
        [0.8, 0.2, 0, 0.8, 0.9],
      ],
    },
    { people: 0.1 },
  ]) {
    for (let i = 0; i < 3; i++)
      assert.equal(run(make(true, extra)).facts.seated, null);
  }
  for (const k of ["back", "seat", "edge"]) {
    for (let i = 0; i < 3; i++) {
      const a = make(true);
      a.features[k] = k === "edge" ? opposite : make(false).features[k];
      assert.equal(run(a).facts.seated, null);
    }
  }
  const blocked = make(false);
  blocked.features.seat = Array(100).fill(30);
  assert.equal(run(blocked).detail.kind, "occluded");
  assert.throws(() => run(blocked), /复用/);
  assert.throws(() => run(make(true, { people: null })), /不完整/);
  for (const occupied of [true, false, true]) {
    for (let i = 0; i < 2; i++)
      assert.equal(run(make(occupied)).facts.seated, null);
    assert.deepEqual(run(make(occupied)).facts, {
      visible: true,
      seated: occupied,
      remains: null,
    });
  }
  const miss = make(false);
  miss.features.seat = make(true).features.seat;
  assert.equal(run(miss).facts.seated, null);
});
test("不足八秒或间隔过大不能建立空椅参照", () => {
  const track = seatTracker();
  for (const time of [0, 3000, 7900, 60000, 63000])
    assert(!track(make(false), time).detail.referenceReady);
});
function setup() {
  let at = 50000,
    seq = 0,
    value,
    rev = "r1",
    hook = () => {};
  const row = {
    id: "T01",
    arrived: 1000,
    greeted: 2000,
    revision: 1,
    items: [{ at: 5000 }],
    rect: [],
  };
  const snapshot = () => ({ tables: [row] });
  const grant = {
    revision: rev,
    device: "cam",
    regions: { T01: [44, 46, 222, 214] },
  };
  const camera = {
    status: () => ({ revision: rev }),
    requireRegion: (id, r) => {
      assert.equal(r, rev);
      return grant;
    },
    capture: async (id) => ({
      id,
      revision: rev,
      device: "cam",
      crop: grant.regions.T01,
      at,
      seq: ++seq,
      digest: value.digest,
      jpeg: Buffer.alloc(3),
    }),
    revoke: () => {
      rev = null;
    },
    calibrate: async () => {
      rev = null;
    },
  };
  const station = seatStation({
    camera,
    snapshot,
    clock: () => at,
    detect: async () => {
      hook();
      return value;
    },
  });
  const view = () => station.inspect(row.id, snapshot());
  async function step(occupied, extra = {}, ms = 6000) {
    value = make(occupied, extra);
    at += ms;
    await station.refresh("T01", "r1");
    return view();
  }
  async function batch(occupied, n, extra) {
    let v;
    for (let i = 0; i < n; i++) v = await step(occupied, extra);
    return v;
  }
  async function publish() {
    await batch(false, 3);
    assert((await batch(true, 5)).last.facts.seated);
    const away = await batch(false, 3);
    assert.equal(away.reviews[0].action, "away");
    for (let i = 0; i < 6; i++) await step(false, {}, 20000);
    const v = view();
    assert.equal(v.advice[0].action, "departure");
    return v;
  }
  return {
    station,
    view,
    row,
    batch,
    step,
    publish,
    tick: (ms) => {
      at += ms;
    },
    setHook: (f) => {
      hook = f;
    },
  };
}
test("初判未知后复查新帧，回座在有效期内主动撤卡并取消同一复查", async () => {
  const { publish, step, view } = setup();
  const before = await publish();
  await step(true, { upright: true });
  await step(true);
  const uncertain = await step(true);
  assert(uncertain.last.read && uncertain.last.facts.seated === null);
  assert.equal(uncertain.advice.length, 1);
  const after = await step(true);
  assert(after.last.read && after.last.facts.seated);
  assert.equal(after.last.facts.remains, null);
  assert.equal(after.advice.length + after.reviews.length, 0);
  assert.deepEqual(
    view()
      .changes.slice(-2)
      .map((e) => [e.op, e.reviewId, e.reason]),
    ["withdraw", "cancel"].map((op) => [
      op,
      before.advice[0].reviewId,
      "resolved",
    ]),
  );
});
test("同一轮最多额外三次，持续不确定不撤销，过期单记", async () => {
  const { publish, step, view } = setup();
  await publish();
  const reads = [];
  for (let i = 0; i < 8; i++)
    reads.push((await step(true, { upright: true })).last.read);
  assert.deepEqual(reads, [
    false,
    false,
    true,
    true,
    true,
    false,
    false,
    false,
  ]);
  assert.equal(view().advice.length, 0);
  assert.equal(view().changes.at(-1).op, "expire");
  assert.equal(view().reviews.length, 1);
});
test("桌次、撤权、过期及迟到模型结果不能沿用授权证据", async () => {
  for (const reason of ["revoked", "expired", "replaced", "late"]) {
    const { station, row, view, step, setHook, tick } = setup();
    await assert.rejects(
      station.calibrate({ type: "approve", authorize: true }),
      /本地座位/,
    );
    await step(false);
    assert(view());
    assert.equal(station.frame(), null);
    if (reason === "expired") tick(45000);
    if (reason === "revoked") await station.calibrate({ type: "revoke" });
    if (reason === "replaced") row.arrived++;
    if (reason === "late") {
      setHook(() => station.invalidate(row.id));
      await assert.rejects(step(false), /观察中断/);
    }
    station.timer();
    assert.equal(view(), null);
    await station.close();
  }
});

test("补查保留给同一轮的新稳定帧，左右两种检测也只计一帧", async () => {
  const { step, batch, publish } = setup();
  await publish();
  await batch(true, 3, { full: [] });
  const first = await step(true, {
    full: [],
    mirrorFull: [[0.72, 0.44, 0.1, 0.9, 0.93]],
  });
  assert.equal(first.last.detail.count, 1);
  await step(true);
  const final = await step(true);
  assert(final.last.read && final.last.facts.seated);
  assert.deepEqual(
    final.changes.slice(-2).map((c) => c.op),
    ["withdraw", "cancel"],
  );
});
test("全身与上身框以同一椅面覆盖位置核对，镜像不得重复计帧", () => {
  const t = seatTracker();
  let at = 1000;
  const run = (v) => t(v, (at += 5000));
  for (let i = 0; i < 3; i++) run(make(false));
  const a = make(true, { full: [[0.74, 0.08, 0.01, 0.9, 0.96]] });
  const b = make(true, { full: [], upper: [[0.84, 0.51, 0.03, 0.94, 0.82]] });
  assert.equal(run(a).facts.seated, null);
  assert.equal(run(b).facts.seated, null);
  assert.equal(run(make(true)).facts.seated, true);
});
