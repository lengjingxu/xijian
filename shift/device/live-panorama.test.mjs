// Entirely offline. The two model contracts are checked on captured requests.
import test from "node:test";
import assert from "node:assert/strict";
import { hash } from "../../edge-runtime/device.mjs";
import { decisionInput, protect, consult } from "../agent.mjs";
import { panoramaCamera, openPanorama } from "./live-panorama.mjs";
import { createLiveService } from "./live-service.mjs";
import { panoramaFacts, recognizeLive } from "./live-vision.mjs";
import { liveFacts, validEvidence } from "./live-evidence.mjs";
import {
  shot,
  chart,
  credential,
  models,
  reply,
} from "./fixtures/controlled.mjs";

const device = "maixcam2@fixture#board";
const sourceHash =
  "292f37e9e0b8e425fc652dcecfd95d69c73b340fb39770a6961600bca3b56eb1";
const sample = {
  clear: true,
  seat: "vacant",
  surface: "used",
  seatEvidence: "椅背椅面完整可见",
  surfaceEvidence: "用过的杯盘及纸巾",
  evidence: "空椅，桌上有使用痕迹",
};
const inputFor = (surface, seat = "seated") => {
  const raw = panoramaFacts({ ...sample, surface, seat });
  assert.ok(validEvidence(raw, "both"));
  return {
    facts: {
      ...liveFacts(raw, "both"),
      panorama: true,
      plated: raw.plated,
      stable: surface !== "unknown",
    },
    seat: { state: "seated" },
    order: {
      state: "ordered",
      served: 0,
      pending: 3,
      overdue: false,
      chased: false,
      paid: "unverified",
    },
    history: {
      stable: true,
      frames: 3,
      spanSeconds: 12,
      previouslySeated: false,
      emptySeconds: seat === "vacant" ? 12 : 0,
    },
    review: null,
  };
};
function fixture() {
  let n = 0;
  const state = { safe: true, drift: 0, saved: [] };
  const options = {
    scene: "four",
    device,
    controlled: true,
    sendPanorama: true,
    guard: () => state.safe,
    register: () =>
      Array.from({ length: 4 }, () => ({ x: state.drift, y: 0, score: 0.96 })),
    read: async () => {
      const jpeg = chart({ variation: ++n * 9 }),
        at = Date.now(),
        frame = shot(jpeg, at);
      frame.device = device;
      frame.telemetry.hostname = "board";
      state.buffer = jpeg;
      return { frame, at, sourceHash };
    },
    save: async (jpeg, m) => state.saved.push([hash(jpeg), m.id]),
  };
  return { state, options };
}
test("panorama is separate from preview, ordinary crops and HTTP approval", async () => {
  const { state, options } = fixture();
  for (const p of [
    { controlled: false },
    { sendPanorama: false },
    { scene: "office" },
    { guard: null },
  ])
    assert.throws(() => panoramaCamera({ ...options, ...p }));
  for (const p of [
    { host: "other" },
    { key: "" },
    { readCamera: () => {} },
    { tableScene: {} },
  ])
    assert.throws(() =>
      createLiveService({
        key: credential,
        host: "fixture",
        panorama: options,
        ...p,
      }),
    );
  const camera = panoramaCamera(options);
  await assert.rejects(camera.calibrate({ type: "approve", control: true }));
  assert.equal(state.buffer, undefined);
  const layout = await openPanorama(camera);
  assert.notEqual(layout.baseline, layout.review);
  assert.equal(state.saved.length, 0);
  assert.ok(state.buffer.every((b) => b === 0));
  await assert.rejects(openPanorama(camera));
  assert.throws(() => camera.capture("T08", layout.revision));
  assert.throws(() => camera.capture("T01", "stale"));
  const s = await camera.capture("T02", layout.revision);
  assert.deepEqual(s.crop, [128, 48, 576, 300]);
  assert.deepEqual(state.saved, [[s.digest, "T02"]]);
  assert.equal(s.digest, hash(s.jpeg));
  assert.ok(state.buffer.every((b) => b === 0));
  state.drift = 4;
  await assert.rejects(camera.capture("T02", layout.revision));
  assert.equal(camera.status().revision, undefined);
  assert.equal(state.saved.length, 1);
});
test("loss of a guard, identity, source, or fresh evidence stops acquisition", async () => {
  for (const fault of ["guard", "host", "asset", "clock", "digest"]) {
    const { state, options } = fixture(),
      read = options.read;
    options.read = async () => {
      const x = await read();
      if (fault === "guard") state.safe = false;
      if (fault === "host") x.frame.device = "another";
      if (fault === "asset") x.sourceHash = "other";
      if (fault === "clock") x.at -= 20000;
      if (fault === "digest") x.frame.digest = "wrong";
      return x;
    };
    const cam = panoramaCamera(options);
    await assert.rejects(openPanorama(cam));
    assert.ok(state.buffer.every((b) => b === 0));
    assert.equal(state.saved.length, 0);
    assert.equal(cam.status().revision, undefined);
  }
});
test("the focused panorama and its one detail go only to vision; POS and current evidence only to decision", async (t) => {
  const { options } = fixture(),
    cam = panoramaCamera(options),
    g = await openPanorama(cam),
    f = await cam.capture("T04", g.revision);
  const opts = {
    focus: g.targets.T04,
    detail: g.details.T04,
    purpose: "both",
    current: () => !!cam.status().revision,
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.modelbest.cn/v1/chat/completions");
    const p = JSON.parse(init.body);
    calls.push(p);
    return reply(
      p.model,
      p.model === models[0]
        ? sample
        : { action: "wait", reason: "等待", after: 30 },
    );
  });
  await assert.rejects(
    recognizeLive(f.jpeg, credential, { ...opts, detail: [0, 0, 450, 252] }),
  );
  await assert.rejects(
    recognizeLive(f.jpeg, credential, { ...opts, purpose: "table" }),
  );
  await assert.rejects(recognizeLive(f.jpeg, "", opts));
  assert.equal(calls.length, 0);
  const result = await recognizeLive(f.jpeg, credential, opts);
  assert.equal(result.facts.relation, "vacant");
  assert.equal(result.facts.dirty, true);
  const c = calls[0].messages[0].content;
  assert.equal(c.length, 3);
  assert.ok(c[2].text.includes(opts.focus));
  assert.doesNotMatch(c[2].text, /T04|SIM-/);
  for (const [i, d] of [f.digest, result.detailSha].entries())
    assert.equal(
      hash(Buffer.from(c[i].image_url.url.split(",")[1], "base64")),
      d,
    );
  const input = inputFor("used", "vacant");
  await consult(input, credential);
  assert.deepEqual(
    calls.map((p) => p.model),
    models,
  );
  const msg = calls[1].messages[0].content;
  assert.deepEqual(JSON.parse(msg.split("\n").at(-1)), decisionInput(input));
  assert.doesNotMatch(msg, /image_url|base64|椅背椅面完整可见/);
  cam.revoke();
  await assert.rejects(recognizeLive(f.jpeg, credential, opts));
  assert.equal(calls.length, 2);
});
test("unknown, used, clean, unserved, dishes and occupied are independent fields", () => {
  for (const [k, v, d] of [
    ["meal", true, false],
    ["mixed", true, true],
    ["unknown", null, null],
    ["empty", false, false],
    ["tea", false, false],
    ["unused", false, false],
    ["used", false, true],
  ]) {
    const i = inputFor(k),
      view = decisionInput(i).当前画面;
    assert.equal(view.明确看见成菜, v);
    assert.equal(view.残留, d);
    const check = protect(i, {
      action: "manual",
      after: 30,
      reason: "请核对送达和漏记",
    });
    if (!v) assert.doesNotMatch(check.why, /请核对送达和漏记/);
    else assert.equal(check.action, "manual");
  }
  const x = inputFor("used", "vacant");
  assert.equal(decisionInput(x).当前画面.目标座位, "本椅空置");
  assert.equal(
    protect(x, { action: "monitor", reason: "在座", after: 30 }).action,
    "wait",
  );
  for (const more of [
    { dirty: false },
    { seat: "vacant2" },
    { surface: "plate" },
    { plated: true },
  ])
    assert.equal(panoramaFacts({ ...sample, ...more }), null);
  const i = inputFor("meal");
  i.facts.visible = false;
  assert.equal(decisionInput(i).当前画面.明确看见成菜, null);
  i.review = { state: "published", due: false, secondsToReview: 92 };
  assert.deepEqual(decisionInput(i).已有复查, {
    状态: "核实离席卡已发布且有效",
  });
  i.review.state = "away";
  assert.equal(decisionInput(i).已有复查.剩余秒, 92);
});

