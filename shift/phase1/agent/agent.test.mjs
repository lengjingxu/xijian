import test from "node:test";
import assert from "node:assert/strict";
import { createAgent } from "./index.mjs";

const decide = ({ action, evidence, after }) => ({ action, evidence, after });

test("P3 stale or replayed snapshots cannot revive a resolved issue across restart", async () => {
  const model = fixture();
  const bill = model.bill();
  model.snapshot.lastSeq = 1;
  const first = structuredClone(model.snapshot);
  const view = await model.tick(0);
  assert.equal(view.advice.length, 1);
  model.snapshot.lastSeq = 2;
  bill.lines[0].confirmedServed = 1;
  await model.tick(1000);
  model.restart();
  const stale = await model.tick(4000, { snapshot: first });
  assert.equal(stale.authorized, false);
  assert.equal(stale.counters.D, 1);
  const current = await model.tick(5000);
  assert.equal(current.advice.length, 0);
  assert.equal(current.counters.D, 1);
});

test("P3 simultaneous revocation and clock loss win before recovery", async () => {
  const model = fixture();
  model.bill();
  const view = await model.tick(0);
  await model.tick(1000, { authorized: false, clockTrusted: false });
  model.restart();
  assert.equal((await model.tick(4000)).authorized, false);
  const restored = await model.tick(5000, { authorized: true, authRev: 2 });
  assert.equal(restored.advice.length, 0);
  assert.equal(restored.counters.D, 1);
  assert.equal(model.agent.ack(click(view.advice[0])).status, "expired");
});

test("A4 M1 projection uses allocated lines only and ignores stale header evidence", async () => {
  const model = fixture();
  const bill = model.bill({ verifiedAt: null, updatedAt: 0 });
  model.current.lines = [
    { ...bill.lines[0], bill: "B", marked: false, validUntil: 300000, confirmedServed: 1 },
  ];
  const view = await model.tick(0);
  assert.equal(view.counters.D, 0);
  model.current.lines = [{ ...bill.lines[0], bill: "B", validUntil: 300000, stale: true }];
  assert.equal((await model.tick(1000)).reviews[0].state, "pending");
  model.current.lines[0].stale = false;
  const fresh = await model.tick(2000);
  assert.equal(fresh.advice[0].action, "chase");
  model.current.lines[0].stale = true;
  assert.equal((await model.tick(3000)).advice.length, 0);
});
const facts = { visible: true, seated: true, remains: false };
function fixture(options = {}) {
  let now = 0;
  const current = { cycle: "C", seatedAt: 0, bills: [], rev: 1, evidence: ["E1"] };
  const table = { tableKey: "T1", cycle: "C", occupancy: "O", bindingRev: 1 };
  const snapshot = {
    storeKey: "lunch",
    runId: "demo",
    cycles: { C: current },
    tables: { T1: table },
    bills: {},
  };
  const config = { clock: () => now, decide, observe: () => facts, ...options };
  let agent = createAgent(config);
  return {
    current,
    table,
    snapshot,
    get agent() {
      return agent;
    },
    set: (at) => (now = at),
    restart: () =>
      (agent = createAgent({ ...config, checkpoint: JSON.parse(JSON.stringify(agent.checkpoint())) })),
    tick: (at, extra = {}) => agent.tick({ now: (now = at), snapshot, ...extra }),
    bill: (change = {}) => {
      current.bills = ["B"];
      return (snapshot.bills.B = {
        bill: "B",
        cycle: "C",
        binding: "confirmed",
        status: "ordered",
        sourceVersion: 1,
        verifiedAt: now,
        lines: [{ lineId: "I", marked: true, count: 1, orderedAt: 0 }],
        ...change,
      });
    },
  };
}
const click = (card) => ({ ...card, managerRef: "m1", role: "manager", storeKey: "lunch" });

test("A1 no preview side effects, no old tools or online fallback on missing adapter", async () => {
  const model = fixture({ decide: null });
  model.bill();
  assert.deepEqual(Object.keys(model.agent).sort(), ["ack", "checkpoint", "inspect", "tick"]);
  assert.equal(model.agent.inspect().counters.D, 0);
  const view = await model.tick(0);
  assert.equal(view.counters.D, 0);
  assert.equal(view.errors.at(-1).reason, "unavailable");
  assert.equal(view.advice.length, 0);
});

test("P3 local welcome survives ack, restart and expiry, never renews its review", async () => {
  const model = fixture();
  assert.equal((await model.tick(0)).reviews[0].dueAt, 60000);
  assert.equal((await model.tick(59999)).advice.length, 0);
  const view = await model.tick(60000);
  const input = click(view.advice[0]);
  assert.equal(input.dueAt, 180000);
  assert.equal(view.counters.D, 0);
  for (const bad of [
    { role: "employee" },
    { storeKey: "elsewhere" },
    { cycle: "wrong" },
    { bindingRev: 2 },
  ])
    assert.notEqual(model.agent.ack({ ...input, ...bad }).status, "accepted");
  assert.equal(model.agent.ack(input).status, "accepted");
  assert.equal(model.agent.ack(input).status, "duplicate");
  model.restart();
  assert.equal(model.agent.inspect().advice.length, 0);
  assert.equal((await model.tick(64000)).receipts.length, 1);
  model.set(105000);
  assert.equal(model.agent.inspect().advice.length, 0);
  assert.equal(model.agent.ack(input).status, "expired");
  assert.equal((await model.tick(180000)).reviews[0].state, "pending");
  assert.equal((await model.tick(600000)).changes.filter((change) => change.op === "pending").length, 1);
  assert.equal(model.current.greetedAt, undefined);
  model.current.greetedAt = 601000;
  assert.equal((await model.tick(601000)).reviews.length, 0);
});

