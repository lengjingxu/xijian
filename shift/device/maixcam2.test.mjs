import test from "node:test";
import assert from "node:assert/strict";
import { hash } from "../../edge-runtime/device.mjs";
import { parseCapture, rectToPixels } from "./maixcam2.mjs";
import { livePayload, liveObservation } from "./live-vision.mjs";

test("实机采集协议：头尾标记、base64 帧与哈希白名单可校验", () => {
  const jpeg = Buffer.from("\xff\xd8fake-jpeg\xff\xd9", "latin1");
  const header = {
    ok: true,
    sha256: hash(jpeg),
    camera_closed: true,
    busy_acquired: true,
    busy_released: true,
    busy_exists_after: false,
  };
  const stdout =
    "-- boot log\nXIJIAN_CAPTURE_BEGIN " +
    JSON.stringify(header) +
    "\n" +
    jpeg.toString("base64") +
    "\nXIJIAN_CAPTURE_END\n";
  const parsed = parseCapture(stdout);
  assert.equal(parsed.header.sha256, hash(parsed.jpeg));
  assert.deepEqual(parsed.jpeg, jpeg);
  assert.throws(() => parseCapture("no marker"), /未返回/);
});

test("busy 冲突返回 JSON 拒绝，不删除已有标记", () => {
  const stdout =
    "-- boot\nXIJIAN_CAPTURE_JSON " +
    JSON.stringify({
      ok: false,
      error: "busy",
      detail: "existing marker",
      busy_exists_after: true,
    }) +
    "\n";
  const parsed = parseCapture(stdout);
  assert.equal(parsed.header.ok, false);
  assert.equal(parsed.header.error, "busy");
  assert.equal(parsed.header.busy_exists_after, true);
  assert.equal(parsed.jpeg, null);
});

test("归一化选区换算到 640×480 帧并拒绝越界", () => {
  assert.deepEqual(rectToPixels([0.15, 0.14, 0.7, 0.8], 640, 480), [96, 67, 544, 451]);
  assert.deepEqual(
    rectToPixels([175 / 2688, 783 / 1536, 820 / 2688, 492 / 1536], 640, 480),
    [42, 245, 237, 398],
  );
  assert.throws(() => rectToPixels([0.5, 0.5, 0.6, 0.6], 640, 480), /越界/);
  assert.throws(() => rectToPixels([0, 0, 0, 1], 640, 480), /选区/);
});

test("实时视觉：请求图 SHA 与裁剪图一致，解析三值事实", () => {
  const jpeg = Buffer.from("\xff\xd8live\xff\xd9", "latin1");
  const body = livePayload(jpeg);
  const sent = Buffer.from(
    body.messages[0].content[0].image_url.url.split(",")[1],
    "base64",
  );
  assert.equal(hash(sent), hash(jpeg));
  assert.equal(body.temperature, 0);
  assert.ok(body.messages[0].content[1].text.includes("occupied"));
  assert.deepEqual(
    liveObservation({
      facts: { clear: true, occupied: false, dirty: true },
    }),
    { visible: true, seated: false, remains: true, conflict: false },
  );
  assert.equal(liveObservation({ error: "HTTP 401" }), null);
});

test("板端检测协议：BEGIN/END 帧、哈希与 busy 状态可校验，并归一化检测框", async () => {
  const { parseDetect, normalizeDetections } = await import("./maixcam2_detect.mjs");
  const jpeg = Buffer.from("\xff\xd8detect-jpeg\xff\xd9", "latin1");
  const header = {
    ok: true,
    sha256: hash(jpeg),
    hostname: "maixcam2-test",
    firmware: "test-fw",
    captured_at_ms: 1700000000000,
    width: 640,
    height: 480,
    detector: "yolo11n",
    conf_th: 0.18,
    iou_th: 0.45,
    detect_ms: 12.5,
    camera_closed: true,
    busy_acquired: true,
    busy_released: true,
    busy_exists_after: false,
    objects: [
      { label: "person", class_id: 0, score: 0.83, x: 100, y: 80, w: 120, h: 200, roi: true },
      { label: "bench", class_id: 13, score: 0.3, x: 10, y: 10, w: 90, h: 60 },
    ],
  };
  const stdout = `-- log\nXIJIAN_DETECT_BEGIN ${JSON.stringify(header)}\n${jpeg.toString("base64")}\n\nXIJIAN_DETECT_END\n`;
  const parsed = parseDetect(stdout);
  assert.equal(hash(parsed.jpeg), parsed.header.sha256);
  assert.equal(parsed.header.detector, "yolo11n");
  assert.deepEqual(parsed.jpeg, jpeg);
  assert.equal(parseDetect(`XIJIAN_DETECT_JSON ${JSON.stringify({ ok: true })}\n`).jpeg, null);
  assert.throws(() => parseDetect("nothing"), /未返回/);

  const objects = normalizeDetections(parsed.header.objects, {
    width: 640,
    height: 480,
    roi: [50, 50, 300, 400],
  });
  assert.equal(objects.length, 2);
  assert.deepEqual(objects.map((item) => item.label), ["person", "bench"]);
  assert.equal(objects[0].localRoi, true);
  assert.equal(objects[1].localRoi, false);
  assert.equal(objects[0].score, 0.83);
  assert.deepEqual(
    normalizeDetections(
      [
        { label: "x", class_id: 1, score: 0.9, x: 0, y: 0, w: 0, h: 10 },
        { label: "", score: 0.9, x: 0, y: 0, w: 10, h: 10 },
        { label: "y", score: 2, x: -5, y: 0, w: 700, h: 10 },
      ],
      { width: 640, height: 480 },
    ).map((item) => [item.label, item.score, item.x, item.w]),
    [["y", 1, 0, 640]],
  );
});

test("live-vision：检测汇总与证据挂载，无人无餐具时仍可判定，不把 bottle 当餐具", async () => {
  const { summarizeDetections, attachEvidence } = await import("./live-vision.mjs");
  const empty = summarizeDetections([], { detector: "yolo11n" });
  assert.equal(empty.ran, true);
  assert.equal(empty.person, false);
  assert.equal(empty.tableware, false);
  const none = summarizeDetections(null);
  assert.equal(none.ran, false);
  const bottle = summarizeDetections([{ label: "bottle", score: 0.4 }], { detector: "yolo11n" });
  assert.equal(bottle.tableware, false);
  const both = summarizeDetections(
    [
      { label: "person", score: 0.8 },
      { label: "bowl", score: 0.55 },
      { label: "cup", score: 0.2 },
    ],
    { detector: "yolo11n", detectMs: 9.5 },
  );
  assert.equal(both.person, true);
  assert.equal(both.tableware, true);
  assert.equal(both.tablewareCount, 2);
  assert.deepEqual(both.labels.sort(), ["bowl", "cup", "person"]);
  assert.equal(both.maxScore, 0.8);
  assert.equal(both.detectMs, 9.5);

  const facts = { visible: true, seated: true, remains: false, conflict: false };
  assert.deepEqual(attachEvidence(facts, {}), facts);
  assert.notEqual(attachEvidence(facts, {}), facts);
  const withEvidence = attachEvidence(facts, { yolo: both, gate: { changed: false, score: 0.001 } });
  assert.equal(withEvidence.yolo.person, true);
  assert.equal(withEvidence.gate.changed, false);
  assert.equal(withEvidence.visible, true);
});
