import { spawn } from "node:child_process";
import { once } from "node:events";
import { digest } from "./frames.mjs";

function lookupWorker() {
  if (
    ["net", "child", "worker", "fs.read", "fs.write"].some((name) =>
      process.permission.has(name),
    ) ||
    Object.keys(process.env).some((key) => key !== "__CF_USER_TEXT_ENCODING")
  )
    process.exit(1);
  let table;
  process.on("message", ({ id, rows, key }) => {
    if (!table) {
      table = new Map(rows);
      process.send({ id, value: "isolated" });
    } else process.send({ id, value: table.get(key) ?? null });
  });
}

async function worker(rows) {
  const child = spawn(
    process.execPath,
    ["--permission", "--eval", "(" + lookupWorker.toString() + ")()"],
    {
      cwd: "/",
      env: {},
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    },
  );
  let sequence = 0;
  const waiting = new Map();
  const closed = once(child, "exit");
  function rejectAll() {
    for (const { reject } of waiting.values())
      reject(new Error("Offline model unavailable"));
    waiting.clear();
  }
  child.once("error", rejectAll);
  child.once("disconnect", rejectAll);
  child.on("message", ({ id, value }) => {
    waiting.get(id)?.resolve(value);
    waiting.delete(id);
  });
  const ask = (payload) =>
    new Promise((resolve, reject) => {
      if (!child.connected)
        return reject(new Error("Offline model unavailable"));
      const id = ++sequence;
      waiting.set(id, { resolve, reject });
      child.send({ id, ...payload });
    });
  const close = async () => {
    if (child.connected) child.disconnect();
    await closed;
  };
  try {
    if ((await ask({ rows })) !== "isolated")
      throw new Error("Isolation required");
    return { lookup: (key) => ask({ key }), close };
  } catch (error) {
    await close();
    throw error;
  }
}

const visual = [
  ["v0", { visible: true, seated: false, remains: false }],
  ["v1", { visible: true, seated: true, remains: null }],
  ["v2", { visible: true, seated: false, remains: true }],
  ["conflict", { visible: true, seated: true, remains: true, conflict: true }],
  ["malformed", "invalid"],
];
const candidates = [
  [
    { version: 1, marked: true, confirmedServed: 0 },
    { action: "chase", after: 300 },
  ],
  [
    { version: 1, left: true, paid: true, remains: true },
    { action: "recheck", after: 180 },
  ],
  [
    { version: 1, reversed: true },
    { action: "payment", after: 60 },
  ],
  [
    { version: 1, seated: true },
    { action: "monitor", after: 60 },
  ],
];
function fingerprint(summary) {
  return digest(
    Object.entries(summary).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
  );
}

export async function createModels({ decisions = candidates } = {}) {
  if (Number.parseInt(process.versions.node) < 26)
    throw new Error("Node 26+ required for offline model isolation");
  const business = decisions.map(([summary, reply]) => [
    fingerprint(summary),
    reply,
  ]);
  business.push(["unsafe", { action: "dispatch" }], ["malformed", "invalid"]);
  const vision = await worker(visual);
  let decision;
  try {
    decision = await worker(business);
  } catch (error) {
    await vision.close();
    throw error;
  }
  let now,
    config,
    online = true,
    allowed = true,
    connected = true,
    closed = false;
  const samples = new Map(),
    calls = [],
    pending = [];
  function begin(batch, model = {}, slots = new Map()) {
    if (closed || batch.now <= now)
      throw new Error("Models require a fresh monotone run");
    now = batch.now;
    config = model;
    samples.clear();
    for (const event of batch.events) {
      if (event.kind === "sim.network") online = event.online;
      if (event.kind === "sim.authorization") allowed = event.allowed;
      if (event.kind === "sim.disconnect_model") connected = false;
      if (event.kind === "sim.restart") {
        for (const item of pending) item.call.status = "interrupted";
        pending.length = 0;
      }
    }
    for (const frame of batch.frames) {
      if (
        frame.quality !== "ok" ||
        frame.capturedAt !== now ||
        digest(frame.grid) !== frame.cropDigest
      )
        continue;
      const slot = slots.get(frame.observationId);
      if (slot === undefined) continue;
      samples.set(frame.observationId, {
        tableKey: frame.tableKey,
        key: frame.tableKey === config.conflictTable ? "conflict" : "v" + slot,
      });
    }
  }
  async function submit(
    stage,
    { tableKey, observationId, summary, reason = "unspecified", retry = false },
  ) {
    if (!["V", "D"].includes(stage) || now === undefined || closed)
      throw new Error("No active stage");
    const sample = samples.get(observationId);
    const key =
      stage === "V"
        ? sample?.tableKey === tableKey
          ? sample?.key
          : null
        : summary && fingerprint(summary);
    const id = calls.length + 1;
    const call = {
      id,
      stage,
      tableKey,
      reason,
      retry,
      now,
      requestDigest: digest([stage, tableKey, observationId, summary]),
      status: "pending",
    };
    calls.push(call);
    let value = null;
    if (!allowed || !online || !connected)
      call.status = !allowed ? "denied" : !online ? "offline" : "unavailable";
    else if (key) {
      const service = stage === "V" ? vision : decision;
      const responseKey = config.malformed
        ? "malformed"
        : stage === "D" && config.unsafe
          ? "unsafe"
          : key;
      value = await service.lookup(responseKey);
    }
    if (!value && call.status === "pending") call.status = "unavailable";
    const delay =
      stage === "V" && now >= (config.delayAfter ?? 0)
        ? config.visionDelay
        : stage === "D"
          ? config.decisionDelay
          : undefined;
    pending.push({
      call,
      value,
      readyAt: call.now + (value ? (delay ?? 1000) : 0),
    });
    return id;
  }
  function drain() {
    const ready = [];
    for (const item of pending.filter((entry) => entry.readyAt <= now)) {
      const { call, value } = item;
      pending.splice(pending.indexOf(item), 1);
      if (call.status === "pending")
        call.status = typeof value === "object" ? "ok" : "malformed";
      call.receivedAt = now;
      ready.push({ id: call.id, status: call.status, value });
    }
    return ready;
  }
  return {
    begin,
    submit,
    drain,
    audit: () => ({
      isolated: true,
      tableDigest: digest([visual, business]),
      calls: structuredClone(calls),
    }),
    async close() {
      closed = true;
      await Promise.all([vision.close(), decision.close()]);
    },
  };
}
