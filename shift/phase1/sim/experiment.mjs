import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReplay } from "./index.mjs";
import { digest } from "./frames.mjs";

function witness() {
  const { createHash } = require("node:crypto");
  const denied = ["net", "child", "worker", "fs.read", "fs.write"].map(
    (name) => !process.permission.has(name),
  );
  if (!denied.every(Boolean)) process.exit(1);
  let previous = "",
    clock = -1;
  process.on("message", ({ batch, checkpoint }) => {
    if (checkpoint) previous = checkpoint;
    const { now, events, frames } = batch;
    if (
      now <= clock ||
      events.some((row) => row.receivedAt !== now || row.occurredAt > now) ||
      frames.some((row) => row.capturedAt > now)
    )
      process.exit(2);
    clock = now;
    previous = createHash("sha256")
      .update(JSON.stringify([previous, now, events, frames]))
      .digest("hex");
    process.send({ received: previous, denied });
  });
}

function reader() {
  const child = spawn(
    process.execPath,
    ["--permission", "--eval", "(" + witness.toString() + ")()"],
    { env: {}, cwd: "/", stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  const closed = once(child, "exit");
  return {
    async read(batch, checkpoint) {
      if (!child.connected) throw new Error("Offline witness disconnected");
      const controller = new AbortController();
      try {
        const message = once(child, "message", { signal: controller.signal });
        const disconnect = once(child, "disconnect", {
          signal: controller.signal,
        }).then(() => {
          throw new Error("Witness denied batch");
        });
        child.send({ batch, checkpoint });
        return (await Promise.race([message, disconnect]))[0];
      } finally {
        controller.abort();
      }
    },
    async close() {
      if (child.connected) child.disconnect();
      await closed;
    },
  };
}

export async function isolationExperiment(seed = 17) {
  if (Number.parseInt(process.versions.node) < 26)
    throw new Error("Node 26+ required");
  const results = [];
  for (const mode of [
    "baseline",
    "altered",
    "single",
    "accelerated",
    "restart",
  ]) {
    const hidden =
      mode === "altered"
        ? { truth: false, expect: [] }
        : { truth: true, expect: ["private"] };
    let worker = reader(),
      checkpoint,
      boots = 1;
    try {
      const replay = createReplay({
        scenario: "R3",
        seed,
        speed: mode === "accelerated" ? 100000 : Infinity,
        async step(batch) {
          const restart =
            mode === "restart" &&
            batch.events.some((event) => event.kind === "sim.restart");
          if (restart) {
            await worker.close();
            worker = reader();
            boots++;
          }
          const reply = await worker.read(
            batch,
            restart ? checkpoint : undefined,
          );
          checkpoint = reply.received;
          return reply;
        },
      });
      if (mode === "single") while (!(await replay.next()).done) {}
      else await replay.play();
      const { inputDigest, outputDigest, timeline } = replay.result();
      results.push({
        mode,
        boots,
        hiddenDigest: digest(hidden),
        inputDigest,
        outputDigest,
        permissionsDenied: timeline.at(-1).view.denied.every(Boolean),
      });
    } finally {
      await worker.close();
    }
  }
  const consistent = results.every(
    (row) =>
      row.inputDigest === results[0].inputDigest &&
      row.outputDigest === results[0].outputDigest &&
      row.permissionsDenied,
  );
  return { scope: "transport-only", consistent, results };
}
