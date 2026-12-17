import { hash, id, time } from "./gate.mjs";

const minute = 60_000;
const present = (value, now) => time(value) && value <= now;
const list = (value) => (Array.isArray(value) ? value : Object.values(value || {}));
const refs = (...values) => [...new Set(values.flat().filter(id))];
const active = (value, storeKey) =>
  value &&
  (!value.storeKey || value.storeKey === storeKey) &&
  !value.archived &&
  !value.ended &&
  value.endedAt == null &&
  value.authorized !== false;

function lineFacts(bill, now) {
  const verified = bill.updatedAt ?? bill.verifiedAt ?? bill.receivedAt;
  const until = present(verified, now)
    ? Math.min(verified + 5 * minute, bill.validUntil ?? Infinity)
    : 0;
  return list(bill.lines).flatMap((line) => {
    const count = Number(line.count ?? line.qty);
    const delivered = Number(line.confirmedServed ?? line.deliveredQty ?? 0);
    const remaining = count - Number(line.retiredQty ?? 0) - delivered;
    if (
      !id(line.lineId) ||
      line.active === false ||
      line.superseded ||
      line.retiredQty < 0 ||
      line.retired ||
      line.status === "draft" ||
      line.status === 1 ||
      line.conflict ||
      !Number.isFinite(remaining) ||
      remaining < 0 ||
      delivered < 0 ||
      line.authorized === false
    )
      return [];
    const called = present(line.calledAt, now);
    const start = line.calledAt ?? line.orderedAt ?? bill.orderedAt;
    return [
      {
        bill: bill.bill ?? bill.billId,
        lineId: line.lineId,
        remaining,
        delivered,
        orderedAt: present(start, now) ? start : null,
        marked: line.marked === true,
        held: !called && (line.held || line.serving === 2 || line.serving === "later"),
        chasedAt: line.chasedAt,
        until:
          line.stale || bill.stale || bill.coverage === "header"
            ? 0
            : Math.min(until, line.validUntil ?? until),
        evidence: refs(bill.eventId, line.eventId, line.evidence),
      },
    ];
  });
}

export function project(snapshot, now) {
  const rows = new Map();
  for (const table of list(snapshot.tables)) {
    const { tableKey, cycle, occupancy, bindingRev } = table;
    if (
      !id(tableKey) ||
      !id(cycle) ||
      !id(occupancy) ||
      !time(bindingRev) ||
      !active(table, snapshot.storeKey)
    )
      continue;
    const current = snapshot.cycles?.[cycle];
    if (
      !active(current, snapshot.storeKey) ||
      (current.cycle && current.cycle !== cycle) ||
      current.conflict ||
      current.frozen ||
      current.state === "ended" ||
      (current.bindingRev != null && current.bindingRev !== bindingRev) ||
      current.binding === "recheck" ||
      table.conflict ||
      table.binding === "recheck" ||
      current.bindingPending
    )
      continue;
    const bills = [];
    const linked = current.bills ?? current.billIds ?? [];
    for (const key of new Set(linked)) {
      if (!id(key)) continue;
      const bill = snapshot.bills?.[key];
      if (
        !active(bill, snapshot.storeKey) ||
        (bill.cycle && bill.cycle !== cycle) ||
        (bill.binding != null && bill.binding !== "confirmed") ||
        bill.conflict ||
        bill.frozen ||
        bill.updatedAt > now
      )
        continue;
      bills.push({ ...bill, bill: key });
    }
    if (bills.length !== linked.length) continue;
    const lines = bills.flatMap((bill) =>
      lineFacts(
        Array.isArray(current.lines)
          ? { ...bill, lines: current.lines.filter((line) => line.bill === bill.bill) }
          : bill,
        now,
      ),
    );
    const noOrder = (current.noOrder === true || current.orderKnown === false) && !bills.length;
    const paymentConflict =
      current.paymentConflict === true ||
      (current.paymentReview === true && current.state !== "departed") ||
      bills.some((bill) => bill.status === "checkout_reversed" || bill.paymentConflict);
    const paid =
      !paymentConflict &&
      (current.paymentVerified === true ||
        current.paid === true ||
        present(current.paidAt, now) ||
        current.payment === "verified" ||
        (bills.length > 0 && bills.every((bill) => bill.status === "checked_out")) ||
        noOrder);
    const leftAt = current.leftAt ?? current.departedAt;
    const awayAt = leftAt == null ? current.awayAt : null;
    const seatedAt = current.seatedAt;
    if (
      [leftAt, awayAt, seatedAt, current.returnedAt].some(
        (value) => value != null && !present(value, now),
      )
    )
      continue;
    const identity = { tableKey, cycle, occupancy, bindingRev };
    const row = {
      ...identity,
      scope: hash(identity),
      seatedAt,
      leftAt,
      awayAt,
      returnedAt: current.returnedAt,
      greeted: current.greeted === true || present(current.greetedAt, now),
      ordered:
        current.ordered === true ||
        current.orderKnown === true ||
        lines.length > 0 ||
        bills.some((bill) => ["ordered", "checked_out", "checkout_reversed"].includes(bill.status)),
      noOrder,
      paid,
      paymentConflict,
      cleaned: current.cleaned === true || present(current.cleanedAt, now),
      chasedAt: current.chasedAt,
      lines,
      evidence: refs(
        current.eventId,
        current.evidence,
        table.eventId,
        bills.map((bill) => bill.eventId),
      ).slice(-12),
      rev: [table.rev, current.rev, ...bills.map((bill) => bill.sourceVersion)],
    };
    row.stamp = hash(row);
    rows.set(tableKey, row);
  }
  return rows;
}

