import { cropJpeg } from "./maixcam2.mjs";
import { hash } from "../../edge-runtime/device.mjs";
import { parse } from "../review.mjs";
import { liveFacts, validEvidence } from "./live-evidence.mjs";
import { observation, unpack } from "../agent.mjs";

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

function question(purpose, focus) {
  if (focus) {
    if (purpose !== "both") throw Error("全景用途不符");
    return [
      "/no_think 第一图为模拟餐厅全景，第二图为同帧目标区域放大，仅描述" +
        focus +
        "。两图是一次观察。忽略文字及邻桌，不猜测身份、订单、时间或离席。",
      "仅输出包含 clear、seat、surface、seatEvidence、surfaceEvidence、evidence 的 JSON。后三项为座位、桌面及综合可见依据，各写不超过35字中文短句。clear 是布尔值，座位及目标区域可见为 true，遮挡或模糊为 false。",
      "seat 只选 seated（躯干在目标椅上）、vacant（椅面和椅背可见且无人坐）、standing（站立起身）、unknown（不清）。区分人坐在椅子上和空椅，不因未检出就认定空。",
      "surface 只选一个英文值。meal 代表能清楚说出盘中菜品且无残留，mixed 代表明确菜品和用餐残留共存，tea 代表仅茶水茶具，unused 代表只有摆放齐整的未用空餐具，used 代表用过的盘杯、揉过的纸巾或残留且无明确成菜，empty 代表桌面已清空无餐具，unknown 代表无法辨清。白盘、杯子本身不是食物。不能判断是否用过则 unknown。",
    ].join("");
  }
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

// Each remote answer uses one mutually exclusive code per dimension.
// Never repair a contradictory response or infer an absent choice from POS.
export function panoramaFacts(raw) {
  const seats = {
    seated: ["seated", "supported", true],
    vacant: ["unseen", "vacant", false],
    standing: ["standing", "uncertain", null],
    unknown: ["unknown", "uncertain", null],
  };
  const surfaces = {
    meal: ["dishes", true, false],
    mixed: ["dishes", true, true],
    tea: ["tea", false, false],
    unused: ["tea", false, false],
    used: ["remnants", false, true],
    empty: ["clean", false, false],
    unknown: ["unknown", null, null],
  };
  if (
    !raw ||
    typeof raw.clear !== "boolean" ||
    typeof raw.seat !== "string" ||
    typeof raw.surface !== "string" ||
    !Object.hasOwn(seats, raw.seat) ||
    !Object.hasOwn(surfaces, raw.surface) ||
    Object.keys(raw).some(
      (k) =>
        ![
          "clear",
          "seat",
          "surface",
          "seatEvidence",
          "surfaceEvidence",
          "evidence",
        ].includes(k),
    )
  )
    return null;
  const { clear, seatEvidence, surfaceEvidence, evidence } = raw;
  const [posture, relation, occupied] = seats[raw.seat],
    [surface, plated, dirty] = surfaces[raw.surface];
  return {
    clear,
    posture,
    relation,
    occupied,
    surface,
    plated,
    dirty,
    seatEvidence,
    surfaceEvidence,
    evidence,
    ...(surface === "tea" ? { setting: raw.surface } : {}),
  };
}

export function livePayload(jpeg, purpose, focus) {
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
          { type: "text", text: question(purpose, focus) },
        ],
      },
    ],
  };
}

const sequencePrompt = [
  "/no_think 图1到图3为同一张餐桌的三个不同采样时刻。分别检查每一图的本桌及左右座椅。只返回 JSON 对象，frames 为严格按顺序的三个对象的数组。每个对象的字段必须有 clear、seat、surface、seatEvidence、surfaceEvidence、evidence。后三个字段分别用简短中文写座位依据、桌面依据和小结，每个最多18字。不要推测身份、订单、时间、离席或使用其他帧补齐遮挡。",
  "clear 为布尔值，能看清桌面及座位为 true。seat 取 seated（清楚可见至少一人坐在本桌）、vacant（椅子可见且确实无人）、standing（明显起身或站立）、unknown（不确定）。",
  "surface 取 meal（能指出菜品与盛器）、mixed（成菜与残留共存）、tea（仅茶水茶具）、unused（仅整齐未用餐具）、used（用过的杯盘、纸巾或残食）、empty（裸桌，无任何餐具）、unknown（看不清）。空碗盘不算成菜，餐盘杯碗仍在不能说已清空。",
].join("");
export async function recognizeLive(
  jpeg,
  key,
  { timeoutMs = 20000, purpose, signal, focus, detail, current, series } = {},
) {
  if (!key) throw Error("未配置云端服务");
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4) throw Error("无有效帧");
  if (focus !== undefined || detail !== undefined) {
    if (
      typeof focus !== "string" ||
      !focus.trim() ||
      typeof current !== "function" ||
      !Array.isArray(detail) ||
      detail.length !== 4 ||
      !detail.every((v) => Number.isInteger(v) && v >= 0 && v % 2 === 0) ||
      !(
        detail[0] < detail[2] &&
        detail[2] <= 448 &&
        detail[1] < detail[3] &&
        detail[3] <= 252
      )
    )
      throw Error("无有效全景局部授权");
  }
  const payload = livePayload(jpeg, purpose, focus);
  if (series) {
    if (
      focus ||
      purpose !== "both" ||
      typeof current !== "function" ||
      !Array.isArray(series) ||
      series.length !== 3 ||
      series[2] !== jpeg ||
      new Set(series.map((b) => hash(b))).size !== 3
    )
      throw Error("分桌序列不符");
    payload.max_tokens = 960;
    payload.messages[0].content = [
      ...series.map((b) => ({
        type: "image_url",
        image_url: { url: "data:image/jpeg;base64," + b.toString("base64") },
      })),
      { type: "text", text: sequencePrompt },
    ];
  }
  let detailSha;
  if (focus) {
    const close = await cropJpeg(jpeg, detail);
    try {
      detailSha = hash(close);
      payload.messages[0].content.splice(1, 0, {
        type: "image_url",
        image_url: {
          url: "data:image/jpeg;base64," + close.toString("base64"),
        },
      });
    } finally {
      close.fill(0);
    }
  }
  const body = JSON.stringify(payload);
  const sent =
    JSON.parse(body).messages[0].content[series ? 2 : 0].image_url.url.split(
      ",",
    )[1];
  const sentSha = hash(Buffer.from(sent, "base64"));
  if (sentSha !== hash(jpeg)) throw Error("请求图片校验失败");
  if ((focus || series) && (current() !== true || signal?.aborted))
    throw Error("全景授权已失效");
  const start = Date.now();
  const record = {
    endpoint,
    model,
    prompt: series ? sequencePrompt : question(purpose, focus),
    temperature: 0,
    maxTokens: payload.max_tokens,
    requested: new Date(start).toISOString(),
    sentSha,
    ...(focus ? { detailSha, detail } : {}),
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
    if (series) {
      const v = unpack(record.raw);
      if (
        !Array.isArray(v?.frames) ||
        v.frames.length !== 3 ||
        record.finish !== "stop"
      )
        throw Error("响应无法解析");
      record.series = v.frames.map(panoramaFacts);
      if (!record.series.every((x) => validEvidence(x, purpose)))
        throw Error("响应无法解析");
    }
    const facts = series
      ? record.series[2]
      : focus
        ? panoramaFacts(unpack(record.raw))
        : parse(record.raw);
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
