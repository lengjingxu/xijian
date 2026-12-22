import test from "node:test";
import assert from "node:assert/strict";
import { createModels } from "./models.mjs";
import { runScenario } from "./index.mjs";
import { at } from "./events.mjs";

async function experiment(scenario, step) {
  const models = await createModels();
  try {
    return await runScenario({
      scenario,
      models,
      step: (batch) => step(models, batch, batch.now - at("11:00:00")),
    });
  } finally {
    await models.close();
  }
}

test("separate restricted processes match only the current sample and a versioned visible summary", async () => {
  let old;
  const replies = [];
  const run = await experiment("A5-static", async (models, { frames }, ms) => {
    if (ms === 12000) {
      old = frames[0];
      await models.submit("V", old);
      assert.deepEqual(models.drain(), []);
    }
    if (ms === 13000) {
      replies.push(...models.drain());
      const summary = { remains: true, left: true, version: 1, paid: true };
      await models.submit("D", { tableKey: "T1", summary });
      await models.submit("D", {
        tableKey: "T1",
        summary: { ...summary, version: 2 },
        retry: true,
      });
      await models.submit("V", old);
      await models.submit("V", { ...frames[0], tableKey: "T2" });
    }
    replies.push(...models.drain());
  });
  assert.equal(run.modelAudit.isolated, true);
  assert.equal(run.modelAudit.calls.length, 5);
  assert.deepEqual(replies[0].value, {
    visible: true,
    seated: false,
    remains: true,
  });
  assert.equal(replies.filter((row) => row.status === "unavailable").length, 3);
  assert.equal(replies.at(-1).value.action, "recheck");
  assert.equal(run.modelAudit.calls[1].receivedAt, at("11:00:14"));
});

test("malformed, offline, denied and absent model responses have no online fallback", async () => {
  for (const [scenario, status] of [
    ["A1", "unavailable"],
    ["A7-network", "offline"],
    ["A7-malformed", "malformed"],
    ["A7-denied", "denied"],
  ]) {
    const run = await experiment(scenario, async (models, { frames }, ms) => {
      if (ms === 7000) await models.submit("V", frames[0]);
      models.drain();
    });
    assert.equal(run.modelAudit.calls[0].status, status);
  }
});

test("virtual delayed and adversarial replies are candidates only", async () => {
  const run = await experiment("A6", async (models, { frames }, ms) => {
    if (ms === 62000) await models.submit("V", frames[0]);
    if (models.drain().length) assert.equal(ms, 108000);
  });
  assert.equal(run.modelAudit.calls[0].receivedAt, at("11:01:48"));
  const replies = [];
  await experiment("R2", async (models, { frames }, ms) => {
    if (ms === 7000) {
      await models.submit("V", frames[1]);
      await models.submit("D", {
        tableKey: "T1",
        summary: { version: 1, seated: true },
      });
    }
    replies.push(...models.drain());
  });
  assert.equal(replies[0].value.conflict, true);
  assert.equal(replies[1].value.action, "dispatch");
});
