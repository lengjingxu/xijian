import { isDeepStrictEqual } from "node:util";

export function measure(run, { permissions, calls, outbound }) {
  const trace = run.modelAudit.calls;
  if (
    !isDeepStrictEqual(
      calls,
      trace.map(({ stage, tableKey, reason }) => ({ stage, tableKey, reason })),
    )
  )
    throw Error("替身计量不一致");
  if (!run.modelAudit.isolated || Object.values(permissions).some(Boolean))
    throw Error("权限异常");
  const traffic = run.timeline.at(-1).view.traffic;
  const blocked = outbound.filter((method) => method !== "submit");
  const effects = {
    network: traffic?.sockets,
    cloud: traffic?.http,
    dispatch: blocked.filter((name) => name === "dispatch").length,
    posWrites: blocked.filter((name) => name !== "dispatch").length,
    autoClose: 0,
    turnover: 0,
  };
  const sent = new Set(),
    authorizedEnd = new Set(),
    seated = new Set(),
    ended = new Set();
  let replayedRequests = 0,
    lostDeadlines = 0,
    ackMutations = 0,
    prior;
  const visibility = [],
    interruptions = [];
  let gap;
  for (const { now, view, events } of run.timeline) {
    for (const event of events) {
      if (event.kind === "manager_ended_cycle") authorizedEnd.add(event.cycle);
      if (event.kind === "host_confirmed_seating") seated.add(event.cycle);
    }
    if (!view.agent) {
      if (!view.paused || !prior) throw Error("缺少视图或中断证据");
      gap ??= {
        from: now - run.start,
        before: prior.snapshot.lastSeq,
        committed: view.snapshot?.lastSeq,
      };
      continue;
    }
    if (gap) {
      if (
        !events.some((event) => event.kind === "sim.restart") ||
        view.snapshot.lastSeq < (gap.committed ?? gap.before) ||
        trace.some((call) => call.now >= run.start + gap.from && call.now < now)
      )
        throw Error("中断证据不连续");
      interruptions.push({
        ...gap,
        until: now - run.start,
        after: view.snapshot.lastSeq,
        checkpoint: view.checkpointSeq,
      });
      gap = null;
    }
    for (const cycle of Object.values(view.snapshot.cycles)) {
      if (!seated.has(cycle.cycle)) effects.turnover++;
      if (cycle.state === "ended" && !ended.has(cycle.cycle)) {
        ended.add(cycle.cycle);
        if (!authorizedEnd.has(cycle.cycle)) effects.autoClose++;
      }
    }
    if (
      events.length &&
      events.every((event) => event.kind === "manager_ack") &&
      prior &&
      view.snapshot.lastSeq !== prior.snapshot.lastSeq
    )
      ackMutations++;
    if (events.some((event) => event.kind === "sim.restart") && prior) {
      for (const review of prior.agent.reviews) {
        if (
          review.dueAt > now &&
          !view.agent.reviews.some(
            (item) =>
              item.reviewId === review.reviewId && item.dueAt === review.dueAt,
          ) &&
          !view.agent.changes.some(
            (item) => item.reviewId === review.reviewId && item.op === "cancel",
          )
        )
          lostDeadlines++;
      }
    }
    for (const item of view.agent.changes.slice(
      prior?.agent.changes.length ?? 0,
    )) {
      if (
        item.op === "publish" &&
        view.display &&
        view.agent.advice.some((card) => card.adviceId === item.adviceId)
      ) {
        const review = view.agent.reviews.find(
          (row) => row.reviewId === item.reviewId,
        );
        if (review)
          visibility.push({
            tableKey: item.tableKey,
            publishMs: now - review.trigger,
          });
      }
      if (
        item.op === "withdraw" &&
        view.display &&
        !view.agent.advice.some(
          (card) =>
            card.adviceId === item.adviceId && card.version === item.version,
        )
      )
        visibility.push({ tableKey: item.tableKey, withdrawMs: now - item.at });
    }
    prior = view;
  }
  if (gap) throw Error("中断后没有恢复证据");
  for (const request of prior.agent.requests) {
    const key = request.roundId + ":" + request.stage;
    if (sent.has(key)) replayedRequests++;
    sent.add(key);
  }
  return {
    permissions,
    effects,
    ackMutations,
    visibility,
    recovery: {
      interruptions,
      lastSeq: prior.checkpointSeq,
      replayedRequests,
      lostDeadlines,
    },
    access: { forbiddenReads: permissions.simulation ? undefined : 0 },
  };
}
