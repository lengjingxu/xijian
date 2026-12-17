import { randomUUID } from "node:crypto";
import { isolate } from "./isolate.mjs";
import { visible } from "./boundary.mjs";
import { createReplay } from "../sim/index.mjs";
import { createModels } from "../sim/models.mjs";

const decisions = [
  ["chase", 300],
  ["payment", 60],
  ["recheck", 180],
  ["away", 120],
  ["departure", 120],
].map(([action, after]) => [
  { version: 1, action, after },
  { action, after },
]);
export async function startRun({
  scenario = "lunch",
  seed = 17,
  onStep,
  interactive = false,
  alterHidden = false,
  cameraBusyAt,
} = {}) {
  const runId = randomUUID();
  const storeKey = scenario === "messages17" ? "sim-store" : "lunch";
  const models = await createModels({ decisions });
  const evidence = new Map();
  const calls = [];
  const outbound = [];
  async function submit({ stage, tableKey, reason, input }) {
    calls.push({ stage, tableKey, reason });
    if (stage === "V")
      return models.submit(stage, {
        tableKey,
        reason,
        observationId: input.sample,
      });
    const { action, after } = input;
    const id = await models.submit(stage, {
      tableKey,
      reason,
      summary: { version: 1, action, after },
    });
    evidence.set(id, input.evidence);
    return id;
  }
  function drain() {
    return models.drain().map((reply) => {
      if (evidence.has(reply.id)) {
        if (reply.value && typeof reply.value === "object")
          reply.value.evidence = evidence.get(reply.id);
        evidence.delete(reply.id);
      }
      return reply;
    });
  }
  const worker = isolate(
    "engine.mjs",
    ["boundary.mjs", "resources.mjs", "../memory", "../agent"],
    { submit },
    true,
    (name) => outbound.push(name),
  );
  async function close() {
    await Promise.all([worker.close(), models.close()]);
  }
  try {
    const permissions = await worker.call("open", { storeKey, runId });
    let last;
    const replay = createReplay({
      scenario,
      seed,
      models,
      async step(input) {
        const batch = visible(
          alterHidden
            ? { ...input, expect: [false], truth: { served: true } }
            : input,
        );
        if (
          cameraBusyAt != null &&
          [cameraBusyAt, cameraBusyAt + 1000].includes(batch.now)
        ) {
          batch.events = [
            ...batch.events,
            {
              env: "offline",
              storeKey,
              kind: "sim.o5",
              active: batch.now === cameraBusyAt,
              receivedAt: batch.now,
            },
          ];
        }
        if (interactive)
          batch.events = batch.events.filter(
            (event) => event.kind !== "manager_ack",
          );
        last = await worker.call("step", { batch, replies: drain() });
        onStep?.(last, input);
        if (interactive) return null;
        if (!last.agent) return last;
        const { now, regions, ...agent } = last.agent;
        agent.regions = regions.map(
          ({ tableKey, boot, regionRev, round, armed }) => ({
            tableKey,
            boot,
            regionRev,
            round,
            armed,
          }),
        );
        return { ...last, agent };
      },
    });
    return {
      runId,
      replay,
      close,
      permissions,
      inspect: () => last,
      audit: () => ({
        calls: structuredClone(calls),
        permissions,
        outbound: [...outbound],
      }),
      async ack(input) {
        const result = await worker.call("ack", input);
        if (result.agent) last = { ...last, agent: result.agent };
        return { status: result.status };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
