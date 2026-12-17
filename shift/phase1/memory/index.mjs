import { openLedger } from "./ledger.mjs";
import { id, instant, normalize, businessDay } from "./events.mjs";
import { problem, service } from "./cycles.mjs";

export { businessDay };

function apply(state, event) {
  if (event.kind === "receipt_conflict")
    return problem(state, event, "receipt_conflict");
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
    for (const key of cycle.occupancies)
      state.tables[state.occupancies[key].tableKey].bindingRev =
        cycle.bindingRev;
    cycle.orderKnown = cycle.facts.no_order ? false : null;
    cycle.bills = [];
    cycle.lines = [];
    cycle.paymentVerified = !!cycle.facts.payment;
    cycle.paymentReview = false;
    cycle.conflict = state.issues.some(
      (issue) => issue.cycle === cycle.cycle && issue.status === "conflict",
    );
    for (const fact of Object.values(cycle.facts))
      fact.fresh = state.clockTrusted && now < fact.validUntil;
  }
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
