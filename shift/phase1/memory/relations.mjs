import { locationMatches, problem, touch } from "./cycles.mjs";
import { links, freeze } from "./orders.mjs";
import { round } from "./events.mjs";

function lineOf(bill, lineId) {
  return bill?.lines.find((line) => line.lineId === lineId);
}
function activeLinks(state, bill, lineId) {
  return links(state, bill).filter(
    (link) => !link.lineId || link.lineId === lineId,
  );
}
function addLink(state, cycle, event, bill, lineId, qty) {
  state.bindings.push({
    cycle: cycle.cycle,
    bill: bill.bill,
    lineId: lineId ?? null,
    qty: qty ?? null,
    from: event.occurredAt ?? event.receivedAt,
    to: null,
    rev: cycle.bindingRev,
    eventId: event.eventId,
    confirmedTable: bill.tableKey ?? null,
  });
}
function bind(state, cycle, bill, event) {
  const { lineId, qty } = event;
  const line = lineOf(bill, lineId);
  const related = links(state, bill.bill);
  if (event.kind === "manager_confirmed_unbinding") {
    const targets = related.filter(
      (link) =>
        link.cycle === cycle.cycle && (!lineId || link.lineId === lineId),
    );
    const at = event.occurredAt ?? event.receivedAt;
    if (!targets.length || targets.some((link) => link.from > at))
      return problem(state, event, "unknown_link");
    for (const link of targets) link.to = at;
    touch(cycle, event, true);
    return "accepted";
  }
  const existing = activeLinks(state, bill.bill, lineId);
  if (
    existing.some(
      (link) =>
        link.cycle === cycle.cycle &&
        link.lineId === (lineId ?? null) &&
        link.qty === (qty ?? null),
    )
  )
    return "duplicate";
  if (
    (!lineId && (qty != null || related.length)) ||
    (lineId &&
      (!line ||
        line.stale ||
        existing.some((link) => !link.lineId || link.cycle === cycle.cycle) ||
        round(
          existing.reduce(
            (total, link) => total + (link.qty ?? line.activeQty),
            0,
          ) + (qty ?? line.activeQty),
        ) > line.activeQty ||
        qty === 0))
  )
    return problem(state, event, "allocation_conflict");
  if (
    state.bindings.some(
      (link) =>
        link.bill === bill.bill && state.cycles[link.cycle].state === "ended",
    )
  )
    return problem(state, event, "archived_bill");
  touch(cycle, event, true);
  addLink(state, cycle, event, bill, lineId, qty);
  return "accepted";
}
function serves(state, cycle, bill, line) {
  return round(
    state.deliveries
      .filter(
        (item) =>
          item.cycle === cycle && item.bill === bill && item.lineId === line,
      )
      .reduce((sum, item) => sum + item.qty, 0),
  );
}
function delivery(state, cycle, bill, event, line) {
  const link = activeLinks(state, bill.bill, event.lineId).find(
    (link) => link.cycle === cycle.cycle,
  );
  const at = event.occurredAt ?? event.receivedAt;
  if (
    !line ||
    !link ||
    link.from > at ||
    bill.frozen ||
    line.stale ||
    link.confirmedTable !== (bill.tableKey ?? null) ||
    state.lineage.some(
      (edge) => edge.fromBill === event.bill && edge.fromLine === event.lineId,
    )
  )
    return problem(state, event, "unconfirmed_line", "pending");
  const qty = event.qty ?? (line.activeQty === 1 ? 1 : null);
  if (
    !qty ||
    round(line.confirmedServed + qty) > line.activeQty ||
    round(serves(state, cycle.cycle, event.bill, line.lineId) + qty) >
      (link.qty ?? line.activeQty)
  )
    return problem(state, event, "excess_delivery");
  state.deliveries.push({
    cycle: cycle.cycle,
    bill: event.bill,
    lineId: line.lineId,
    qty,
    eventId: event.eventId,
    at: event.occurredAt,
  });
  line.confirmedServed = round(line.confirmedServed + qty);
  line.servedAt = event.occurredAt;
  touch(cycle, event);
  return "accepted";
}
function split(state, cycle, bill, event, line) {
  const targets = event.allocations ?? [];
  const fails = () => freeze(state, event, "unclear_split");
  const source = activeLinks(state, bill.bill, event.lineId);
  if (
    !line ||
    line.stale ||
    !targets.length ||
    source.length !== 1 ||
    source[0].cycle !== cycle.cycle ||
    (source[0].qty ?? line.activeQty) !== line.activeQty ||
    state.lineage.some(
      (edge) => edge.fromBill === bill.bill && edge.fromLine === event.lineId,
    )
  )
    return fails();
  const destinations = new Set();
  let total = 0,
    delivered = 0;
  for (const target of targets) {
    const next = state.bills[target.bill];
    const dest = lineOf(next, target.lineId);
    const key = JSON.stringify([target.bill, target.lineId]);
    if (
      !dest ||
      dest.stale ||
      next.frozen ||
      target.bill === bill.bill ||
      destinations.has(key) ||
      dest.confirmedServed ||
      !target.qty ||
      dest.activeQty !== target.qty ||
      dest.unit !== line.unit ||
      dest.sku !== line.sku ||
      (target.cycle && target.cycle !== cycle.cycle) ||
      target.deliveredQty > target.qty ||
      state.lineage.some(
        (edge) =>
          (edge.fromBill === target.bill && edge.fromLine === target.lineId) ||
          (edge.bill === target.bill && edge.lineId === target.lineId),
      ) ||
      activeLinks(state, target.bill, target.lineId).some(
        (link) =>
          link.cycle !== cycle.cycle ||
          (link.qty != null && link.qty !== target.qty),
      )
    )
      return fails();
    destinations.add(key);
    total += target.qty;
    delivered += target.deliveredQty ?? 0;
  }
  if (
    round(total) !== line.activeQty ||
    round(delivered) !== line.confirmedServed
  )
    return fails();
  touch(cycle, event, true);
  for (const target of targets) {
    const next = state.bills[target.bill];
    const dest = lineOf(next, target.lineId);
    if (!activeLinks(state, target.bill, target.lineId).length)
      addLink(state, cycle, event, next, target.lineId, target.qty);
    state.lineage.push({
      fromBill: bill.bill,
      fromLine: line.lineId,
      ...target,
      eventId: event.eventId,
    });
    if (target.deliveredQty) {
      dest.confirmedServed = target.deliveredQty;
      state.deliveries.push({
        cycle: cycle.cycle,
        bill: target.bill,
        lineId: target.lineId,
        qty: target.deliveredQty,
        eventId: event.eventId,
        at: null,
        inherited: true,
      });
    }
  }
  return "accepted";
}
export function relation(state, event) {
  const bill = state.bills[event.bill];
  if (!bill) return problem(state, event, "unknown_bill", "pending");
  const line = lineOf(bill, event.lineId);
  if (event.kind === "kitchen_done") {
    if (event.sourceVersion != null && event.sourceVersion < bill.sourceVersion)
      return "stale";
    if (!line || line.stale)
      return problem(state, event, "unknown_line", "pending");
    line.kitchen = "reported_done";
    for (const link of activeLinks(state, bill.bill, event.lineId))
      touch(state.cycles[link.cycle], event);
    return "accepted";
  }
  const cycle = state.cycles[event.cycle];
  if (!locationMatches(state, cycle, event))
    return problem(state, event, "inactive_binding", "stale");
  if (event.kind === "manager_confirmed_delivery")
    return delivery(state, cycle, bill, event, line);
  if (event.kind === "manager_confirmed_split")
    return split(state, cycle, bill, event, line);
  return bind(state, cycle, bill, event);
}

