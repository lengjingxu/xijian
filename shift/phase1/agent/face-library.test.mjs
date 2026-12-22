import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFaceLibrary,
  normalizeEmbedding,
  cosineSimilarity,
  FACE_LIBRARY_DEFAULTS,
} from "./face-library.mjs";

test("embedding 归一化与余弦相似度", () => {
  const first = normalizeEmbedding([3, 4]);
  const second = normalizeEmbedding([6, 8]);
  assert.equal(first.length, 2);
  assert.ok(Math.abs(cosineSimilarity(first, second) - 1) < 1e-9);
  assert.ok(Math.abs(cosineSimilarity(first, normalizeEmbedding([-4, 3]))) < 1e-9);
  assert.throws(() => normalizeEmbedding([0, 0]), /invalid_embedding/);
  assert.throws(() => normalizeEmbedding([1, Number.NaN]), /invalid_embedding/);
  assert.throws(() => cosineSimilarity([1], [1, 2]), /invalid_embedding/);
});

test("同人多张样本合并，阈值以下不误认，top1/top2 间隔不足不判定", () => {
  const faces = createFaceLibrary({ threshold: 0.8, margin: 0.05 });
  const alice = faces.enroll([1, 0, 0], { at: 0, tableKey: "T01" });
  faces.enroll([0, 1, 0], { at: 1, tableKey: "T01" });
  assert.equal(faces.match([0, 1, 0]).personId !== alice.personId, true);
  assert.equal(faces.identify([0.98, 0.1, 0], { at: 100 }).personId, alice.personId);
  assert.equal(faces.identify([0, 0, 1], { at: 100, autoEnroll: false }).personId, null);

  const close = createFaceLibrary({ threshold: 0.5, margin: 0.2 });
  close.enroll([1, 0], { at: 0 });
  close.enroll([0.99, 0.14], { at: 0 });
  const ambiguous = close.identify([1, 0.01], { at: 10, autoEnroll: false });
  assert.equal(ambiguous.personId, null);
  assert.ok(ambiguous.margin < 0.2);
});

test("阈值边界：等于阈值命中，低于阈值新建访客", () => {
  const faces = createFaceLibrary({ threshold: 0.75, margin: 0 });
  const first = faces.identify([1, 0], { at: 0, tableKey: "T01" });
  const exact = faces.identify([0.75, Math.sqrt(1 - 0.75 ** 2)], { at: 1, autoEnroll: false });
  assert.equal(exact.personId, first.personId);
  assert.equal(exact.score.toFixed(6), (0.75).toFixed(6));
  const second = faces.identify([0, 1], { at: 2000, tableKey: "T01" });
  assert.notEqual(second.personId, first.personId);
  assert.equal(second.isNew, true);
});

test("新增访客计数、同一次到访去重与二次到访标记", () => {
  const faces = createFaceLibrary({ clock: () => 0, threshold: 0.85, visitWindowMs: 30 * 60 * 1000 });
  const first = faces.identify([1, 0, 0], { at: 0, tableKey: "T01" });
  assert.equal(first.visitCount, 1);
  assert.equal(first.isReturning, false);
  assert.equal(first.label, "新客");

  const sameVisit = faces.identify([0.99, 0.05, 0], { at: 30_000, tableKey: "T01" });
  assert.equal(sameVisit.personId, first.personId);
  assert.equal(sameVisit.visitIncremented, false);
  assert.equal(sameVisit.visitCount, 1);

  const nextVisit = faces.identify([0.97, 0.1, 0], { at: 31 * 60 * 1000, tableKey: "T02" });
  assert.equal(nextVisit.personId, first.personId);
  assert.equal(nextVisit.visitIncremented, true);
  assert.equal(nextVisit.visitCount, 2);
  assert.equal(nextVisit.isReturning, true);
  assert.equal(nextVisit.label, "回头客 第 2 次到访");

  const profile = faces.inspect(first.personId);
  assert.equal(profile.firstVisit, 0);
  assert.equal(profile.lastVisit, 31 * 60 * 1000);
  assert.equal(profile.visitCount, 2);
  assert.deepEqual(profile.tables, { T01: 1, T02: 1 });
  assert.equal(profile.history.length, 2);
  assert.ok(profile.samples.length >= 1);
});

test("同一时间窗跨桌仍按同一次到访去重，重置后新一次到访计数", () => {
  const faces = createFaceLibrary({ threshold: 0.9, visitWindowMs: 10_000 });
  const first = faces.identify([1, 0], { at: 1000, tableKey: "T01" });
  assert.equal(faces.identify([1, 0], { at: 5000, tableKey: "T01" }).visitCount, 1);
  faces.resetVisit(first.personId);
  assert.equal(faces.identify([1, 0], { at: 6000, tableKey: "T01" }).visitCount, 2);
  assert.equal(faces.identify([1, 0], { at: 17_000, tableKey: "T01" }).visitCount, 3);
});

test("本地 JSON 持久化后可重新加载并删除访客档案", () => {
  const dir = mkdtempSync(join(tmpdir(), "xj-face-"));
  try {
    const file = join(dir, "faces.json");
    const faces = createFaceLibrary({ persist: file, threshold: 0.8 });
    const first = faces.identify([1, 0, 0], { at: 0, tableKey: "T01" });
    faces.identify([0.99, 0.05, 0], { at: 31 * 60 * 1000, tableKey: "T01" });
    assert.equal(faces.inspect().length, 1);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.version, 1);
    assert.equal(saved.visitors[first.personId].visitCount, 2);

    const reloaded = createFaceLibrary({ persist: file, threshold: 0.8 });
    assert.equal(reloaded.match([1, 0, 0]).visitCount, 2);
    assert.equal(reloaded.remove(first.personId), true);
    assert.equal(reloaded.match([1, 0, 0]).personId, null);
    assert.equal(createFaceLibrary({ persist: file }).inspect().length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("快照导出导入与配置校验", () => {
  const faces = createFaceLibrary({ threshold: 0.8 });
  faces.identify([1, 0], { at: 0 });
  const copy = createFaceLibrary({ threshold: 0.8 });
  copy.importJSON(faces.exportJSON());
  assert.equal(copy.match([1, 0]).personId, faces.match([1, 0]).personId);
  assert.throws(() => createFaceLibrary({ threshold: 2 }), /invalid_face_config/);
  assert.throws(() => createFaceLibrary({ margin: -0.1 }), /invalid_face_config/);
  assert.throws(() => createFaceLibrary({ maxSamples: 0 }), /invalid_face_config/);
  assert.ok(Object.isFrozen(FACE_LIBRARY_DEFAULTS));
});
