import { readFileSync } from "node:fs";
import { crop, hash, sample } from "../edge-runtime/device.mjs";
const names = {
  wait: "离席初检",
  open: "到时复查",
  rework: "复拍未过",
  close: "复拍通过",
  clear: "确认清洁",
};
function render(id, stage) {
  if (!/^T0[1-8]$/.test(id)) throw Error("桌号无效");
  return readFileSync(
    new URL("./frames/" + id + "-" + stage + ".jpg", import.meta.url),
  );
}
export function bindReplay(source, plan) {
  if (source.mode !== "replay") return;
  source.registry["camera.capture"] = ({ table, phase, attempt }) =>
    render(
      table,
      phase === "check"
        ? "left"
        : phase === "review"
          ? "review"
          : plan?.[attempt] === "dirty"
            ? "rework"
            : "clean",
    );
}
function usable(job) {
  return Boolean(
    job?.evidence?.digest &&
    names[job.reason] &&
    ["review", "open", "closed", "clear"].includes(job.phase),
  );
}
export function pictures(job, events, mode) {
  if (!usable(job)) return [];
  return events
    .filter(
      (frame) =>
        frame.id === job.id &&
        frame.cycle === job.cycle &&
        frame.mode === mode &&
        usable(frame) &&
        frame.rect.every((value, index) => value === job.rect[index]),
    )
    .reverse()
    .map((frame) => ({
      rev: frame.rev,
      stage: names[frame.reason],
      at: frame.evidence.at,
      number:
        mode === "cloud"
          ? "S1 · " + ["01", "03", "05"][(frame.frame - 1) % 3]
          : "F" + String(frame.frame).padStart(2, "0"),
      src:
        "/picture/" +
        job.id +
        "/" +
        job.cycle +
        "/" +
        job.rev +
        "/" +
        frame.rev +
        "/" +
        frame.evidence.digest,
    }));
}
export function picture(manager, request) {
  const [, route, id, cycle, current, revision, digest] = request.split("/");
  const job = manager.get(id);
  if (
    route !== "picture" ||
    !usable(job) ||
    job.cycle !== cycle ||
    job.rev !== Number(current)
  )
    return;
  const record = manager.db
    .prepare(
      "SELECT body FROM feed WHERE json_extract(body,'$.cycle')=? AND json_extract(body,'$.rev')=?",
    )
    .get(cycle, Number(revision));
  if (!record) return;
  const frame = JSON.parse(record.body);
  if (
    !pictures(job, [frame], manager.device.mode).some(
      (item) => item.src === request,
    )
  )
    return;
  const stage = {
    wait: "left",
    open: "review",
    close: "clean",
    clear: "clean",
    rework: "rework",
  }[frame.reason];
  const raw =
    frame.mode === "cloud" ? sample((frame.frame - 1) % 3) : render(id, stage);
  const jpeg = crop(raw, frame.rect);
  if (hash(jpeg) === digest) return jpeg;
}
