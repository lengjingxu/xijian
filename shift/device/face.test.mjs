import test from "node:test";
import assert from "node:assert/strict";
import { parseFaceOutput, validateFaceResult, FaceBusyError, facesToLibrary } from "./maixcam2-face.mjs";
import { faceOverlayFilter } from "./face-overlay.mjs";
import { createFaceLibrary } from "../phase1/agent/face-library.mjs";

test("板端人脸 JSON 解析、busy 拒绝与相机/标记释放校验", () => {
  const ok = {
    ok: true,
    source: "camera",
    width: 640,
    height: 480,
    camera_closed: true,
    busy_acquired: true,
    busy_released: true,
    busy_exists_after: false,
    faces: [{ x: 1, y: 2, w: 3, h: 4, score: 0.9, class_id: 0, label: "unknown", embedding: [1, 0] }],
  };
  const parsed = parseFaceOutput(
    "-- 启动日志\nXIJIAN_FACE_JSON " + JSON.stringify(ok) + "\n",
  );
  assert.equal(validateFaceResult(parsed).faces.length, 1);
  assert.throws(() => parseFaceOutput("no marker"), /无输出/);

  const busy = { ok: false, error: "busy", detail: "existing marker", busy_exists_after: true };
  assert.throws(() => validateFaceResult(busy), (error) => error instanceof FaceBusyError && /busy/.test(error.message));
  assert.throws(() => validateFaceResult({ ...ok, camera_closed: false }), /相机/);
  assert.throws(() => validateFaceResult({ ...ok, busy_released: false }), /忙碌/);
  assert.throws(() => validateFaceResult({ ...ok, busy_exists_after: true }), /忙碌/);
});

test("人脸叠加框只使用 drawbox，兼容精简 FFmpeg", () => {
  const filter = faceOverlayFilter({
    faces: [
      { x: 10, y: 20, w: 80, h: 120, known: false },
      { x: 200, y: 50, w: 60, h: 70, known: true, label: "p-1" },
    ],
    face: { personId: "p-1", score: 0.92, isReturning: true, visitCount: 2 },
    width: 320,
    height: 224,
  });
  assert.ok(filter.includes("drawbox"));
  assert.ok(!filter.includes("drawtext"));
  assert.equal(faceOverlayFilter({ faces: [], width: 320, height: 224 }), "null");
});

test("板端人脸 embedding 直接进入本地人脸库并识别回头客", () => {
  const library = createFaceLibrary({ threshold: 0.8 });
  const faces = [{ embedding: [1, 0, 0] }, { embedding: [0, 1, 0] }];
  const first = facesToLibrary(faces, library, { at: 0, tableKey: "T03" });
  assert.equal(first.length, 2);
  assert.equal(first[0].visitCount, 1);
  const second = facesToLibrary([{ embedding: [0.99, 0.05, 0] }], library, {
    at: 31 * 60 * 1000,
    tableKey: "T03",
  });
  assert.equal(second[0].personId, first[0].personId);
  assert.equal(second[0].visitCount, 2);
  assert.equal(second[0].isReturning, true);
});
