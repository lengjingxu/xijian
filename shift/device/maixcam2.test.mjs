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
