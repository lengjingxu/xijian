import test from "node:test";
import assert from "node:assert/strict";
import {
  apply,
  alerts,
  kitchenFollowup,
  sample,
  minute,
  tables,
  initial,
  update,
} from "./core.mjs";
const now = Date.now();
function observe(table, sec, occupied, dirty) {
  apply(table, { type: "observe", occupied, dirty }, now + sec * 1000);
}
test("三次落座后接待，间隔过短不触发", () => {
  const table = tables()[0];
  for (const sec of [0, 1, 2]) observe(table, sec, true, null);
  assert.ok(!table.arrived);
  observe(table, 10, true, null);
  assert.equal(alerts(table, now + minute)[0].voice, null);
  assert.ok(alerts(table, now + 2 * minute)[0].voice);
  apply(table, { type: "greet" }, now + 3 * minute);
  assert.deepEqual(alerts(table, now + 4 * minute), []);
});
test("离席倒计时遇短暂回座、断流或不确定会重置", () => {
  const row = tables()[0];
  apply(row, { type: "arrive" }, now);
  for (const sec of [0, 10, 20, 50]) observe(row, sec, false, true);
  observe(row, 60, true, null);
  assert.ok(!row.away);
  for (const sec of [70, 90, 110, 180]) observe(row, sec, false, true);
  assert.ok(!row.left);
  observe(row, 200, null, null);
  assert.ok(!row.away);
});
import { floor } from "./floor.mjs";
function setup(id, scenario) {
  let time = now;
  const app = floor(
    ":memory:",
    "replay",
    scenario ?? ["dirty", "dirty", "clean"],
    () => time,
  );
  const row = () => app.view().tables.find((value) => value.id === id);
  const act = (type, payload = {}) => {
    const { revision, edge } = row();
    return app.act({
      id,
      type,
      revision,
      rev: edge?.rev,
      cycle: edge?.cycle,
      taskId: edge?.taskId,
      ...payload,
    });
  };
  return {
    app,
    row,
    act,
    at: (sec) => (time = now + sec * 1000),
    facts: (sec, occupied, dirty) => {
      time = now + sec * 1000;
      return app.act(
        {
          id,
          type: "observe",
          at: time,
          eventId: "obs" + sec,
          occupied,
          dirty,
        },
        true,
      );
    },
  };
}
test("连续离席只交给 Harness；首次复查前不播，回座撤销", async () => {
  const { row, facts, app } = setup("T05");
  for (let sec = 0; sec <= 120; sec += 10) facts(sec, false, true);
  assert.equal(row().left, now + 2 * minute);
  assert.equal(alerts(row(), now + 2 * minute)[0].voice, null);
  await app.tick();
  assert.equal(row().edge.phase, "review");
  assert.equal(alerts(row(), now + 4 * minute)[0].voice, null);
  assert.equal(app.view().tasks.length, 0);
  for (const sec of [125, 130, 135]) facts(sec, true, null);
  assert.equal(row().left, null);
  assert.equal(row().edge.phase, "cancelled");
  assert.equal(alerts(row(), now + 5 * minute).length, 0);
});
test("断流后重新积累，无效新帧禁止开单", async () => {
  const { app, act, facts, at, row } = setup("T05", [
    "dirty",
    "blocked",
    "blocked",
    "blocked",
  ]);
  for (const sec of [0, 20, 40, 110, 130, 140]) facts(sec, false, true);
  assert.ok(!row().left);
  facts(150, null, null);
  assert.ok(!row().away);
  act("leave");
  await app.tick();
  for (const sec of [330, 335, 345]) {
    at(sec);
    await app.tick();
  }
  assert.equal(row().edge.phase, "hold");
  assert.equal(app.view().tasks.length, 0);
  assert.equal(alerts(row(), now + 350000)[0].voice, null);
  assert.throws(() => act("clean"));
  assert.throws(() => act("reset"));
});
test("首菜和余菜分开，加菜按自己的下单时间计时", () => {
  const row = initial(true, now).tables[2];
  assert.equal(alerts(row, now)[0].title, "首菜超时");
  apply(row, { type: "serve", index: 0 }, now);
  assert.deepEqual(alerts(row, now), []);
  assert.equal(alerts(row, now + 2 * minute)[0].title, "余菜超时");
  for (const index of [1, 2])
    apply(row, { type: "serve", index }, now + 3 * minute);
  apply(row, { type: "order", items: sample }, now + 4 * minute);
  assert.deepEqual(alerts(row, now + 23 * minute), []);
});
test("首菜跟进五分钟只记一次，到时复查使用一个新的提醒标识", () => {
  const table = initial(true, now).tables[2];
  const original = alerts(table, now)[0];
  apply(table, { type: "chase" }, now);
  const due = now + 5 * minute;
  assert.equal(kitchenFollowup(table, now).dueAt, due);
  assert.deepEqual(alerts(table, due - 1), []);
  const saved = structuredClone(table);
  assert.throws(() => apply(table, { type: "chase" }, due - 1));
  assert.deepEqual(table, saved);
  const [review] = alerts(table, due);
  assert.equal(review.title, "首菜超时");
  assert.notEqual(review.key, original.key);
  assert.equal(review.key, alerts(table, due + 1000)[0].key);
  assert.equal(table.log.filter((event) => event.text.startsWith("已催菜")).length, 1);
  apply(table, { type: "chase" }, due);
  assert.deepEqual(alerts(table, due), []);
});
test("中途上了一道就结束首菜复查，余菜遵守自己的时限和上次跟进间隔", () => {
  const table = initial(true, now).tables[2];
  const config = { first: 12, dish: 25 };
  apply(table, { type: "chase" }, now, config);
  apply(table, { type: "serve", index: 1 }, now + minute, config);
  const at = now + 5 * minute;
  const follow = kitchenFollowup(table, at, config);
  assert.equal(follow.firstResolved, true);
  assert.equal(follow.review, false);
  assert.equal(follow.pending.length, 2);
  assert.equal(follow.dueAt, now + 7 * minute);
  assert.deepEqual(alerts(table, at, config), []);
  assert.throws(() => apply(table, { type: "chase" }, at, config));
  const [rest] = alerts(table, follow.dueAt, config);
  assert.equal(rest.title, "余菜超时");
  assert.equal(rest.detail, [sample[0].name, sample[2].name].join("、"));
  assert.deepEqual(alerts(table, at - 1), []);
  assert.equal(alerts(table, at)[0].title, "余菜超时");
  for (const index of [0, 2]) apply(table, { type: "serve", index }, at);
  assert.equal(kitchenFollowup(table, at), null);
  assert.deepEqual(alerts(table, at + 60 * minute), []);
});
test("未核款不播账单，不允许翻台，重复操作不改下一桌", async () => {
  const { app, act, row, at } = setup("T08");
  act("leave");
  await app.tick();
  assert.equal(
    alerts(row(), now).find((item) => item.code === "pay").voice,
    null,
  );
  at(179);
  await app.tick();
  assert.equal(app.view().tasks.length, 0);
  at(180);
  await app.tick();
  assert.ok(alerts(row(), now + 180000)[0].voice);
  assert.equal(app.view().tasks.length, 1);
  act("clean");
  assert.equal(row().edge.phase, "verify");
  assert.throws(() => act("reset"));
  await app.tick();
  assert.equal(row().edge.phase, "closed");
  assert.throws(() => act("reset"));
  act("pay");
  const before = row();
  act("reset");
  assert.equal(row().items.length, 0);
  assert.equal(app.view().history.length, 1);
  assert.throws(() =>
    app.act({ id: "T08", type: "arrive", revision: before.revision }),
  );
  act("arrive");
  assert.throws(() =>
    app.act({
      id: "T08",
      type: "reset",
      revision: before.revision,
      cycle: before.edge.cycle,
      rev: before.edge.rev,
    }),
  );
  assert.ok(row().arrived);
  assert.equal(app.view().history.length, 1);
});
test("订单导入幂等，错单拒绝核款", () => {
  const { app, row } = setup("T04");
  const event = {
    type: "order",
    id: "T04",
    bill: "B04",
    eventId: "one",
    items: sample,
  };
  app.act(event, true);
  assert.ok(app.act(event, true).duplicate);
  assert.equal(row().items.length, 3);
  assert.throws(() =>
    app.act({ ...event, eventId: "two", bill: "B03", type: "pay" }, true),
  );
  assert.ok(!row().paid);
});
test("未知桌况不沿用上一帧，安全拦截与模型决策分开", async () => {
  const { app, act, row, at } = setup("T05", [
    "dirty",
    "dirty",
    "blocked",
    "clean",
  ]);
  assert.equal(row().dirty, null);
  act("leave");
  await app.tick();
  assert.equal(row().dirty, null);
  assert.equal(row().edge.evidence.facts.dirty, true);
  at(180);
  await app.tick();
  assert.equal(row().dirty, true);
  act("clean");
  assert.equal(row().dirty, null);
  assert.equal(row().edge.evidence, undefined);
  await app.tick();
  assert.equal(row().edge.phase, "verify");
  assert.equal(row().edge.reason, "uncertain");
  assert.equal(row().dirty, null);
  assert.equal(row().edge.evidence.decisionSource, "safety");
  assert.equal(row().edge.evidence.facts.dirty, null);
  at(800);
  await app.tick();
  assert.equal(row().edge.phase, "hold");
  assert.equal(row().edge.evidence, undefined);
  assert.equal(row().dirty, null);
});
test("复拍中停机等待原任务写完，同库重启不重复开单", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "shift-stop-")),
    path = join(dir, "desk.sqlite");
  let time = now;
  const start = () =>
    floor(path, "replay", ["dirty", "dirty", "clean"], () => time);
  try {
    const app = start();
    const table = () => app.view().tables[4];
    app.act({ id: "T05", type: "leave", revision: table().revision });
    await app.tick();
    time += 180000;
    await app.tick();
    const { cycle, taskId, rev } = table().edge;
    app.act({
      id: "T05",
      type: "clean",
      cycle,
      taskId,
      rev,
      revision: table().revision,
    });
    assert.equal(table().edge.phase, "verify");
    const pending = app.tick();
    assert.equal(app.tick(), pending);
    await app.close();
    assert.throws(() => app.tick());
    const resumed = start();
    try {
      await resumed.tick();
      const state = resumed.view();
      assert.equal(state.tables[4].edge.phase, "closed");
      assert.equal(state.tables[4].edge.taskId, taskId);
      assert.equal(state.tasks.length, 0);
      assert.equal(
        resumed.changes({ after: 0 }).filter((row) => row.phase === "closed")
          .length,
        1,
      );
    } finally {
      await resumed.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("图像仅限当前桌次，确认、回座和失效时不返回前一帧", async () => {
  const { app, act, row, at } = setup("T05", [
    "dirty",
    "dirty",
    "blocked",
    "clean",
  ]);
  act("leave");
  await app.tick();
  const first = row().pictures[0];
  assert.equal(first.number, "F01");
  assert.ok(app.image(first.src));
  assert.equal(app.image(first.src.replace("T05", "T08")), undefined);
  assert.equal(app.image(first.src + "x"), undefined);
  at(180);
  await app.tick();
  assert.equal(row().pictures.length, 2);
  assert.equal(app.image(first.src), undefined);
  const previous = row().pictures.at(-1);
  act("clean");
  assert.deepEqual(row().pictures, []);
  assert.equal(app.image(previous.src), undefined);
  await app.tick();
  assert.deepEqual(row().pictures, []);
  assert.equal(row().edge.reason, "uncertain");
  act("return");
  assert.deepEqual(row().pictures, []);
  await app.close();
});
test("同桌前后图与输入摘要逐帧吻合，翻台后旧地址失效", async () => {
  const { app, act, row, at } = setup("T05", [
    "dirty",
    "dirty",
    "dirty",
    "clean",
  ]);
  act("leave");
  await app.tick();
  at(180);
  await app.tick();
  act("clean");
  await app.tick();
  at(185);
  act("clean");
  await app.tick();
  const frames = row().pictures;
  assert.deepEqual(
    frames.map((item) => item.stage),
    ["离席初检", "到时复查", "复拍未过", "复拍通过"],
  );
  const { hash } = await import("../edge-runtime/device.mjs");
  for (const frame of frames)
    assert.equal(hash(app.image(frame.src)), frame.src.split("/").at(-1));
  act("reset");
  for (const frame of frames) assert.equal(app.image(frame.src), undefined);
  await app.close();
});
import { samples, readRecord, bytes, parse } from "./review.mjs";
import { observation, protect } from "./agent.mjs";
test("实际推理记录按原图、选区、视频时间、发送字节及请求绑定", () => {
  assert.equal(samples.length, 21);
  const hashes = new Set();
  for (const item of samples) {
    const record = readRecord(item);
    assert.equal(record.status, 200, item.id);
    assert.equal(record.sentSha, item.sha);
    assert.ok(record.facts);
    assert.equal(record.sample.id, item.id);
    hashes.add(record.sentSha);
    if (item.video)
      assert.equal(
        item.video.seconds,
        Number((item.video.index / 30).toFixed(6)),
      );
    if (item.group === "table")
      assert.equal(readRecord(item, true).sentSha, item.sha);
  }
  assert.equal(hashes.size, 21);
  const sample = samples[0];
  assert.ok(readRecord({ ...sample, rect: [1, 2, 3, 4] }).error);
  assert.throws(() => bytes(sample.source, samples[1].sourceSha));
  assert.equal(parse("{}"), null);
});
test("同帧矛盾、未识别、未知、请求失败均不推断已清理", () => {
  const example = samples[0],
    first = observation(readRecord(example), readRecord(example, true), true);
  assert.equal(first.conflict, true);
  assert.equal(protect({ facts: first }, null).action, "manual");
  assert.equal(observation(null), null);
  assert.equal(observation({ error: "失败" }), null);
  assert.equal(
    protect(
      {
        facts: observation({
          facts: { clear: true, occupied: null, dirty: false },
        }),
      },
      null,
    ).action,
    "manual",
  );
});
test("正式业务无本桌新帧时不能调用预设画面、生成收台单或关单", async () => {
  const app = floor(":memory:", "replay");
  const row = () => app.view().tables[4];
  app.act({ id: "T05", type: "leave", revision: row().revision });
  await app.tick();
  assert.equal(row().edge.phase, "hold");
  assert.equal(row().edge.reason, "missing_frame");
  assert.equal(row().dirty, null);
  assert.deepEqual(row().pictures, []);
  assert.equal(app.view().tasks.length, 0);
  await app.close();
});
