import test from "node:test";
import assert from "node:assert/strict";
import { hash } from "../../edge-runtime/device.mjs";
import { liveStation } from "./live-service.mjs";
import { tableChange, features, zones } from "./table-change.mjs";
import { models, credential, reply, chart } from "./fixtures/controlled.mjs";
import { controlledSource } from "./live-calibration.mjs";
import { panoramaCamera } from "./live-panorama.mjs";
const areas = zones([128, 48]);
const ids = Object.keys(areas);
test("only the local masks change; no overlap, jitter votes or repeated failures", () => {
  const pix = Buffer.alloc(640 * 480, 60);
  const grid = () => Object.values(areas).map((a) => features(pix, a));
  const first = grid();
  const [l, t, r, b] = areas.T03.seats[0];
  for (let i = t; i < b; i++) pix.fill(160, 640 * i + l, 640 * i + r);
  for (const [i, g] of grid().entries()) {
    if (i === 2) {
      assert.notDeepEqual(g.seat, first[i].seat);
      assert.deepEqual(g.table, first[i].table);
    } else assert.deepEqual(g, first[i]);
  }
  const a = tableChange();
  let n = 0;
  const take = (g, d) =>
    a.accept({
      at: ++n * 4100,
      jpeg: Buffer.alloc(2),
      digest: d || String(n),
      grid: g,
    });
  const x = first[2],
    y = grid()[2];
  take(x);
  take(x);
  assert.equal(take(x).reason, "baseline");
  assert.equal(take(y).reason, "sampling");
  assert.equal(take(x).reason, "unchanged");
  take(y, "A");
  assert.equal(take(y, "A").reason, "duplicate");
  take(y);
  assert.equal(take(y).reason, "change");
  assert.equal(take(y).reason, "unchanged");
});
test("four-table mode requires separate explicit authorization", () => {
  const args = {
    device: "maixcam2@host#board",
    scene: "zones",
    stream: { id: "a".repeat(32), owns: () => true },
    controlled: true,
    sendPanorama: false,
    sendTables: true,
    read() {},
    register() {},
    guard() {
      return true;
    },
    save() {},
  };
  const cam = panoramaCamera(args);
  assert.throws(() => cam.capture("T01", "x"));
  for (const p of [
    { stream: null },
    { sendPanorama: true },
    { sendTables: false },
    { controlled: false },
  ])
    assert.throws(() => panoramaCamera({ ...args, ...p }));
});
test("one frame, four baselines, silence, one change, simultaneous changes, return and no timer uploads", async (t) => {
  const jpeg = chart({});
  let now = 100000,
    n = 0,
    rev = "test",
    bursts = 0,
    orderVersion = 0,
    discordant = false,
    answerFailure = false;
  const calls = [],
    expect = new Set();
  const snapshot = () => ({
    tables: ids.map((id) => ({
      id,
      arrived: 1000,
      revision: id === "T01" ? orderVersion : 0,
      bill: id,
      items: [{ at: 1000 }],
      log: [],
      rect: [0, 0, 1, 1],
    })),
    config: {},
  });
  const layout = () => ({
    revision: rev,
    zones: areas,
    approvedAt: 80000,
    until: 500000,
    source: controlledSource,
    device: "test",
    panorama: "zones",
    regions: Object.fromEntries(ids.map((id) => [id, areas[id].crop])),
    targets: Object.fromEntries(ids.map((id) => [id, "本桌"])),
    purposes: Object.fromEntries(ids.map((id) => [id, "both"])),
  });
  const levels = [0, 0, 0, 0];
  const camera = {
    status: layout,
    requireRegion: layout,
    calibrate: async () => layout(),
    revoke: () => (rev = null),
    async scan() {
      n++;
      return ids.map((id, i) => {
        const bytes = Buffer.concat([jpeg, Buffer.from([n, i])]);
        expect.add(hash(bytes));
        return {
          device: "test",
          source: controlledSource,
          revision: rev,
          id,
          purpose: "both",
          at: now,
          seq: n,
          streamFrame: n,
          grid: { table: [levels[i]], seat: [n % 4] },
          jpeg: bytes,
          digest: hash(bytes),
          crop: areas[id].crop,
        };
      });
    },
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { model, messages } = JSON.parse(init.body);
    const data = messages[0].content;
    calls.push(model);
    if (model === models[0]) {
      bursts++;
      assert.equal(data.length, 4);
      for (const b of data.slice(0, 3))
        assert(
          expect.delete(
            hash(Buffer.from(b.image_url.url.split(",")[1], "base64")),
          ),
        );
      assert.doesNotMatch(data[3].text, /T0[1-4]|订单号/);
      if (answerFailure) return new Response("", { status: 503 });
      return reply(model, {
        frames: [0, 1, 2].map((i) => ({
          clear: true,
          seat: discordant && i === 0 ? "vacant" : "seated",
          surface: "tea",
          seatEvidence: "坐着",
          surfaceEvidence: "茶杯",
          evidence: "茶水",
        })),
      });
    }
    assert.equal(model, models[1]);
    assert.doesNotMatch(data, /base64/);
    return reply(model, { action: "monitor", reason: "在座", after: 20 });
  });
  const s = liveStation({
    clock: () => now,
    camera,
    snapshot,
    key: credential,
  });
  async function block() {
    let a;
    for (let i = 0; i < 3; i++) {
      now += 4300;
      a = await s.scan(rev);
    }
    return a.rows.filter((r) => r.series).map((r) => r.id);
  }
  await s.calibrate({ type: "approve" });
  await assert.rejects(s.refresh("T01", rev));
  assert.deepEqual(await block(), ids);
  assert.equal(calls.length, 8);
  assert.equal(s.inspect("T01").result.input.history.stable, true);
  assert.deepEqual(await block(), []);
  orderVersion++;
  s.invalidate("T01");
  assert.equal(s.inspect("T01"), null);
  assert.deepEqual(await block(), []);
  assert.equal(calls.length, 8);
  discordant = true;
  levels[0] = 55;
  assert.deepEqual(await block(), ["T01"]);
  assert.equal(s.inspect("T01").result.input.history.stable, false);
  discordant = false;
  levels[2] = levels[3] = 50;
  assert.deepEqual(await block(), ["T03", "T04"]);
  levels.fill(0);
  assert.deepEqual(await block(), ["T01", "T03", "T04"]);
  now += 120000;
  s.timer();
  assert.deepEqual(await block(), []);
  assert.equal(bursts, 10);
  answerFailure = true;
  levels[1] = 90;
  assert.deepEqual(await block(), ["T02"]);
  assert.equal(s.inspect("T02").status, "offline");
  assert.deepEqual(await block(), []);
  assert.equal(bursts, 11);
  assert.equal(calls.length, 21);
  now = 380000;
  await assert.rejects(s.scan(rev), /结束/);
  await s.close();
  await assert.rejects(s.scan(rev));
});
