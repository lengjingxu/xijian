const allowed = new Set([
  "welcome",
  "chase",
  "away",
  "departure",
  "payment",
  "recheck",
]);
const pick = (value, names) =>
  Object.fromEntries(names.split(" ").map((key) => [key, value[key]]));
function facts(item, snapshot, agent) {
  const row = snapshot.cycles[item.cycle];
  const review = agent.reviews.find(
    (entry) => entry.reviewId === item.reviewId,
  );
  const [bill, lineId] = review?.target ?? [];
  const line = snapshot.bills?.[bill]?.lines?.find(
    (entry) => entry.lineId === lineId,
  );
  return {
    orderedAt: line?.orderedAt,
    markedAt: line?.marked ? snapshot.bills[bill].updatedAt : undefined,
    sampledAt: review?.sampleAt,
    seatedAt: row.seatedAt,
    departedAt: row.departedAt,
  };
}
export function managerView({ now, snapshot, agent }, runId) {
  const { tables, cycles } = snapshot;
  const active = (item) => {
    const desk = tables[item.tableKey];
    return (
      allowed.has(item.action) &&
      desk?.cycle === item.cycle &&
      desk?.occupancy === item.occupancy &&
      desk?.bindingRev === item.bindingRev &&
      cycles[item.cycle] &&
      cycles[item.cycle].endedAt == null
    );
  };
  if (agent.authorized === false || snapshot.clockTrusted === false)
    throw Error("访问暂停");
  const items = agent.advice.filter(
    (item) =>
      item.audience === "manager_only" && item.expiresAt > now && active(item),
  );
  const advice = items.map((item) => ({
    ...pick(
      item,
      "adviceId version tableKey cycle occupancy bindingRev action reason createdAt expiresAt dueAt",
    ),
    facts: facts(item, snapshot, agent),
    evidence: item.evidence
      .filter((ref) => typeof ref === "string" && !ref.startsWith("fact-"))
      .slice(-6),
    readAt: agent.receipts.find(
      (receipt) =>
        receipt.managerRef === "m1" &&
        receipt.adviceId === item.adviceId &&
        receipt.version === item.version,
    )?.readAt,
  }));
  const reviews = agent.reviews
    .filter(active)
    .map((item) =>
      pick(item, "tableKey cycle action state dueAt pendingReason"),
    )
    .sort((left, right) => left.dueAt - right.dueAt);
  const changes = agent.changes
    .filter(
      (item) =>
        allowed.has(item.action) &&
        ["publish", "withdraw", "expire", "cancel", "read", "pending"].includes(
          item.op,
        ),
    )
    .slice(-8)
    .reverse()
    .map((item) => pick(item, "op at tableKey cycle action reason"));
  const desks = ["T1", "T2", "T3"].map((tableKey) => {
    const cycle = tables[tableKey]?.cycle;
    const row = cycle && cycles[cycle];
    return row
      ? {
          tableKey,
          ...pick(
            row,
            "cycle state orderKnown greetedAt seatedAt departedAt paymentReview conflict",
          ),
        }
      : { tableKey };
  });
  return { now, runId, advice, reviews, changes, desks };
}
