import { test } from "node:test";
import assert from "node:assert/strict";
import {
  neutralAt,
  measureScreenResponse,
  bindScreenResponse,
  diagnoseNeutralBoards,
} from "../device/screen-response.mjs";
import { inspectNeutralStructure } from "./neutral-structure.mjs";

const w = 154,
  h = 268,
  device = "a".repeat(64);
const flat = (t) => 50 + 0.68 * t;
const pixel = (x, y, c) => 3 * (y * w + x) + c;
const cell = (i, held) => neutralAt(i % 7, Math.floor(i / 7), held);

function raster(held, transfer) {
  const rgb = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i =
        7 * Math.floor(((y + 0.5) * 12) / h) + Math.floor(((x + 0.5) * 7) / w);
      const t = cell(i, held);
      for (let c = 0; c < 3; c++) {
        rgb[pixel(x, y, c)] = Math.max(
          0,
          Math.min(255, Math.round(transfer(t, c, x, y, held, i) + 1e-9)),
        );
      }
    }
  return rgb;
}
function pair(transfer = flat) {
  return {
    source: "controlled-v2",
    table: "T01",
    purpose: "seat",
    region: [0, 0, w, h],
    first: {
      kind: "neutral-fit",
      device,
      at: 1000,
      rgb: raster(false, transfer),
    },
    second: {
      kind: "neutral-held",
      device,
      at: 5000,
      rgb: raster(true, transfer),
    },
  };
}
const clean = pair();
function copy() {
  return {
    ...clean,
    first: { ...clean.first, rgb: Buffer.from(clean.first.rgb) },
    second: { ...clean.second, rgb: Buffer.from(clean.second.rgb) },
  };
}
function patch(frame, x, y, size, delta) {
  for (let j = y; j < y + size; j++)
    for (let i = x; i < x + size; i++)
      for (let c = 0; c < 3; c++) frame.rgb[pixel(i, j, c)] += delta;
}
// Count pairs in a shadow comparison only. No profile leaves this fixture.
function compare(input) {
  const { structure } = inspectNeutralStructure(input);
  let baseline = true;
  try {
    measureScreenResponse(input);
  } catch (error) {
    assert.match(error.message, /独立灰阶或机位不可信/);
    baseline = false;
  }
  return { baseline, flagged: structure.stepChannels > 0, structure };
}
function tally(cases) {
  let total = 0,
    original = 0,
    flagged = 0,
    remaining = 0;
  for (const input of cases) {
    const r = compare(input);
    total++;
    original += Number(r.baseline);
    flagged += Number(r.flagged);
    remaining += Number(r.baseline && !r.flagged);
  }
  return { total, original, flagged, remaining };
}

function slope(ax, ay, bend) {
  return (t, c, x, y) =>
    flat(t) +
    ((ax * (x + 0.5 - 77)) / 66 + (ay * (y + 0.5 - 134)) / ((h * 11) / 24)) *
      [0.8, 0.9, 1][c] -
    bend *
      [0.6, 0.8, 1][c] *
      Math.max(0, 1 - Math.abs(t - 192) / (t < 192 ? 22 : 21));
}
function* smooth() {
  for (const ax of [-10, -8, 0, 8, 10])
    for (const ay of [-10, -8, 0, 8, 10])
      for (const bend of [0, 7, 14]) yield pair(slope(ax, ay, bend));
}
test("平滑渐变和响应弯曲的 75 个对照保留全部原拒绝", () => {
  assert.deepEqual(tally(smooth()), {
    total: 75,
    original: 70,
    flagged: 0,
    remaining: 70,
  });
});

function* patches(size, strength, phase, edge) {
  for (let i = 0; i < 84; i++) {
    const input = copy();
    const x = 11 + (i % 7) * 22 - (edge ? 10 : 4),
      y = Math.floor(((Math.floor(i / 7) + 0.5) * h) / 12) - (edge ? 10 : 4);
    for (const key of ["first", "second"]) {
      if (key !== phase && phase !== "both") continue;
      const sign = flat(cell(i, key === "second")) > 128 ? -1 : 1;
      patch(input[key], x, y, size, sign * strength);
    }
    yield input;
  }
}
for (const [name, size, delta, phase, edge, original] of [
  ["首板中心", 8, 48, "first", false, 0],
  ["留出中心", 8, 48, "second", false, 0],
  ["持续中心", 8, 48, "both", false, 0],
  ["部分中心", 4, 48, "second", false, 0],
  ["采样间隙", 4, 48, "second", true, 84],
  ["弱间隙", 4, 8, "second", true, 84],
  ["弱中心", 8, 8, "second", false, 84],
]) {
  test("固定反例 · " + name + "覆盖 84 格", () => {
    assert.deepEqual(tally(patches(size, delta, phase, edge)), {
      total: 84,
      original,
      flagged: 84,
      remaining: 0,
    });
  });
}

