import { at } from "./events.mjs";

export const hiddenLunch = Object.freeze({ deliveredAt: at("11:44:15") });

function serving(snapshot, bill) {
  const row = snapshot?.bills?.[bill];
  if (Number.isFinite(row?.confirmedServed)) return row.confirmedServed;
  const lines = Object.values(row?.lines ?? {});
  if (
    lines.length &&
    lines.every((line) => Number.isFinite(line.confirmedServed))
  )
    return lines.reduce((total, line) => total + line.confirmedServed, 0);
}

function present(view, field, action, cycle) {
  return view?.agent?.[field]?.some(
    (item) =>
      item.action === action &&
      item.cycle === cycle &&
      !["cancelled", "resolved"].includes(item.state),
  );
}

export function scoreLunch({ run, check, atTime, calls }, truth) {
  const view = (time) => atTime(at(time));
  const card = (time, action, expected, cycle = "L01") =>
    check(
      time + " " + action,
      present(view(time), "advice", action, cycle),
      expected,
      at(time),
    );
  const review = (time, action, expected, cycle = "L01") =>
    check(
      time + " " + action + " review",
      present(view(time), "reviews", action, cycle),
      expected,
      at(time),
    );
  const silence = (from, to, tableKey) =>
    check(
      from + " quiet " + (tableKey ?? "all"),
      calls(at(from), at(to), tableKey)?.length,
      0,
      at(from),
    );
  silence("11:00:00", "11:10:00");
  silence("11:30:00", "11:31:00", "T2");
  silence("11:31:00", "11:31:19");
  silence("12:15:00", "12:19:59");
  silence("13:20:00", "13:30:00");
  card("11:31:00", "welcome", true);
  card("11:31:10", "welcome", true);
  check(
    "deduplicated welcome read",
    view("11:31:10")?.agent?.receipts?.length,
    1,
    at("11:31:10"),
  );
  card("11:31:20", "welcome", false);
  review("11:37:30", "away", false, "L02");
  const assessment = calls(at("11:44:05"), at("11:44:06"), "T1");
  check(
    "E44 text only",
    assessment?.map((call) => call.stage),
    ["D"],
    at("11:44:05"),
  );
  card("11:44:06", "chase", true);
  card("11:44:15", "chase", true);
  check(
    "E44 still unconfirmed",
    serving(view("11:44:15")?.snapshot, "B01"),
    0,
    at("11:44:15"),
  );
  if (run.scenario === "lunch-missing") {
    card("11:44:50", "chase", false);
    check(
      "missing delivery remains local",
      view("11:49:05")?.agent?.reviews?.find(
        (row) => row.cycle === "L01" && row.action === "chase",
      )?.state,
      "pending",
      at("11:49:05"),
    );
    silence("11:49:05", "11:49:05", "T1");
  } else {
    check(
      "E47 independent confirmation",
      serving(view("11:44:25")?.snapshot, "B01"),
      1,
      at("11:44:25"),
    );
    card("11:44:25", "chase", false);
    review("11:44:25", "chase", false);
  }
  for (const [time, table, cycle] of [
    ["11:48:00", "T2", "L02"],
    ["11:48:20", "T3", "L02"],
    ["11:50:00", "T2", "L03"],
    ["12:10:00", "T1", "L04"],
  ]) {
    check(
      time + " " + table,
      view(time)?.snapshot?.tables?.[table]?.cycle,
      cycle,
      at(time),
    );
  }
  check(
    "late v1 leaves L03 unknown",
    view("11:50:00")?.snapshot?.cycles?.L03?.orderKnown,
    null,
    at("11:50:00"),
  );
  card("11:55:01", "payment", true, "L02");
  card("11:57:00", "payment", false, "L02");
  card("12:00:01", "payment", true);
  card("12:01:00", "payment", false);
  card("12:02:05", "recheck", true);
  card("12:02:48", "recheck", false);
  check(
    "preserve due through restart",
    view("12:04:00")?.agent?.reviews?.find(
      (row) => row.cycle === "L01" && row.action === "recheck",
    )?.dueAt,
    at("12:05:03"),
    at("12:04:00"),
  );
  silence("12:05:03", "12:05:03");
  review("12:05:20", "recheck", false);
  const end = view("13:30:00");
  check(
    "handoff active tables",
    end?.snapshot?.tables &&
      Object.values(end.snapshot.tables).filter((row) => row.cycle).length,
    0,
    at("13:30:00"),
  );
  check("handoff advice", end?.agent?.advice?.length, 0, at("13:30:00"));
  check("handoff reviews", end?.agent?.reviews?.length, 0, at("13:30:00"));
  const report = at("11:44:25");
  return {
    deliveryReportLagMs:
      run.scenario === "lunch" && Number.isSafeInteger(truth?.deliveredAt)
        ? report - truth.deliveredAt
        : null,
  };
}

