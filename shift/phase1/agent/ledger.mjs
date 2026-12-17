import { hash, id, time } from "./gate.mjs";

export function ledger(state) {
  function record(op, item, at, reason) {
    const { adviceId, version, reviewId, action, cycle, tableKey, issueKey, dueAt, evidence } = item;
    state.changes.push({
      changeSeq: state.changes.length + 1,
      op,
      at,
      adviceId,
      version,
      reviewId,
      action,
      cycle,
      tableKey,
      issueKey,
      dueAt,
      evidence,
      reason,
    });
  }
  function hide(review, now, reason) {
    const card = state.advice.find((item) => item.reviewId === review.reviewId);
    if (!card) return;
    record(reason === "expired" ? "expire" : "withdraw", card, now, reason);
    state.advice.splice(state.advice.indexOf(card), 1);
  }
  function cancel(review, now, reason) {
    hide(review, now, reason);
    record("cancel", review, now, reason);
    state.reviews.splice(state.reviews.indexOf(review), 1);
  }
  function expire(now) {
    for (const card of [...state.advice]) if (now >= card.expiresAt) hide(card, now, "expired");
  }
  function pending(review, now, reason) {
    if (review.state === "pending") return;
    review.state = "pending";
    review.checkedAt = now;
    review.pendingReason = reason;
    record("pending", review, now, reason);
  }
  function publish(review, now) {
    const expiresAt = Math.min(review.trigger + 45000, state.authUntil, review.until ?? Infinity);
    if (now >= expiresAt || review.state !== "queued") return pending(review, now, "expired");
    const { reviewId, issueKey, action, reason, evidence, tableKey, cycle, occupancy, bindingRev } =
      review;
    const version = (state.versions[issueKey] || 0) + 1;
    state.versions[issueKey] = version;
    review.state = "scheduled";
    review.dueAt = review.trigger + review.after * 1000;
    const card = {
      adviceId: "A-" + issueKey,
      issueKey,
      version,
      reviewId,
      action,
      reason,
      evidence,
      tableKey,
      cycle,
      occupancy,
      bindingRev,
      dueAt: review.dueAt,
      createdAt: now,
      expiresAt,
      audience: "manager_only",
    };
    state.advice.push(card);
    record("publish", card, now);
  }
  function issue(row, task, now) {
    const { tableKey, cycle, occupancy, bindingRev } = row;
    const issueKey = hash([state.storeKey, cycle, occupancy, task.action, task.target]).slice(0, 24);
    const basis = hash(task.basis);
    let review = state.reviews.find((item) => item.issueKey === issueKey);
    if (review && review.basis !== basis) {
      cancel(review, now, "updated");
      review = null;
    }
    const created = !review;
    if (created) {
      const evidence = [...new Set([...task.evidence, "fact-" + row.stamp.slice(0, 16)])];
      review = {
        ...task,
        tableKey,
        cycle,
        occupancy,
        bindingRev,
        scope: row.scope,
        basis,
        evidence,
        issueKey,
        reviewId: "R-" + (state.changes.length + 1),
        stamp: row.stamp,
        dueAt: task.at,
        state: "waiting",
      };
      state.reviews.push(review);
      record("schedule", review, now);
    }
    const changed = review.stamp !== row.stamp;
    if (task.action === "chase" && task.until <= now && review.state === "scheduled")
      hide(review, now, "stale");
    if (changed) {
      if (review.state === "queued") pending(review, now, "superseded");
      review.stamp = row.stamp;
    }
    if (review.state === "scheduled" && now >= review.dueAt) pending(review, now, "due");
    const refreshed = changed && review.pendingReason === "stale" && task.until > now;
    if ((review.state === "waiting" && now >= review.dueAt) || refreshed) {
      review.until = task.until;
      if (task.until != null && task.until <= now) pending(review, now, "stale");
      else {
        review.state = "queued";
        review.text = task.text && (created || changed);
        review.trigger = task.sampleAt ?? (review.text ? now : review.dueAt);
        if (changed) review.evidence = [...new Set([...review.evidence, ...task.evidence])];
        if (!review.text) publish(review, now);
      }
    }
    return review;
  }
  function ack(input, now) {
    const { managerRef, role, storeKey, adviceId, version, cycle, occupancy, bindingRev } = input;
    if (
      !state.authorized ||
      now >= state.authUntil ||
      !time(now) ||
      now < state.now ||
      !id(managerRef) ||
      role !== "manager" ||
      storeKey !== state.storeKey ||
      (input.runId != null && input.runId !== state.runId)
    )
      return { status: "denied" };
    const card = state.advice.find(
      (item) =>
        item.adviceId === adviceId &&
        item.version === version &&
        item.cycle === cycle &&
        item.occupancy === occupancy &&
        item.bindingRev === bindingRev,
    );
    if (!card || now >= card.expiresAt) return { status: "expired" };
    const existing = state.receipts.find(
      (item) => item.adviceId === adviceId && item.version === version && item.managerRef === managerRef,
    );
    if (existing) return { status: "duplicate", receipt: structuredClone(existing) };
    const receipt = { adviceId, version, managerRef, readAt: now };
    state.receipts.push(receipt);
    record("read", card, now);
    return { status: "accepted", receipt: { ...receipt } };
  }
  return { hide, cancel, expire, pending, publish, issue, ack };
}
