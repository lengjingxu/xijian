import { runScenario } from "./index.mjs";
import { scoreRun, scenarios } from "./score.mjs";
import { isolationExperiment } from "./experiment.mjs";

const [name = "lunch", seedText = "17", mode = "inputs"] =
  process.argv.slice(2);
const seed = Number(seedText);
if (!["host", "inputs"].includes(mode))
  throw new Error("Choose inputs or host");
async function comparisons(scenario) {
  if (scenario !== "R3" || mode !== "host") return;
  const { startRun } = await import("../host/runtime.mjs");
  const replays = {};
  for (const variant of ["altered", "single", "accelerated", "restart"]) {
    const host = await startRun({
      scenario,
      seed,
      alterHidden: variant === "altered",
    });
    try {
      if (variant === "accelerated") host.replay.setSpeed(100000);
      if (variant === "single") while (!(await host.replay.next()).done) {}
      else await host.replay.play();
      replays[variant] = host.replay.result();
    } finally {
      await host.close();
    }
  }
  return replays;
}
if (name === "isolation") {
  const report = await isolationExperiment(seed);
  console.log(JSON.stringify(report, null, 2));
  if (!report.consistent) process.exitCode = 1;
} else {
  if (name !== "all" && !scenarios.includes(name))
    throw new Error("Unknown offline scenario");
  let baseline;
  for (const scenario of name === "all" ? scenarios : [name]) {
    const host =
      mode === "host"
        ? await import("../host/runtime.mjs").then(({ startRun }) =>
            startRun({ scenario, seed }),
          )
        : null;
    try {
      const run = host
        ? await host.replay.play()
        : await runScenario({
            scenario,
            seed,
            step: ({ now, events, frames }) => ({
              now,
              ids: events.map((event) => event.eventId),
              regions: frames.length,
            }),
          });
      if (scenario === "R1-base") baseline = run;
      const replays = await comparisons(scenario);
      const report = scoreRun(run, {
        ...(host
          ? (await import("../host/audit.mjs")).measure(run, host.audit())
          : {}),
        baseline,
        replays,
      });
      if (name === "all") {
        const {
          scenario,
          steps,
          deliveries,
          inputDigest,
          outputDigest,
          status,
          passed,
          failed,
          unverified,
        } = report;
        console.log(
          JSON.stringify({
            mode,
            scenario,
            steps,
            deliveries,
            inputDigest,
            outputDigest,
            status,
            passed,
            failed,
            unverified,
            V: report.totals?.V,
            D: report.totals?.D,
            failures: report.checks.filter((item) => item.status === "fail"),
          }),
        );
      } else console.log(JSON.stringify({ mode, ...report }, null, 2));
      if (report.failed) process.exitCode = 1;
      else if (host && report.unverified && !process.exitCode)
        process.exitCode = 2;
    } finally {
      await host?.close();
    }
  }
}