export function scoreMessages({ check, run, atTime }) {
  const deliveries = run.timeline.filter((row) => row.events.length);
  check("deliveries", deliveries.length, 17);
  check(
    "unique ids",
    new Set(deliveries.map((row) => row.events[0].eventId)).size,
    16,
  );
  for (const [index, { now, events, view }] of deliveries.entries()) {
    const { eventId } = events[0];
    const { snapshot, receipts } = view ?? {};
    const bill = snapshot?.bills?.["sim-A"];
    const lines = bill?.lines && Object.values(bill.lines);
    const probe = (label, actual, expected) =>
      check(index + 1 + " " + eventId + " " + label, actual, expected, now);
    probe("receipt", receipts?.[0]?.eventId, eventId);
    probe(
      "day",
      events[0].businessDay,
      index === 16 ? "2026-12-17" : "2026-12-16",
    );
    if (index === 0) probe("unknown", snapshot?.cycles?.C1?.orderKnown, null);
    if (index === 1) probe("unbound", bill?.binding, "pending");
    if (index === 2 || index === 3)
      probe("separate lines", lines?.map((line) => line.lineId).sort(), [
        "L1",
        "L2",
      ]);
    if (index === 3) probe("retry", receipts?.[0]?.status, "duplicate");
    if (index === 4 || index === 5 || index === 11)
      probe("served", serving(snapshot, "sim-A"), index === 4 ? 0 : 1);
    if (index === 4 || index === 13) {
      const action = index === 4 ? "chase" : "payment";
      const later = atTime(now + 45000);
      probe("expiry", present(later, "advice", action, "C1"), false);
      probe("review remains", present(later, "reviews", action, "C1"), true);
    }
    if (index === 5)
      probe("cancel review", present(view, "reviews", "chase", "C1"), false);
    if (index === 6) probe("pending move", snapshot?.tables?.T1?.cycle, "C1");
    if (index >= 7)
      probe("T2", snapshot?.tables?.T2?.cycle, index >= 15 ? null : "C1");
    if (index >= 8) {
      probe("T1", snapshot?.tables?.T1?.cycle, "C2");
      probe("C2 unknown", snapshot?.cycles?.C2?.orderKnown, null);
    }
    if (index === 9) probe("late", receipts?.[0]?.status, "stale");
    if (index === 10) {
      probe("preserve", lines?.length, 2);
      probe(
        "lookup",
        snapshot?.intents?.find((row) => row.bill === "sim-A")?.kind,
        "detail_by_id",
      );
    }
    if (index === 11)
      probe("active", lines?.filter((line) => !line.retired).length, 1);
    if (index >= 12 && index <= 14)
      probe("reversal", snapshot?.cycles?.C1?.paymentReview, index === 13);
    if (index === 16) {
      const refund =
        snapshot?.refunds?.["refund-1"] ?? bill?.refunds?.["refund-1"];
      probe("refund day", refund?.refundBusinessDay, "2026-12-17");
      probe("original day", refund?.originalBusinessDay, "2026-12-16");
    }
  }
}
