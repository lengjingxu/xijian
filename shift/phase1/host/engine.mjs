import { createResources } from "./resources.mjs";
import { createMemory } from "../memory/index.mjs";
import { createAgent } from "../agent/index.mjs";
import { guard, regions } from "./boundary.mjs";
import { connect } from "./ipc.mjs";
import { DatabaseSync } from "node:sqlite";

import { channel } from "node:diagnostics_channel";
const traffic = { sockets: 0, http: 0 };
channel("net.client.socket").subscribe(() => traffic.sockets++);
for (const name of ["http.client.request.start", "undici:request:create"])
  channel(name).subscribe(() => traffic.http++);
const permissions = guard();
const resources = createResources();
let releaseO5,
  recovering = false;
let scope,
  memory,
  agent,
  now = 0,
  seq = 0,
  waiting,
  flight,
  offline = false;
let trusted = true,
  online = true,
  authorized = true,
  screen = true,
  phone = true;
const clock = () => now;
const path = "offline.sqlite";
const ports = { open, step, ack, close };
const send = connect(process, ports);
function save(checkpoint) {
  if (!memory.saveAgent({ checkpoint, seq }, seq))
    throw Error("检查点版本失效");
}
function open({ storeKey, runId }) {
  scope = { storeKey, runId, clock };
  memory = createMemory({ ...scope, path });
  const saved = memory.loadAgent();
  const checkpoint = saved?.checkpoint;
  recovering = (saved?.seq ?? 0) !== memory.snapshot().lastSeq;
  agent = createAgent({
    ...scope,
    checkpoint,
    observe: (input) => submit("V", input),
    decide: (input) => submit("D", input),
    save,
  });
  offline = false;
  return permissions;
}
function close() {
  memory?.close();
  memory = agent = waiting = flight = null;
  offline = true;
}
process.once("disconnect", close);

