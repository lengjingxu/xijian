// Protocol fixtures. Never imported by the server, never reads a camera.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { hash } from "../../../edge-runtime/device.mjs";

export const regions = { T01: [32, 128, 160, 256], T02: [176, 128, 304, 256] };
export const anchor = [16, 16, 96, 96];
export const scope = "controlled-v1";
export const consent = {
  scope,
  authorize: true,
  sendCrops: true,
  controlled: true,
};
export const purposes = { T01: "both", T02: "both" };
export const credential = "intercept-only-never-send";
export const models = ["MiniCPM-V-4.7-35B-A3B", "MiniCPM5-15B-A2.5B"];
export const seat = {
  clear: true,
  occupied: true,
  posture: "seated",
  relation: "supported",
  dirty: null,
  surface: "unknown",
  plated: null,
  seatEvidence: "躯干落在本椅上",
  surfaceEvidence: null,
  evidence: "本椅在座",
};
export const vacant = {
  ...seat,
  occupied: false,
  posture: "unseen",
  relation: "vacant",
  seatEvidence: "椅背坐垫完整可见",
  evidence: "空椅可见",
};
export const tea = {
  ...seat,
  dirty: false,
  surface: "tea",
  setting: "unused",
  plated: false,
  surfaceEvidence: "未使用的空杯碗",
};
export const action = (action) => ({
  action,
  reason: "软件协议测试",
  after: 30,
});
const cache = new Map();
function fragment(n, purpose) {
  const crop = {
    seat: "266:462:784:188",
    table: "242:226:544:374",
    both: "548:516:516:158",
  }[purpose];
  const k = n + purpose;
  if (!cache.has(k))
    cache.set(
      k,
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-i",
        "review/media/v2-" + n + ".png",
        "-vf",
        "crop=" + crop + ",scale=128:128:flags=area",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "pipe:1",
      ]),
    );
  return cache.get(k);
}
export function chart({
  left = 0,
  right = 0,
  move = false,
  overlay = false,
  blank = false,
  variation = 0,
  purpose = "both",
} = {}) {
  const input = Buffer.alloc(640 * 480 * 3, 48);
  for (let y = 0; y < 112; y++)
    for (let x = 0; x < 126; x++) {
      const i = 3 * (y * 640 + x);
      input.fill(((x >> 4) + (y >> 4) + Number(move)) % 2 ? 20 : 240, i, i + 3);
    }
  for (const [x, n] of [
    [32, left],
    [176, right],
  ]) {
    if (blank && x === 32) continue;
    const b = fragment(n, purpose);
    for (let y = 0; y < 128; y++) {
      const i = ((y + 128) * 640 + x) * 3;
      b.copy(input, i, y * 384, (y + 1) * 384);
      for (let j = i; j < i + 384; j++)
        input[j] = Math.max(0, Math.min(input[j] + variation, 255));
      if (x === 32 && overlay && y >= 40 && y < 52)
        input.fill(255, i + 84, i + 138);
    }
  }
  return execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-s",
      "640x480",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-q:v",
      "2",
      "-f",
      "mjpeg",
      "pipe:1",
    ],
    { input },
  );
}
export function shot(jpeg, at) {
  return {
    jpeg,
    at,
    width: 640,
    height: 480,
    device: "test",
    bootId: hash("boot"),
    digest: hash(jpeg),
    telemetry: {
      camera_closed: true,
      busy_acquired: true,
      busy_released: true,
      busy_exists_after: false,
    },
  };
}
export function reply(model, value, finish_reason = "stop") {
  return Response.json({
    model,
    choices: [{ finish_reason, message: { content: JSON.stringify(value) } }],
  });
}
// No pass-through. Check the actual outbound bodies, not a duplicate builder.
export function protocol({
  vision = () => tea,
  decision = () => action("monitor"),
  key = credential,
} = {}) {
  const calls = [],
    errors = [];
  async function intercept(url, options) {
    try {
      assert.equal(url, "https://api.modelbest.cn/v1/chat/completions");
      assert.equal(options.method, "POST");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer " + key);
      assert.ok(!options.signal.aborted);
      const { model, messages } = JSON.parse(options.body);
      assert.equal(messages.length, 1);
      const content = messages[0].content;
      if (Array.isArray(content)) {
        assert.equal(model, models[0]);
        assert.deepEqual(
          content.map((x) => x.type),
          ["image_url", "text"],
        );
        assert.doesNotMatch(
          content[1].text,
          /T0[1-8]|POS|订单号|票据|18分钟|visit|cycle/,
        );
        const url = content[0].image_url.url;
        assert.match(url, /^data:image\/jpeg;base64,/);
        const bytes = Buffer.from(url.split(",")[1], "base64");
        calls.push({ model, digest: hash(bytes) });
        const answer = await vision(bytes, options);
        return answer instanceof Response ? answer : reply(model, answer);
      }
      assert.equal(model, models[1]);
      assert.equal(calls.at(-1)?.model, models[0]);
      assert.doesNotMatch(
        content,
        /data:image|base64|T0[1-8]|tableKey|billId|frameSeq|seatEvidence|surfaceEvidence|requestSha|api_key|intercept-only|digest|device|visit|餐位编号|私密字段/,
      );
      const data = JSON.parse(content.split("\n").at(-1));
      assert.deepEqual(Object.keys(data).sort(), [
        "facts",
        "history",
        "order",
        "review",
        "seat",
      ]);
      calls.push({ model, data });
      const answer = await decision(data, options);
      return answer instanceof Response ? answer : reply(model, answer);
    } catch (e) {
      if (e instanceof assert.AssertionError)
        errors.push(e.message.slice(0, 100));
      throw e;
    }
  }
  return { intercept, calls, errors };
}
