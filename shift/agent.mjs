import { hash } from "../edge-runtime/device.mjs";
import { minute, limits } from "./core.mjs";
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
        detail.food === null ||
        (detail.food === true && raw.dirty === false))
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
    chased = current(table.chased) && at - table.chased < 5 * minute;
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
  // 端侧 YOLO 与云端不一致时不下结论，降级人工核对；无 Key 时 facts 不会凭空出现。
  if (
    facts?.yolo?.ran === true &&
    facts.yolo.person === true &&
    (facts.visible !== true || facts.seated !== true)
  )
    return verdict("manual", "端侧检测到人，但云端未确认在座，请人工核对。");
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
        ? "同图两次判断不一致，须核对餐具和食物。"
        : "视觉证据不足，不变更桌况。",
    );
  if (
    facts.yolo?.ran === true &&
    facts.yolo.person === false &&
    facts.yolo.tableware === false &&
    facts.remains === true
  )
    return verdict("manual", "端侧未见人员与餐具，但云端判断有残留，请人工核对。");
  if (
    !decision ||
    !Object.hasOwn(labels, decision.action) ||
    !Number.isInteger(decision.after) ||
    typeof decision.reason !== "string" ||
    !decision.reason.trim()
  )
    return verdict("wait", "没有有效的云端决策，保留当前状态。");
  if (facts.gate && facts.gate.changed === false && decision.action === "recheck")
    return verdict("manual", "画面未见变化，暂不复查，请人工核对。");
  if (!seat || !["seated", "departed"].includes(seat.state) || !order)
    return verdict(
      "wait",
      !seat && !order
        ? "无已绑定桌次和订单，单帧不足以确定服务动作。"
        : !seat || !seat.state
          ? "缺少稳定席位记录。"
          : "未绑定订单数据，先核对桌次。",
    );
  if (facts.seated && seat.state === "departed")
    return verdict("manual", "画面有人，离席记录可能已失效。");
  if (!facts.seated && seat.state === "seated")
    return verdict("wait", "此前仍在席，先排除短暂离座。");
  const pending =
    seat.task && !["cancelled", "closed", "clear"].includes(seat.task);
  const allowed = {
    manual: true,
    wait: true,
    monitor: true,
    welcome:
      facts.seated && seat.welcomeDue && !seat.greeted && order === "none",
    chase: facts.seated && order.overdue && order.pending > 0 && !order.chased,
    payment: seat.state === "departed" && order.paid === "unverified",
    recheck:
      !facts.seated &&
      facts.remains &&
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
export const fingerprint = (input) =>
  hash(JSON.stringify({ model, instructions, input }));
export function unpack(raw) {
  try {
    return JSON.parse(raw.trim().replace(/^\x60{3}(json)?\s*|\x60{3}$/g, ""));
  } catch {
    return null;
  }
}
export async function consult(input, key) {
  if (!key) throw Error("云端未配置");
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
