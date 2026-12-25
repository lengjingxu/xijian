import { test } from "node:test";
import assert from "node:assert/strict";
import { hash } from "../../edge-runtime/device.mjs";
import { createStoreSurvey, storeSource, startServer } from "../server.mjs";
import { calibratedCamera } from "./live-calibration.mjs";
import { contains, corners } from "./table-contours.mjs";

const anchors = [
  [70, 60, 106, 96],
  [510, 60, 546, 96],
  [70, 360, 106, 396],
  [510, 360, 546, 396],
];
const region = [0.03, 0.03, 0.97, 0.97];
// Assign the left table the larger ID, unrelated to scan order.
const bindings = [
  { id: "T08", seed: [0.28, 0.47], purpose: "table", region },
  { id: "T03", seed: [0.7, 0.47], purpose: "table", region },
];
const layout = { confirmed: true, anchors, bindings };
const device = "fixture",
  version = "r1",
  source = storeSource;
function draw({
  move = 0,
  peer = true,
  same = false,
  cover = false,
  damaged = false,
  light = 0,
  dx = 0,
} = {}) {
  const rgb = Buffer.alloc(640 * 480 * 3, 116 + light);
  function rect(l, t, w, h, c) {
    for (let y = t; y < t + h; y++)
      for (let x = l + dx; x < l + dx + w; x++)
        for (let k = 0; k < 3; k++) rgb[3 * (y * 640 + x) + k] = c[k] + light;
  }
  let n = 607;
  for (const [l, t] of anchors)
    for (let j = 0; j < 9; j++)
      for (let i = 0; i < 9; i++) {
        n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
        rect(
          l + i * 4,
          t + j * 4,
          4,
          4,
          Array(3).fill(n >= 2 ** 31 ? 214 : 36),
        );
      }
  if (damaged) rect(70, 60, 36, 36, [50, 50, 50]);
  function table(x, sp) {
    rect(x, 170, 130, 110, [210, 165, 121]);
    rect(x + (sp ? 12 : 76), 193, 40, 41, [40, 40, 40]);
  }
  table(115 + move, true);
  if (peer) table(385, same);
  if (cover) rect(146 + move, 166, 72, 116, [30, 31, 32]);
  return rgb;
}
function fixture() {
  let now = 100000,
    opts = {},
    overrides = {},
    onRead = () => {};
  const survey = createStoreSurvey({
    device,
    version,
    source,
    clock: () => now,
    read: async () => {
      onRead();
      const rgb = draw(opts);
      return {
        device,
        version,
        source,
        width: 640,
        height: 480,
        at: ++now,
        digest: hash(rgb),
        rgb,
        ...overrides,
      };
    },
  });
  const choose = (o, extra = {}) => {
    opts = o;
    overrides = extra;
  };
  async function grant(settings = layout) {
    const a = await survey.start(settings);
    choose({ light: 1 });
    const b = await survey.review(a.token);
    const auth = {
      confirmed: true,
      token: b.token,
      baseline: a.baseline,
      review: b.digest,
    };
    assert.throws(() => survey.approve({ ...auth, baseline: "wrong" }));
    assert.throws(() => survey.approve({ ...auth, confirmed: false }));
    const g = survey.approve(auth);
    assert.equal(g.canUpload, false);
    return g.revision;
  }
  return {
    grant,
    choose,
    survey,
    advance: (ms) => (now += ms),
    during: (fn) => (onRead = fn),
  };
}
const cx = ([l, , r]) => (l + r) / 2;
test("同背景只动一桌，当前像素重算轮廓，裁区同时内接本帧及原授权，邻桌不漂移", async () => {
  const { grant, survey, choose } = fixture(),
    rev = await grant();
  const step = async (o) => {
    choose(o);
    return survey.sample(rev);
  };
  const a = await step({}),
    b = await step({ move: 12 }),
    c = await step({ move: 12, dx: 9 });
  assert.throws(() => survey.resolve(rev, b.digest, "T08", "table"));
  assert.throws(() => survey.resolve(rev, c.digest, "T08", "seat"));
  assert.deepEqual(survey.resolve(rev, c.digest, "T08", "table"), c.tables.T08);
  assert.equal(b.detected, 2);
  assert.equal(b.canUpload, false);
  assert.equal(b.tables.T08.contour[0][0] - a.tables.T08.contour[0][0], 12);
  assert.ok(Math.abs(cx(b.tables.T08.crop) - cx(a.tables.T08.crop) - 12) <= 1);
  assert.ok(Math.abs(cx(c.tables.T08.crop) - cx(a.tables.T08.crop) - 21) <= 1);
  assert.deepEqual(a.tables.T03.crop, b.tables.T03.crop);
  for (const r of [a, b, c])
    for (const table of Object.values(r.tables))
      for (const p of corners(table.crop)) {
        assert.ok(
          contains(table.physical, p, 5) && contains(table.local, p, 5),
        );
      }
  assert.equal((await step({ peer: false })).tables.T03, undefined);
});
test("遮挡只暂停本桌，重放不算恢复，至少两张不同的可信画面才恢复", async () => {
  const { grant, survey, choose } = fixture(),
    rev = await grant();
  for (const [opts, ok] of [
    [{ cover: true }, false],
    [{}, false],
    [{}, false],
    [{ light: 2 }, true],
  ]) {
    choose(opts);
    const x = await survey.sample(rev);
    assert.equal(!!x.tables.T08, ok);
    assert.ok(x.tables.T03);
  }
  choose({ same: true });
  const x = await survey.sample(rev);
  assert.deepEqual(x.tables, {});
  choose({ damaged: true });
  await assert.rejects(survey.sample(rev), /参照/);
  choose({});
  await assert.rejects(survey.sample(rev), /授权失效/);
});
test("人工确认点和底图必须独立，桌面座位各自限制，不能使用旧框或未确认布局", async () => {
  const { survey, grant, choose } = fixture();
  const a = await survey.start(layout);
  await assert.rejects(survey.review(a.token), /独立/);
  for (const cfg of [
    { confirmed: false },
    { anchors: anchors.slice(0, 2) },
    { bindings: [bindings[0], bindings[0]] },
    { bindings: [{ ...bindings[0], purpose: "seat" }] },
    { bindings: [{ ...bindings[1], purpose: "both" }] },
  ]) {
    await assert.rejects(survey.start({ ...layout, ...cfg }));
  }
  const rev = await grant({
    ...layout,
    bindings: [
      { ...bindings[0], purpose: "seat", region: [1.11, 0.12, 1.78, 0.88] },
      bindings[1],
    ],
  });
  choose({ move: 10 });
  const s = await survey.sample(rev);
  assert.equal(s.tables.T08.purpose, "seat");
  assert.ok(s.tables.T08.crop[0] > s.tables.T08.contour[1][0]);
  assert.equal(s.tables.T03.purpose, "table");
  assert.ok(!JSON.stringify(s).includes("rgb"));
});
test("版本、来源、摘要、时间及授权变化使待处理结果失效", async () => {
  for (const override of [
    { device: "other" },
    { version: "r2" },
    { source: "controlled-v2" },
    { digest: "forged" },
    { at: 1 },
  ]) {
    const { survey, grant, choose } = fixture(),
      r = await grant();
    choose({}, override);
    await assert.rejects(survey.sample(r));
    choose({});
    await assert.rejects(survey.sample(r));
  }
  const f = fixture(),
    rev = await f.grant();
  f.during(f.survey.revoke);
  await assert.rejects(f.survey.sample(rev));
  const g = fixture(),
    r = await g.grant();
  g.advance(600000);
  await assert.rejects(g.survey.sample(r));
});
test("门店校验不能进入受控实机通道，HTTP 标定来源和配置不能覆盖服务端策略", async (t) => {
  assert.throws(() =>
    createStoreSurvey({
      device,
      version,
      source: "controlled-v2",
      read: () => {},
    }),
  );
  let count = 0;
  const c = calibratedCamera({
    readCamera: () => {
      count++;
    },
  });
  for (const extra of [
    { scope: source },
    { source },
    { policy: "store" },
    { version },
    { anchors },
  ]) {
    await assert.rejects(
      c.calibrate({
        type: "baseline",
        scope: "controlled-v1",
        localOnly: true,
        ...extra,
      }),
      /模拟/,
    );
  }
  assert.equal(count, 0);
  const old = process.env.SHIFT_SCENE;
  t.after(() => {
    if (old === undefined) delete process.env.SHIFT_SCENE;
    else process.env.SHIFT_SCENE = old;
  });
  process.env.SHIFT_SCENE = source;
  assert.throws(() => startServer(), /机位来源/);
});

test("参照残差可能跨过平移上限时整机暂停，不能沿用前一帧", async () => {
  const p = fixture();
  const rev = await p.grant();
  p.choose({ dx: 15 });
  const edge = await p.survey.sample(rev);
  assert.equal(edge.registration.dx, 15);
  const rgb = draw({ dx: 15 });
  // One landmark drifts back by a pixel. The centre estimate remains
  // below 15 px but the uncertainty extends past the limit.
  const [l, t, r, b] = anchors[0];
  for (let j = t; j < b; j++) {
    const k = 3 * (640 * j + l + 15);
    rgb.copyWithin(k - 3, k, k + (r - l) * 3);
  }
  p.choose({}, { rgb, digest: hash(rgb) });
  await assert.rejects(p.survey.sample(rev), /参照偏差/);
  assert.throws(() => p.survey.resolve(rev, edge.digest, "T08", "table"));
});
