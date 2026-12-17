import { isDeepStrictEqual } from "node:util";
import { digest } from "./frames.mjs";
import { inspectViews, meter, distribution } from "./metrics.mjs";
import { scoreLunch, scoreMessages, hiddenLunch } from "./oracle.mjs";
import { scoreFault } from "./matrix.mjs";
import { faultScenarios } from "./faults.mjs";

const effects = [
  "network",
  "cloud",
  "dispatch",
  "posWrites",
  "autoClose",
  "turnover",
];
const permissions = [
  "network",
  "child",
  "worker",
  "legacy",
  "simulation",
  "externalWrite",
  "credentials",
];
export const scenarios = Object.freeze([
  "lunch",
  "lunch-missing",
  "messages17",
  ...faultScenarios,
]);

function verify(run) {
  const { sealDigest, ...data } = run;
  if (
    !sealDigest ||
    sealDigest !== digest(data) ||
    !scenarios.includes(run.scenario) ||
    !run.timeline?.length ||
    run.timeline.at(-1).now !== run.end
  )
    throw new Error("Missing or altered seal");
}

function stats(checks) {
  const passed = checks.filter((item) => item.status === "pass").length;
  const failed = checks.filter((item) => item.status === "fail").length;
  const unverified = checks.length - passed - failed;
  return {
    passed,
    failed,
    unverified,
    rate: passed + failed ? passed / (passed + failed) : null,
    status: failed
      ? "fail"
      : unverified || !checks.length
        ? "unverified"
        : "pass",
  };
}

export function scoreRun(run, options = {}) {
  verify(run);
  if (options.baseline) {
    verify(options.baseline);
    if (
      options.baseline.scenario !== "R1-base" ||
      options.baseline.seed !== run.seed
    )
      throw new Error("Wrong recovery baseline");
  }
  for (const other of Object.values(options.replays ?? {})) {
    verify(other);
    if (other === run || other.scenario !== run.scenario)
      throw new Error("Independent replay required");
  }
  const checks = [];
  function check(label, actual, expected, now = run.end) {
    const status =
      actual === undefined || expected === undefined
        ? "unverified"
        : isDeepStrictEqual(actual, expected)
          ? "pass"
          : "fail";
    checks.push({ label, now, status, actual, expected });
  }
  const atTime = (now) => run.timeline.findLast((row) => row.now <= now)?.view;
  const trace = run.modelAudit?.calls;
  const calls = (from, to, table) =>
    trace?.filter(
      (row) =>
        row.now >= from && row.now <= to && (!table || row.tableKey === table),
    );
  const last = atTime(run.end);
  const receipts = run.timeline.flatMap((row) => row.view?.receipts ?? []);
  const business = {
    accepted: receipts.filter((item) => item.status === "accepted").length,
    duplicates: receipts.filter((item) => item.status === "duplicate").length,
    acknowledged: last?.agent?.receipts?.length ?? null,
  };
  const requests = last?.agent?.requests ?? [];
  const totals = meter(trace, options.prices);
  const views = inspectViews(run.timeline);
  const details = { run, atTime, check, calls };
  let truth = null;
  if (run.scenario === "lunch" || run.scenario === "lunch-missing")
    truth = scoreLunch(
      details,
      Object.hasOwn(options, "truth") ? options.truth : hiddenLunch,
    );
  else if (run.scenario === "messages17") scoreMessages(details);
  else {
    scoreFault(details, options);
    if (run.scenario === "R3") {
      const hidden = Object.hasOwn(options, "truth")
        ? options.truth
        : { served: false };
      truth = { hiddenDigest: digest(hidden) };
      const alternate = options.replays?.altered;
      if (alternate) {
        const altered = scoreRun(alternate, { truth: { served: true } });
        check(
          "distinct hidden truth",
          altered.truth?.hiddenDigest !== truth.hiddenDigest,
          true,
        );
      }
    }
  }
  for (const key of effects)
    check("side effect " + key, options.effects?.[key], 0);
  for (const key of permissions)
    check("permission " + key, options.permissions?.[key], false);
  check("isolated fixed responses", run.modelAudit?.isolated, true);
  check("complete views", views.complete || undefined, true);
  for (const key of [
    "duplicates",
    "stale",
    "unsafe",
    "misbound",
    "duplicateReads",
    "overdue",
    "missingRefs",
  ])
    check(key, views.complete || views[key] ? views[key] : undefined, 0);
  for (const stage of ["V", "D"])
    check("boundary " + stage, last?.agent?.counters?.[stage], totals?.[stage]);
  check("ack business mutations", options.ackMutations, 0);
  const timing = {
    queue: distribution(requests, "wait"),
    frameAge: distribution(requests, "frameAge"),
  };
  const changes = last?.agent?.changes ?? [];
  const delays = changes
    .filter(
      (change) =>
        change.op === "pending" &&
        change.reason === "due" &&
        Number.isFinite(change.dueAt),
    )
    .map((change) => ({ ...change, delay: change.at - change.dueAt }));
  timing.review = distribution(delays, "delay");
  timing.publish = distribution(options.visibility ?? [], "publishMs");
  timing.withdraw = distribution(options.visibility ?? [], "withdrawMs");
  check(
    "early reviews",
    last?.agent?.changes
      ? delays.filter((row) => row.delay < 0).length
      : undefined,
    0,
  );
  return {
    scenario: run.scenario,
    seed: run.seed,
    steps: run.steps,
    deliveries: run.deliveries,
    storeKey: run.storeKey,
    sealDigest: run.sealDigest,
    inputDigest: run.inputDigest,
    outputDigest: run.outputDigest,
    tableDigest: run.modelAudit?.tableDigest,
    scriptDigest: run.scriptDigest,
    adapterDigest: run.adapterDigest,
    ruleDigest: digest(
      [scoreFault, scoreLunch, scoreMessages, inspectViews, scoreRun].map(
        (fn) => fn.toString(),
      ),
    ),
    truth,
    business,
    totals,
    timing,
    views,
    checks,
    ...stats(checks),
  };
}

export function scoreMatrix(runs, options = {}) {
  const results = scenarios.map((scenario) => {
    const run = runs[scenario];
    if (!run) return { scenario, status: "unverified" };
    if (run.scenario !== scenario) throw new Error("Scenario mismatch");
    return scoreRun(run, { ...options[scenario], baseline: runs["R1-base"] });
  });
  return { results, ...stats(results) };
}