export function describe(state, now) {
  for (const table of Object.values(state.tables)) {
    if (table.validUntil && (!state.clockTrusted || now >= table.validUntil))
      table.showStatus = null;
  }
  for (const bill of Object.values(state.bills)) {
    const current = links(state, bill.bill);
    const changed = current.some(
      (link) => link.confirmedTable !== (bill.tableKey ?? null),
    );
    bill.binding = current.length
      ? changed
        ? "recheck"
        : "confirmed"
      : state.bindings.some((link) => link.bill === bill.bill)
        ? "closed"
        : "pending";
    bill.activeLineCount = 0;
    for (const line of bill.lines) {
      line.stale ||=
        !state.clockTrusted || now >= line.validUntil || !!bill.frozen;
      line.retired = line.activeQty === 0;
      line.superseded = state.lineage.some(
        (edge) => edge.fromBill === bill.bill && edge.fromLine === line.lineId,
      );
      line.active =
        !line.retired &&
        !line.superseded &&
        line.status !== "draft" &&
        bill.unionType !== "mother" &&
        !["cancelled", "refunded"].includes(bill.status);
      if (line.active) bill.activeLineCount++;
    }
  }
  for (const cycle of Object.values(state.cycles)) {
    const bound = state.bindings.filter(
      (link) => link.cycle === cycle.cycle && link.to === null,
    );
    cycle.bills = [...new Set(bound.map((link) => link.bill))];
    const orders = cycle.bills.map((key) => state.bills[key]);
    cycle.binding = orders.some((order) => order.binding === "recheck")
      ? "recheck"
      : orders.length
        ? "confirmed"
        : "pending";
    cycle.frozen =
      cycle.conflict ||
      cycle.binding === "recheck" ||
      orders.some((order) => order.frozen);
    const reversed = orders.some((order) => order.paymentReview);
    const confirmed =
      orders.length > 0 && orders.every((order) => order.settlement === "paid");
    cycle.paymentConflict = reversed && !!cycle.facts.payment;
    cycle.paymentVerified =
      !cycle.frozen && !reversed && (confirmed || cycle.paymentVerified);
    if (
      orders.some((order) =>
        ["ordered", "checked_out", "checkout_reversed"].includes(order.status),
      )
    )
      cycle.orderKnown = true;
    cycle.paymentReview =
      reversed ||
      (cycle.state === "departed" &&
        !cycle.paymentVerified &&
        cycle.orderKnown !== false);
    cycle.confirmedServed = 0;
    if (cycle.binding === "recheck") continue;
    for (const link of bound) {
      const bill = state.bills[link.bill];
      cycle.evidence = [...new Set([...cycle.evidence, ...bill.evidence])];
      for (const line of bill.lines) {
        if (!line.active || (link.lineId && link.lineId !== line.lineId))
          continue;
        const qty = link.qty ?? line.activeQty;
        const served = serves(state, cycle.cycle, bill.bill, line.lineId);
        if (qty > line.activeQty || served > qty) cycle.frozen = true;
        cycle.lines.push({
          ...line,
          servedAt:
            state.deliveries.findLast(
              (item) =>
                item.cycle === cycle.cycle &&
                item.bill === bill.bill &&
                item.lineId === line.lineId,
            )?.at ?? null,
          count: link.qty ?? line.count,
          retiredQty: link.qty == null ? line.retiredQty : 0,
          activeQty: qty,
          confirmedServed: served,
          remaining: qty === null || served > qty ? null : round(qty - served),
          stale: line.stale || cycle.frozen,
        });
      }
    }
    cycle.confirmedServed = round(
      cycle.lines.reduce((sum, line) => sum + line.confirmedServed, 0),
    );
  }
}
