import { hash } from "../edge-runtime/device.mjs";
import { minute, limits, chaseInterval } from "./core.mjs";
const model = "MiniCPM5-15B-A2.5B",
  endpoint = "https://api.modelbest.cn/v1/chat/completions";
const instructions =
  '/no_think 你是前厅店长。只输出 JSON {"action":"...","reason":"40字以内引用事实","after":整数秒}。action 只能为 wait等待、manual人工核对、welcome接待、chase催菜、payment私下核款、recheck空桌复查、monitor正常观察。图像是单帧事实，不代表离席、付款或上桌。看不清或冲突选manual。seat为null或unknown或order为null选wait。order为none表示确认未点单，和null不同。有人且稳定在座，接待超时未接待选welcome；待上菜超时且未催选chase；已接待无超时选monitor。有人不能收台。无人但历史仍在席选wait，不能认定离席。已确认离席，账款待核先选payment；款已核且有残留选recheck。不可直接派单、关单或翻台。已经处理的不要重复提醒。after 取5至300，理由用中文，禁止在理由中使用英文字段名。';
export const labels = {
  manual: "人工核对",
  wait: "等待更多证据",
  monitor: "继续观察",
  welcome: "安排接待",
  chase: "跟进出菜",
  payment: "私下核款",
  recheck: "复查桌面",
};
export function observation(record, audit, needsCount = false) {
  const raw = record?.facts,
    detail = audit?.facts;
  if (!raw || record.error) return null;
  return {
    visible: raw.clear,
    seated: raw.occupied,
    remains: raw.dirty,
    conflict: !!(
      needsCount &&
      (!detail ||
        audit.error ||
        detail.food == null ||
        // Legacy review uses conflict as a manual-review flag for a supposedly
        // cleared, unoccupied table. Food (including crumbs) alone does not
        // contradict an occupied table without signs of use.
        (raw.occupied !== true && detail.food && raw.dirty === false))
    ),
    ...(detail
      ? { plates: detail.plates, cups: detail.cups, food: detail.food }
      : {}),
  };
}
export function context(table, at, config = limits) {
  const current = (value) => value != null && value <= at;
  if (!current(table.arrived)) return { seat: null, order: null };
  const left = current(table.left),
    items = table.items.filter((item) => current(item.at)),
    pending = items.filter((item) => !current(item.served)),
    served = items.length - pending.length;
  const stateAt = left
    ? table.left
    : Math.max(
        table.arrived,
        ...table.log
          .filter(
            (row) =>
              row.at <= at &&
              (row.text.startsWith("客人回座") || row.text.startsWith("回座")),
          )
          .map((row) => row.at),
      );
  const age = Math.floor((at - stateAt) / 1000),
    chased = current(table.chased) && at - table.chased < chaseInterval;
  const order = items.length
    ? {
        state: "ordered",
        pending: pending.length,
        served,
        paid: current(table.paid) ? "verified" : "unverified",
        waiting: pending.length ? Math.floor((at - pending[0].at) / 1000) : 0,
        overdue:
          !!pending.length &&
          at - pending[0].at >= (served ? config.dish : config.first) * minute,
        chased,
      }
    : current(table.noOrderAt) || (table.orderKnown && !table.noOrderAt)
      ? "none"
      : null;
  const seat = {
    state: left ? "departed" : "seated",
    seconds: age,
    greeted: current(table.greeted),
    welcomeDue: !left && !current(table.greeted) && age >= config.welcome * 60,
    task: table.edge && table.edge.updated <= at ? table.edge.phase : null,
    cleaned: current(table.cleaned),
  };
  return { seat, order };
}
export function protect(input, decision) {
  const { facts, seat, order } = input;
  const verdict = (action, why, after = 30) => ({
    action,
    title: labels[action],
    why,
    after,
    dispatch: false,
  });
  if (facts?.live && facts.posture === "standing")
    return verdict(
      "manual",
      "疑似站立或起身，请核实席位，不据此判断离席或款项。",
    );
  if (
    !facts ||
    facts.visible !== true ||
    facts.conflict ||
    facts.seated == null ||
    facts.remains == null
  )
    return verdict(
      "manual",
      facts?.conflict
        ? "观察缺失或证据不足，须核对桌面和席位。"
        : "视觉证据不足，不变更桌况。",
    );
  if (
    !decision ||
    !Object.hasOwn(labels, decision.action) ||
    !Number.isInteger(decision.after) ||
    typeof decision.reason !== "string" ||
    !decision.reason.trim()
  )
    return verdict("wait", "没有有效的云端决策，保留当前状态。");
  if (!seat || !["seated", "departed"].includes(seat.state) || !order)
    return verdict(
      "wait",
      !seat && !order
        ? "无已绑定桌次和订单，单帧不足以确定服务动作。"
        : !seat || !seat.state
          ? "缺少稳定席位记录。"
          : "未绑定订单数据，先核对桌次。",
    );
  if (facts.live && facts.surface === "unknown")
    return verdict("manual", "无法辨明桌上内容，请核实。");
  if (facts.live && !facts.stable)
    return verdict("wait", "连续画面尚不足，等待本桌复核。", 5);
  if (facts.seated && seat.state === "departed")
    return verdict("manual", "画面有人，离席记录可能已失效。");
  if (!facts.seated && seat.state === "seated")
    return verdict("wait", "此前仍在席，先排除短暂离座。");
  if (facts.live && facts.seated && order.pending > 0 && order.overdue) {
    if (facts.surface === "dishes" && order.served === 0)
      return {
        ...verdict(
          "manual",
          "桌上可见菜品，订单暂未记上菜。请逐项核实，保留订单原状。",
        ),
        title: "核对送达",
      };
    if (facts.surface !== "tea" && decision.action === "chase")
      return verdict("manual", "桌面不能证明仍在等菜，请核对待上菜品。");
  }
  const pending =
    seat.task && !["cancelled", "closed", "clear"].includes(seat.task);
  const allowed = {
    manual: true,
    wait: true,
    monitor: true,
    welcome:
      facts.seated && seat.welcomeDue && !seat.greeted && order === "none",
    chase:
      facts.seated &&
      order.overdue &&
      order.pending > 0 &&
      !order.chased &&
      (facts.live
        ? facts.surface === "tea" &&
          ["tea", "unused"].includes(facts.setting) &&
          !facts.remains
        : facts.food !== true),
    payment: seat.state === "departed" && order.paid === "unverified",
    recheck:
      !facts.seated &&
      facts.remains &&
      (!facts.live || facts.surface === "remnants") &&
      seat.state === "departed" &&
      !pending &&
      !seat.cleaned &&
      (order === "none" || order.paid === "verified"),
  };
  if (decision.action === "payment" && order.paid === "verified")
    return verdict(
      "manual",
      "订单已核款，拦截重复核款建议。请核对离席与残留情况。",
    );
  if (!allowed[decision.action])
    return verdict("manual", "建议与当前证据或已有任务不符，已拦截。");
  return verdict(
    decision.action,
    decision.reason,
    Math.min(
      300,
      Math.max(decision.action === "recheck" ? 180 : 5, decision.after),
    ),
  );
}
// Only live requests use the new contract. Historical judgments remain
// verifiable against the exact original instructions and inputs.
function instructionsFor(input) {
  return input.facts?.live
    ? instructions +
        " 实机约束优先。stable 不为 true 时等待复核。起身、遮挡、看不清选 manual。不可单凭颜色、餐具、人数或残留推断已上菜。超时仍待上且稳定就座，只有 surface 为 tea 且未催才可 chase。dishes 且已上为零时选 manual 核对送达，不得认定上齐。"
    : instructions;
}
export const fingerprint = (input) =>
  hash(JSON.stringify({ model, instructions: instructionsFor(input), input }));
export function unpack(raw) {
  try {
    return JSON.parse(raw.trim().replace(/^\x60{3}(json)?\s*|\x60{3}$/g, ""));
  } catch {
    return null;
  }
}
export async function consult(input, key) {
  if (!key) throw Error("云端未配置");
  const instructions = instructionsFor(input);
  const body = JSON.stringify({
    model,
    temperature: 0,
    max_tokens: 2800,
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      { role: "user", content: instructions + "\n" + JSON.stringify(input) },
    ],
  });
  const start = Date.now();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
    },
    body,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw Error("HTTP " + res.status);
  const result = await res.json(),
    raw = result.choices[0].message.content;
  if (!raw || raw.includes(key) || result.choices[0].finish_reason !== "stop")
    throw Error(
      "决策响应不完整 " +
        result.choices[0].finish_reason +
        " " +
        Object.keys(result.choices[0].message),
    );
  return {
    model,
    endpoint,
    requested: new Date(start).toISOString(),
    ms: Date.now() - start,
    input,
    requestSha: hash(body),
    instructions,
    raw,
    binding: fingerprint(input),
  };
}
