import test from "node:test";
import assert from "node:assert/strict";
import { Manager } from "./engine.mjs";
import { device } from "./device.mjs";
import { api } from "./main.mjs";
import { register } from "./harness.mjs";

test("offline retries cannot extend freshness deadline", async () => {
  let now = 1800000000000;
  const source = device("replay");
  source.run = async () => {
    throw Error("offline");
  };
  const manager = new Manager(":memory:", source, () => now);
  manager.event({ type: "leave", eventId: "visit", id: "T02", at: now });
  const start = now;
  for (let index = 0; index < 12; index++) {
    await manager.tick();
    const job = manager.get("T02");
    if (job.due === null) break;
    now = job.due;
  }
  assert.equal(now - start, 600001);
  assert.equal(manager.get("T02").reason, "expired");
  manager.db.close();
});
test("cloud denies any nonfixture before network", async () => {
  const source = device("cloud", "fake");
  source.registry["camera.capture"] = () => Buffer.from("unknown");
  await assert.rejects(source.run({}, 0), /unapproved/);
});
test("tool registration, table isolation, timer, calibration and stable feed", async () => {
  const manager = new Manager(":memory:", device("replay"));
  const tools = new Map();
  let timer;
  register(
    {
      tool: (name, run) => tools.set(name, run),
      skill: (name, skill) => {
        assert.equal(name, "store.turnover");
        timer = skill.onTimer;
      },
    },
    manager,
  );
  const rect = [0.2, 0.1, 0.5, 0.6];
  tools.get("store.calibrate")({
    eventId: "roi",
    id: "T02",
    at: Date.now(),
    rect,
  });
  for (const id of ["T01", "T02"])
    tools.get("store.leave")({ eventId: "visit" + id, id, at: Date.now() });
  await Promise.all([timer(), timer()]);
  assert.deepEqual(manager.get("T02").rect, rect);
  assert.notEqual(
    manager.get("T01").evidence.digest,
    manager.get("T02").evidence.digest,
  );
  assert.equal(manager.feed(2).length, 2);
  manager.db.close();
});
test("real HTTP timer picks up pending job without manual tick", async (context) => {
  const manager = new Manager(":memory:", device("replay"));
  const token = "loopback-test-only",
    server = api(manager, token);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => {
    server.close();
    manager.db.close();
  });
  const url = "http://127.0.0.1:" + server.address().port + "/api";
  const headers = {
    authorization: "Bearer " + token,
    "content-type": "application/json",
  };
  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "leave",
      eventId: "timer",
      id: "T01",
      at: Date.now(),
    }),
  });
  assert.equal(response.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 900));
  const state = await (await fetch(url, { headers })).json();
  const job = state.tables[0].edge;
  assert.equal(job.phase, "review");
  assert.equal(job.due - job.first, 180000);
});
