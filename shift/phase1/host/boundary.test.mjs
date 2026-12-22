import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isolate } from "./isolate.mjs";
import { visible, regions } from "./boundary.mjs";

test("子进程拒绝网络、旧服务、脚本答案及越界写入，允许本轮 SQLite", async (context) => {
  const worker = isolate("probe.mjs", ["boundary.mjs"], {}, true);
  context.after(() => worker.close());
  const { permissions, denied } = await worker.call("check");
  assert.deepEqual(denied, ["legacy", "answers", "outside", "socket"]);
  assert.ok(Object.values(permissions).every((value) => value === false));
  await assert.rejects(worker.call("apply"), /不支持/);
});
test("只允许当前时刻的隔离投递，拒绝嵌套答案和未来事实", () => {
  const event = { kind: "order_snapshot", receivedAt: 10, env: "offline" };
  const send = (fields) =>
    visible({
      now: 10,
      events: [{ ...event, ...fields }],
      frames: [],
      truth: "hidden",
    });
  assert.deepEqual(send({}), { now: 10, events: [event], frames: [] });
  for (const fields of [
    { env: "production" },
    { receivedAt: 11 },
    { occurredAt: 11 },
    { lines: [{ expect: true }] },
    { payload: { truth: 1 } },
  ])
    assert.throws(() => send(fields));
});
test("同一拍合并多桌并保留隐私与校验失败", () => {
  const grid = [3, 4, 5];
  const frame = {
    device: "cam",
    boot: "b1",
    capturedAt: 5,
    frameSeq: 1,
    regionRev: 1,
    grid,
    quality: "ok",
    cropDigest: createHash("sha256").update(JSON.stringify(grid)).digest("hex"),
  };
  const [batch] = regions([
    { ...frame, tableKey: "T1" },
    { ...frame, tableKey: "T2", quality: "privacy" },
    { ...frame, tableKey: "T3", grid: [0] },
  ]);
  assert.equal(batch.regions.length, 3);
  assert.equal(batch.regions[0].privacySafe, true);
  assert.equal(batch.regions[1].privacySafe, false);
  assert.equal(batch.regions[2].cropDigest, "invalid");
});
