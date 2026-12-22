#!/usr/bin/env node
// 板端人脸实测：照片推理 / 空画面 / busy 拒绝 / 特征入库闭环。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { faceMaixcam2 } from "./maixcam2-face.mjs";
import { createFaceLibrary } from "../phase1/agent/face-library.mjs";
import { facesToLibrary } from "./maixcam2-face.mjs";

const host = process.env.SHIFT_CAMERA_HOST || "10.228.11.1";
const user = process.env.SHIFT_CAMERA_USER || "root";
const now = Date.now();
const out = process.env.SHIFT_FACE_E2E_OUT || join("data/face-e2e", String(now));
mkdirSync(out, { recursive: true, mode: 0o700 });
const report = { product: "xijian-face-e2e", version: 1, host, out, steps: {}, assertions: {} };
const assert = (name, ok, detail = "") => {
  report.assertions[name] = { ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 200) } : {}) };
};

function ssh(command) {
  return execFileSync(
    "ssh",
    ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", "-o", "LogLevel=ERROR", `${user}@${host}`, command],
    { encoding: "utf8", timeout: 20000 },
  );
}

const photo = "/maixapp/apps/face_emotion/assets/face_emotion_neutral.jpg";
const empty = "/maixapp/apps/face_recognizer/face.png";

try {
  const known = await faceMaixcam2({ host, user, image: photo, conf: 0.2, saveDir: out });
  report.steps.photo = {
    ok: known.faces.length > 0,
    count: known.faces.length,
    embeddingDims: known.faces.map((item) => item.embedding?.length || 0),
    width: known.width,
    height: known.height,
    telemetry: known.telemetry,
    saved: known.saved,
    overlay: known.overlay ? { bytes: known.overlay.bytes } : null,
  };
  assert("photo_has_faces", known.faces.length > 0, `${known.faces.length}`);
  assert("photo_embedding_512", known.faces.every((item) => item.embedding?.length === 512));
  assert("photo_camera_released", known.telemetry.busy_released && !known.telemetry.busy_exists_after);

  const blank = await faceMaixcam2({ host, user, image: empty, conf: 0.5, saveDir: out });
  report.steps.empty = {
    ok: blank.faces.length === 0,
    count: blank.faces.length,
    telemetry: blank.telemetry,
    saved: blank.saved,
  };
  assert("empty_image_zero_faces", blank.faces.length === 0, `${blank.faces.length}`);

  const camera = await faceMaixcam2({ host, user, conf: 0.5, saveDir: out });
  report.steps.camera = {
    ok: camera.telemetry.camera_closed === true,
    count: camera.faces.length,
    telemetry: camera.telemetry,
    saved: camera.saved,
  };
  assert("camera_closed", camera.telemetry.camera_closed === true);
  assert("camera_busy_released", camera.telemetry.busy_released && !camera.telemetry.busy_exists_after);

  try {
    ssh("mkdir -p /maixapp/modelbest/run && echo 999999 > /maixapp/modelbest/run/busy");
    let busyError = null;
    try {
      await faceMaixcam2({ host, user, image: photo, busyRetries: 0 });
    } catch (error) {
      busyError = error;
    }
    const after = ssh("cat /maixapp/modelbest/run/busy 2>/dev/null || echo missing").trim();
    ssh("rm -f /maixapp/modelbest/run/busy");
    report.steps.busy = { ok: !!busyError, error: busyError?.message || null, markerAfter: after };
    assert("busy_rejected", !!busyError && /busy/.test(busyError.message));
    assert("busy_marker_preserved", after === "999999");
  } finally {
    try {
      ssh("rm -f /maixapp/modelbest/run/busy");
    } catch {}
  }

  const library = createFaceLibrary({ threshold: 0.8 });
  if (known.faces.length > 1) {
    const mate = known.faces[1].embedding;
    const check = library.identify(mate, { at: 0, tableKey: "T03", visitId: "synthetic-visit-1" });
    const revisit = library.identify(mate, {
      at: 31 * 60 * 1000,
      tableKey: "T03",
      visitId: "synthetic-visit-2",
    });
    report.steps.mate = { ok: revisit.visitCount === 2, first: check.visitCount, second: revisit.visitCount };
    assert("mate_library_counts_revisit", check.visitCount === 1 && revisit.visitCount === 2);
  }
  const first = facesToLibrary(known.faces, library, { at: 0, tableKey: "T03" });
  const again = facesToLibrary(known.faces.slice(0, 1), library, { at: 31 * 60 * 1000, tableKey: "T03" });
  report.steps.library = {
    ok: first.length > 0,
    first: first.map((item) => ({ personId: item.personId, visitCount: item.visitCount })),
    revisit: again.map((item) => ({
      personId: item.personId,
      visitCount: item.visitCount,
      isReturning: item.isReturning,
      label: item.label,
    })),
  };
  assert("embedding_enters_library", first.length > 0 && first.every((item) => typeof item.personId === "string"));
  assert("library_counts_revisit", again[0]?.personId === first[0]?.personId && again[0]?.visitCount === 2);

  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  report.error = error.message;
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
  console.error(JSON.stringify(report, null, 2));
  process.exitCode = 2;
}