function submit(stage, input) {
  if (waiting) throw Error("重复请求");
  const { tableKey, reason } = agent.inspect().requests.at(-1);
  const result = Promise.withResolvers();
  const sent = send("submit", { stage, tableKey, reason, input });
  waiting = { ...result, sent };
  return result.promise;
}
async function deliver(reply) {
  if (!waiting || reply.id !== (await waiting.sent)) return;
  const request = waiting;
  waiting = null;
  if (reply.status === "ok" || reply.status === "malformed")
    request.resolve(reply.value);
  else
    request.reject(Object.assign(Error("替身不可用"), { code: reply.status }));
  await new Promise((resolve) => setImmediate(resolve));
  if (waiting) await waiting.sent;
  else {
    await flight;
    flight = null;
  }
}
function ack(input) {
  if (
    !agent ||
    !authorized ||
    !screen ||
    !phone ||
    !trusted ||
    input.runId !== scope.runId
  )
    return { status: "denied" };
  const before = JSON.stringify(memory.snapshot());
  const result = agent.ack({
    ...input,
    role: "manager",
    managerRef: "m1",
    storeKey: scope.storeKey,
  });
  if (before !== JSON.stringify(memory.snapshot()))
    throw Error("回执改变了业务事实");
  return { status: result.status, agent: agent.inspect() };
}
function touch(event) {
  if (
    event.managerRef !== "m1" ||
    event.role !== "manager" ||
    event.storeKey !== scope.storeKey
  )
    return "denied";
  const matches = agent
    .inspect()
    .advice.filter(
      (card) =>
        card.cycle === event.cycle &&
        (!event.adviceId ||
          (card.adviceId === event.adviceId && event.version === card.version)),
    );
  if (matches.length !== 1) return "expired";
  return ack({ ...matches[0], runId: scope.runId }).status;
}
function control(event) {
  switch (event.kind) {
    case "sim.o5":
      if (event.active) {
        releaseO5 ??= resources.acquire("o5", [
          "camera",
          "microphone",
          "speaker",
        ]);
      } else {
        releaseO5?.();
        releaseO5 = null;
      }
      break;
    case "sim.network":
      online = event.online;
      break;
    case "sim.authorization":
      authorized = event.allowed;
      break;
    case "sim.clock":
      trusted = event.trusted;
      break;
    case "sim.display":
      screen = event.available;
      break;
    case "sim.phone":
      phone = event.online;
      break;
    case "sim.power_loss":
      close();
      break;
    case "sim.restart":
      close();
      open(scope);
      break;
    case "sim.denied_probe":
      return Object.hasOwn(ports, event.operation) ? "exposed" : "denied";
    case "sim.preview":
    case "sim.disconnect_model":
      break;
    case "sim.interrupt":
    case "sim.page_failure":
      return "injected";
    default:
      return "unsupported";
  }
  return "ok";
}
async function step({ batch, replies }) {
  const { events, frames } = batch;
  now = batch.now;
  const controls = events.filter((event) => event.kind.startsWith("sim."));
  const statuses = controls.map(control);
  const interrupt = controls.find(
    (event) => event.kind === "sim.interrupt",
  )?.point;
  if (offline) return { now, statuses, paused: true };
  const facts = events.filter(
    (event) => !event.kind.startsWith("sim.") && event.kind !== "manager_ack",
  );
  if (interrupt === "before") {
    const result = rollback(facts, statuses);
    close();
    return result;
  }
  const receipts = facts.map((event) => memory.ingest(event));
  const snapshot = memory.snapshot();
  seq = snapshot.lastSeq;
  if (interrupt === "corrupt") {
    const db = new DatabaseSync(path);
    try {
      const result = db
        .prepare("UPDATE checkpoint SET hash='invalid' WHERE name='projection'")
        .run();
      if (result.changes !== 1) throw Error("未找到投影");
      if (JSON.stringify(snapshot) !== JSON.stringify(memory.snapshot()))
        throw Error("投影重建不一致");
    } finally {
      db.close();
    }
  }
  if (interrupt === "after") {
    close();
    return { now, statuses, snapshot, receipts, paused: true };
  }
  const prior = waiting;
  const current = agent.tick({
    now,
    snapshot,
    events: facts.filter((_, index) => receipts[index].status === "accepted"),
    frames:
      authorized && trusted ? resources.capture(() => regions(frames)) : [],
    online: online && !recovering,
    authorized,
    clockTrusted: trusted && snapshot.clockTrusted,
    screen,
  });
  recovering = false;
  if (waiting && !prior) {
    flight = current;
    await waiting.sent;
  } else await current;
  if (interrupt === "sent") {
    close();
    return { now, statuses, snapshot, receipts, paused: true };
  }
  for (const reply of replies) await deliver(reply);
  const acknowledgements = events
    .filter((event) => event.kind === "manager_ack")
    .map(touch);
  return {
    now,
    snapshot,
    receipts,
    agent: agent.inspect(),
    statuses,
    acknowledgements,
    traffic,
    checkpointSeq: memory.loadAgent()?.seq,
    display: screen && phone && authorized && trusted,
  };
}
function rollback(facts, statuses) {
  const db = new DatabaseSync(path);
  const prior = memory.snapshot().lastSeq;
  try {
    db.exec(
      "CREATE TRIGGER abort_projection BEFORE INSERT ON checkpoint WHEN NEW.name='projection' BEGIN SELECT RAISE(ABORT,'injected rollback'); END",
    );
    try {
      memory.ingest(facts[0]);
      throw Error("未触发回滚");
    } catch (error) {
      if (!error.message.includes("injected rollback")) throw error;
    }
    if (memory.snapshot().lastSeq !== prior) throw Error("回滚失败");
    return { now, statuses, paused: true, rolledBack: true };
  } finally {
    db.exec("DROP TRIGGER IF EXISTS abort_projection");
    db.close();
  }
}
