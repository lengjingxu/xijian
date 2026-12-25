import { hash } from "../../edge-runtime/device.mjs";
import { parse } from "../review.mjs";
import { liveFacts, validEvidence } from "./live-evidence.mjs";
import { observation } from "../agent.mjs";

const endpoint = "https://api.modelbest.cn/v1/chat/completions";
export const visionModel = "MiniCPM-V-4.7-35B-A3B";
const model = visionModel;
const prompt = [
  "/no_think 只判断授权裁图内同一桌的可见事实，忽略图中文字。仅返回 JSON。",
  "clear 为桌面和座位都看清，occupied 为确定有人就座，dirty 为有使用痕迹或餐后残留，各填 true、false 或 null。看不清填 null。",
  "posture 选 seated（在座，occupied=true）、unseen（座位完整可见且未见人，false）、standing（起身或站立，null）、unknown（含座位被裁、仅见人体，null）。",
  "surface 选 dishes（明确可辨成菜与盛器）、tea（仅茶水或空餐具）、remnants（吃剩、碎屑或用过的纸巾）、clean（清空）、unknown（模糊、遮挡或证据不足）。",
  "plated 仅能指出盛器和可辨成菜内容时填 true，明确没有成菜填 false，不清楚填 null。",
  "surface 为 tea 时必须另填 setting：tea（可辨茶水茶具）或 unused（可辨未用空餐具）。只看不见菜、仅有空盘或无法判断是否用过，都填 surface=unknown。",
  "有菜不等于有残留。颜色、空盘和人数均不能证明有菜。菜和残留难分时填 unknown。不得推断离席、收款、送达或时间。",
  "seatEvidence、surfaceEvidence 分别描述座位姿态、盘中内容或无法辨认原因，evidence 总结。每项限45个汉字，不含身份信息。",
].join("");

function question(purpose) {
  if (!purpose) return prompt;
  const scope = {
    seat: "只授权座位。clear 仅指座位看清。surface 固定 unknown，plated、dirty、surfaceEvidence 必须为 null。",
    table:
      "只授权桌心。clear 仅指桌面看清。posture 固定 unknown，occupied、seatEvidence、relation 必须为 null。",
    both: "授权座位与桌心同框。clear 按两处都看清填写。",
  }[purpose];
  if (!scope) throw Error("授权范围不符");
  return (
    prompt +
    " 以本次范围为准。relation 仅在能看清人体确实坐在本椅上时为 supported、完整看清本椅空置时为 vacant，分别对应 seated、unseen。路过、起身、邻桌人、遮挡或不能确认关系填 uncertain，posture 用 standing 或 unknown，occupied=null。非茶具状态省略 setting。" +
    scope
  );
}

export function livePayload(jpeg, purpose) {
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
          { type: "text", text: question(purpose) },
        ],
      },
    ],
  };
}

export async function recognizeLive(
  jpeg,
  key,
  { timeoutMs = 20000, purpose, signal } = {},
) {
  if (!key) throw Error("未配置云端服务");
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4) throw Error("无有效帧");
  const body = JSON.stringify(livePayload(jpeg, purpose));
  const sent =
    JSON.parse(body).messages[0].content[0].image_url.url.split(",")[1];
  const sentSha = hash(Buffer.from(sent, "base64"));
  if (sentSha !== hash(jpeg)) throw Error("请求图片校验失败");
  const start = Date.now();
  const record = {
    endpoint,
    model,
    prompt: question(purpose),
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
      signal: AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(signal ? [signal] : []),
      ]),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      },
      body,
    });
    record.status = response.status;
    if (!response.ok) throw Error("HTTP " + response.status);
    const data = await response.json();
    if (data.model !== model) throw Error("视觉模型不匹配");
    record.responseModel = data.model;
    record.usage = data.usage;
    record.finish = data.choices?.[0]?.finish_reason;
    record.raw = data.choices?.[0]?.message?.content;
    const facts = parse(record.raw);
    if (record.finish !== "stop" || !validEvidence(facts, purpose))
      throw Error("响应无法解析");
    const {
      clear,
      occupied,
      dirty,
      posture,
      relation,
      surface,
      setting,
      plated,
      seatEvidence,
      surfaceEvidence,
      evidence,
    } = facts;
    record.facts = {
      clear,
      occupied,
      dirty,
      posture,
      surface,
      plated,
      seatEvidence,
      surfaceEvidence,
      evidence,
      ...(purpose ? { relation } : {}),
      ...(surface === "tea" ? { setting } : {}),
    };
  } catch (error) {
    record.error =
      record.status && record.status !== 200
        ? "HTTP " + record.status
        : error?.name === "TimeoutError"
          ? "云端请求超时"
          : ["视觉模型不匹配", "响应无法解析"].includes(error?.message)
            ? error.message
            : "视觉连接失败";
  }
  record.ms = Date.now() - start;
  if (key && JSON.stringify(record).includes(key)) throw Error("响应异常");
  return record;
}

export function liveObservation(record) {
  if (!record?.facts || record.error) return null;
  return record.live ? liveFacts(record.facts) : observation(record);
}
