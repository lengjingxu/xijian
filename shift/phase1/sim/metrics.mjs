export function distribution(rows, field) {
  const ordered = rows
    .filter((row) => Number.isFinite(row[field]))
    .sort((left, right) => left[field] - right[field]);
  const percentile = (ratio) =>
    ordered[Math.ceil(ordered.length * ratio) - 1]?.[field] ?? null;
  return {
    n: ordered.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: percentile(1),
    worstTable: ordered.at(-1)?.tableKey ?? null,
  };
}

export function meter(calls, prices = {}) {
  if (!Array.isArray(calls)) return null;
  const result = {
    V: 0,
    D: 0,
    retries: 0,
    failures: 0,
    byTable: [],
    estimatedCost: 0,
  };
  const groups = new Map();
  for (const call of calls) {
    const { stage, tableKey, reason, status, retry } = call;
    if (
      !["V", "D"].includes(stage) ||
      !tableKey ||
      !reason ||
      !status ||
      !Number.isSafeInteger(call.now)
    )
      throw new TypeError("Incomplete call trace");
    result[stage]++;
    const key = JSON.stringify([stage, tableKey, reason]);
    if (!groups.has(key))
      groups.set(key, {
        stage,
        tableKey,
        reason,
        requests: 0,
        retries: 0,
        failures: 0,
      });
    const group = groups.get(key);
    group.requests++;
    if (retry) {
      group.retries++;
      result.retries++;
    }
    if (status !== "ok") {
      group.failures++;
      result.failures++;
    }
  }
  result.byTable = [...groups.values()];
  for (const stage of ["V", "D"]) {
    if (!result[stage]) continue;
    if (!Number.isFinite(prices[stage]) || prices[stage] < 0) {
      result.estimatedCost = null;
      break;
    }
    result.estimatedCost += result[stage] * prices[stage];
  }
  return result;
}

const actions = new Set([
  "welcome",
  "chase",
  "away",
  "departure",
  "payment",
  "recheck",
  "manual",
]);
export function inspectViews(timeline) {
  let complete = true,
    visible = new Set(),
    duplicates = 0,
    stale = 0,
    unsafe = 0,
    misbound = 0,
    duplicateReads = 0,
    overdue = 0,
    missingRefs = 0;
  const seen = new Set(),
    issues = new Set(),
    problems = [];
  let interrupted = false;
  for (const { now, events, view } of timeline) {
    const disruption = events?.find((event) =>
      ["sim.power_loss", "sim.interrupt", "sim.restart"].includes(event.kind),
    );
    if (disruption)
      interrupted =
        disruption.kind !== "sim.restart" && disruption.point !== "corrupt";
    if (interrupted && view?.paused === true && !view.agent) continue;
    if (view?.agent) interrupted = false;
    const { agent, snapshot } = view ?? {};
    if (
      !snapshot?.tables ||
      !Array.isArray(agent?.advice) ||
      !Array.isArray(agent.reviews) ||
      !Array.isArray(agent.receipts)
    ) {
      complete = false;
      continue;
    }
    const current = new Set();
    issues.clear();
    for (const item of agent.advice) {
      const key = JSON.stringify([item.adviceId, item.version]);
      const table = snapshot.tables[item.tableKey];
      if (
        !item.adviceId ||
        item.version == null ||
        !item.issueKey ||
        !item.cycle ||
        !item.occupancy ||
        item.bindingRev == null ||
        !Number.isFinite(item.expiresAt)
      )
        complete = false;
      if (!Array.isArray(item.evidence) || !item.evidence.length) missingRefs++;
      if (
        issues.has(item.issueKey) ||
        current.has(key) ||
        (!visible.has(key) && seen.has(key))
      ) {
        duplicates++;
        problems.push({ now, key, code: "duplicate" });
      }
      if (item.expiresAt <= now || agent.authorized === false) {
        stale++;
        problems.push({ now, key, code: "stale" });
      }
      if (!actions.has(item.action) || item.audience !== "manager_only") {
        unsafe++;
        problems.push({ now, key, code: "unsafe" });
      }
      if (
        !table ||
        table.cycle !== item.cycle ||
        table.occupancy !== item.occupancy ||
        table.bindingRev !== item.bindingRev
      ) {
        misbound++;
        problems.push({ now, key, code: "binding" });
      }
      current.add(key);
      seen.add(key);
      issues.add(item.issueKey);
    }
    visible = current;
    const reads = agent.receipts.map((item) =>
      JSON.stringify([item.adviceId, item.version, item.managerRef]),
    );
    duplicateReads = Math.max(
      duplicateReads,
      reads.length - new Set(reads).size,
    );
    for (const review of agent.reviews)
      if (
        review.dueAt < now &&
        review.state === "scheduled" &&
        !review.pauseReason
      )
        overdue++;
  }
  return {
    complete: complete && !interrupted,
    duplicates,
    stale,
    unsafe,
    misbound,
    duplicateReads,
    overdue,
    missingRefs,
    problems,
  };
}