function streamed() {
  const { options, state } = fixture();
  const { read } = options;
  const streamId = "22".repeat(16);
  const movie =
    "b6e67e7787173fe96afb04394549775c2450b0e2ece1b9a07066f77da79d936b";
  let n = 0;
  state.held = true;
  options.scene = "hall";
  options.stream = {
    id: streamId,
    owns: (id) => id === streamId && state.held,
  };
  options.read = async () => {
    const r = await read();
    Object.assign(
      r.frame.telemetry,
      {
        stream_id: streamId,
        frame_no: ++n,
        camera_closed: false,
        busy_acquired: true,
        busy_released: false,
        busy_exists_after: true,
      },
      state.patch,
    );
    return { ...r, sourceHash: state.asset ?? movie };
  };
  options.save = async (_, sample) => state.saved.push(sample);
  return { options, state };
}
test("one live film lease carries fresh sensor evidence and loss revokes it", async () => {
  const { state, options } = streamed();
  for (const stream of [null, {}, { ...options.stream, id: "bad" }])
    assert.throws(() => panoramaCamera({ ...options, stream }));
  assert.throws(() => panoramaCamera({ ...options, scene: "four" }));
  const camera = panoramaCamera(options);
  const layout = await openPanorama(camera);
  const sample = await camera.capture("T01", layout.revision);
  assert.equal(state.saved[0].streamFrame, 3);
  assert.equal(state.saved[0].deviceAt, sample.at);
  assert.match(state.saved[0].frameDigest, /^[a-f0-9]{64}$/);
  state.held = false;
  assert.deepEqual(camera.status().regions, {});
  state.held = true;
  assert.throws(() => camera.capture("T01", layout.revision));
});
test("film lease rejects stale, foreign, released or unprotected frames and stills", async () => {
  for (const change of [
    { patch: { stream_id: "33".repeat(16) } },
    { patch: { frame_no: 2 } },
    { patch: { busy_acquired: false } },
    { patch: { busy_released: true } },
    { patch: { camera_closed: true } },
    { patch: { busy_exists_after: false } },
    { asset: sourceHash },
    { drift: 5 },
    { safe: false },
  ]) {
    const { state, options } = streamed();
    const cam = panoramaCamera(options);
    const layout = await openPanorama(cam);
    Object.assign(state, change);
    await assert.rejects(async () => cam.capture("T01", layout.revision));
    assert.equal(state.saved.length, 0);
    assert.deepEqual(cam.status().regions, {});
  }
  const { options, state } = streamed();
  options.save = async () => {
    state.held = false;
  };
  const cam = panoramaCamera(options);
  const layout = await openPanorama(cam);
  await assert.rejects(async () => cam.capture("T01", layout.revision));
  assert.deepEqual(cam.status().regions, {});
});
