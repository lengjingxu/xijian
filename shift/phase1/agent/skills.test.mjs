import test from "node:test";
import assert from "node:assert/strict";
import { project, business } from "./skills.mjs";

const plan = (facts = {}, lines = [], bill = {}) => {
  const snapshot = {
    storeKey: "lunch",
    tables: { T1: { tableKey: "T1", cycle: "C", occupancy: "O", bindingRev: 1 } },
    cycles: { C: { seatedAt: 0, bills: lines.length ? ["B"] : [], ...facts } },
    bills: { B: { lines, verifiedAt: 720000, ...bill } },
  };
  const row = project(snapshot, 720000).get("T1");
  return row ? business(row, 720000) : [];
};
const line = { lineId: "L", count: 2, orderedAt: 0 };

test("welcome distinguishes unknown and confirmed none, suppresses acknowledged service and departures", () => {
  assert.equal(plan()[0].at, 60000);
  assert.doesNotMatch(plan()[0].reason, /未点单/);
  assert.match(plan({ noOrder: true })[0].reason, /未点单/);
  for (const facts of [
    { greetedAt: 1 },
    { ordered: true },
    { awayAt: 0 },
    { leftAt: 1, paid: true },
    { archived: true },
    { storeKey: "other" },
    { bindingPending: true },
  ])
    assert.deepEqual(plan(facts), []);
});

test("chase uses first or remaining dish time, quantity, call-up, 5 minute cool-down and evidence deadline", () => {
  assert.equal(plan({}, [line])[0].at, 720000);
  assert.equal(plan({}, [{ ...line, confirmedServed: 1 }])[0].at, 1200000);
  assert.equal(plan({}, [{ ...line, held: true, calledAt: 60000 }])[0].at, 780000);
  assert.equal(plan({ chasedAt: 600000 }, [{ ...line, marked: true }])[0].at, 900000);
  assert.equal(plan({}, [line], { verifiedAt: 0 })[0].until, 300000);
  assert.equal(plan({}, [line], { coverage: "header" })[0].until, 0);
  assert.deepEqual(plan({ awayAt: 1 }, [line]), []);
  for (const change of [
    { held: true },
    { retiredQty: 2 },
    { confirmedServed: 2 },
    { status: 1 },
    { orderedAt: null },
  ])
    assert.deepEqual(plan({ greeted: true }, [{ ...line, ...change }]), []);
});

test("payment review requires departure or explicit conflict, clearing is independent of presence", () => {
  assert.equal(plan({ leftAt: 0 })[0].action, "payment");
  assert.equal(plan({ paid: true, paymentConflict: true, greeted: true })[0].action, "payment");
  assert.equal(plan({}, [line], { status: "checkout_reversed" })[0].action, "payment");
  assert.deepEqual(plan({ leftAt: 1 }, [line], { status: "checked_out" }), []);
  assert.deepEqual(plan({ leftAt: 1, noOrder: true }), []);
});
