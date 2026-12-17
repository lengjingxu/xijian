import { test } from "node:test";
import assert from "node:assert/strict";
import { businessDay, createMemory } from "./index.mjs";

const seat = {
  kind: "host_confirmed_seating",
  eventId: "s",
  cycle: "C",
  visit: "V",
  tableKey: "T",
  occupancy: "O",
  occurredAt: 100,
  receivedAt: 1000,
};

test("move, join, unlink and reuse preserve historical intervals and visit", () => {
  const memory = createMemory({ clock: () => 10000 });
  const send = (eventId, action, at, fields) =>
    memory.ingest({
      eventId,
      kind: "manager_confirmed_" + action,
      cycle: "C",
      occurredAt: at,
      receivedAt: at,
      ...fields,
    });
  memory.ingest(seat);
  send("join", "join", 1100, { to: "U" });
  assert.equal(memory.snapshot().cycles.C.occupancies.length, 2);
  send("detach", "unlink", 1200, { tableKey: "U" });
  send("move", "move", 1300, { from: "T", to: "U" });
  memory.ingest({
    ...seat,
    cycle: "D",
    eventId: "d",
    occupancy: "P",
    occurredAt: 1300,
    receivedAt: 1300,
  });
  assert.equal(
    send("late", "greeting", 1500, { occupancy: "O", tableKey: "T" }).status,
    "stale",
  );
  assert.equal(
    send("invalid", "move", 1600, { from: "U", to: "T" }).status,
    "conflict",
  );
  const state = memory.snapshot();
  assert.equal(state.tables.T.cycle, "D");
  assert.equal(state.tables.U.cycle, "C");
  assert.equal(state.occupancies.O.to, 1300);
  assert.deepEqual(state.visits.V.cycles, ["C", "D"]);
  assert.equal(state.cycles.D.orderKnown, null);
  assert.equal(state.cycles.D.greetedAt, null);
  assert.deepEqual(memory.rebuild(), state);
  memory.close();
});

test("explicit correction changes origin without resetting reception, service or expiry", () => {
  let now = 1200;
  const memory = createMemory({ clock: () => now });
  memory.ingest(seat);
  memory.ingest({
    kind: "manager_confirmed_no_order",
    cycle: "C",
    eventId: "n",
    occurredAt: 1100,
  });
  memory.ingest({
    ...seat,
    eventId: "fix",
    supersedesId: "s",
    occurredAt: 500,
    receivedAt: 1200,
  });
  const cycle = memory.snapshot().cycles.C;
  assert.equal(cycle.seatedAt, 500);
  assert.equal(cycle.orderKnown, false);
  assert.equal(memory.history()[0].occurredAt, 100);
  now = 46100;
  assert.equal(memory.snapshot().cycles.C.facts.no_order.fresh, false);
  memory.close();
});

test("business day, isolation and allowlist, no derived occurrence from arrival", () => {
  const memory = createMemory({ clock: () => 2000 });
  assert.equal(
    businessDay(Date.parse("2026-12-17T03:59:59+08:00")),
    "2026-12-16",
  );
  assert.equal(
    businessDay(Date.parse("2026-12-17T04:00:00+08:00")),
    "2026-12-17",
  );
  for (const fields of [
    { env: "live" },
    { storeKey: "other" },
    { kind: "manager_ack" },
    { cycle: "__proto__" },
    { occurredAt: 2001 },
  ]) {
    assert.equal(memory.ingest({ ...seat, ...fields }).status, "rejected");
  }
  memory.ingest({
    ...seat,
    occurredAt: null,
    expect: { foo: "hidden" },
    note: "private",
  });
  const state = memory.snapshot();
  assert.equal(state.lastSeq, 1);
  assert.equal(state.cycles.C.seatedAt, null);
  assert.equal(state.occupancies.O.from, 1000);
  assert.doesNotMatch(JSON.stringify(memory.history()), /hidden|private/);
  memory.close();
});
test("capture expiry never renews on answer, presence contradiction needs a new independent fact", () => {
  let now = 3000;
  const memory = createMemory({ clock: () => now });
  memory.ingest(seat);
  memory.ingest({
    kind: "manager_confirmed_departure",
    eventId: "d",
    cycle: "C",
    occurredAt: 1400,
  });
  const observation = {
    kind: "visual_observation",
    cycle: "C",
    occupancy: "O",
    tableKey: "T",
    bindingRev: 1,
    device: "D",
    boot: "b1",
    frameSeq: 1,
    capturedAt: 2000,
    regionRev: 1,
    cropDigest: "digest",
    eventId: "v",
    visible: true,
    seated: true,
  };
  assert.equal(memory.ingest(observation).status, "accepted");
  assert.equal(
    memory.ingest({ ...observation, eventId: "old", capturedAt: 1500 }).status,
    "stale",
  );
  now = 46999;
  assert.equal(memory.snapshot().tables.T.observation.seated, true);
  now++;
  const state = memory.snapshot();
  assert.equal(state.tables.T.observation, undefined);
  assert.equal(state.cycles.C.state, "departed");
  assert.equal(state.cycles.C.frozen, true);
  memory.ingest({
    kind: "manager_confirmed_return",
    cycle: "C",
    eventId: "r",
    occurredAt: now,
  });
  assert.equal(memory.snapshot().cycles.C.frozen, false);
  memory.close();
});

test("ingest never reads hidden answers and rejects POS assertions of service", () => {
  const memory = createMemory({ clock: () => 1000 });
  const event = {
    ...seat,
    get expect() {
      throw Error("forbidden");
    },
  };
  assert.equal(memory.ingest(event).status, "accepted");
  assert.equal(
    memory.ingest({ ...seat, eventId: "other", source: "sim.pos" }).status,
    "rejected",
  );
  memory.close();
});
