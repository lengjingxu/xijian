import { samples, readRecord } from "./review.mjs";
import {
  context,
  consult,
  observation,
  protect,
  unpack,
  fingerprint,
} from "./agent.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { initial, update, minute, sample as dishes } from "./core.mjs";
export function videoPast(item) {
  if (!item.video) return null;
  const prior = samples
    .filter(
      (row) =>
        row.video?.sha === item.video.sha && row.video.pts < item.video.pts,
    )
    .sort((a, b) => b.video.pts - a.video.pts);
  const sequence = [];
  for (const row of prior) {
    const facts = readRecord(row)?.facts;
    if (
      !facts?.clear ||
      facts.occupied == null ||
      (sequence.length && facts.occupied !== sequence[0].occupied)
    )
      break;
    sequence.push({
      occupied: facts.occupied,
      seconds: row.video.seconds,
      index: row.video.index,
    });
  }
  if (!sequence.length) return null;
  const span = sequence[0].seconds - sequence.at(-1).seconds;
  return {
    state:
      span >= 8 && sequence.length >= 3 && sequence[0].occupied
        ? "seated"
        : "unknown",
    previous: sequence[0].occupied ? "seated" : "empty",
    frames: sequence.length,
    latest: sequence[0].index,
    seconds: span,
  };
}
export const experiments = [
  ["v2-120", "seat-new", "未接待"],
  ["v2-120", "seat-greeted", "已接待"],
  ["v2-120", "order-wait", "待上 18 分钟"],
  ["v2-120", "order-served", "已上齐"],
  ["v1-75", "away", "在席 · 已核款"],
  ["v1-75", "departed", "离席 · 已核款"],
  ["v1-75", "unpaid", "离席 · 待核款"],
];
export function simulated(name) {
  const at = 30 * minute,
    state = initial(false, at),
    table = state.tables[0];
  const act = (type, minutes, extra = {}) =>
    update(state, { type, id: table.id, ...extra }, at - minutes * minute);
  act("arrive", 22);
  table.orderKnown = true;
  if (name !== "seat-new") act("greet", 21);
  if (!name.startsWith("seat-")) {
    act("order", 18, { items: dishes });
    if (name !== "order-wait")
      dishes.forEach((_, index) => act("serve", 10 - index, { index }));
    if (["away", "departed"].includes(name)) act("pay", 3);
  }
  if (["departed", "unpaid"].includes(name)) table.left = at - minute;
  return context(table, at);
}
export function inputs(item, record, audit, name) {
  const facts = observation(record, audit, item.group === "table");
  return {
    facts,
    ...(name ? simulated(name) : { seat: videoPast(item), order: null }),
  };
}
export function readAdvice(item, input, name = item.id) {
  if (!input.facts) return null;
  try {
    const saved = JSON.parse(readFileSync("review/agent/" + name + ".json"));
    if (
      saved.imageSha !== item.sha ||
      saved.id !== item.id ||
      saved.binding !== fingerprint(input) ||
      JSON.stringify(saved.input) !== JSON.stringify(input)
    )
      return null;
    return saved;
  } catch {
    return null;
  }
}
export function advise(item, input, saved) {
  const decision = saved ? unpack(saved.raw) : null;
  return { input, decision, saved, final: protect(input, decision) };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const jobs = [...experiments, ...samples.map((item) => [item.id, null])];
  for (const [id, name] of jobs) {
    const item = samples.find((row) => row.id === id),
      record = readRecord(item),
      audit = item.group === "table" ? readRecord(item, true) : null,
      input = inputs(item, record, audit, name);
    if (!input.facts) throw Error(id);
    const path = "review/agent/" + (name || id) + ".json";
    if (readAdvice(item, input, name || id)) continue;
    let advice;
    try {
      advice = await consult(input, process.env.MODELBEST_API_KEY);
    } catch (error) {
      console.log(name || id, error.message);
      continue;
    }
    console.log(name || id, advice.raw);
    writeFileSync(
      path,
      JSON.stringify({ ...advice, id, imageSha: item.sha }, null, 2),
    );
  }
}
