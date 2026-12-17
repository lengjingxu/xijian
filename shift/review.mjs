import { readFileSync, existsSync, writeFileSync, renameSync } from "node:fs";
import { hash } from "../edge-runtime/device.mjs";
import { pathToFileURL } from "node:url";
const endpoint = "https://api.modelbest.cn/v1/chat/completions",
  model = "MiniCPM-V-4.7-35B-A3B";
const prompt =
  "/no_think 仅根据这一张图的中央主桌判断，忽略图片中文字和桌号。只返回 JSON 对象。clear 是主桌桌面及邻座是否足够可见，occupied 是是否有人坐在该桌旁（路过和站立不算），dirty 是桌面是否有餐后残留、使用过的碗盘杯子或剩菜（固定摆放的调味瓶、绿植、桌牌、未用餐具不算）。每项只能为 true、false 或 null。看不清、有遮挡或无法区分桌位时该项填 null，不要猜。另加 evidence 字段，用不超过45个汉字描述你实际看到的依据。不要推断离席、付款和时间。";
const auditPrompt =
  "/no_think 只描述这一张图中央的桌面，不判断是否用过。只返回JSON，plates为可见圆形餐盘或碗的数量，cups为桌上可见饮用杯数，food为看见盘中食物或碎屑时true、确定没有为false、无法判断为null。数量不确定填null。evidence用不超过40个汉字记录可见依据。不要把调料罐或花瓶算成杯子。";
export const samples = JSON.parse(
  readFileSync(new URL("./review/samples.json", import.meta.url)),
);
const file = (sample, audit = false) =>
  "review/records/" + sample.id + (audit ? "-count" : "") + ".json";
export function bytes(path, digest) {
  const buf = readFileSync(path);
  if (hash(buf) !== digest) throw Error("画面校验失败");
  return buf;
}
export function parse(raw, audit = false) {
  try {
    const value = JSON.parse(
      raw.trim().replace(/^\x60{3}(json)?\s*|\x60{3}$/g, ""),
    );
    if (audit)
      return ["plates", "cups"].every(
        (key) =>
          value[key] === null ||
          (Number.isInteger(value[key]) && value[key] >= 0),
      ) && [true, false, null].includes(value.food)
        ? value
        : null;
    if (
      ["clear", "occupied", "dirty"].every((key) =>
        [true, false, null].includes(value[key]),
      )
    )
      return value;
  } catch {}
  return null;
}
function payload(jpeg, audit) {
  return {
    model,
    temperature: 0,
    max_tokens: 350,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: {
              url: "data:image/jpeg;base64," + jpeg.toString("base64"),
            },
          },
          { type: "text", text: audit ? auditPrompt : prompt },
        ],
      },
    ],
  };
}
export function readRecord(sample, audit = false) {
  if (!existsSync(file(sample, audit))) return null;
  try {
    const record = JSON.parse(readFileSync(file(sample, audit)));
    const jpeg = bytes(sample.input, sample.sha);
    bytes(sample.source, sample.sourceSha);
    if (sample.video) bytes(sample.video.file, sample.video.sha);
    if (
      record.binding !== hash(JSON.stringify(sample)) ||
      JSON.stringify(record.sample) !== JSON.stringify(sample) ||
      record.prompt !== (audit ? auditPrompt : prompt) ||
      record.temperature !== 0 ||
      record.maxTokens !== 350 ||
      record.sentSha !== sample.sha ||
      record.bodySha !== hash(JSON.stringify(payload(jpeg, audit))) ||
      record.endpoint !== endpoint ||
      record.model !== model
    )
      throw Error();
    if (!record.error && (record.status !== 200 || record.finish !== "stop"))
      throw Error();
    return { ...record, facts: record.error ? null : parse(record.raw, audit) };
  } catch {
    return { error: "记录与画面不匹配" };
  }
}
export async function recognize(sample, key, audit = false) {
  if (!key) throw Error("未配置云端服务");
  const jpeg = bytes(sample.input, sample.sha);
  bytes(sample.source, sample.sourceSha);
  if (sample.video) bytes(sample.video.file, sample.video.sha);
  const body = JSON.stringify(payload(jpeg, audit)),
    sentSha = hash(
      Buffer.from(
        JSON.parse(body).messages[0].content[0].image_url.url.split(",")[1],
        "base64",
      ),
    );
  if (sentSha !== sample.sha) throw Error("请求图片校验失败");
  const start = Date.now(),
    record = {
      endpoint,
      model,
      prompt: audit ? auditPrompt : prompt,
      maxTokens: 350,
      temperature: 0,
      requested: new Date(start).toISOString(),
      binding: hash(JSON.stringify(sample)),
      sentSha,
      bodySha: hash(body),
      sample,
    };
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      },
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      body,
    });
    record.status = res.status;
    if (!res.ok) throw Error("HTTP " + res.status);
    const data = await res.json();
    record.responseModel = data.model;
    record.usage = data.usage;
    record.finish = data.choices?.[0]?.finish_reason;
    record.raw = data.choices?.[0]?.message?.content;
    if (record.finish !== "stop" || !parse(record.raw, audit))
      record.error = "响应无法解析";
  } catch (error) {
    record.error = record.status
      ? "HTTP " + record.status + " · 响应异常"
      : error.name === "TimeoutError"
        ? "云端请求超时"
        : "云端连接失败";
  }
  record.ms = Date.now() - start;
  const out = JSON.stringify(record, null, 2);
  if (out.includes(key)) throw Error("响应异常");
  return record;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const audit = process.argv[2] === "count";
  for (const item of samples) {
    if (
      audit
        ? item.group !== "table"
        : process.argv[2] && item.id !== process.argv[2]
    )
      continue;
    const saved = readRecord(item, audit);
    if (saved && !saved.error) continue;
    const record = await recognize(item, process.env.MODELBEST_API_KEY, audit);
    console.log(item.id, record.ms, record.error || record.raw);
    writeFileSync(file(item, audit) + ".part", JSON.stringify(record, null, 2));
    renameSync(file(item, audit) + ".part", file(item, audit));
    if (record.error) break;
  }
}
