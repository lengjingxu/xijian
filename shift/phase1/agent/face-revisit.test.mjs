import test from "node:test";
import assert from "node:assert/strict";
import {
  createFaceLibrary,
  cosineSimilarity,
  normalizeEmbedding,
  FACE_LIBRARY_DEFAULTS,
} from "./face-revisit.mjs";

test("embedding 归一化与余弦相似度", () => {
  const first = normalizeEmbedding([3, 4]);
  const second = normalizeEmbedding([6, 8]);
  assert.ok(Math.abs(cosineSimilarity(first, second) - 1) < 1e-9);
  assert.ok(Math.abs(cosineSimilarity(first, normalizeEmbedding([-4, 3]))) < 1e-9);
  assert.throws(() => normalizeEmbedding([0, 0]), /invalid_embedding/);
  assert.throws(() => cosineSimilarity([1], [1, 2]), /invalid_embedding/);
});

test("本地人脸库：首次到访建档、二次到访复用访客号、同 visit 不重复计数", () => {
  let now = 0;
  const faces = createFaceLibrary({ clock: () => now, threshold: 0.9 });
  const first = faces.observe([1, 0, 0], { at: 0, tableKey: "T01", visitId: "v1" });
  assert.equal(first.isNew, true);
  assert.equal(first.returning, false);
  assert.equal(first.visits, 1);
  const sameVisit = faces.observe([0.99, 0.1, 0], { at: 1_000, tableKey: "T01", visitId: "v1" });
  assert.equal(sameVisit.visitorId, first.visitorId);
  assert.equal(sameVisit.returning, false);
  assert.equal(sameVisit.visits, 1);
  now = 86_400_000;
  const revisit = faces.observe([0.98, 0.15, 0], { at: now, tableKey: "T02", visitId: "v2" });
  assert.equal(revisit.visitorId, first.visitorId);
  assert.equal(revisit.returning, true);
  assert.equal(revisit.visits, 2);
  assert.equal(faces.inspect()[0].lastTableKey, "T02");
});

test("阈值以下新建访客，旧访客保留；checkpoint 往返恢复", () => {
  let now = 0;
  const faces = createFaceLibrary({ clock: () => now, threshold: 0.99 });
  const a = faces.observe([1, 0], { at: 0, visitId: "v1" });
  const b = faces.observe([0, 1], { at: 1_000, visitId: "v1" });
  assert.notEqual(a.visitorId, b.visitorId);
  const restored = createFaceLibrary({ clock: () => now, checkpoint: faces.snapshot() });
  const again = restored.observe([1, 0], { at: 2_000, visitId: "v2" });
  assert.equal(again.visitorId, a.visitorId);
  assert.equal(again.returning, true);
  assert.ok(Object.isFrozen(FACE_LIBRARY_DEFAULTS));
  assert.throws(() => createFaceLibrary({ threshold: 2 }), /invalid_face_config/);
});
