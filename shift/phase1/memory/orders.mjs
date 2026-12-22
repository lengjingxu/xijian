import { digest } from "./ledger.mjs";
import { problem, touch } from "./cycles.mjs";
import { businessDay, round } from "./events.mjs";

export function links(state, bill) {
  return state.bindings.filter(
    (link) => link.bill === bill && link.to === null,
  );
}
function revise(state, bill, event) {
  bill.rev = event.seq;
  bill.evidence.push(event.eventId);
  for (const link of links(state, bill.bill))
    touch(state.cycles[link.cycle], event);
}
export function freeze(state, event, reason, status = "conflict") {
  const bill = state.bills[event.bill];
  if (bill) {
    bill.frozen = reason;
    bill.requiredVersion = Math.max(
      bill.requiredVersion ?? 0,
      event.sourceVersion ?? 0,
    );
    revise(state, bill, event);
  }
  if (
    event.bill &&
    !state.intents.some((item) => item.bill === event.bill && !item.resolvedBy)
  )
    state.intents.push({
      kind: "detail_by_id",
      bill: event.bill,
      eventId: event.eventId,
      reason,
    });
  return problem(state, event, reason, status);
}
function reconcile(state, bill, event) {
  bill.frozen = null;
  bill.requiredVersion = 0;
  for (const intent of state.intents)
    if (intent.bill === bill.bill && !intent.resolvedBy)
      intent.resolvedBy = event.eventId;
}
function freshLines(bill, event) {
  const previous = new Map(bill.lines.map((line) => [line.lineId, line]));
  const lines = event.lines.map((line) => {
    const prior = previous.get(line.lineId);
    previous.delete(line.lineId);
    const count = line.count ?? null;
    const retiredQty = line.retired ? count : (line.retiredQty ?? 0);
    const activeQty = count === null ? null : round(count - retiredQty);
    const orderedAt =
      line.orderedAt ??
      prior?.orderedAt ??
      event.orderedAt ??
      (event.sourceVersion === 1 && event.status === "ordered"
        ? event.occurredAt
        : null);
    return {
      ...line,
      bill: event.bill,
      count,
      retiredQty,
      activeQty,
      orderedAt,
      confirmedServed: prior?.confirmedServed ?? 0,
      servedAt: prior?.servedAt ?? null,
      marked: line.marked ?? null,
      kitchen: line.kitchen ?? prior?.kitchen ?? "unknown",
      stale:
        count === null || !!(prior?.sku && line.sku && prior.sku !== line.sku),
      eventId: event.eventId,
      validUntil: (event.occurredAt ?? event.receivedAt) + 300000,
    };
  });
  for (const prior of previous.values()) lines.push({ ...prior, stale: true });
  return lines;
}
const settlement = {
  checked_out: "paid",
  checkout_reversed: "reversed",
  refunded: "refunded",
  cancelled: "cancelled",
  ordered: "unknown",
  created: "unknown",
};
function inconsistentLines(partial, full) {
  return partial?.some((item) => {
    const other = full?.find((row) => row.lineId === item.lineId);
    return (
      !other ||
      Object.entries(item).some(
        ([name, value]) => other[name] != null && value !== other[name],
      )
    );
  });
}
function invalidQuantity(state, bill, line) {
  const allocated = links(state, bill.bill).filter(
    (link) => link.lineId === line.lineId && link.qty != null,
  );
  const outgoing = state.lineage.filter(
    (edge) => edge.fromBill === bill.bill && edge.fromLine === line.lineId,
  );
  const incoming = state.lineage.find(
    (edge) => edge.bill === bill.bill && edge.lineId === line.lineId,
  );
  return (
    line.confirmedServed > line.activeQty ||
    round(allocated.reduce((sum, link) => sum + link.qty, 0)) >
      line.activeQty ||
    (outgoing.length &&
      round(outgoing.reduce((sum, edge) => sum + edge.qty, 0)) !==
        line.activeQty) ||
    (incoming && incoming.qty !== line.activeQty)
  );
}
function circular(state, key, children) {
  const seen = new Set();
  const pending = [...children];
  while (pending.length) {
    const child = pending.pop();
    if (child === key) return true;
    if (seen.has(child)) continue;
    seen.add(child);
    pending.push(...(state.bills[child]?.children ?? []));
  }
  return false;
}
export function order(state, event) {
  if (event.type && !["dine_in", "100"].includes(event.type)) return "ignored";
  const { bill: key, sourceVersion: version, kind } = event;
  const bill = (state.bills[key] ??= {
    bill: key,
    source: event.source,
    sourceScope: event.sourceScope,
    businessDay:
      event.orderedAt == null
        ? event.businessDay
        : businessDay(event.orderedAt),
    lines: [],
    sourceVersion: 0,
    evidence: [],
    settlement: "unknown",
    status: null,
    binding: "pending",
    frozen: null,
    fingerprints: {},
  });
  if (bill.source !== event.source || bill.sourceScope !== event.sourceScope)
    return freeze(state, event, "source_mismatch");
  if (!version) return freeze(state, event, "missing_version", "pending");
  if (version < bill.sourceVersion) return "stale";
  if (event.daySupplied && event.businessDay !== bill.businessDay)
    return freeze(state, event, "day_mismatch");
  if (event.localId && bill.localId && bill.localId !== event.localId)
    return freeze(state, event, "id_mismatch");
  if (event.children && circular(state, key, event.children))
    return freeze(state, event, "lineage_cycle");
  const axis =
    kind === "order_status"
      ? "status"
      : kind === "order_header_only" || event.large
        ? "header"
        : (event.coverage ?? "full");
  const detail = kind === "detail_snapshot" && axis === "full" && event.lines;
  const same = version === bill.sourceVersion;
  const fields = {
    tableKey: event.tableKey,
    status: event.status,
    localId: event.localId,
    unionType: event.unionType,
    children: event.children,
    orderedAt: event.orderedAt,
  };
  const fingerprint = digest({ ...fields, lines: event.lines });
  if (
    same &&
    bill.fingerprints[axis] === fingerprint &&
    !(detail && bill.frozen)
  )
    return "duplicate";
  const repair =
    detail &&
    (event.reconciled ||
      (bill.frozen &&
        !["header", "partial", "missing_lines"].includes(bill.frozen)));
  if (same && !repair) {
    if (
      (bill.fingerprints[axis] &&
        !(detail && bill.frozen === "missing_lines")) ||
      (axis === "full" && inconsistentLines(bill.partialLines, event.lines)) ||
      (axis === "partial" &&
        bill.fingerprints.full &&
        inconsistentLines(event.lines, bill.lines)) ||
      Object.entries(fields).some(
        ([name, value]) =>
          value != null &&
          bill.header[name] != null &&
          digest(bill.header[name]) !== digest(value),
      )
    )
      return freeze(state, event, "version_conflict");
    if (bill.fingerprints.full && ["header", "partial"].includes(axis))
      return "duplicate";
  }
  if (
    (version > bill.sourceVersion + 1 ||
      version < (bill.requiredVersion ?? 0)) &&
    (!detail || version < bill.requiredVersion)
  )
    return freeze(state, event, "version_gap", "pending");
  if (
    bill.frozen &&
    !detail &&
    !["header", "partial", "missing_lines"].includes(bill.frozen)
  )
    return freeze(state, event, bill.frozen, "pending");
  if (!same || repair) {
    bill.fingerprints = {};
    bill.header = {};
    delete bill.partialLines;
  }
  for (const [name, value] of Object.entries(fields))
    if (value != null) {
      bill.header[name] = value;
      bill[name] = value;
    }
  bill.sourceVersion = version;
  bill.fingerprints[axis] = fingerprint;
  bill.updatedAt = event.occurredAt ?? event.receivedAt;
  if (event.status || axis === "full") {
    bill.status = event.status ?? bill.header.status ?? null;
    bill.settlement = settlement[bill.status] ?? "unknown";
    bill.verifiedAt = bill.settlement === "paid" ? bill.updatedAt : null;
    bill.paymentReview = bill.settlement === "reversed";
    bill.settlementSeq = event.seq;
  }
  if (axis !== "status") {
    bill.coverage = axis;
    if (axis === "partial") bill.partialLines = event.lines;
    if (axis !== "full" || !event.lines) {
      for (const line of bill.lines) line.stale = true;
      return freeze(
        state,
        event,
        axis === "header"
          ? "header"
          : axis === "partial"
            ? "partial"
            : "missing_lines",
        "pending",
      );
    }
    bill.lines = freshLines(bill, event);
    if (bill.lines.some((line) => line.stale)) {
      bill.partialLines = event.lines;
      return freeze(state, event, "missing_lines", "pending");
    }
    if (bill.lines.some((line) => invalidQuantity(state, bill, line)))
      return freeze(state, event, "quantity_conflict");
    reconcile(state, bill, event);
  }
  revise(state, bill, event);
  return "accepted";
}

