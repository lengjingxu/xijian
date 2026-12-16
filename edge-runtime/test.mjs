import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Manager } from "./engine.mjs";
import {
  device,
  fixtures,
  crop,
  sample,
  roi,
  validate,
  hash,
} from "./device.mjs";
import { api } from "./main.mjs";
function setup(context, plan, path = ":memory:") {
  let now = 1700000000000;
  const source = device("replay", null, plan);
  let manager = new Manager(path, source, () => now);
  context.after(() => manager.db.close());
  const event = (type, eventId, more = {}) =>
    manager.event({
      id: "T01",
      type,
      eventId,
      at: now,
      cycle: "visit",
      ...more,
    });
  return {
    get manager() {
      return manager;
    },
    source,
    event,
    job: () => manager.get("T01"),
    leave: () => event("leave", "visit"),
    confirm: () => event("clean", "done", { taskId: "clean-visit" }),
    tick: async (ms = 0) => {
      now += ms;
      await manager.tick();
    },
    restart() {
      manager.db.close();
      manager = new Manager(path, source, () => now);
    },
  };
}
test("ROI bounds and sample isolation", () => {
  assert.throws(() => validate([0.5, 0, 0.6, 1]));
  assert.throws(() => validate([0, 0, NaN, 1]));
  assert.notEqual(
    hash(crop(sample(0), roi)),
    hash(crop(sample(0), [0, 0, 0.5, 0.5])),
  );
  assert.throws(() => device("cloud"));
});
test("durable review, offline recovery and acceptance after restart", async (context) => {
  const folder = mkdtempSync(join(tmpdir(), "edge-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const run = setup(
    context,
    ["dirty", "dirty", "clean"],
    join(folder, "test.db"),
  );
  run.leave();
  assert.equal(run.leave().duplicate, true);
  await run.tick();
  run.restart();
  await run.tick(179999);
  assert.equal(run.job().phase, "review");
  const original = run.source.registry["cloud.facts"];
  run.source.registry["cloud.facts"] = () => {
    throw Error("offline");
  };
  await run.tick(1);
  assert.equal(run.job().reason, "unavailable");
  assert.equal(run.job().evidence, undefined);
  assert.equal(run.manager.view().tables[0].dirty, null);
  assert.equal(run.manager.view().tasks.length, 0);
  run.restart();
  run.source.registry["cloud.facts"] = original;
  await run.tick(5000);
  assert.equal(run.job().phase, "open");
  run.restart();
  assert.equal(run.manager.view().tasks.length, 1);
  assert.throws(() => run.event("clean", "wrong", { taskId: "old" }));
  run.confirm();
  assert.equal(run.confirm().duplicate, true);
  run.restart();
  assert.equal(run.job().phase, "verify");
  assert.equal(run.job().evidence, undefined);
  await run.tick();
  assert.equal(run.job().phase, "closed");
  assert.equal(
    run.manager.feed(0).filter((item) => item.reason === "open").length,
    1,
  );
  assert.equal(run.manager.view().tasks.length, 0);
});
for (const [name, phase] of [
  ["blocked", "review"],
  ["returned", "hold"],
  ["clean", "clear"],
])
  test(name + " at three minutes", async (context) => {
    const run = setup(context, ["dirty", name]);
    run.leave();
    await run.tick();
    await run.tick(180000);
    assert.equal(run.job().phase, phase);
    assert.equal(run.manager.view().tasks.length, 0);
  });
test("recorded conflicting ModelBest pair does not advance", async (context) => {
  const run = setup(context);
  run.source.registry["cloud.facts"] = () => ({
    clear: false,
    occupied: false,
    dirty: true,
  });
  let decisions = 0;
  run.source.registry["cloud.decide"] = () => {
    decisions++;
    return "wait";
  };
  run.leave();
  await run.tick();
  assert.equal(run.job().reason, "uncertain");
  await run.tick(5000);
  await run.tick(10000);
  assert.equal(decisions, 0);
  assert.equal(run.job().phase, "hold");
});
test("duplicate image never counts as recheck", async (context) => {
  const run = setup(context);
  run.source.registry["camera.capture"] = () => sample(0);
  run.leave();
  await run.tick();
  await run.tick(180000);
  assert.equal(run.job().reason, "duplicate_frame");
  assert.equal(run.job().phase, "review");
});
test("failed cleaning reuses task; no closing on blocked image", async (context) => {
  const run = setup(context, ["dirty", "dirty", "dirty", "blocked"]);
  run.leave();
  await run.tick();
  await run.tick(180000);
  run.confirm();
  await run.tick();
  assert.equal(run.job().phase, "open");
  assert.equal(run.job().taskId, "clean-visit");
  run.event("clean", "again", { taskId: "clean-visit" });
  await run.tick();
  assert.equal(run.job().phase, "verify");
  assert.equal(run.manager.view().tasks.length, 1);
});
test("late inference cannot undo return", async (context) => {
  const run = setup(context);
  run.leave();
  run.source.registry["cloud.facts"] = () => {
    run.event("return", "back");
    return fixtures.dirty;
  };
  await run.tick();
  assert.equal(run.job().phase, "cancelled");
});
test("expired review requires manual intervention", async (context) => {
  const run = setup(context);
  run.leave();
  await run.tick();
  await run.tick(900000);
  assert.equal(run.job().reason, "expired");
});
test("loopback contract, no dispatch, no uploads", async (context) => {
  const run = setup(context),
    token = "test-only-123456789",
    server = api(run.manager, token);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  const request = (path, body) =>
    fetch(base + path, {
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      method: body ? "POST" : "GET",
      body: JSON.stringify(body),
    });
  assert.equal((await fetch(base + "/api")).status, 403);
  assert.equal(
    (await request("/api", { type: "scan", image: "x" })).status,
    400,
  );
  assert.equal((await request("/api", { type: "dispatch" })).status, 400);
  const leave = {
    id: "T01",
    type: "leave",
    eventId: "visit",
    at: 1700000000000,
  };
  assert.equal((await request("/v1/events", leave)).status, 200);
  assert.equal((await request("/api", { ...leave, id: "T02" })).status, 409);
  assert.equal((await (await request("/api")).json()).tables.length, 8);
  assert.equal(
    (await (await request("/v1/changes?after=0")).json())[0].dispatch,
    false,
  );
});
