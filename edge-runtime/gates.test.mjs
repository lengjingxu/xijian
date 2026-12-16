import { Manager } from "./engine.mjs";
import { device, fixtures } from "./device.mjs";
import assert from "node:assert/strict";
import test from "node:test";

for (const response of [
  "malformed",
  { clear: false, occupied: false, dirty: false },
  { clear: null, occupied: null, dirty: null },
  { clear: true, occupied: false, dirty: null },
]) {
  test(
    "recheck fails closed and clears prior facts: " + JSON.stringify(response),
    async (context) => {
      let now = Date.now();
      const source = device("replay"),
        manager = new Manager(":memory:", source, () => now);
      context.after(() => manager.db.close());
      manager.event({ id: "T01", type: "leave", eventId: "first", at: now });
      await manager.tick();
      let decisions = 0;
      source.registry["cloud.facts"] = () => response;
      source.registry["cloud.decide"] = () => {
        decisions++;
        return "open";
      };
      for (const ms of [180000, 5000, 10000]) {
        now += ms;
        await manager.tick();
        const job = manager.get("T01");
        assert.equal(manager.view().tables[0].dirty, null);
        assert.equal(manager.view().tasks.length, 0);
        assert.notDeepEqual(job.evidence?.facts, fixtures.dirty);
      }
      assert.equal(decisions, 0);
      assert.equal(manager.get("T01").phase, "hold");
    },
  );
}
test("late result cannot cross a new cycle with same revision", async (context) => {
  let now = Date.now();
  const source = device("replay"),
    manager = new Manager(":memory:", source, () => now);
  context.after(() => manager.db.close());
  const send = (type, eventId) =>
    manager.event({ id: "T01", type, eventId, at: now, cycle: "first" });
  send("leave", "first");
  source.registry["cloud.facts"] = () => {
    send("return", "returned");
    now++;
    send("leave", "second");
    return fixtures.dirty;
  };
  await manager.tick();
  assert.equal(manager.get("T01").cycle, "second");
  assert.equal(manager.get("T01").phase, "check");
});
test("acceptance blocks uncertain facts then closes only on new clean frame", async (context) => {
  let now = Date.now();
  const source = device("replay", null, ["dirty", "dirty", "blocked", "clean"]),
    manager = new Manager(":memory:", source, () => now);
  context.after(() => manager.db.close());
  manager.event({ id: "T01", type: "leave", eventId: "first", at: now });
  await manager.tick();
  now += 180000;
  await manager.tick();
  manager.event({
    id: "T01",
    type: "clean",
    eventId: "done",
    cycle: "first",
    taskId: "clean-first",
    at: now,
  });
  assert.equal(manager.get("T01").evidence, undefined);
  await manager.tick();
  assert.equal(manager.get("T01").reason, "uncertain");
  assert.equal(manager.view().tasks.length, 1);
  now += 5000;
  await manager.tick();
  assert.equal(manager.get("T01").phase, "closed");
  assert.equal(manager.view().tasks.length, 0);
});
