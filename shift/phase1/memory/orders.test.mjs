import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemory } from "./index.mjs";

const dinner = Date.parse("2026-12-16T23:42:00+08:00");
const seat = { kind: "host_confirmed_seating", cycle: "C1", tableKey: "T1" };
const line = { lineId: "L1", sku: "food", count: 1, marked: false };
const second = { ...line, lineId: "L2" };
const order = {
  kind: "order_snapshot",
  bill: "B",
  sourceVersion: 1,
  tableKey: "T1",
  status: "ordered",
  lines: [line, second],
};
const bind = {
  kind: "manager_confirmed_binding",
  bill: "B",
  tableKey: "T1",
  cycle: "C1",
};
const delivery = {
  kind: "manager_confirmed_delivery",
  bill: "B",
  cycle: "C1",
  lineId: "L1",
};
const next = {
  ...order,
  sourceVersion: 2,
  lines: [{ ...line, kitchen: "reported_done", marked: true }, second],
};
function setup(context) {
  let now = dinner,
    seq = 0;
  const memory = createMemory({ clock: () => now, storeKey: "sim-store" });
  context.after(() => memory.close());
  function send(input, at = now + 1) {
    now = at;
    return memory.ingest({ eventId: "s" + ++seq, receivedAt: now, ...input })
      .status;
  }
  return {
    memory,
    send,
    snap: memory.snapshot,
    at: (time) => {
      now = time;
      return memory.snapshot();
    },
  };
}

test("17 projections, duplicate s02, late s09, independent delivery, reversal and refund after 04:00", (context) => {
  const { memory, send, snap } = setup(context);
  send(seat);
  assert.equal(snap().cycles.C1.orderKnown, null);
  send(order);
  assert.equal(snap().bills.B.binding, "pending");
  send(bind);
  assert.equal(
    send({ ...order, eventId: "s2", expect: { answer: "bad" } }),
    "duplicate",
  );
  assert.equal(snap().cycles.C1.lines.length, 2);
  send(next);
  assert.equal(snap().cycles.C1.confirmedServed, 0);
  send(delivery);
  assert.equal(snap().cycles.C1.confirmedServed, 1);
  send({ ...next, sourceVersion: 3, tableKey: "T2" }, dinner + 1200000);
  assert.equal(snap().bills.B.binding, "recheck");
  assert.equal(snap().tables.T1.cycle, "C1");
  send({
    kind: "manager_confirmed_move",
    from: "T1",
    to: "T2",
    bill: "B",
    cycle: "C1",
  });
  send({ ...seat, cycle: "C2" });
  assert.equal(send(next), "stale");
  assert.equal(snap().tables.T2.cycle, "C1");
  assert.equal(snap().cycles.C2.orderKnown, null);
  send({
    kind: "order_header_only",
    sourceVersion: 4,
    bill: "B",
    tableKey: "T2",
    large: true,
  });
  assert.equal(snap().bills.B.lines.length, 2);
  assert.ok(snap().bills.B.lines.every((line) => line.stale));
  assert.equal(snap().intents[0].kind, "detail_by_id");
  send({
    ...next,
    kind: "detail_snapshot",
    sourceVersion: 4,
    tableKey: "T2",
    lines: [
      { ...next.lines[0], servedAt: null },
      { ...second, retired: true },
    ],
  });
  assert.equal(snap().bills.B.activeLineCount, 1);
  assert.equal(snap().cycles.C1.confirmedServed, 1);
  for (const [version, status] of [
    [5, "checked_out"],
    [6, "checkout_reversed"],
    [7, "checked_out"],
  ]) {
    send({ kind: "order_status", bill: "B", status, sourceVersion: version });
    assert.equal(snap().cycles.C1.paymentReview, version === 6);
    assert.equal(snap().cycles.C1.paymentVerified, version !== 6);
    assert.equal(snap().tables.T2.cycle, "C1");
  }
  send({ kind: "manager_ended_cycle", cycle: "C1", tableKey: "T2" });
  const old = snap().cycles;
  send(
    { kind: "refund_status", bill: "B", refundKey: "R", status: "confirmed" },
    dinner + 16200000,
  );
  const state = snap();
  assert.equal(state.refunds.R.originalBusinessDay, "2026-12-16");
  assert.equal(state.refunds.R.refundBusinessDay, "2026-12-17");
  assert.deepEqual(state.cycles, old);
  assert.equal(state.tables.T2.cycle, null);
  assert.equal(state.lastSeq, 16);
  assert.equal(state.duplicates, 1);
  assert.deepEqual(memory.rebuild(), state);
});

