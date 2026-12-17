import { openLedger } from "./ledger.mjs";
import { id, instant, normalize, businessDay } from "./events.mjs";
import { problem, service } from "./cycles.mjs";

import { order, adjustment, progress, freeze } from "./orders.mjs";
import { relation, describe } from "./relations.mjs";
export { businessDay };
export { mapMeituan } from "./meituan.mjs";

function apply(state, event) {
  if (event.kind === "receipt_conflict")
    return freeze(state, event, "receipt_conflict");
  if (event.kind.startsWith("order_") || event.kind === "detail_snapshot")
    return order(state, event);
  if (event.kind === "refund_status") return adjustment(state, event);
  if (event.kind.startsWith("sync_") || event.kind === "table_status")
    return progress(state, event);
  if (
    [
      "manager_confirmed_binding",
      "manager_confirmed_unbinding",
      "manager_confirmed_delivery",
      "manager_confirmed_split",
      "kitchen_done",
    ].includes(event.kind)
  )
    return relation(state, event);
  return service(state, event);
}

function project(events) {
  const state = {
    visits: {},
    tables: {},
    cycles: {},
    occupancies: {},
    bills: {},
    refunds: {},
    bindings: [],
    lineage: [],
    deliveries: [],
    issues: [],
    intents: [],
    cursors: {},
    watermarks: {},
    lastReceivedAt: 0,
  };
  const positions = new Map();
  const effective = [];
  const invalid = new Set();
  for (const event of events) {
    state.lastReceivedAt = Math.max(state.lastReceivedAt, event.receivedAt);
    let position = effective.length;
    if (event.supersedesId) {
      const previous = positions.get(event.supersedesId);
      const prior = effective[previous];
      if (
        !prior ||
        prior.eventId !== event.supersedesId ||
        [
          "source",
          "sourceScope",
          "kind",
          "cycle",
          "bill",
          "lineId",
          "refundKey",
        ].some((key) => event[key] !== prior[key])
      ) {
        invalid.add(event.eventId);
      } else position = previous;
    }
    positions.set(event.eventId, position);
    effective[position] = event;
  }
  for (const event of effective) {
    const status = invalid.has(event.eventId)
      ? problem(state, event, "invalid_correction")
      : apply(state, event);
    if (event.seq === events.length) state.lastStatus = status;
  }
  return state;
}

function view(state, scope, now) {
  Object.assign(state, scope, { now, businessDay: businessDay(now) });
  for (const cycle of Object.values(state.cycles)) {
    cycle.occupancy = state.tables[cycle.tableKey]?.occupancy ?? null;
    for (const key of cycle.occupancies) {
      const segment = state.occupancies[key];
      const table = state.tables[segment.tableKey];
      table.bindingRev = cycle.bindingRev;
      const observation = segment.observation;
      if (
        observation &&
        state.clockTrusted &&
        observation.validUntil > now &&
        observation.bindingRev === cycle.bindingRev &&
        observation.capturedAt >= cycle.presenceAt
      ) {
        table.observation = observation;
      }
    }
    cycle.orderKnown = cycle.facts.no_order ? false : null;
    cycle.bills = [];
    cycle.lines = [];
    cycle.paymentVerified = !!cycle.facts.payment;
    cycle.paymentReview = false;
    cycle.conflict =
      !!cycle.presenceConflict ||
      state.issues.some(
        (issue) => issue.cycle === cycle.cycle && issue.status === "conflict",
      );
    for (const fact of Object.values(cycle.facts))
      fact.fresh = state.clockTrusted && now < fact.validUntil;
  }
  describe(state, now);
  return state;
}

export function createMemory({
  path = ":memory:",
  storeKey = "lunch",
  runId = "demo",
  clock = Date.now,
} = {}) {
  const scope = {
    env: "offline",
    storeKey: id(storeKey),
    runId: id(runId),
    zone: "Asia/Shanghai",
    schemaVersion: 1,
    dayRev: 1,
  };
  const ledger = openLedger({ path, storeKey, runId, project });
  function snapshot() {
    const now = instant(clock());
    return view(ledger.snapshot(now), scope, now);
  }
  return {
    ingest(input) {
      let event;
      try {
        event = normalize(input, scope, clock);
      } catch (error) {
        return {
          status: "rejected",
          eventId: null,
          seq: null,
          reason:
            error instanceof TypeError && /^[a-z_]+$/.test(error.message)
              ? error.message
              : "invalid_input",
        };
      }
      return ledger.append(event);
    },
    snapshot,
    history: ledger.history,
    rebuild() {
      ledger.rebuild();
      return snapshot();
    },
    saveAgent: ledger.saveAgent,
    loadAgent: ledger.loadAgent,
    close: ledger.close,
  };
}
