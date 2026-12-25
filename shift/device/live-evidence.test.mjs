import test from "node:test";
import assert from "node:assert/strict";
import { hash } from "../../edge-runtime/device.mjs";
import { observation, protect } from "../agent.mjs";
import { initial, sample, update } from "../core.mjs";
import { floor } from "../floor.mjs";
import { advanceEvidence, liveFacts, validEvidence } from "./live-evidence.mjs";
import { protocol, credential, models } from "./fixtures/controlled.mjs";
import { liveStation } from "./live-service.mjs";
import { livePayload, recognizeLive } from "./live-vision.mjs";

const tea = {
  clear: true,
  occupied: true,
  dirty: false,
  posture: "seated",
  surface: "tea",
  setting: "tea",
  plated: false,
  seatEvidence: "有人坐在椅子上",
  surfaceEvidence: "茶杯和空碗",
  evidence: "坐在桌边、仅见茶具空碗",
};
const { setting, ...withoutTea } = tea;
const dish = {
  ...withoutTea,
  surface: "dishes",
  plated: true,
  surfaceEvidence: "盘中盛有炒蔬菜",
  evidence: "有人就座，盘中有炒蔬菜",
};
const empty = {
  ...tea,
  occupied: false,
  posture: "unseen",
  surface: "remnants",
  dirty: true,
  seatEvidence: "各座位可见，未见人",
  surfaceEvidence: "剩菜和用过的纸巾",
  evidence: "未见人，有剩菜",
};
const decision = (action) => ({ action, reason: "测试决策", after: 30 });
const order = {
  state: "ordered",
  served: 0,
  pending: 3,
  waiting: 1080,
  overdue: true,
  chased: false,
  paid: "unverified",
};
const seat = { state: "seated", greeted: true };

test("单帧适配器缺少实机视觉时离线，不能转交历史评测入口", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    throw Error("禁止外发");
  });
  const now = 1800000000000;
  const app = floor(":memory:", "replay", undefined, () => now, {
    key: "test-only",
    capture: async (meta) => ({
      ...meta,
      at: now,
      seq: 1,
      jpeg: Buffer.from("test"),
      digest: hash(Buffer.from("test")),
    }),
    authorize: async () => ({ allowed: true }),
  });
  t.after(() => app.close());
  const row = app.view().tables[2];
  app.act({
    type: "calibrate",
    id: row.id,
    revision: row.revision,
    rect: [0.1, 0.1, 0.2, 0.2],
  });
  const job = await app.station.camera(row.id);
  assert.equal(job.status, "offline");
  assert.equal(requests, 0);
});

test("餐盘计数的 food 含碎屑，不等于用过或已送达", () => {
  const a = { facts: { plates: 1, cups: 1, food: true } };
  const facts = observation({ facts: tea }, a, true);
  assert.equal(facts.conflict, false);
  assert.equal(facts.remains, false);
  assert.equal(facts.food, true);
  assert.equal(facts.surface, undefined);
  assert.equal(
    protect({ facts, order, seat }, decision("chase")).action,
    "manual",
  );
  for (const audit of [
    null,
    { error: "失败", ...a },
    { facts: { food: null } },
  ])
    assert.equal(observation({ facts: tea }, audit, true).conflict, true);
});

test("视觉事实分别取证。站立、遮挡、空盘、颜色和人数不能补齐缺项", () => {
  for (const f of [tea, dish, empty, { ...dish, dirty: true }])
    assert.ok(validEvidence(f));
  for (const f of [
    null,
    { ...tea, posture: "standing" },
    { ...tea, seatEvidence: " " },
    { ...tea, plated: true },
    { ...dish, plated: null, surfaceEvidence: "有红色" },
    { ...dish, plated: false, surfaceEvidence: "只见空盘" },
    { ...empty, dirty: false },
    { ...empty, posture: "unknown" },
    { ...tea, surfaceEvidence: "" },
    { occupied: true },
  ]) {
    assert.equal(validEvidence(f), false);
    assert.equal(
      protect({ seat, order, facts: liveFacts(f) }, decision("chase")).action,
      "manual",
    );
  }
  const raw = { ...dish, posture: "unknown", occupied: null, clear: null };
  assert.equal(liveFacts(raw).surface, "dishes");
  assert.equal(liveFacts(raw).seated, null);
  assert.equal(
    protect({ seat, order, facts: liveFacts(raw) }, decision("chase")).action,
    "manual",
  );
});

test("正式请求只包含原裁图与盲问，拒绝旧结构或截断答复", async (t) => {
  const jpeg = Buffer.from("offline-image");
  const [image, prompt] = livePayload(jpeg).messages[0].content;
  assert.equal(
    image.image_url.url,
    "data:image/jpeg;base64," + jpeg.toString("base64"),
  );
  assert.doesNotMatch(prompt.text, /T0[1-8]|18分钟|超时|POS/);
  let raw = dish,
    finish = "stop";
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      model: models[0],
      choices: [
        { finish_reason: finish, message: { content: JSON.stringify(raw) } },
      ],
    }),
  }));
  const request = () => recognizeLive(jpeg, "offline-contract-test");
  const response = await request();
  assert.deepEqual(response.facts, dish);
  assert.equal(response.sentSha, hash(jpeg));
  raw = { occupied: true, dirty: false, clear: true };
  assert.ok((await request()).error);
  raw = dish;
  finish = "length";
  assert.ok((await request()).error);
});

