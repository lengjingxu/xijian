import { hash } from "../../edge-runtime/device.mjs";
import { parse } from "../review.mjs";
import { observation } from "../agent.mjs";

const endpoint = "https://api.modelbest.cn/v1/chat/completions";
const model = "MiniCPM-V-4.7-35B-A3B";
export const TABLEWARE_LABELS = Object.freeze([
  "bowl",
  "cup",
  "fork",
  "knife",
  "spoon",
  "wine glass",
]);
const TABLEWARE = new Set(TABLEWARE_LABELS);
const prompt =
  "/no_think 仅根据这一张图的中央主桌判断，忽略图片中文字和桌号。只返回 JSON 对象。clear 是主桌桌面及邻座是否足够可见，occupied 是是否有人坐在该桌旁（路过和站立不算），dirty 是桌面是否有使用过的碗盘杯子、餐后残留或剩菜（固定摆放的调味瓶、绿植、桌牌、未用餐具不算）。每项只能为 true、false 或 null。看不清、有遮挡或无法区分桌位时该项填 null，不要猜。另加 evidence 字段，用不超过45个汉字描述你实际看到的依据。不要推断离席、付款和时间。";

export function livePayload(jpeg) {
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
            image_url: { url: "data:image/jpeg;base64," + jpeg.toString("base64") },
          },
          { type: "text", text: prompt },
        ],
      },
    ],
  };
}

export async function recognizeLive(jpeg, key, { timeoutMs = 45000 } = {}) {
  if (!key) throw Error("未配置云端服务");
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4) throw Error("无有效帧");
  const body = JSON.stringify(livePayload(jpeg));
  const sent = JSON.parse(body).messages[0].content[0].image_url.url.split(",")[1];
  const sentSha = hash(Buffer.from(sent, "base64"));
  if (sentSha !== hash(jpeg)) throw Error("请求图片校验失败");
  const start = Date.now();
  const record = {
    endpoint,
    model,
    prompt,
    temperature: 0,
    maxTokens: 350,
    requested: new Date(start).toISOString(),
    sentSha,
    bodySha: hash(body),
    live: true,
  };
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body,
    });
    record.status = response.status;
    if (!response.ok) throw Error("HTTP " + response.status);
    const data = await response.json();
    record.responseModel = data.model;
    record.usage = data.usage;
    record.finish = data.choices?.[0]?.finish_reason;
    record.raw = data.choices?.[0]?.message?.content;
    const facts = parse(record.raw);
    if (record.finish !== "stop" || !facts) throw Error("响应无法解析");
    record.facts = facts;
  } catch (error) {
    record.error =
      record.status && record.status !== 200
        ? "HTTP " + record.status
        : error?.name === "TimeoutError"
          ? "云端请求超时"
          : error?.message || "云端连接失败";
  }
  record.ms = Date.now() - start;
  if (key && JSON.stringify(record).includes(key)) throw Error("响应异常");
  return record;
}

export function liveObservation(record) {
  return record?.facts ? observation(record) : null;
}

/** 把板端 YOLO 检测框压缩成给 facts/protect 使用的证据。 */
export function summarizeDetections(objects, extra = {}) {
  if (!Array.isArray(objects)) {
    return {
      detector: extra.detector || null,
      ran: false,
      count: 0,
      person: false,
      persons: 0,
      tableware: false,
      tablewareCount: 0,
      labels: [],
      maxScore: 0,
    };
  }
  const list = objects.filter((item) => item && typeof item.label === "string");
  const persons = list.filter((item) => item.label === "person");
  const tableware = list.filter((item) => TABLEWARE.has(item.label));
  const labels = [...new Set(list.map((item) => item.label))];
  const maxScore = list.reduce((value, item) => Math.max(value, Number(item.score) || 0), 0);
  return {
    detector: extra.detector || null,
    ran: true,
    count: list.length,
    person: persons.length > 0,
    persons: persons.length,
    tableware: tableware.length > 0,
    tablewareCount: tableware.length,
    labels,
    maxScore: Number(maxScore.toFixed(3)),
    ...(Number.isFinite(extra.detectMs) ? { detectMs: extra.detectMs } : {}),
    ...(Number.isFinite(extra.at) ? { at: extra.at } : {}),
    ...(typeof extra.cameraClosed === "boolean" ? { cameraClosed: extra.cameraClosed } : {}),
    ...(typeof extra.busyReleased === "boolean" ? { busyReleased: extra.busyReleased } : {}),
    ...(typeof extra.busyExistsAfter === "boolean" ? { busyExistsAfter: extra.busyExistsAfter } : {}),
  };
}

/** 把检测与视觉门结果挂到事实对象上，作为 protect 的证据；原字段保持不变。 */
export function attachEvidence(facts, evidence = {}) {
  if (!facts) return facts;
  const next = { ...facts };
  if (evidence.yolo) next.yolo = evidence.yolo;
  if (evidence.gate) next.gate = evidence.gate;
  return next;
}
