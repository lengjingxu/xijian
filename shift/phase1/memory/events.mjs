import { digest } from "./ledger.mjs";

const kinds = new Set([
  "host_confirmed_visit",
  "host_confirmed_seating",
  "manager_ended_cycle",
  ...[
    "binding",
    "move",
    "join",
    "unlink",
    "split",
    "unbinding",
    "delivery",
    "greeting",
    "no_order",
    "away",
    "return",
    "departure",
    "payment",
    "cleanup",
    "chase",
  ].map((action) => "manager_confirmed_" + action),
  "order_snapshot",
  "order_header_only",
  "detail_snapshot",
  "order_status",
  "refund_status",
  "kitchen_done",
  "table_status",
  "sync_watermark",
  "sync_page",
  "visual_observation",
]);
export function check(condition, reason = "invalid_input") {
  if (!condition) throw new TypeError(reason);
}
export function id(value) {
  check(
    typeof value === "string" &&
      /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) &&
      !(value in Object.prototype) &&
      !value.startsWith("collision:"),
    "invalid_id",
  );
  return value;
}
export function instant(value) {
  const time =
    typeof value === "string" && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(value)
      ? Date.parse(value)
      : value;
  check(
    Number.isSafeInteger(time) && time >= 0 && time <= 253402214400000,
    "invalid_time",
  );
  return time;
}
export function businessDay(time) {
  return new Date(instant(time) + 4 * 3600000).toISOString().slice(0, 10);
}
export const round = (value) => Math.round(value * 1e6) / 1e6;
function quantity(value) {
  check(
    Number.isFinite(value) &&
      value >= 0 &&
      value < 1e8 &&
      round(value) === value,
    "invalid_quantity",
  );
  return value;
}
function select(input, names, validate = id) {
  const result = {};
  for (const key of names.split(" "))
    if (input[key] != null) result[key] = validate(input[key]);
  return result;
}
function flag(value) {
  check(typeof value === "boolean");
  return value;
}
function line(input) {
  const result = {
    lineId: id(input.lineId),
    ...select(input, "sku parentItemNo kitchen serving status"),
    ...select(input, "batch", (value) => id(String(value))),
    ...select(input, "marked retired", flag),
    ...select(input, "count retiredQty", quantity),
    ...select(input, "orderedAt calledAt modifiedAt", instant),
  };
  if (input.unit != null) {
    check(
      typeof input.unit === "string" &&
        /^[a-zA-Z0-9一-龥]{1,12}$/.test(input.unit),
    );
    result.unit = input.unit;
  }
  check((result.retiredQty ?? 0) <= (result.count ?? 0));
  return result;
}
function allocation(input, fallbackLine) {
  return {
    bill: id(input.bill),
    lineId: id(input.lineId ?? fallbackLine),
    ...select(input, "cycle"),
    ...select(input, "qty deliveredQty", quantity),
  };
}
function day(value) {
  check(
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      new Date(value).toISOString().startsWith(value),
  );
  return value;
}
export function normalize(input, scope, clock) {
  for (const key of [
    "env",
    "storeKey",
    "runId",
    "schemaVersion",
    "zone",
    "dayRev",
  ]) {
    check(
      input[key] === undefined || input[key] === scope[key],
      "scope_mismatch",
    );
  }
  const name = id(input.kind).replaceAll(".", "_");
  const aliases = {
    manager_confirmed_reception: "manager_confirmed_greeting",
    sync_progress: "sync_watermark",
    manager_confirmed_union: "manager_confirmed_join",
  };
  const kind = aliases[name] ?? name;
  check(kinds.has(kind), "unknown_kind");
  const eventId = id(input.eventId);
  const data =
    input.payload == null
      ? input
      : Object.create(input.payload, Object.getOwnPropertyDescriptors(input));
  const receivedAt = instant(input.receivedAt ?? clock());
  const occurredAt =
    input.occurredAt == null ? null : instant(input.occurredAt);
  check(occurredAt === null || occurredAt <= receivedAt, "future_fact");
  const manual = kind.startsWith("manager_") || kind.startsWith("host_");
  const defaults = {
    visual_observation: "sim.vision",
    kitchen_done: "sim.kitchen",
  };
  const source = id(
    input.source ?? defaults[kind] ?? (manual ? "sim.host" : "sim.pos"),
  );
  check(/^sim(?:[._-]|$)/.test(source), "offline_only");
  if (manual)
    check(
      !["sim.pos", "sim.meituan", "sim.vision", "sim.kitchen"].includes(source),
      "invalid_authority",
    );
  if (data.coverage != null)
    check(
      ["full", "partial", "header"].includes(data.coverage),
      "invalid_coverage",
    );
  const fact = {
    kind,
    source,
    sourceScope: id(input.sourceScope ?? scope.storeKey),
    occurredAt,
    ...select(
      data,
      "cycle visit occupancy tableKey from to bill lineId refundKey status coverage localId unionType type partition cursor device boot cropDigest",
    ),
    ...select(data, "qty", quantity),
    ...select(
      data,
      "large success complete reconciled visible seated residue",
      flag,
    ),
    ...select(data, "orderedAt capturedAt syncedCheckoutTime", instant),
    ...select(input, "causeId supersedesId"),
    ...select(data, "originalBusinessDay refundBusinessDay businessDay", day),
  };
  if (kind.startsWith("order_") || kind === "detail_snapshot")
    fact.bill = id(data.bill ?? data.subject);
  if (
    kind === "manager_confirmed_delivery" &&
    fact.qty == null &&
    data.count != null
  )
    fact.qty = quantity(data.count);
  if (input.sourceVersion != null) {
    const version = Number(input.sourceVersion);
    check(
      Number.isSafeInteger(version) &&
        version > 0 &&
        /^\d+$/.test(String(input.sourceVersion)),
      "bad_version",
    );
    fact.sourceVersion = version;
  }
  for (const key of ["bindingRev", "frameSeq", "regionRev", "showStatus"]) {
    if (data[key] != null) {
      check(Number.isSafeInteger(data[key]));
      fact[key] = data[key];
    }
  }
  if (data.lines != null) {
    check(Array.isArray(data.lines) && data.lines.length <= 1000);
    fact.lines = data.lines.map(line);
    check(
      new Set(fact.lines.map((item) => item.lineId)).size === fact.lines.length,
      "duplicate_line",
    );
  }
  if (data.allocations != null) {
    check(Array.isArray(data.allocations) && data.allocations.length <= 1000);
    fact.allocations = data.allocations.map((item) =>
      allocation(item, fact.lineId),
    );
  }
  if (data.children != null) fact.children = data.children.map(id);
  return {
    ...scope,
    ...fact,
    eventId,
    receivedAt,
    sourceId: id(input.sourceId ?? eventId),
    subject: fact.bill ?? fact.cycle ?? fact.tableKey ?? fact.visit ?? eventId,
    businessDay: fact.businessDay ?? businessDay(occurredAt ?? receivedAt),
    daySupplied: fact.businessDay != null,
    modifiedAt: input.modifiedAt == null ? null : instant(input.modifiedAt),
    pushedAt: input.pushedAt == null ? null : instant(input.pushedAt),
    traceId: id(input.traceId ?? eventId),
    digest: digest(fact),
  };
}