test("P1 same receipt or same version with changed contents freezes until verified detail", (context) => {
  const { send, snap } = setup(context);
  send(seat);
  send(order);
  send(bind);
  send(next);
  const original = snap().cycles.C1.rev;
  assert.equal(send(next), "duplicate");
  assert.equal(snap().cycles.C1.rev, original);
  const changed = { ...next, status: "checked_out" };
  assert.equal(send({ ...changed, eventId: "s4" }), "conflict");
  assert.equal(snap().cycles.C1.frozen, true);
  assert.equal(send({ ...next, kind: "detail_snapshot" }), "accepted");
  assert.equal(snap().cycles.C1.frozen, false);
  assert.equal(send(changed), "conflict");
  assert.equal(snap().cycles.C1.paymentVerified, false);
  assert.equal(snap().issues.length, 2);
  assert.equal(snap().intents.length, 2);
});

test("P1 missing versions, gap, partial detail, overlapping fields and failed pagination", (context) => {
  const { send, snap } = setup(context);
  send({ kind: "sync_watermark", syncedCheckoutTime: dinner });
  send(order);
  send(next);
  assert.equal(snap().bills.B.settlement, "unknown");
  assert.equal(send({ ...next, sourceVersion: null }), "pending");
  assert.equal(send({ ...next, sourceVersion: 4 }), "pending");
  assert.equal(snap().bills.B.sourceVersion, 2);
  assert.equal(
    send({ ...next, kind: "detail_snapshot", sourceVersion: 4 }),
    "accepted",
  );
  send({ ...next, sourceVersion: 5, coverage: "partial", lines: [line] });
  assert.equal(snap().bills.B.lines.length, 2);
  assert.equal(
    send({
      ...next,
      kind: "detail_snapshot",
      sourceVersion: 5,
      tableKey: "T2",
    }),
    "conflict",
  );
  send({ ...next, kind: "detail_snapshot", sourceVersion: 5, lines: [line] });
  assert.equal(snap().bills.B.lines[1].stale, true);
  send({ kind: "sync_page", partition: "p", cursor: "A", success: true });
  send({ kind: "sync_page", partition: "p", cursor: "B", success: false });
  assert.equal(snap().cursors.p.cursor, "A");
  assert.equal(snap().cursors.p.complete, false);
});

test("P2 one bill allocated across cycles, weight, batches, partial retirement and independent delivery", (context) => {
  const { send, snap } = setup(context);
  send(seat);
  send({ ...seat, cycle: "C2", tableKey: "T2" });
  send({
    ...order,
    lines: [
      { ...line, unit: "kg", count: 1.5, retiredQty: 0.2, batch: "a" },
      { ...second, batch: "b" },
    ],
  });
  send({ ...bind, lineId: "L1", qty: 0.9 });
  send({ ...bind, lineId: "L1", qty: 0.4, cycle: "C2", tableKey: "T2" });
  send({ ...bind, lineId: "L2" });
  send({ ...delivery, qty: 0.2 });
  send({ ...delivery, qty: 0.1 });
  assert.equal(snap().cycles.C1.lines[0].remaining, 0.6);
  assert.equal(snap().cycles.C1.lines[1].batch, "b");
  assert.equal(snap().cycles.C2.lines[0].remaining, 0.4);
  assert.equal(snap().cycles.C2.lines[0].confirmedServed, 0);
  assert.equal(send({ ...delivery, qty: 0.7 }), "conflict");
  assert.equal(snap().bills.B.lines[0].confirmedServed, 0.3);
  assert.equal(
    send({ ...order, bill: "outside", type: "delivery" }),
    "ignored",
  );
  assert.equal(snap().bills.outside, undefined);
});

