import { ledger } from "../phase1/agent/ledger.mjs";
import { hash } from "../phase1/agent/gate.mjs";

// One instance per device + grant + table + business version. Unlike the
// offline simulator the ledger is advanced only by accepted cloud actions.
export function seatReview({ id, version, visit, revision, until }) {
  const state = {
    storeKey: "live",
    authUntil: until,
    advice: [],
    reviews: [],
    changes: [],
    versions: {},
  };
  const book = ledger(state);
  const row = {
    tableKey: id,
    cycle: hash([id, visit, revision]),
    occupancy: hash(visit),
    bindingRev: revision,
    scope: hash([version, revision]),
    stamp: hash(version),
  };
  let streak = null,
    previouslySeated = false,
    lastAt = null;
  function expire(now) {
    book.expire(now);
    const review = state.reviews[0];
    if (review?.state === "scheduled" && now >= review.dueAt)
      book.pending(review, now, "due");
  }
  function summary(now) {
    expire(now);
    const r = state.reviews[0];
    if (!r) return null;
    return {
      state:
        r.state === "waiting"
          ? "away"
          : r.state === "pending"
            ? "pending"
            : state.advice.length
              ? "published"
              : "expired",
      due: now >= r.dueAt,
      secondsToReview: Math.max(0, Math.ceil((r.dueAt - now) / 1000)),
    };
  }
  function prepare(sample, facts, now, series) {
    const { at, digest } = sample;
    const known =
      facts.visible &&
      !facts.conflict &&
      facts.seated != null &&
      facts.purpose !== "table" &&
      facts.relation === (facts.seated ? "supported" : "vacant");
    const gap = lastAt != null && (at <= lastAt || at - lastAt >= 45000);
    const continued =
      !series && !gap && streak && streak.seated === facts.seated;
    // One authenticated response can carry per-image judgments. Local
    // pixels never vote on vacancy. Require an unbroken, unanimous series.
    const unanimous =
      !series ||
      series.every(
        (x) =>
          x.facts.visible &&
          !x.facts.conflict &&
          x.facts.seated === facts.seated &&
          x.facts.relation === facts.relation,
      );
    const candidate =
      !known || !unanimous
        ? null
        : {
            seated: facts.seated,
            start: continued ? streak.start : (series?.[0].at ?? at),
            votes: series
              ? series.map(({ at, digest }) => ({ at, digest }))
              : [
                  ...(continued
                    ? streak.votes.filter((v) => at - v.at < 45000)
                    : []),
                  { at, digest },
                ],
          };
    const frames = candidate?.votes.length ?? 0;
    const spanSeconds = candidate
      ? Math.floor((at - candidate.votes[0].at) / 1000)
      : 0;
    const stable = frames >= 3 && spanSeconds >= 8;
    const history = {
      previouslySeated: previouslySeated && !gap,
      frames,
      spanSeconds,
      stable,
      emptySeconds:
        candidate?.seated === false
          ? Math.floor((at - candidate.start) / 1000)
          : 0,
    };
    const review = summary(now);
    // Model latency must not turn a pre-deadline sample into a due sample.
    if (review) review.due = at >= state.reviews[0].dueAt;
    return {
      history,
      review,
      valid(now) {
        return (summary(now)?.state ?? null) === (review?.state ?? null);
      },
      commit(final, now, binding) {
        const evidence = [
          ...(candidate?.votes ?? []).map((v) => v.digest),
          binding,
        ];
        lastAt = at;
        streak = candidate;
        previouslySeated = history.previouslySeated || (stable && facts.seated);
        const r = state.reviews[0];
        if (final.action === "away") {
          book.issue(
            row,
            {
              action: "departure",
              at: at + 120000,
              after: 120,
              reason: final.why,
              evidence,
              basis: binding,
            },
            now,
          );
        } else if (final.action === "departure") {
          r.evidence = [...r.evidence, ...evidence];
          r.reason = final.why;
          r.after = final.after;
          r.trigger = at;
          r.state = "queued";
          book.publish(r, now);
        } else if (final.action === "withdraw") {
          r.evidence = [...r.evidence, ...evidence];
          book.cancel(r, now, "resolved");
        }
      },
    };
  }
  return {
    prepare,
    expire,
    interrupt() {
      streak = null;
    },
    view(now) {
      const review = summary(now);
      return structuredClone({
        review,
        advice: state.advice,
        reviews: state.reviews,
        changes: state.changes.slice(-12),
      });
    },
  };
}