test("至少三帧且跨八秒，间断、帧重复、证据改变和未知不能凑数", () => {
  const step = (p, at, k, f = tea) =>
    advanceEvidence(p, { seq: at + 1, at, digest: k }, liveFacts(f));
  const one = step(null, 0, "a"),
    two = step(one, 4000, "b");
  assert.equal(step(one, 9000, "b").stable, false);
  assert.equal(step(two, 7999, "c").stable, false);
  assert.equal(step(two, 8000, "c").stable, true);
  assert.equal(step(two, 49001, "c").stable, false);
  assert.equal(step(two, 8000, "a").stable, false);
  assert.equal(step(two, 8000, "c", dish).stable, false);
  assert.equal(
    step(two, 8000, "c", { ...tea, setting: "unused" }).stable,
    false,
  );
  assert.equal(step(two, 8000, "c", { ...tea, clear: null }), null);
  assert.equal(
    step(two, 8000, "c", { ...tea, occupied: null, posture: "unknown" }),
    null,
  );
});

test("反复回答未见食物不构成等菜证据，不能触发跟进", () => {
  const facts = liveFacts({
    ...tea,
    setting: undefined,
    surfaceEvidence: "未见食物",
    evidence: "未见食物",
  });
  let previous = null;
  for (const at of [0, 5000, 10000]) {
    previous = advanceEvidence(
      previous,
      { at, seq: at + 1, digest: String(at) },
      facts,
    );
    assert.equal(previous, null);
    assert.equal(
      protect({ facts, order, seat }, decision("chase")).action,
      "manual",
    );
  }
});

test("同一授权与订单下，稳定桌面分流。桌位、撤权与业务版本隔离", async (t) => {
  let now = 1800000000000,
    seq = 0,
    revision = "one";
  const view = initial(false, now),
    regions = { T01: [0, 0, 80, 80], T02: [100, 0, 180, 80] };
  for (const id of Object.keys(regions)) {
    view.tables.find((row) => row.id === id).rect = regions[id];
    update(view, { type: "arrive", id }, now - 1200000);
    update(view, { type: "order", id, items: sample }, now - 1080000);
  }
  const status = () => ({
    source: "controlled-v2",
    device: "local",
    revision,
    regions,
    purposes: { T01: "both", T02: "both" },
    until: now + 600000,
  });
  const inputs = [];
  const wire = protocol({
    vision: (jpeg) => ({
      ...(jpeg.toString().startsWith("T01:") ? tea : dish),
      setting: jpeg.toString().startsWith("T01:") ? "tea" : null,
      relation: "supported",
    }),
    decision: (input) => {
      inputs.push(input);
      return decision("chase");
    },
  });
  t.mock.method(globalThis, "fetch", wire.intercept);
  t.after(() => assert.deepEqual(wire.errors, []));
  const live = liveStation({
    key: credential,
    clock: () => now,
    snapshot: () => view,
    camera: {
      status,
      requireRegion: status,
      revoke() {},
      calibrate() {
        revision = "two";
      },
      async capture(id) {
        const jpeg = Buffer.from(id + ":" + ++seq);
        return {
          id,
          at: now,
          seq,
          digest: hash(jpeg),
          source: "controlled-v2",
          device: "local",
          purpose: "both",
          revision,
          crop: regions[id],
          jpeg,
        };
      },
    },
  });
  await live.calibrate({ type: "approve" });
  revision = "one";
  t.after(() => live.close());
  async function read(id) {
    assert.equal((await live.refresh(id, revision)).status, "ready");
    const job = live.inspect(id);
    assert.ok(!("streak" in job));
    assert.equal(job.result.final.dispatch, false);
    now += 4000;
    return job.result.final;
  }
  for (let i = 0; i < 2; i++)
    for (const id of Object.keys(regions))
      assert.equal((await read(id)).action, "wait");
  assert.equal((await read("T01")).action, "chase");
  const verify = await read("T02");
  assert.equal(verify.action, "manual");
  assert.equal(verify.title, "核对送达");
  assert.deepEqual(
    inputs.map((i) => i.facts.stable),
    [false, false, false, false, true, true],
  );
  for (const i of inputs) {
    assert.equal(i.order.pending, 3);
    assert.equal(i.order.served, 0);
    assert.equal(i.order.chased, false);
  }
  update(view, { type: "serve", id: "T01", index: 0 }, now);
  assert.equal((await read("T01")).action, "wait");
  await live.calibrate({ type: "revoke" });
  await live.calibrate({ type: "approve" });
  assert.equal((await read("T01")).action, "wait");
  assert.equal((await read("T02")).action, "wait");
});

test("固定18分钟同单，已催、部分上菜、起身、未见人和残留分别保护", () => {
  const check = (raw, action, part = {}, state = seat) =>
    protect(
      {
        facts: { ...liveFacts(raw), stable: true },
        seat: state,
        order: { ...order, ...part },
      },
      decision(action),
    );
  assert.equal(check(tea, "chase").action, "chase");
  assert.equal(check(dish, "chase").title, "核对送达");
  assert.equal(check(dish, "monitor").title, "核对送达");
  assert.equal(check(tea, "chase", { chased: true }).action, "manual");
  assert.equal(
    check(dish, "chase", { served: 1, pending: 2 }).action,
    "manual",
  );
  assert.equal(check({ ...tea, surface: "clean" }, "chase").action, "manual");
  assert.equal(
    check({ ...tea, posture: "standing", occupied: null }, "payment").action,
    "manual",
  );
  const paid = { paid: "verified", pending: 0, served: 3, overdue: false };
  assert.equal(check(empty, "recheck", paid).action, "wait");
  const gone = { state: "departed" };
  assert.equal(check(empty, "recheck", paid, gone).action, "recheck");
  assert.equal(
    check({ ...empty, surface: "unknown" }, "recheck", paid, gone).action,
    "manual",
  );
  assert.equal(
    check({ ...empty, dirty: false, surface: "clean" }, "recheck", paid, gone)
      .action,
    "manual",
  );
  assert.equal(check(empty, "recheck", {}, gone).action, "manual");
});
