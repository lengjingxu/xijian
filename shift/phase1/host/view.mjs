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
function faceSummary(item, faceOf) {
  let raw = item?.face ?? null;
  if (typeof faceOf === "function") {
    try {
      raw = faceOf(item) ?? raw;
    } catch {
      raw = null;
    }
  }
  if (!raw || typeof raw !== "object") return undefined;
  const score = Number.isFinite(raw.score) ? Number(Math.max(-1, Math.min(1, raw.score)).toFixed(3)) : null;
  const out = {
    personId: typeof raw.personId === "string" ? raw.personId : null,
    score,
    isReturning: !!raw.isReturning,
    visitCount: Number.isInteger(raw.visitCount) ? raw.visitCount : 0,
    label:
      typeof raw.label === "string" && raw.label.trim()
        ? raw.label.trim().slice(0, 64)
        : raw.personId
          ? "已识别访客"
          : "新客",
  };
  if (Number.isFinite(raw.visitIncremented) || typeof raw.visitIncremented === "boolean")
    out.visitIncremented = !!raw.visitIncremented;
  if (typeof raw.isNew === "boolean") out.isNew = raw.isNew;
  return out;
}
export function managerView({ now, snapshot, agent }, runId, { faceOf } = {}) {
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
  const advice = items.map((item) => {
    const face = faceSummary(item, (card) => faceOf?.(card, snapshot, agent));
    return {
      ...pick(
        item,
        "adviceId version tableKey cycle occupancy bindingRev action reason createdAt expiresAt dueAt",
      ),
      facts: facts(item, snapshot, agent),
      ...(face ? { face } : {}),
      evidence: item.evidence
        .filter((ref) => typeof ref === "string" && !ref.startsWith("fact-"))
        .slice(-6),
      readAt: agent.receipts.find(
        (receipt) =>
          receipt.managerRef === "m1" &&
          receipt.adviceId === item.adviceId &&
          receipt.version === item.version,
      )?.readAt,
    };
  });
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
