import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { floor } from "../floor.mjs";
import { deviceRegions, createLiveService } from "./live-service.mjs";
import { hash } from "../../edge-runtime/device.mjs";

const jpeg = readFileSync(new URL("../frames/T03-left.jpg", import.meta.url));
const digest = hash(jpeg);

function fakeAdapterFactory() {
  let seq = 0;
  return ({ vision, clock = Date.now }) => {
    let lastAt = 0;
    let lastDigest = null;
    const adapter = {
      async capture(request) {
        seq++;
        lastAt = Math.max(lastAt + 1, clock() - 1);
        lastDigest = hash(jpeg) + String(seq);
        return {
          id: request.id,
          visit: request.visit,
          regionVersion: request.regionVersion,
          rect: request.rect,
          at: lastAt,
          seq,
          digest: lastDigest,
          jpeg,
          source: "maixcam2",
          meta: {
            device: "maixcam2@10.0.0.9#test",
            width: 640,
            height: 480,
            crop: [42, 245, 237, 398],
            telemetry: {
              firmware: "test-firmware",
              camera_closed: true,
              busy_acquired: true,
              busy_released: true,
              busy_exists_after: false,
              temp_mc_after: 39000,
            },
          },
        };
      },
      async authorize(frame) {
        return {
          allowed: true,
          source: "maixcam2",
          sample: { id: "maixcam2-" + "T03", sha: frame.digest, rect: [0.1, 0.5, 0.3, 0.3] },
        };
      },
      async vision(sample, key) {
        return vision(sample, key);
      },
    };
    return adapter;
  };
}

test("实机模式：无密钥时不发图，station 落 offline，重试退避不崩", async () => {
  let now = Date.now() - 10000;
  let visionCalls = 0;
  const live = createLiveService({
    host: "10.0.0.9",
    key: "",
    clock: () => now,
    adapterFactory: fakeAdapterFactory(),
    visionRun: async () => {
      visionCalls++;
      throw Error("不应被调用");
    },
  });
  const app = floor(":memory:", "live", undefined, () => now, {
    capture: live.capture,
    authorize: live.authorize,
    vision: live.vision,
    regions: live.regions,
    live,
    key: "",
    decide: async () => ({ raw: null, model: null }),
  });
  try {
    const first = await app.refresh("T03");
    assert.equal(visionCalls, 0);
    assert.equal(first.status, "offline");
    const row = app.view().tables.find((item) => item.id === "T03");
    assert.equal(row.station.status, "offline");
    assert.equal(app.live.state().hasKey, false);
    assert.equal(app.live.frame("T03").digest, first.digest);
    now += 1000;
    assert.equal((await app.refresh("T03")).status, "limited");
  } finally {
    await app.close();
  }
});

test("实机模式：有密钥时取帧→实时视觉→真实决策→station ready，并支持手动立即取帧", async () => {
  let now = Date.now();
  const live = createLiveService({
    host: "10.0.0.9",
    key: "test-key",
    adapterFactory: fakeAdapterFactory(),
    visionRun: async () => ({
      responseModel: "MiniCPM-V-4.7-35B-A3B",
      ms: 812,
      raw: JSON.stringify({ clear: true, occupied: true, dirty: false }),
      get facts() {
        return { clear: true, occupied: true, dirty: false };
      },
    }),
  });
  const decideInputs = [];
  const app = floor(":memory:", "live", undefined, () => now, {
    capture: live.capture,
    authorize: live.authorize,
    vision: live.vision,
    regions: live.regions,
    live,
    key: "test-key",
    decide: async (input) => {
      decideInputs.push(input);
      return {
        model: "MiniCPM5-15B-A2.5B",
        raw: JSON.stringify({ action: "monitor", reason: "画面正常", after: 30 }),
      };
    },
  });
  try {
    const ok = await app.refresh("T03");
    assert.equal(ok.status, "ready");
    assert.equal(decideInputs.length, 1);
    assert.equal(decideInputs[0].facts.seated, true);
    const row = app.view().tables.find((item) => item.id === "T03");
    assert.equal(row.station.status, "ready");
    assert.equal(row.station.result.final.dispatch, false);
    assert.equal(app.live.state().tables.T03.vision.model, "MiniCPM-V-4.7-35B-A3B");
    assert.equal(app.live.frame("T03").crop.length, 4);
  } finally {
    await app.close();
  }
});

