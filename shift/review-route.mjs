import { consult } from "./agent.mjs";
import { inputs, readAdvice, advise, experiments } from "./scenarios.mjs";
function comparisons(sample, record, audit) {
  return experiments
    .filter(([id]) => sample.id === id)
    .map(([, key, name]) => {
      const input = inputs(sample, record, audit, key);
      return {
        key,
        name,
        ...advise(sample, input, readAdvice(sample, input, key)),
      };
    });
}
import { bytes, samples, readRecord, recognize, parse } from "./review.mjs";
import { writeFileSync, mkdirSync } from "node:fs";
let running = false;
export async function reviewRoute(req, res, pathname, send) {
  const key = process.env.MODELBEST_API_KEY;
  if (req.method === "GET" && pathname === "/review")
    return send({ samples, live: !!key });
  const [, route, id, part] = pathname.split("/");
  const sample = samples.find((item) => item.id === id);
  if (
    !sample ||
    route !== "review" ||
    pathname !== "/review/" + id + (part ? "/" + part : "")
  )
    return send({}, 404);
  const count = sample.group === "table";
  if (req.method === "GET") {
    if (!part) {
      const record = readRecord(sample),
        audit = count ? readRecord(sample, true) : null,
        input = inputs(sample, record, audit);
      return send({
        record,
        audit,
        advice: advise(sample, input, readAdvice(sample, input)),
        experiments: comparisons(sample, record, audit),
      });
    }
    const file = {
      original: [sample.source, sample.sourceSha],
      input: [sample.input, sample.sha],
    }[part];
    if (!Array.isArray(file)) return send({}, 404);
    try {
      const data = bytes(...file);
      res.writeHead(200, {
        "Content-Type": file[0].endsWith(".png") ? "image/png" : "image/jpeg",
        "Cache-Control": "no-store",
        "Cross-Origin-Resource-Policy": "same-origin",
      });
      return res.end(data);
    } catch {
      return send({ error: "图像校验失败" }, 409);
    }
  }
  if (
    req.method !== "POST" ||
    part !== "run" ||
    req.headers["x-frame-sha"] !== sample.sha ||
    !req.headers.origin ||
    !key
  )
    return send({ error: "未授权识别" }, 403);
  if (running) return send({ error: "识别请求进行中" }, 429);
  running = true;
  try {
    const record = await recognize(sample, key),
      audit =
        count && !record.error ? await recognize(sample, key, true) : null;
    for (const result of [record, audit])
      if (result && !result.error)
        result.facts = parse(result.raw, result === audit);
    const input = inputs(sample, record, audit);
    let saved = null;
    if (input.facts)
      try {
        saved = await consult(input, key);
      } catch {}
    const answer = { record, audit, advice: advise(sample, input, saved) };
    mkdirSync("data/inference", { recursive: true, mode: 0o700 });
    const file = "data/inference/" + sample.id + "-" + Date.now() + ".json";
    writeFileSync(file, JSON.stringify(answer, null, 2), { mode: 0o600 });
    return send(answer);
  } finally {
    running = false;
  }
}
