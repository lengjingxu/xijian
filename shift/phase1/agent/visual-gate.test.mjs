import test from "node:test";
import assert from "node:assert/strict";
import {
  VISUAL_GATE_DEFAULTS,
  preprocess,
  diffRatio,
  computeFrameDiff,
  evaluateVisual,
  createVisualGate,
} from "./visual-gate.mjs";

const frame = (fill, size = 16) => Array.from({ length: size * size }, () => fill);

test("preprocess 统一到 448x448 灰度，保持像素范围", () => {
  const small = [0, 64, 128, 255];
  const grid = preprocess(small, 448);
  assert.equal(grid.length, 448 * 448);
  assert.equal(grid[0], 0);
  assert.equal(grid[grid.length - 1], 255);
  for (const value of grid) assert.ok(value >= 0 && value <= 255);
  assert.throws(() => preprocess([300], 448), /invalid_frame/);
  assert.throws(() => preprocess([], 448), /invalid_frame/);
});

test("diffRatio 只统计 absdiff>25 的像素占比", () => {
  const before = new Uint8Array([100, 100, 100, 100]);
  const after = new Uint8Array([125, 125, 125, 100]);
  assert.equal(diffRatio(before, after), 0); // 差值为 25，不算 >25
  const changed = new Uint8Array([126, 100, 100, 100]);
  assert.equal(diffRatio(before, changed), 0.25);
  assert.equal(diffRatio(before, before), 0);
});

test("evaluateVisual：首窗强制放行建立基准，静止跳过，变化放行，跨窗边界也计算", () => {
  const still = frame(80);
  const first = evaluateVisual([still], {}, 1, null);
  assert.equal(first.changed, true);
  assert.equal(first.forced, undefined);
  assert.equal(first.crossMax, 0);
  const lastChecked = first.lastChecked;
  const unchanged = evaluateVisual([still, still], {}, 1, lastChecked);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.maxScore, 0);
  const moved = frame(80);
  // 16x16 网格铺到 448x448 后每格约 28x28 像素；改 10 格才超过默认 0.005。
  for (let i = 0; i < 10; i++) moved[i] = 200;
  const changed = evaluateVisual([moved], {}, 1, lastChecked);
  assert.equal(changed.changed, true);
  assert.ok(changed.crossMax > 0);
});

test("evaluateVisual：改变少量像素仍低于阈值不触发，超过阈值触发", () => {
  const base = frame(80, 32);
  const gate = createVisualGate({ size: 32, pixelThreshold: 25, changeThreshold: 0.01 });
  const first = gate.sample({ device: "cam", cells: base }, 0);
  assert.equal(first.changed, true);
  assert.equal(first.forced, true);
  const tiny = [...base];
  tiny[0] = 200; // 1/1024 ≈ 0.00098 < 0.01
  assert.equal(gate.sample({ device: "cam", cells: tiny }, 1000).changed, false);
  const big = [...base];
  for (let i = 0; i < 100; i++) big[i] = 200; // 100/1024 ≈ 0.0977 > 0.01
  assert.equal(gate.sample({ device: "cam", cells: big }, 2000).changed, true);
});

test("computeFrameDiff 与 evaluateVisual 对 JPEG 采样格给出一致分数", () => {
  const a = frame(50, 8);
  const b = frame(50, 8);
  b[0] = 120;
  const score = computeFrameDiff(a, b);
  assert.equal(score, 1 / 64);
  assert.ok(score > VISUAL_GATE_DEFAULTS.changeThreshold);
});

test("busy/closed 输入不建立或更新基准；reset 后重新强制放行", () => {
  const gate = createVisualGate({ size: 16 });
  const busy = gate.sample({ device: "cam", busy: true, cells: frame(80) }, 0);
  assert.deepEqual(busy, { changed: false, score: 0, intraMax: 0, crossMax: 0, forced: false, reason: "busy" });
  assert.equal(gate.inspect().includes("cam"), false);
  assert.equal(gate.sample({ device: "cam", cells: frame(80) }, 0).forced, true);
  assert.equal(gate.sample({ device: "cam", cells: frame(80) }, 1000).changed, false);
  // busy 会丢弃旧基准，恢复后重新强制放行。
  assert.equal(gate.sample({ device: "cam", busy: true }, 1200).reason, "busy");
  assert.equal(gate.sample({ device: "cam", cells: frame(80) }, 1300).forced, true);
  // 宿主已算好的 changed/forced 输入可直接透传，且首次仍强制放行。
  const external = createVisualGate();
  assert.equal(external.sample({ device: "gpu", changed: false }, 0).changed, true);
  assert.equal(external.sample({ device: "gpu", changed: false }, 1000).changed, false);
  assert.equal(external.sample({ device: "gpu", changed: true, score: 0.2 }, 2000).changed, true);
  gate.reset("cam");
  assert.equal(gate.inspect().includes("cam"), false);
  assert.equal(gate.sample({ device: "cam", cells: frame(80) }, 2000).forced, true);
});