test("四角四边与两板同向、反向、瞬时变化分开计数", () => {
  for (const [x, y] of [
    [0, 0],
    [w - 4, 0],
    [0, h - 4],
    [w - 4, h - 4],
    [0, 55],
    [w - 4, 55],
    [50, 0],
    [50, h - 4],
  ]) {
    const s = copy();
    patch(s.first, x, y, 4, 8);
    const r = compare(s);
    assert(r.baseline && r.flagged);
    assert.equal(r.structure.sameDirection, 0);
    patch(s.second, x, y, 4, 8);
    assert.equal(compare(s).structure.sameDirection, 3);
    patch(s.second, x, y, 4, -16);
    const v = compare(s).structure;
    assert.equal(v.oppositeDirection, 3);
    assert.equal(v.sameDirection, 0);
    assert.equal(v.maxStepChange, 16);
  }
});

test("相同观测可由平滑场或另一响应加 20% 遮挡生成，不能解禁", () => {
  const lit = slope(10, 10, 14),
    base = slope(0, 0, 14);
  const mix = (t, c, x, y) => {
    const bare = (base(t, c, x, y) - 25.5) / 0.8;
    const veil = 127.5 + 5 * (lit(t, c, x, y) - base(t, c, x, y));
    assert(bare >= 0 && bare <= 255 && veil >= 0 && veil <= 255);
    return 0.8 * bare + 0.2 * veil;
  };
  const a = pair(lit),
    b = pair(mix);
  assert(a.first.rgb.equals(b.first.rgb) && a.second.rgb.equals(b.second.rgb));
  assert.deepEqual(inspectNeutralStructure(a), inspectNeutralStructure(b));
  const result = compare(b);
  assert(!result.baseline && !result.flagged);
  // Even a new challenge within the same optical path can stay identical.
  for (let t = 0; t < 256; t++)
    for (const x of [0, w - 1])
      for (const y of [0, h - 1])
        for (let c = 0; c < 3; c++)
          assert(Math.abs(lit(t, c, x, y) - mix(t, c, x, y)) < 1e-9);
});

test("局部蓝绿暗区、整格和细小贴片的可观测边界", () => {
  const sharp = pair(
    (t, c, x, y) => flat(t) - (x < 12 && y < 12 ? [0, 15, 24][c] : 0),
  );
  const m = inspectNeutralStructure(sharp).structure;
  assert.deepEqual(m.strongest, {
    row: 1,
    column: 1,
    channel: "B",
    axis: "x",
    fitStep: 24,
    heldStep: 24,
  });
  assert.equal(m.sameDirection, 2);
  const whole = pair(
    (t, c, x, y, held, i) => flat(t) - (i === 0 ? [0, 8, 12][c] : 0),
  );
  const tiny = copy();
  patch(tiny.second, 0, 0, 1, 8);
  for (const blind of [whole, tiny]) {
    const r = compare(blind);
    assert(r.baseline && !r.flagged);
  }
});

test("错板不能靠结构诊断通过，错位和轻微模糊也会触发告警", () => {
  const wrong = copy();
  wrong.second.rgb.set(wrong.first.rgb);
  const r = compare(wrong);
  assert(!r.baseline && !r.flagged);
  for (const amount of [1, 0.25]) {
    const s = copy();
    for (const k of ["first", "second"]) {
      const src = clean[k].rgb;
      for (let i = 3; i < src.length; i++)
        if (i % (3 * w) >= 3)
          s[k].rgb[i] = Math.round((1 - amount) * src[i] + amount * src[i - 3]);
    }
    const v = compare(s);
    assert(v.baseline && v.flagged);
    assert.equal(v.structure.borderOnly, v.structure.stepChannels);
  }
});

test("独立诊断仅返回摘要，不读取错误用途、改写样本或生成可授权响应", () => {
  const input = copy(),
    r = inspectNeutralStructure(input);
  assert.deepEqual(r.center, diagnoseNeutralBoards(input));
  assert.deepEqual(input, clean);
  assert(r.diagnosticOnly);
  assert.equal(r.structure.strongest, null);
  assert.equal(JSON.stringify(r).includes(device), false);
  assert.throws(() =>
    bindScreenResponse(r, {
      device,
      source: input.source,
      at: 6000,
      regions: { T01: input.region },
      purposes: { T01: "seat" },
    }),
  );
  for (const malformed of [
    { table: "T02" },
    { purpose: "table" },
    { source: "store" },
    { region: [0, 0, 155, h] },
    { second: { ...input.second, device: "b".repeat(64) } },
    { second: { ...input.second, at: 32000 } },
    { first: input.second },
  ]) {
    assert.throws(
      () => inspectNeutralStructure({ ...input, ...malformed }),
      /独立灰阶或机位不可信/,
    );
  }
});

test("带限噪声、临界对比度与跨格弱贴片", () => {
  const noisy = pair(
    (t, c, x, y, held) =>
      flat(t) + ((x * 17 + y * 7 + c * 11 + Number(held)) % 5) - 2,
  );
  const r = compare(noisy);
  assert(r.baseline && !r.flagged);
  for (const delta of [5, 6]) {
    const input = copy();
    patch(input.second, 10, 10, 4, delta);
    const m = inspectNeutralStructure(input).structure;
    assert.equal(m.maxStep, delta);
    assert.equal(m.stepChannels, delta === 6 ? 3 : 0);
    assert.equal(m.borderOnly, 0);
  }
  // A patch straddling a four-cell junction only covers 2x2 in each cell.
  const junction = copy();
  patch(junction.second, 20, 20, 4, 8);
  const m = compare(junction);
  assert(m.baseline && !m.flagged);
  assert.equal(m.structure.maxStep, 2);
});
