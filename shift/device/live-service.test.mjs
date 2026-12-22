import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { floor } from "../floor.mjs";
import { deviceRegions, createLiveService } from "./live-service.mjs";
import { createLiveFace } from "./live-face.mjs";
import { createFaceLibrary } from "../phase1/agent/face-library.mjs";
import { faceRevisitPlugin } from "../face-revisit.mjs";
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

test("实机取帧自动挂人脸：识别失败/无脸/超时都降级，不阻断取帧与 review", async () => {
  let now = Date.now();
  let mode = "ok";
  let calls = 0;
  const library = createFaceLibrary({ threshold: 0.8, clock: () => now });
  const live = createLiveService({
    host: "10.0.0.9",
    key: "",
    clock: () => now,
    adapterFactory: fakeAdapterFactory(),
    faceRun: async (context) => {
      calls++;
      if (mode === "throw") throw Error("busy: existing marker");
      if (mode === "empty") return { at: now, faces: [], summary: null };
      return {
        at: now,
        faces: [{ embedding: [1, 0, 0], x: 1, y: 2, w: 10, h: 10 }],
        summary: library.identify([1, 0, 0], { at: now, tableKey: context.id }),
      };
    },
    visionRun: async () => {
      throw Error("no key");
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(first.status, "offline");
    assert.equal(live.face("T03").status, "ok");
    assert.equal(live.state().tables.T03.face.summary.visitCount, 1);
    assert.equal(calls, 1);

    mode = "throw";
    now += 4000;
    const second = await app.refresh("T03");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(second.status, "offline");
    assert.equal(live.face("T03").status, "failed");
    assert.match(live.face("T03").error, /busy/);

    mode = "empty";
    now += 4000;
    const third = await app.refresh("T03");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(third.status, "offline");
    assert.equal(live.face("T03").status, "ok");
    assert.equal(live.face("T03").summary, null);
  } finally {
    await app.close();
  }
});

test("live 人脸识别按桌次/访问去重，回头客摘要投到 station result.face", async () => {
  let now = 100000;
  const library = createFaceLibrary({ threshold: 0.8, clock: () => now });
  const plugin = faceRevisitPlugin({ faces: library, clock: () => now });
  let faceCalls = 0;
  const live = createLiveService({
    host: "10.0.0.9",
    key: "test-key",
    clock: () => now,
    adapterFactory: fakeAdapterFactory(),
    visionRun: async () => ({
      responseModel: "test-vision",
      ms: 1,
      raw: JSON.stringify({ clear: true, occupied: true, dirty: false }),
      get facts() {
        return { clear: true, occupied: true, dirty: false };
      },
    }),
    faceRun: async (context) => {
      faceCalls++;
      const match = library.identify([1, 0, 0], {
        at: now,
        tableKey: context.id,
        visitId: context.visit,
      });
      return {
        at: now,
        faces: [{ embedding: [1, 0, 0] }],
        summary: { ...match, tableKey: context.id, visit: context.visit, at: now },
      };
    },
    store: () => app.station,
  });
  const app = floor(":memory:", "live", undefined, () => now, {
    capture: live.capture,
    authorize: live.authorize,
    vision: live.vision,
    regions: live.regions,
    live,
    key: "test-key",
    decide: async () => ({
      model: "test-decide",
      raw: JSON.stringify({ action: "monitor", reason: "正常", after: 30 }),
    }),
  });
  plugin.attachStation(app.station, { snapshot: () => app.view() });
  try {
    const first = await app.refresh("T03");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(first.status, "ready");
    assert.equal(faceCalls, 1);
    let row = app.view().tables.find((item) => item.id === "T03");
    assert.equal(row.station.result.face.visitCount, 1);
    assert.equal(row.station.result.face.label, "新客");

    now += 4000;
    const second = await app.refresh("T03");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(second.status, "ready");
    assert.equal(faceCalls, 2);
    row = app.view().tables.find((item) => item.id === "T03");
    assert.equal(row.station.result.face.visitCount, 1);
    assert.equal(row.station.result.face.visitIncremented, false);
  } finally {
    await app.close();
  }
});

test("createLiveFace 缺省降级：板端异常返回 degraded，不抛给取帧链路", async () => {
  const library = createFaceLibrary({ threshold: 0.8 });
  const runner = createLiveFace({
    faces: library,
    host: "10.0.0.9",
    faceRunner: async () => {
      throw Error("busy: existing marker");
    },
  });
  const result = await runner.run({ id: "T03", visit: "v1" });
  assert.equal(result.degraded, true);
  assert.equal(result.summary, null);
  assert.match(result.error, /busy/);
});