test("A4/P3 E32 stale, E44 fresh marked, E47 delivery wins over same-tick deadlines and clicks", async () => {
  const inputs = [];
  const model = fixture({
    decide: (input) => {
      inputs.push(input);
      return decide(input);
    },
    rates: { D: 2 },
  });
  const bill = model.bill();
  bill.lines[0].marked = false;
  await model.tick(0);
  assert.equal((await model.tick(720000)).reviews[0].state, "pending");
  Object.assign(bill, { verifiedAt: 725000, sourceVersion: 2, eventId: "E44" });
  bill.lines[0].marked = true;
  const view = await model.tick(725000);
  const card = view.advice[0];
  assert.equal(card.action, "chase");
  assert.equal(card.dueAt, 1025000);
  assert.equal(card.expiresAt, 770000);
  assert.ok(card.evidence.includes("E44"));
  assert.equal(view.counters.V, 0);
  assert.equal(view.counters.cost, 2);
  await model.tick(729000, { events: [{ eventId: "E44" }] });
  assert.equal(inputs.length, 1);
  assert.deepEqual(Object.keys(inputs[0]).sort(), [
    "action",
    "after",
    "evidence",
    "marked",
    "waitSeconds",
  ]);
  bill.lines[0].confirmedServed = 1;
  const cleared = await model.tick(745000);
  assert.equal(cleared.advice.length, 0);
  assert.equal(model.agent.ack(click(card)).status, "expired");
  assert.equal((await model.tick(1025000)).reviews.length, 0);
  assert.equal(cleared.changes.at(-2).op, "withdraw");
});

test("A4/A6 delayed text cannot revive old binding, interrupted request never replays", async () => {
  const waiting = Promise.withResolvers();
  const model = fixture({ decide: (input) => waiting.promise.then(() => decide(input)) });
  model.bill();
  const old = model.tick(0);
  assert.equal(model.agent.inspect().requests[0].status, "sent");
  const restored = createAgent({ clock: () => 5, checkpoint: model.agent.checkpoint(), decide });
  const view = await restored.tick({ snapshot: model.snapshot });
  assert.equal(view.counters.D, 1);
  assert.equal(view.requests[0].status, "interrupted");
  assert.equal(view.advice.length, 0);
  model.table.bindingRev++;
  model.current.bills = [];
  await model.tick(5);
  waiting.resolve();
  assert.equal((await old).advice.length, 0);
  assert.equal(model.agent.inspect().requests[0].status, "stale");
});

test("P3 same store enforcement, revoked access and versioned payment reversal", async () => {
  const model = fixture();
  const bill = model.bill({ lines: [], status: "checkout_reversed" });
  const view = await model.tick(0);
  assert.equal(view.advice[0].action, "payment");
  assert.equal(
    (await model.tick(1, { snapshot: { ...model.snapshot, storeKey: "other" } })).errors.at(-1).reason,
    "scope",
  );
  bill.status = "checked_out";
  const cleared = await model.tick(60000);
  assert.equal(cleared.reviews.length, 0);
  assert.ok(!cleared.changes.some((change) => change.op === "pending"));
  bill.status = "checkout_reversed";
  assert.equal((await model.tick(61000)).advice[0].version, 2);
  const denied = await model.tick(62000, { authorized: false });
  assert.equal(denied.advice.length, 0);
  assert.equal(model.agent.ack(click(view.advice[0])).status, "denied");
  assert.equal((await model.tick(70000)).counters.D, 2);
});

test("A7 offline, display, rollback, recovery, invalid answer and capped local backoff", async () => {
  const model = fixture({ decide: () => ({ action: "dispatch", tool: "write" }) });
  let at = 0;
  for (const delay of [5, 10, 20, 40, 80, 160, 300, 300]) {
    const view = await model.tick(at, { online: false, screen: false });
    assert.equal(view.backoff.network.delay, delay * 1000);
    assert.equal(view.backoff.screen.delay, delay * 1000);
    at += delay * 1000;
  }
  assert.equal((await model.tick(1)).authorized, false);
  model.bill({ verifiedAt: at });
  const result = await model.tick(at, { online: true, screen: true });
  assert.equal(result.requests.at(-1).status, "invalid");
  assert.equal(result.advice.length, 0);
  assert.ok(!JSON.stringify(model.agent.checkpoint()).includes("dispatch"));
});
