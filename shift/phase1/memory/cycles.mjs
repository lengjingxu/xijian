export function problem(state, event, reason, status = "conflict") {
  const { eventId, cycle, bill, tableKey } = event;
  state.issues.push({ eventId, cycle, bill, tableKey, reason, status });
  return status;
}
export function touch(cycle, event, binding = false) {
  if (binding) cycle.bindingRev++;
  cycle.rev = Math.max(cycle.rev, event.seq);
  cycle.evidence.push(event.eventId);
}
function enroll(state, event) {
  const visit = event.visit ?? "visit:" + event.eventId;
  return (state.visits[visit] ??= {
    visit,
    arrivedAt: event.occurredAt,
    cycles: [],
  });
}
function available(state, key, at) {
  return (
    key &&
    !Object.values(state.occupancies).some(
      (item) => item.tableKey === key && (item.to === null || item.to > at),
    )
  );
}
function occupy(state, cycle, event, key, occupancy, at) {
  const table = (state.tables[key] ??= { tableKey: key });
  Object.assign(table, { cycle: cycle.cycle, occupancy });
  state.occupancies[occupancy] = {
    occupancy,
    tableKey: key,
    cycle: cycle.cycle,
    from: at,
    to: null,
    bindingRev: cycle.bindingRev,
    eventId: event.eventId,
  };
  cycle.occupancies.push(occupancy);
  cycle.tableKey ??= key;
}
function release(state, cycle, key, at) {
  const table = state.tables[key];
  state.occupancies[table.occupancy].to = at;
  cycle.occupancies = cycle.occupancies.filter(
    (item) => item !== table.occupancy,
  );
  table.occupancy = null;
  table.cycle = null;
  table.bindingRev = cycle.bindingRev;
  if (cycle.tableKey === key)
    cycle.tableKey = state.occupancies[cycle.occupancies[0]]?.tableKey ?? null;
}
export function locationMatches(state, cycle, event) {
  const at = event.occurredAt ?? event.receivedAt;
  return (
    cycle &&
    cycle.state !== "ended" &&
    (event.bindingRev == null || cycle.bindingRev === event.bindingRev) &&
    cycle.occupancies.some((key) => {
      const segment = state.occupancies[key];
      return (
        segment.from <= at &&
        (!event.tableKey || event.tableKey === segment.tableKey) &&
        (!event.occupancy || event.occupancy === key)
      );
    })
  );
}
const fields = {
  greeting: "greetedAt",
  no_order: "noOrderAt",
  away: "awayAt",
  return: "returnedAt",
  departure: "departedAt",
  payment: "paidAt",
  cleanup: "cleanedAt",
  chase: "chasedAt",
};
const states = { away: "away", return: "seated", departure: "departed" };
export function service(state, event) {
  const { kind, tableKey, eventId } = event;
  const at = event.occurredAt ?? event.receivedAt;
  const occupancy = event.occupancy ?? "occ:" + eventId;
  if (kind === "host_confirmed_visit") {
    enroll(state, event);
    return "accepted";
  }
  const cycle = state.cycles[event.cycle];
  if (kind === "host_confirmed_seating") {
    if (
      !event.cycle ||
      cycle ||
      !available(state, tableKey, at) ||
      state.occupancies[occupancy]
    )
      return problem(state, event, "seating_conflict");
    const visit = enroll(state, event);
    visit.cycles.push(event.cycle);
    const next = (state.cycles[event.cycle] = {
      cycle: event.cycle,
      visit: visit.visit,
      state: "seated",
      seatedAt: event.occurredAt,
      startedAt: at,
      endedAt: null,
      occupancies: [],
      bindingRev: 0,
      rev: 0,
      evidence: [],
      facts: {},
      presenceAt: at,
      ...Object.fromEntries(Object.values(fields).map((key) => [key, null])),
    });
    touch(next, event, true);
    occupy(state, next, event, tableKey, occupancy, at);
    return "accepted";
  }
  if (!cycle || cycle.state === "ended")
    return problem(state, event, "inactive_cycle", "stale");
  if (kind === "manager_confirmed_move" || kind === "manager_confirmed_join") {
    const move = kind === "manager_confirmed_move";
    const target = event.to ?? tableKey;
    const prior = state.tables[event.from];
    if (
      (move &&
        (prior?.cycle !== event.cycle ||
          state.occupancies[prior.occupancy].from > at)) ||
      !available(state, target, at) ||
      state.occupancies[occupancy] ||
      at < cycle.startedAt ||
      (event.bindingRev != null && event.bindingRev !== cycle.bindingRev) ||
      (event.bill &&
        !state.bindings.some(
          (link) =>
            link.bill === event.bill &&
            link.cycle === event.cycle &&
            link.to === null,
        ))
    )
      return problem(state, event, "invalid_transition");
    touch(cycle, event, true);
    if (move) release(state, cycle, event.from, at);
    occupy(state, cycle, event, target, occupancy, at);
    for (const link of state.bindings) {
      if (
        link.to === null &&
        link.cycle === event.cycle &&
        state.bills[link.bill].tableKey === target
      )
        link.confirmedTable = target;
    }
    return "accepted";
  }
  if (!locationMatches(state, cycle, event))
    return problem(state, event, "wrong_occupancy", "stale");
  if (kind === "visual_observation") {
    const { capturedAt, device, boot, regionRev, frameSeq, cropDigest } = event;
    const segment = state.occupancies[event.occupancy];
    if (
      !segment ||
      !device ||
      !boot ||
      !frameSeq ||
      !regionRev ||
      !cropDigest ||
      event.bindingRev !== cycle.bindingRev ||
      capturedAt == null ||
      capturedAt < segment.from ||
      capturedAt > event.receivedAt ||
      capturedAt + 45000 <= event.receivedAt ||
      capturedAt < cycle.presenceAt ||
      tableKey !== segment.tableKey
    )
      return problem(state, event, "invalid_observation", "stale");
    const prior = segment.observation;
    if (
      prior &&
      (prior.capturedAt >= capturedAt ||
        prior.regionRev > regionRev ||
        (prior.boot === boot && prior.frameSeq >= frameSeq))
    )
      return "stale";
    if (event.visible && event.seated && cycle.state === "departed")
      cycle.presenceConflict = true;
    segment.observation = {
      capturedAt,
      device,
      boot,
      frameSeq,
      cropDigest,
      regionRev,
      eventId,
      validUntil: capturedAt + 45000,
      bindingRev: event.bindingRev,
      visible: event.visible === true,
      seated: event.visible ? (event.seated ?? null) : null,
      residue: event.visible ? (event.residue ?? null) : null,
    };
    touch(cycle, event);
    return "accepted";
  }
  if (kind === "manager_confirmed_unlink") {
    if (!tableKey || cycle.occupancies.length < 2)
      return problem(state, event, "invalid_unlink");
    touch(cycle, event, true);
    release(state, cycle, tableKey, at);
    return "accepted";
  }
  if (kind === "manager_ended_cycle") {
    if (
      at < cycle.presenceAt ||
      cycle.occupancies.some((key) => state.occupancies[key].from > at) ||
      state.bindings.some(
        (link) => link.cycle === event.cycle && link.from > at,
      )
    )
      return problem(state, event, "late_end", "stale");
    touch(cycle, event, true);
    for (const key of cycle.occupancies)
      release(state, cycle, state.occupancies[key].tableKey, at);
    for (const link of state.bindings)
      if (link.cycle === event.cycle && link.to === null) link.to = at;
    cycle.state = "ended";
    cycle.endedAt = at;
    return "accepted";
  }
  const action = kind.slice("manager_confirmed_".length);
  const field = fields[action];
  if (!field) return "ignored";
  if (states[action]) {
    if (at < cycle.presenceAt) return "stale";
    if (
      cycle.presenceAt === at &&
      cycle.state !== states[action] &&
      cycle.presenceEvent
    )
      return problem(state, event, "presence_conflict");
    cycle.presenceConflict = false;
    cycle.presenceAt = at;
    cycle.presenceEvent = eventId;
    cycle.state = states[action];
    if (action === "return") {
      cycle.awayAt = null;
      cycle.departedAt = null;
      cycle.cleanedAt = null;
    }
  } else if ((cycle.facts[action]?.at ?? -1) > at) return "stale";
  cycle[field] = event.occurredAt;
  cycle.facts[action] = {
    eventId,
    at,
    occurredAt: event.occurredAt,
    validUntil: at + 45000,
    seq: event.seq,
  };
  touch(cycle, event);
  return "accepted";
}
