import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { calibratedCamera } from "./live-calibration.mjs";
import { tablePair } from "./controlled-scene.mjs";
import { shot, scope, anchor, consent } from "./fixtures/controlled.mjs";
const regions = { T01: [190, 116, 466, 272] },
  purposes = { T01: "table" };
const base = { type: "baseline", scope, localOnly: true };
function frame(name, patch = "") {
  return execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    "frames/T01-" + name + ".jpg",
    "-vf",
    "crop=276:156:456:218,pad=640:480:190:116" +
      patch +
      ",drawbox=x=16:y=16:w=40:h=80:t=fill:c=white",
    "-frames:v",
    "1",
    "-q:v",
    "2",
    "-f",
    "mjpeg",
    "pipe:1",
  ]);
}
const a = frame("clean"),
  b = frame("left");
function camera(sequence, opt = { tableScene: tablePair }) {
  let n = 0;
  const cam = calibratedCamera({
    ...opt,
    readCamera: async () => shot(sequence[n++], n),
  });
  return {
    cam,
    review: async (extra = {}) => {
      const first = await cam.calibrate(base);
      return cam.calibrate({
        type: "review",
        scope,
        anchor,
        regions,
        purposes,
        token: first.token,
        ...extra,
      });
    },
  };
}
test("only the isolated table pair admits the two distinct centers, never sends on review", async () => {
  const { cam, review } = camera([
    a,
    b,
    b,
    frame("clean", ",drawbox=x=190:y=116:w=6:h=6:c=white:t=fill"),
  ]);
  const pair = await review();
  assert.deepEqual(cam.status().regions, {});
  await assert.rejects(
    cam.calibrate({
      type: "approve",
      token: pair.token,
      scope,
      authorize: true,
    }),
    /明确授权/,
  );
  const s = await cam.calibrate({
    type: "approve",
    token: pair.token,
    ...consent,
  });
  assert.equal(s.tableScene, tablePair);
  assert.equal((await cam.capture("T01", s.revision)).purpose, "table");
  await assert.rejects(cam.capture("T02", s.revision), /未标定/);
  await assert.rejects(cam.capture("T01", s.revision), /校验未通过/);
  assert.deepEqual(cam.status().regions, {});
});
test("no camera policy from HTTP, no reuse of default, seat or another table", async () => {
  assert.throws(() => camera([], { tableScene: "unknown" }), /不支持/);
  assert.throws(
    () => camera([], { tableScene: tablePair, screenProfile: {} }),
    /不支持/,
  );
  await assert.rejects(
    camera([]).cam.calibrate({ ...base, tableScene: tablePair }),
    /新版/,
  );
  await assert.rejects(camera([a, b], {}).review(), /不匹配/);
  for (const extra of [
    { purposes: { T01: "seat" } },
    { purposes: { T01: "both" } },
    { regions: { T02: regions.T01 }, purposes: { T02: "table" } },
    { regions: { T01: [190, 116, 468, 272] } },
  ]) {
    await assert.rejects(camera([a]).review(extra), /仅限 T01/);
  }
});
test("repeated, reversed and occluded tabletop references are rejected", async () => {
  for (const seq of [
    [a, a],
    [b, a],
    [a, frame("left", ",drawbox=x=340:y=158:w=66:h=68:t=fill:c=white")],
  ]) {
    await assert.rejects(camera(seq).review(), /内容或双帧/);
  }
});