test("实机模式默认不覆盖已有桌面选区，未授权桌号被拒绝", () => {
  const regions = deviceRegions(["T03"]);
  assert.equal(regions.T03.length, 4);
  assert.ok(regions.T03.every((value) => value >= 0 && value <= 1));
  const live = createLiveService({
    host: "10.0.0.9",
    key: "",
    tables: ["T03"],
    adapterFactory: fakeAdapterFactory(),
  });
  assert.rejects(() => live.capture({ id: "T01", visit: "empty:", regionVersion: "x" }), /桌号未授权/);
});

test("实机模式：检测与视觉门证据进入 state 和 station facts，失败时 fail-open 不破坏取帧", async () => {
  let now = Date.now();
  const detectCalls = [];
  const live = createLiveService({
    host: "10.0.0.9",
    key: "test-key",
    clock: () => now,
    adapterFactory: fakeAdapterFactory(),
    detectRun: async (options) => {
      detectCalls.push(options);
      return {
        detector: "yolo11n",
        detectMs: 8.4,
        at: now,
        objects: [{ label: "person", score: 0.78 }],
        telemetry: { camera_closed: true, busy_released: true, busy_exists_after: false },
      };
    },
    decodeRun: async () => new Array(448 * 448).fill(128),
    visionRun: async () => ({
      responseModel: "MiniCPM-V-4.7-35B-A3B",
      ms: 400,
      raw: JSON.stringify({ clear: true, occupied: true, dirty: false }),
      get facts() {
        return { clear: true, occupied: true, dirty: false };
      },
    }),
  });
  const inputs = [];
  const app = floor(":memory:", "live", undefined, () => now, {
    capture: live.capture,
    authorize: live.authorize,
    vision: live.vision,
    regions: live.regions,
    live,
    key: "test-key",
    decide: async (input) => {
      inputs.push(input);
      return {
        model: "MiniCPM5-15B-A2.5B",
        raw: JSON.stringify({ action: "monitor", reason: "画面正常", after: 30 }),
      };
    },
  });
  try {
    const saved = await app.refresh("T03");
    assert.equal(saved.status, "ready");
    assert.equal(detectCalls.length, 1);
    assert.equal(detectCalls[0].roi.length, 4);
    const rowState = app.live.state().tables.T03;
    assert.equal(rowState.detect.person, true);
    assert.equal(rowState.detect.tableware, false);
    assert.equal(rowState.detect.cameraClosed, true);
    assert.equal(rowState.gate.changed, true);
    assert.equal(rowState.gate.forced, true);
    assert.equal(inputs[0].facts.yolo.person, true);
    assert.equal(inputs[0].facts.yolo.detectMs, 8.4);
    assert.equal(inputs[0].facts.gate.forced, true);
    assert.equal(saved.result.final.dispatch, false);
  } finally {
    await app.close();
  }

  const failing = createLiveService({
    host: "10.0.0.9",
    key: "test-key",
    clock: () => now,
    adapterFactory: fakeAdapterFactory(),
    detectRun: async () => {
      throw Error("busy: 设备忙");
    },
    decodeRun: async () => {
      throw Error("解码帧失败");
    },
    visionRun: async () => ({
      responseModel: "MiniCPM-V-4.7-35B-A3B",
      ms: 300,
      raw: JSON.stringify({ clear: true, occupied: true, dirty: false }),
      get facts() {
        return { clear: true, occupied: true, dirty: false };
      },
    }),
  });
  const app2 = floor(":memory:", "live", undefined, () => now, {
    capture: failing.capture,
    authorize: failing.authorize,
    vision: failing.vision,
    regions: failing.regions,
    live: failing,
    key: "test-key",
    decide: async () => ({
      model: "MiniCPM5-15B-A2.5B",
      raw: JSON.stringify({ action: "monitor", reason: "画面正常", after: 30 }),
    }),
  });
  try {
    const saved = await app2.refresh("T03");
    assert.equal(saved.status, "ready");
    const rowState = app2.live.state().tables.T03;
    assert.equal(rowState.detect.ran, false);
    assert.match(rowState.detect.error, /busy/);
    assert.match(rowState.gate.error, /解码/);
  } finally {
    await app2.close();
  }
});
