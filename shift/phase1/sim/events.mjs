import messages from "./messages.json" with { type: "json" };

export const at = (time) => Date.parse("2026-12-16T" + time + "+08:00");
export const dayOf = (now) =>
  new Date(now + 4 * 3600000).toISOString().slice(0, 10);

function pick(row, fields) {
  return Object.fromEntries(
    fields
      .filter((key) => Object.hasOwn(row, key))
      .map((key) => [key, row[key]]),
  );
}

export function normalizeMessages(rows = messages) {
  return rows.map((row) => {
    const receivedAt = Date.parse(row.receivedAt);
    const event = pick(row, [
      "eventId",
      "kind",
      "bill",
      "cycle",
      "tableKey",
      "sourceVersion",
      "status",
      "lineId",
      "from",
      "to",
      "large",
      "refundKey",
      "originalBusinessDay",
      "refundBusinessDay",
    ]);
    if (row.lines)
      event.lines = row.lines.map((line) =>
        pick(line, [
          "lineId",
          "sku",
          "count",
          "kitchen",
          "marked",
          "servedAt",
          "retired",
        ]),
      );
    return {
      ...event,
      receivedAt,
      storeKey: "sim-store",
      businessDay: dayOf(receivedAt),
      env: "offline",
    };
  });
}

export function schedule(storeKey = "lunch") {
  const events = [];
  function add(
    time,
    kind,
    fields = {},
    eventId = "evt-" + (events.length + 1),
  ) {
    const receivedAt = typeof time === "number" ? time : at(time);
    const event = {
      env: "offline",
      storeKey,
      businessDay: dayOf(receivedAt),
      receivedAt,
      occurredAt: receivedAt,
      eventId,
      kind,
      ...fields,
    };
    events.push(event);
    return event;
  }
  const seat = (time, tableKey, cycle) =>
    add(time, "host_confirmed_seating", { tableKey, cycle });
  const bind = (time, tableKey, cycle, bill) =>
    add(time, "manager_confirmed_binding", { tableKey, cycle, bill });
  const order = (time, tableKey, bill, sourceVersion, lines, id) =>
    add(
      time,
      "order_snapshot",
      { tableKey, bill, sourceVersion, status: "ordered", lines },
      id,
    );
  const ack = (time, cycle, id) =>
    add(time, "manager_ack", { cycle, managerRef: "m1", role: "manager" }, id);
  return { events, add, seat, bind, order, ack };
}

export function dish(lineId, orderedAt, marked = false) {
  return {
    lineId,
    orderedAt: at(orderedAt),
    sku: "S1",
    count: 1,
    unit: "份",
    marked,
    kitchen: marked ? "reported_done" : "unknown",
    servedAt: null,
  };
}
