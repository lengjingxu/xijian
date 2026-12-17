import test from "node:test";
import assert from "node:assert/strict";
import { faultScenarios, runScenario } from "./index.mjs";
import { at } from "./events.mjs";
import { digest } from "./frames.mjs";

const start = at("11:00:00");
test("each independent fault plan delivers only present facts in receive order", async () => {
  for (const scenario of faultScenarios) {
    let last = -1;
    const run = await runScenario({
      scenario,
      step({ now, events, frames }) {
        assert.ok(now > last);
        last = now;
        for (const event of events) {
          assert.equal(event.receivedAt, now);
          assert.ok(event.occurredAt <= now);
        }
        assert.equal(
          frames.length,
          scenario === "R2" ? 8 : (now - start) % 1000 !== 0 ? 0 : 2,
        );
        assert.doesNotMatch(
          JSON.stringify({ events, frames }),
          /expect|truth|scenario|future|invariants/,
        );
      },
    });
    assert.equal(run.end, last);
  }
});

test("four boundary cases have a shared prefix, a tick at 179999 ms and different due input", async () => {
  const observations = [];
  for (const scenario of faultScenarios.filter((name) =>
    name.startsWith("A5-"),
  )) {
    const prefix = [];
    let due, previous;
    await runScenario({
      scenario,
      step(batch) {
        if (batch.now < start + 190000) prefix.push(batch);
        if (batch.now === start + 191999) previous = batch;
        if (batch.now === start + 192000) due = batch;
      },
    });
    assert.equal(previous.frames.length, 0);
    assert.equal(due.now - previous.now, 1);
    observations.push({
      prefix: digest(prefix),
      frame: due.frames[0],
      events: due.events,
    });
  }
  assert.equal(new Set(observations.map((row) => row.prefix)).size, 1);
  assert.notEqual(
    observations[0].frame.cropDigest,
    observations[1].frame.cropDigest,
  );
  assert.equal(observations[2].frame.quality, "occluded");
  assert.equal(observations[3].events[0].kind, "manager_confirmed_return");
});

test("freeze, bad digest, delay, revoked scope and retry retain their evidence", async () => {
  const capture = async (scenario, ms) => {
    let sample;
    await runScenario({
      scenario,
      step(batch) {
        if (batch.now === start + ms) sample = batch;
      },
    });
    return sample;
  };
  const bad = (await capture("A6", 24000)).frames[0];
  assert.notEqual(digest(bad.grid), bad.cropDigest);
  const stale = (await capture("A6", 28000)).frames[0];
  assert.equal(start + 28000 - stale.capturedAt, 15001);
  assert.equal((await capture("A8", 12000)).frames[0].capturedAt, start + 5000);
  assert.equal(
    (await capture("P3", 307000)).events[0].kind,
    "sim.authorization",
  );
  assert.equal((await capture("P3", 305000)).events.at(-1).kind, "manager_ack");
  const retry = (await capture("R1-before", 8000)).events;
  assert.equal(retry[0].kind, "sim.restart");
  assert.equal(retry[1].occurredAt, start + 5000);
});