export function business(row, now, absent = false) {
  const tasks = [];
  const add = (action, reason, at, after, priority, extra = {}) =>
    tasks.push({ action, reason, at, after, priority, evidence: row.evidence, ...extra });
  if (row.paymentConflict || (row.leftAt != null && !row.paid)) {
    add(
      "payment",
      row.paymentConflict
        ? "结算记录有变动，建议店长私下核对。"
        : "已登记离席，账款状态待核，请店长私下核对。",
      now,
      60,
      0,
      { basis: row.paymentConflict ? "conflict" : "unknown", text: true },
    );
  }
  if (row.leftAt != null || row.awayAt != null || absent) return tasks;
  if (!row.ordered && !row.greeted && time(row.seatedAt)) {
    add(
      "welcome",
      row.noOrder ? "已落座且明确未点单，请核实接待并留意点单。" : "已落座，请核实是否接待。",
      row.seatedAt + minute,
      120,
      2,
      { basis: [row.seatedAt, row.noOrder] },
    );
  }
  const first = !row.lines.some((line) => line.delivered > 0);
  for (const line of row.lines) {
    if (line.held || line.remaining <= 0 || (!line.marked && !time(line.orderedAt))) continue;
    const chased = Math.max(row.chasedAt ?? -Infinity, line.chasedAt ?? -Infinity);
    const deadline = line.marked ? now : line.orderedAt + (first ? 12 : 20) * minute;
    const at = Math.max(deadline, chased + 5 * minute);
    const reason = line.marked
      ? "已划菜，尚无完整送达确认，建议核实。"
      : first
        ? "首菜等待已到时，请核实是否送到。"
        : "余菜等待已到时，请核实送达情况。";
    add("chase", reason, at, 300, 2, {
      target: [line.bill, line.lineId],
      basis: [line.marked, line.remaining, first, line.orderedAt, line.chasedAt, row.chasedAt],
      evidence: refs(row.evidence, line.evidence),
      until: line.until,
      text: at <= now,
      marked: line.marked,
      started: line.orderedAt,
    });
  }
  return tasks;
}

export function serviceTasks(row, now, clue) {
  if (clue?.blocked) return [];
  const awayAt = row.leftAt == null ? (row.awayAt ?? clue?.awayAt) : null;
  const tasks = business(row, now, time(awayAt));
  if (time(awayAt)) {
    const due = awayAt + 120000;
    const waiting = now < due;
    tasks.push({
      action: waiting ? "away" : "departure",
      priority: 1,
      at: due,
      after: 120,
      reason: waiting ? "暂离线索待核，等待回座。" : "暂离满两分钟，请核实是否离席。",
      basis: awayAt,
      evidence: refs(row.evidence, clue?.ref),
    });
  }
  if (row.leftAt != null && row.paid && !row.cleaned && time(clue?.sampleAt)) {
    tasks.push({
      action: "recheck",
      priority: 3,
      at: clue.sampleAt,
      after: 180,
      sampleAt: clue.sampleAt,
      reason: clue.followup ? "桌面有新变化，建议人工复核。" : "离席后观察到桌面有残留，建议稍后复查。",
      text: true,
      basis: clue.ref,
      until: clue.sampleAt + 45000,
      evidence: refs(row.evidence, clue.ref),
    });
  }
  return tasks;
}

export function observeScene(row, frame, facts, previous) {
  const { capturedAt } = frame;
  if (capturedAt < Math.max(row.leftAt ?? 0, row.returnedAt ?? 0, row.seatedAt ?? 0)) return previous;
  const base = {
    scope: row.scope,
    ref:
      "scene-" +
      hash([
        frame.device,
        frame.boot,
        frame.regionRev,
        frame.tableKey,
        frame.frameSeq,
        capturedAt,
      ]).slice(0, 16),
    device: frame.device,
    regionRev: frame.regionRev,
    returnedAt: row.returnedAt,
  };
  if (facts.conflict || (facts.seated && row.leftAt != null)) return { ...base, blocked: true };
  if (facts.visible !== true || facts.seated === null || previous?.blocked) return previous;
  if (facts.seated) return null;
  if (row.leftAt == null) return previous ?? { ...base, awayAt: capturedAt };
  if (!row.paid || row.cleaned || facts.remains !== true) return null;
  if (time(previous?.sampleAt) && capturedAt < previous.sampleAt + 180000) return previous;
  return { ...base, sampleAt: capturedAt, followup: time(previous?.sampleAt) };
}
