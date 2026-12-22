import test from "node:test";
import assert from "node:assert/strict";
import { runScenario } from "./index.mjs";
import { at } from "./events.mjs";
import { scoreRun, scoreMatrix, scenarios } from "./score.mjs";
import { meter, distribution, inspectViews } from "./metrics.mjs";
import { isolationExperiment } from "./experiment.mjs";
import { createModels } from "./models.mjs";

test("all A/P/R rows and two scripts require positive evidence even for zero side effects", async () => {
  const runs = {};
  for (const scenario of scenarios)
    runs[scenario] = await runScenario({ scenario, step() {} });
  const report = scoreMatrix(runs);
  assert.equal(report.unverified, scenarios.length);
  assert.equal(report.passed, 0);
  assert.ok(
    report.results.every(
      (row) =>
        row.totals === null &&
        row.checks.some(
          (check) =>
            check.label === "side effect network" &&
            check.status === "unverified",
        ),
    ),
  );
  assert.equal(scoreMatrix({}).unverified, scenarios.length);
  assert.throws(() => scoreRun({}), /seal/);
  runs.messages17.timeline[1].events.push({});
  assert.throws(() => scoreRun(runs.messages17), /seal/);
});

test("only explicitly interrupted intervals with a recovered view may omit observations", () => {
  const initial = {
    now: 0,
    view: {
      snapshot: { tables: {} },
      agent: { advice: [], reviews: [], receipts: [] },
    },
  };
  const outage = {
    now: 1,
    events: [{ kind: "sim.power_loss" }],
    view: { paused: true },
  };
  const recovered = { ...initial, now: 2, events: [{ kind: "sim.restart" }] };
  assert.equal(inspectViews([initial, outage, recovered]).complete, true);
  assert.equal(inspectViews([initial, outage]).complete, false);
  assert.equal(
    inspectViews([initial, { ...outage, events: [] }, recovered]).complete,
    false,
  );
  assert.equal(
    inspectViews([initial, { ...outage, view: null }, recovered]).complete,
    false,
  );
});

test("R3 changed hidden delivery changes scorer only, never callback inputs or output", async () => {
  const step = ({ now, events, frames }) => ({
    now,
    ids: events.map((event) => event.eventId),
    seq: frames[0].frameSeq,
  });
  const first = await runScenario({ scenario: "lunch", seed: 2, step });
  const changed = await runScenario({ scenario: "lunch", seed: 2, step });
  const original = scoreRun(first);
  const altered = scoreRun(changed, { truth: { deliveredAt: at("11:44:02") } });
  assert.equal(original.truth.deliveryReportLagMs, 10000);
  assert.equal(altered.truth.deliveryReportLagMs, 23000);
  assert.equal(
    scoreRun(first, { truth: null }).truth.deliveryReportLagMs,
    null,
  );
  assert.equal(original.inputDigest, altered.inputDigest);
  assert.equal(original.outputDigest, altered.outputDigest);
  assert.equal(first.sealDigest, changed.sealDigest);
  const different = await runScenario({ scenario: "lunch", seed: 3, step });
  assert.notEqual(first.inputDigest, different.inputDigest);
});

test("R3 restricted receiver restarts from a digest and preserves bytes across playback modes", async () => {
  const experiment = await isolationExperiment();
  assert.equal(experiment.consistent, true);
  assert.equal(experiment.results.length, 5);
  assert.equal(experiment.results.at(-1).boots, 2);
  assert.notEqual(
    experiment.results[0].hiddenDigest,
    experiment.results[1].hiddenDigest,
  );
});

test("R3 scoring compares independent sealed outputs, including counterfactuals", async () => {
  const replay = () =>
    runScenario({
      scenario: "R3",
      step: ({ now, frames }) => ({
        now,
        agent: { regions: frames.map(({ boot }) => ({ boot })) },
      }),
    });
  const baseline = await replay();
  const altered = await replay();
  assert.throws(
    () => scoreRun(baseline, { replays: { altered: baseline } }),
    /Independent/,
  );
  const result = scoreRun(baseline, { replays: { altered } });
  assert.equal(
    result.checks.find((item) => item.label === "distinct hidden truth").status,
    "pass",
  );
  assert.equal(
    result.checks.find((item) => item.label === "altered outputDigest").status,
    "pass",
  );
  assert.equal(result.status, "unverified");
  const changed = await runScenario({
    scenario: "R3",
    step: () => ({ answer: 1 }),
  });
  assert.equal(
    scoreRun(baseline, { replays: { altered: changed } }).status,
    "fail",
  );
});

test("a single call in a stable window fails despite no visible cards", async () => {
  const models = await createModels();
  try {
    const run = await runScenario({
      scenario: "A2",
      models,
      async step({ now, frames }) {
        if (now === at("11:02:00")) await models.submit("V", frames[0]);
        models.drain();
      },
    });
    const report = scoreRun(run, { prices: { V: 2 } });
    assert.equal(report.status, "fail");
    assert.equal(report.totals.estimatedCost, 2);
    assert.ok(
      report.checks.some(
        (item) => item.label === "quiet store" && item.status === "fail",
      ),
    );
  } finally {
    await models.close();
  }
});

test("reappearing, stale, wrong-table, unauthorized cards, repeated reads and external side effects fail", async () => {
  const card = {
    adviceId: "a",
    issueKey: "i",
    tableKey: "T1",
    cycle: "C2",
    occupancy: "o",
    bindingRev: 1,
    version: 1,
    expiresAt: at("11:00:01"),
    action: "dispatch",
    audience: "staff",
    evidence: ["E1"],
  };
  const receipt = { adviceId: "a", version: 1, managerRef: "m1" };
  const run = await runScenario({
    scenario: "A1",
    step({ now }) {
      return {
        snapshot: { tables: { T1: { cycle: "C1" } } },
        agent: {
          advice: now === at("11:00:01") ? [] : [card],
          reviews: [],
          receipts: [receipt, receipt],
        },
      };
    },
  });
  const report = scoreRun(run, { effects: { network: 1 } });
  assert.equal(report.status, "fail");
  for (const key of [
    "stale",
    "unsafe",
    "misbound",
    "duplicateReads",
    "duplicates",
  ])
    assert.ok(report.views[key] > 0);
  assert.ok(
    report.checks.some(
      (item) => item.label === "side effect network" && item.status === "fail",
    ),
  );
});

test("meter includes retries and failed sends, preserves unknown rates and nearest-rank tails", () => {
  const entry = {
    stage: "V",
    now: 1,
    reason: "change",
    status: "ok",
    tableKey: "T1",
  };
  const calls = [
    entry,
    { ...entry, retry: true, status: "malformed" },
    { ...entry, stage: "D" },
  ];
  assert.equal(meter(calls).estimatedCost, null);
  const summary = meter(calls, { V: 2, D: 1 });
  assert.deepEqual(
    [
      summary.V,
      summary.D,
      summary.estimatedCost,
      summary.failures,
      summary.retries,
    ],
    [2, 1, 5, 1, 1],
  );
  assert.equal(summary.byTable.length, 2);
  assert.equal(distribution([], "wait").p95, null);
  assert.deepEqual(
    distribution(
      [{ wait: 0 }, { wait: 10 }, { wait: 8 }, { wait: 20, tableKey: "T8" }],
      "wait",
    ),
    { n: 4, p50: 8, p95: 20, max: 20, worstTable: "T8" },
  );
});