test("P2 explicit split conserves quantity and transfers only allocated evidence to leaves", (context) => {
  const { send, snap } = setup(context);
  send(seat);
  send({ ...order, bill: "mother", unionType: "mother", children: ["B"] });
  send({ ...bind, bill: "mother" });
  send({ ...order, unionType: "child", lines: [{ ...line, count: 3 }] });
  send(bind);
  send({ ...delivery, qty: 1 });
  send({ ...order, bill: "X", lines: [line] });
  send({ ...order, bill: "Y", lines: [{ ...line, count: 2 }] });
  const split = {
    kind: "manager_confirmed_split",
    cycle: "C1",
    bill: "B",
    lineId: "L1",
    allocations: [
      { bill: "X", lineId: "L1", qty: 1, deliveredQty: 1 },
      { bill: "Y", lineId: "L1", qty: 2 },
    ],
  };
  assert.equal(send(split), "accepted");
  const cycle = snap().cycles.C1;
  assert.deepEqual(
    cycle.lines.map((item) => [item.bill, item.count, item.confirmedServed]),
    [
      ["X", 1, 1],
      ["Y", 2, 0],
    ],
  );
  assert.equal(snap().lineage.length, 2);
  assert.equal(send({ ...split, allocations: [] }), "conflict");
  assert.equal(snap().cycles.C1.frozen, true);
  assert.equal(snap().lineage.length, 2);
});

test("line freshness uses original sample and payment axis cannot renew it", (context) => {
  const { send, at } = setup(context);
  send({ ...order, occurredAt: dinner });
  send(
    {
      kind: "order_status",
      sourceVersion: 2,
      bill: "B",
      status: "checked_out",
    },
    dinner + 200000,
  );
  assert.equal(at(dinner + 299999).bills.B.lines[0].stale, false);
  assert.equal(at(dinner + 300000).bills.B.lines[0].stale, true);
});
test("P1 partial contradiction freezes, omitted rows need consistent detail to recover", (context) => {
  const { send, snap } = setup(context);
  send(order);
  send({ ...next, coverage: "partial", lines: [line] });
  assert.equal(send({ ...next, kind: "detail_snapshot" }), "conflict");
  assert.equal(
    send({ ...next, kind: "detail_snapshot", reconciled: true }),
    "accepted",
  );
  assert.equal(send({ ...next, sourceVersion: 3, lines: [line] }), "pending");
  assert.equal(
    send({ ...order, kind: "detail_snapshot", sourceVersion: 3 }),
    "accepted",
  );
  assert.equal(snap().bills.B.frozen, null);
});

test("P2 retirement cannot silently exceed allocated quantities or create lineage cycles", (context) => {
  const { send, snap } = setup(context);
  send(seat);
  send({ ...seat, cycle: "C2", tableKey: "T2" });
  send(order);
  send({ ...bind, lineId: "L1", qty: 0.5 });
  send({ ...bind, cycle: "C2", tableKey: "T2", lineId: "L1", qty: 0.5 });
  assert.equal(
    send({ ...next, lines: [{ ...line, retiredQty: 0.2 }, second] }),
    "conflict",
  );
  assert.equal(snap().cycles.C1.frozen, true);
  assert.equal(snap().cycles.C2.frozen, true);
  send({ ...order, bill: "X", children: ["Y"] });
  assert.equal(send({ ...order, bill: "Y", children: ["X"] }), "conflict");
});
test("host aliases retain timestamps, decimal delivery quantities and source watermark", (context) => {
  const { send, snap } = setup(context);
  send(seat);
  send({
    kind: "manager_confirmed_reception",
    cycle: "C1",
    occurredAt: dinner + 1,
  });
  assert.equal(
    send({ kind: "manager_confirmed_union", cycle: "C1", to: "T2" }),
    "accepted",
  );
  send({ ...order, lines: [{ ...line, count: 2, batch: 7 }] });
  send(bind);
  send({ ...delivery, count: 0.75 });
  send({ kind: "sync_progress", syncedCheckoutTime: dinner });
  const state = snap();
  assert.equal(state.cycles.C1.greetedAt, dinner + 1);
  assert.equal(state.cycles.C1.lines[0].batch, "7");
  assert.equal(state.cycles.C1.lines[0].remaining, 1.25);
  assert.equal(state.watermarks["sim-store"], dinner);
});