export function adjustment(state, event) {
  const {
    bill,
    refundKey,
    originalBusinessDay,
    refundBusinessDay,
    status,
    sourceVersion,
    source,
    sourceScope,
    eventId,
  } = event;
  if (!bill || !refundKey || !status || !state.bills[bill])
    return problem(state, event, "unknown_refund", "pending");
  const prior = state.refunds[refundKey];
  const original = state.bills[bill].businessDay;
  if (
    (originalBusinessDay && originalBusinessDay !== original) ||
    (prior &&
      (prior.bill !== bill ||
        prior.source !== source ||
        prior.sourceScope !== sourceScope))
  )
    return problem(state, event, "refund_mismatch");
  if (prior) {
    if (sourceVersion < prior.sourceVersion) return "stale";
    if (!sourceVersion || sourceVersion === prior.sourceVersion)
      return prior.status === status
        ? "duplicate"
        : problem(state, event, "refund_conflict");
  }
  state.refunds[refundKey] = {
    bill,
    refundKey,
    originalBusinessDay: original,
    refundBusinessDay: refundBusinessDay ?? event.businessDay,
    status,
    sourceVersion: sourceVersion ?? 1,
    source,
    sourceScope,
    eventId,
  };
  return "accepted";
}

export function progress(state, event) {
  const partition = event.partition ?? event.sourceScope;
  if (event.kind === "sync_watermark") {
    if (event.syncedCheckoutTime == null) return "ignored";
    state.watermarks[partition] = Math.max(
      state.watermarks[partition] ?? 0,
      event.syncedCheckoutTime,
    );
  } else if (event.kind === "sync_page") {
    if (!event.success || !event.cursor)
      return problem(state, event, "page_incomplete", "pending");
    state.cursors[partition] = {
      cursor: event.cursor,
      complete: event.complete === true,
      eventId: event.eventId,
    };
  } else if (event.kind === "table_status" && event.tableKey) {
    const table = (state.tables[event.tableKey] ??= {
      tableKey: event.tableKey,
      cycle: null,
      occupancy: null,
      bindingRev: 0,
    });
    const at = event.occurredAt ?? event.receivedAt;
    if (table.observedAt > at) return "stale";
    table.observedAt = at;
    table.showStatus = [1, 2, 3, 4, 6].includes(event.showStatus)
      ? event.showStatus
      : null;
    table.validUntil = at + 30000;
  } else return "ignored";
  return "accepted";
}
