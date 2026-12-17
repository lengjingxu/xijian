import test from "node:test";
import assert from "node:assert/strict";
import { createReplay, runScenario } from "./index.mjs";
import { at, normalizeMessages } from "./events.mjs";
import { digest } from "./frames.mjs";
import messages from "./messages.json" with { type: "json" };

test("17 synthetic deliveries round trip except for the receive time representation", async () => {
  assert.equal(
    digest(messages),
    "61ff42dabe118057d40650ef9e1898ef5147a5a15b4e4b70068255a9bfa2b11d",
  );
  const seen = [];
  const run = await runScenario({
    scenario: "messages17",
    step({ now, events, frames }) {
      assert.deepEqual(frames, []);
      for (const event of events) {
        assert.equal(event.receivedAt, now);
        assert.equal(
          event.businessDay,
          seen.length === 16 ? "2026-12-17" : "2026-12-16",
        );
        assert.equal("occurredAt" in event, false);
        const { businessDay, storeKey, env, ...fields } = event;
        assert.deepEqual(fields, {
          ...messages[seen.length],
          receivedAt: Date.parse(messages[seen.length].receivedAt),
        });
        seen.push(event.eventId);
      }
    },
  });
  assert.equal(run.deliveries, 17);
  assert.equal(new Set(seen).size, 16);
  assert.equal(seen[1], seen[3]);
});

test("R3 input adapter drops scoring and future fields including nested line labels", () => {
  const modified = messages.map((event, index) => ({
    ...event,
    expect: messages.at(-index - 1),
    truth: "private",
    future: 123,
    lines: event.lines?.map((line) => ({ ...line, expect: "private" })),
  }));
  assert.deepEqual(normalizeMessages(modified), normalizeMessages());
});

test("lunch is sequential, monotone, synthetic, delayed and independent of callback mutation", async () => {
  let previous = 0,
    reboot = false,
    count = 0;
  const run = await runScenario({
    step: async ({ now, events, frames }) => {
      assert.ok(now > previous);
      previous = now;
      assert.equal(frames.length, 3);
      assert.equal(frames[0].frameSeq, frames[2].frameSeq);
      assert.equal(frames[0].capturedAt, now);
      assert.equal(
        JSON.stringify({ events, frames }).match(
          /truth|expect|scenario|intent/i,
        ),
        null,
      );
      if (now === at("11:44:15")) assert.deepEqual(events, []);
      if (now === at("11:44:25")) assert.equal(events[0].eventId, "E47");
      if (now === at("11:32:00")) events[0].lines.length = 0;
      if (now === at("11:32:06")) assert.equal(events[0].lines.length, 1);
      if (now === at("12:04:00"))
        reboot = frames[0].boot === "b2" && frames[0].frameSeq === 1;
      if (now === at("12:20:00"))
        count = events.filter((event) => event.occurredAt < now).length;
    },
  });
  assert.ok(reboot);
  assert.equal(count, 2);
  assert.equal(run.steps, 9001);
  assert.equal(run.end, at("13:30:00"));
});

test("pause, manual and accelerated clocks yield identical normalized digests", async () => {
  const scenario = "messages17";
  const baseline = await runScenario({
    scenario,
    step: ({ now }) => ({ now, runId: "one" }),
  });
  let ticks = 0;
  const replay = createReplay({
    scenario,
    speed: 1e9,
    step: ({ now }) => {
      assert.equal(replay.clock(), now);
      if (++ticks === 3) replay.pause();
      return { runId: "two", now };
    },
  });
  await replay.next();
  assert.equal(await replay.play(), undefined);
  assert.equal(ticks, 3);
  assert.equal(replay.result(), undefined);
  replay.setSpeed(Infinity);
  const result = await replay.play();
  assert.equal(result.inputDigest, baseline.inputDigest);
  assert.equal(result.outputDigest, baseline.outputDigest);
  assert.equal((await replay.next()).done, true);
});

test("invalid inputs, concurrent stepping and broken callbacks fail closed", async () => {
  assert.throws(() => createReplay({ scenario: "real", step() {} }));
  assert.throws(() => createReplay({ step() {}, speed: 0 }));
  const replay = createReplay({
    async step() {
      await Promise.resolve();
      throw new Error("broken");
    },
  });
  const first = replay.next();
  await assert.rejects(replay.next(), /progress/);
  await assert.rejects(first, /broken/);
  await assert.rejects(replay.play(), /broken/);
  assert.equal(replay.result(), undefined);
});
