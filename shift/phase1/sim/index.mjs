import { createHash } from "node:crypto";
import { at, normalizeMessages } from "./events.mjs";
import { lunch, changes } from "./lunch.mjs";
import { camera, digest } from "./frames.mjs";

import { faultPlan } from "./faults.mjs";
export { faultScenarios } from "./faults.mjs";
function script(scenario) {
  if (scenario === "messages17") {
    const events = normalizeMessages();
    return {
      storeKey: "sim-store",
      start: events[0].receivedAt,
      end: events.at(-1).receivedAt,
      events,
      tables: 0,
      changes: [],
    };
  }
  if (scenario === "lunch" || scenario === "lunch-missing")
    return {
      storeKey: "lunch",
      start: at("11:00:00"),
      end: at("13:30:00"),
      events: lunch().filter(
        (event) => scenario === "lunch" || event.eventId !== "E47",
      ),
      tables: 3,
      changes,
    };
  return faultPlan(scenario);
}

function priority({ kind }) {
  if (kind.startsWith("sim.")) return 0;
  return kind === "manager_ack" ? 2 : 1;
}

function calendar(plan) {
  const batches = new Map();
  for (const event of plan.events) {
    if (!batches.has(event.receivedAt)) batches.set(event.receivedAt, []);
    batches.get(event.receivedAt).push(event);
  }
  const times = new Set([
    plan.start,
    plan.end,
    ...batches.keys(),
    ...(plan.extra ?? []),
  ]);
  if (plan.tables) {
    for (let time = plan.start; time <= plan.end; time += 1000) times.add(time);
  } else {
    for (const time of batches.keys()) {
      for (const seconds of [1, 2, 45, 60, 120, 180, 300, 720, 1200]) {
        if (time + seconds * 1000 < plan.end) times.add(time + seconds * 1000);
      }
    }
  }
  return { times: [...times].sort((left, right) => left - right), batches };
}

function canonical(key, value) {
  if (["runId", "wallTime", "transportMs"].includes(key)) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((name) => [name, value[name]]),
  );
}

export function createReplay({
  scenario = "lunch",
  seed = 17,
  step,
  speed = Infinity,
  models,
} = {}) {
  if (typeof step !== "function") throw new TypeError("step required");
  if (!Number.isSafeInteger(seed)) throw new TypeError("integer seed required");
  const plan = script(scenario);
  const { times, batches } = calendar(plan);
  const slots = new Map();
  const sample = camera({ ...plan, seed, slots });
  const input = createHash("sha256"),
    output = createHash("sha256");
  let cursor = 0,
    playing = false,
    busy = false,
    wake,
    sealed,
    failed,
    previous;
  const timeline = [],
    samples = [];
  const last = new Map();
  const meta = {
    scenario,
    seed,
    storeKey: plan.storeKey,
    start: plan.start,
    end: plan.end,
    scriptDigest: digest([plan.events, plan.changes, times, plan.model]),
    adapterDigest: digest([
      camera.toString(),
      calendar.toString(),
      normalizeMessages.toString(),
      plan.disturb?.toString(),
    ]),
    zone: "Asia/Shanghai",
    version: 1,
    checkpoint: "empty",
  };

  async function advance() {
    if (failed) throw failed;
    if (busy) throw new Error("Step in progress");
    if (sealed) return { done: true };
    busy = true;
    try {
      const now = times[cursor];
      const events = (batches.get(now) ?? []).sort(
        (left, right) => priority(left) - priority(right),
      );
      slots.clear();
      const frames = sample(
        now,
        events.some((event) => event.kind === "sim.restart"),
      );
      const batch = { now, events, frames };
      for (const frame of frames) {
        const prior = last.get(frame.tableKey);
        const delta = prior
          ? frame.grid.filter(
              (cell, index) => Math.abs(cell - prior.grid[index]) > 10,
            ).length / frame.grid.length
          : null;
        const health =
          frame.quality !== "ok" ||
          frame.cropDigest !== digest(frame.grid) ||
          frame.capturedAt !== now ||
          prior?.frameSeq >= frame.frameSeq;
        if (
          !prior ||
          health ||
          prior.boot !== frame.boot ||
          delta > 0 ||
          prior.regionRev !== frame.regionRev ||
          now === plan.end
        ) {
          const {
            tableKey,
            boot,
            regionRev,
            capturedAt,
            frameSeq,
            quality,
            cropDigest,
          } = frame;
          samples.push({
            now,
            tableKey,
            boot,
            regionRev,
            capturedAt,
            frameSeq,
            quality,
            cropDigest,
            delta,
          });
        }
        last.set(frame.tableKey, frame);
      }
      input.update(JSON.stringify(batch));
      models?.begin(batch, plan.model, slots);
      const result = await step(structuredClone(batch));
      const view =
        result && typeof result === "object" && !Array.isArray(result)
          ? { ...result }
          : result;
      if (view?.now === now) delete view.now;
      if (view?.agent?.now === now)
        view.agent = { ...view.agent, now: undefined };
      if (view?.snapshot?.now === now)
        view.snapshot = { ...view.snapshot, now: undefined };
      const encoded = JSON.stringify(view ?? null, canonical);
      output.update(JSON.stringify([now, encoded]));
      if (encoded !== previous || events.length || now === plan.end) {
        timeline.push({ now, events, view: JSON.parse(encoded) });
      }
      previous = encoded;
      cursor++;
      if (cursor === times.length) {
        sealed = {
          ...meta,
          steps: cursor,
          deliveries: plan.events.length,
          inputDigest: input.digest("hex"),
          outputDigest: output.digest("hex"),
          timeline,
          samples,
          modelAudit: models?.audit(),
        };
        sealed.sealDigest = digest(sealed);
      }
      return { now, events: structuredClone(events), result, done: !!sealed };
    } catch (error) {
      failed = error;
      throw error;
    } finally {
      busy = false;
    }
  }
  function setSpeed(rate) {
    if (typeof rate !== "number" || !(rate > 0))
      throw new RangeError("positive speed required");
    speed = rate;
    wake?.();
  }
  setSpeed(speed);
  function pause() {
    playing = false;
    wake?.();
  }
  async function play() {
    if (playing || busy) throw new Error("Replay in progress");
    playing = true;
    try {
      while (playing && !sealed) {
        if (cursor && speed !== Infinity) {
          await new Promise((resolve) => {
            const timer = setTimeout(
              resolve,
              (times[cursor] - times[cursor - 1]) / speed,
            );
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = undefined;
          if (!playing) break;
        } else if (cursor % 100 === 99)
          await new Promise((resolve) => setImmediate(resolve));
        if (playing) await advance();
      }
      return sealed;
    } finally {
      playing = false;
    }
  }
  return {
    next: async () => {
      if (playing) throw new Error("Pause first");
      return advance();
    },
    pause,
    play,
    setSpeed,
    clock: () =>
      times[Math.min(times.length - 1, Math.max(0, cursor - (busy ? 0 : 1)))],
    result: () => sealed,
  };
}

export async function runScenario(options) {
  return createReplay(options).play();
}
