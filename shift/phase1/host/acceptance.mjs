import { scenarios, scoreRun } from "../sim/score.mjs";
import { startRun } from "./runtime.mjs";
import { measure } from "./audit.mjs";

async function execute(scenario, mode) {
  const run = await startRun({
    scenario,
    seed: 17,
    alterHidden: mode === "altered",
  });
  try {
    if (mode === "accelerated") run.replay.setSpeed(100000);
    if (mode === "single") while (!(await run.replay.next()).done) {}
    else await run.replay.play();
    const result = run.replay.result();
    return { result, audit: measure(result, run.audit()) };
  } finally {
    await run.close();
  }
}
const selected = process.argv.slice(2);
if (!selected.every((name) => scenarios.includes(name)))
  throw Error("未知场景");
let baseline;
const totals = { passed: 0, failed: 0, unverified: 0 };
for (const name of scenarios) {
  if (
    selected.length &&
    !selected.includes(name) &&
    !(name === "R1-base" && selected.some((row) => row.startsWith("R1-")))
  )
    continue;
  const { result, audit } = await execute(name);
  if (name === "R1-base") baseline = result;
  const replays = {};
  if (name === "R3") {
    for (const mode of ["single", "accelerated", "restart"])
      replays[mode] = (await execute(name, mode)).result;
    const altered = await execute(name, "altered");

    replays.altered = altered.result;
  }
  const report = scoreRun(result, { ...audit, baseline, replays });
  if (name === "lunch") {
    const changed = scoreRun(result, {
      ...audit,
      truth: { deliveredAt: null },
    });
    if (
      changed.outputDigest !== report.outputDigest ||
      changed.truth.deliveryReportLagMs === report.truth.deliveryReportLagMs
    )
      throw Error("隐藏真值隔离失败");
  }
  for (const key of Object.keys(totals)) totals[key] += report[key];
  const {
    scenario,
    steps,
    deliveries,
    passed,
    failed,
    unverified,
    inputDigest,
    outputDigest,
    scriptDigest,
    tableDigest,
    timing,
  } = report;
  const { V, D } = report.totals;
  const issues = report.checks.filter((check) => check.status !== "pass");
  console.log(
    JSON.stringify({
      scenario,
      steps,
      deliveries,
      passed,
      failed,
      unverified,
      V,
      D,
      issues,
      inputDigest,
      outputDigest,
      scriptDigest,
      tableDigest,
      timing,
      effects: audit.effects,
      recovery: audit.recovery,
      business: report.business,
      ruleDigest: report.ruleDigest,
      adapterDigest: report.adapterDigest,
      sealDigest: report.sealDigest,
    }),
  );
}
console.log(JSON.stringify(totals));
if (totals.failed || totals.unverified) process.exitCode = 1;
