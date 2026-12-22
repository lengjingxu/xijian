import test from "node:test";
import assert from "node:assert/strict";
import { floor } from "./floor.mjs";
import { createFaceLibrary } from "./phase1/agent/face-library.mjs";
import { faceRevisitPlugin } from "./face-revisit.mjs";
import { visitOf } from "./station.mjs";

const answer = (action = "monitor") => ({
  model: "test",
  raw: JSON.stringify({ action, after: 30, reason: "测试" }),
});

function scene(clock) {
  const app = floor(":memory:", "replay", undefined, clock, {
    decide: async () => answer(),
  });
  const row = (id = "T03") => app.view().tables.find((table) => table.id === id);
  const act = (type, payload = {}, id = "T03") => {
    const table = row(id);
    return app.act({
      id,
      type,
      revision: table.revision,
      cycle: table.edge?.cycle,
      rev: table.edge?.rev,
      ...payload,
    });
  };
  return { app, row, act };
}

test("face-revisit 接入 station 桌次投影：新客、回头客、同次到访不重复", async () => {
  let now = 100000;
  const clock = () => now;
  const { app, row } = scene(clock);
  const faces = createFaceLibrary({ clock, threshold: 0.8 });
  const plugin = faceRevisitPlugin({ faces, clock });
  try {
    plugin.attachStation(app.station, { snapshot: () => app.view() });
    const first = plugin.identify("T03", [1, 0, 0]);
    assert.equal(first.isNew, true);
    assert.equal(first.visitCount, 1);
    assert.equal(first.label, "新客");
    assert.equal(first.visit, visitOf(row()));

    const again = plugin.identify("T03", [0.99, 0.05, 0]);
    assert.equal(again.personId, first.personId);
    assert.equal(again.visitCount, 1);
    assert.equal(again.visitIncremented, false);

    now += 31 * 60 * 1000;
    const second = plugin.identify("T01", [0.98, 0.1, 0]);
    assert.equal(second.personId, first.personId);
    assert.equal(second.visitCount, 2);
    assert.equal(second.isReturning, true);
    assert.equal(second.label, "回头客 第 2 次到访");
    assert.equal(plugin.faceOf("T03").personId, first.personId);
  } finally {
    await app.close();
  }
});

test("face-revisit 把识别结果投到 station inspect 的 result.face 上", async () => {
  let now = 100000;
  const clock = () => now;
  const { app, row } = scene(clock);
  const faces = createFaceLibrary({ clock, threshold: 0.8 });
  const plugin = faceRevisitPlugin({ faces, clock });
  try {
    plugin.attachStation(app.station, { snapshot: () => app.view() });
    const first = plugin.identify("T03", [1, 0, 0]);
    const job = await app.station.preview("T03", row().version);
    assert.equal(job.result.face.personId, first.personId);
    assert.equal(job.result.face.visitCount, 1);
    assert.equal(job.result.face.label, "新客");
    assert.equal(job.result.final.dispatch, false);
    assert.equal(app.view().tables.find((item) => item.id === "T03").station.result.face.personId, first.personId);
  } finally {
    await app.close();
  }
});
