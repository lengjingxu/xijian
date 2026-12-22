import { managerView } from "./view.mjs";
import { startRun } from "./runtime.mjs";

export async function createController({ faceOf, offlineFace } = {}) {
  let run,
    mode,
    start,
    timer,
    error,
    chain = Promise.resolve(),
    previous;
  function serial(work) {
    const next = chain.then(work);
    chain = next.catch(() => {});
    return next;
  }
  function pause() {
    clearTimeout(timer);
    mode = "pause";
  }
  async function reset() {
    pause();
    await run?.close();
    offlineFace?.reset?.();
    run = await startRun({ interactive: true });
    try {
      start = (await run.replay.next()).now;
      error = null;
    } catch (failure) {
      await run.close();
      throw failure;
    }
  }
  function view() {
    if (error) throw error;
    const state = run.inspect();
    offlineFace?.apply?.(state?.snapshot, state?.agent, state?.now);
    return {
      ...managerView(state, run.runId, {
        faceOf: (item, snapshot, agent) =>
          offlineFace?.resolve?.(item) ?? faceOf?.(item, snapshot, agent) ?? null,
      }),
      mode,
      start,
    };
  }
  const key = (card) => card.adviceId + "." + card.version;
  function schedule() {
    timer = setTimeout(
      () =>
        serial(async () => {
          if (mode === "pause" || mode === "done") return;
          try {
            const { done } = await run.replay.next();
            if (done) {
              mode = "done";
              return;
            }
            if (
              mode === "next" &&
              view().advice.some((card) => !previous.has(key(card)))
            )
              return pause();
            schedule();
          } catch (failure) {
            error = failure;
            pause();
          }
        }),
      mode === "next" ? 0 : mode === "fast" ? 1000 / 30 : 1000,
    );
  }
  async function command(name) {
    pause();
    if (name === "restart") return reset();
    if (run.replay.result()) {
      mode = "done";
      return;
    }
    if (name === "pause") return;
    if (name === "step") {
      if ((await run.replay.next()).done) mode = "done";
      return;
    }
    previous = new Set(view().advice.map(key));
    mode = name;
    schedule();
  }
  await reset();
  return {
    view,
    command: (name) => serial(() => command(name)),
    ack: (input) => serial(() => run.ack(input)),
    close: () =>
      serial(() => {
        pause();
        return run.close();
      }),
  };
}
