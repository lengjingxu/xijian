import { hash } from "../edge-runtime/device.mjs";
import { minute, limits, chaseInterval } from "./core.mjs";
export const decisionModel = "MiniCPM5-15B-A2.5B";
const model = decisionModel,
  endpoint = "https://api.modelbest.cn/v1/chat/completions";
const instructions =
  '/no_think 你是前厅店长。只输出 JSON {"action":"...","reason":"40字以内引用事实","after":整数秒}。action 只能为 wait等待、manual人工核对、welcome接待、chase催菜、payment私下核款、recheck空桌复查、monitor正常观察。图像是单帧事实，不代表离席、付款或上桌。看不清或冲突选manual。seat为null或unknown或order为null选wait。order为none表示确认未点单，和null不同。有人且稳定在座，接待超时未接待选welcome；待上菜超时且未催选chase；已接待无超时选monitor。有人不能收台。无人但历史仍在席选wait，不能认定离席。已确认离席，账款待核先选payment；款已核且有残留选recheck。不可直接派单、关单或翻台。已经处理的不要重复提醒。after 取5至300，理由用中文，禁止在理由中使用英文字段名。';
export const labels = {
  manual: "人工核对",
  away: "暂离待复查",
  departure: "核实离席",
  withdraw: "回座撤回",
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
  // A cloud decision is necessary for *each* transition. These are vetoes,
  // not rules that manufacture a missing publish or withdrawal.
  if (["away", "departure", "withdraw"].includes(decision?.action)) {
    const { history, review } = input;
    const bound =
      facts?.live &&
      ["seat", "both"].includes(facts.purpose) &&
      facts.visible === true &&
      !facts.conflict &&
      history?.stable === true &&
      history.frames >= 3 &&
      history.spanSeconds >= 8 &&
      seat?.state === "seated" &&
      order &&
      typeof decision.reason === "string" &&
      decision.reason.trim() &&
      Number.isInteger(decision.after);
    const empty =
      bound &&
      facts.seated === false &&
      facts.posture === "unseen" &&
      facts.relation === "vacant" &&
      history.previouslySeated;
    if (decision.action === "away" && empty && !review)
      return verdict("away", decision.reason, 120);
    if (
      decision.action === "departure" &&
      empty &&
      review?.state === "away" &&
      review.due &&
      history.emptySeconds >= 120
    )
      return verdict(
        "departure",
        decision.reason,
        Math.max(120, Math.min(300, decision.after)),
      );
    if (
      decision.action === "withdraw" &&
      bound &&
      facts.seated === true &&
      facts.posture === "seated" &&
      facts.relation === "supported" &&
      review &&
      ["away", "published", "expired", "pending"].includes(review.state)
    )
      return {
        ...verdict(
          "withdraw",
          decision.reason,
          Math.max(5, Math.min(300, decision.after)),
        ),
        title:
          review.state === "published"
            ? "回座撤回"
            : review.state === "away"
              ? "回座 · 取消复查"
              : "原卡已到期 · 取消复查",
      };
    return verdict("manual", "席位证据、复查状态或业务条件不足，已拦截。");
  }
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
    (facts.remains == null && facts.purpose !== "seat")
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
  if (facts.live && facts.purpose === "seat") {
    if (!["manual", "wait", "monitor"].includes(decision.action))
      return verdict("manual", "座位授权不能推断桌况或款项。");
    return verdict(
      decision.action,
      decision.reason,
      Math.min(300, Math.max(5, decision.after)),
    );
  }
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
  // A speculative explanation must not become an actionable POS alert.
  // Keep the original answer in the receipt even when its text is vetoed.
  if (
    facts.live &&
    facts.panorama &&
    (decision.action === "manual" ||
      decision.action === "monitor" ||
      decision.action === "wait")
  ) {
    const mismatch =
      facts.plated === true &&
      facts.surface === "dishes" &&
      order.served === 0 &&
      order.pending > 0;
    if (
      !mismatch &&
      /漏记|送达|已上菜|画面与订单|订单[有无]*(异常|矛盾|冲突)/u.test(
        decision.reason,
      )
    )
      return verdict("wait", "缺少画面与订单不符的证据，暂不提示送达。");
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
  if (input.facts?.live && input.facts.panorama && input.history)
    return [
      '/no_think 只返回 JSON {"action":"英文代码","reason":"不超过45字的中文现场依据及建议","after":整数秒5到300}。只建议核实，不派单，不断言离席、结账或全部送达。当前座位以本椅画面为准，稳定只指多帧一致，历史登记不表示现在有人。',
      input.review
        ? "已有复查。仅评估本椅变化，忽略餐具和订单。已稳定回座时选 withdraw（现在撤回并取消，不等到期）。仍空且暂离计时已到、空椅持续满120秒选 departure（发布核实离席卡）。已有卡且未回座或计时未到且仍空时选 wait。未稳定先等，不明确可选 manual。"
        : input.history.previouslySeated && input.facts.relation === "vacant"
          ? "你负责席位观察。只评估当前椅子与之前的座位变化。若曾稳定在座且现在稳定空椅、没有复查，选 away 安排两分钟复查。未稳定选 wait，遮挡不清选 manual。不得据此确认离席。"
          : "本桌无待处理复查。根据当前画面与订单选 wait、manual、monitor、chase。未稳定请 wait。看不清可 manual 核实桌况。稳定在座且明确见成菜、已登记上菜为零且有待上，建议 manual 核对送达与漏记。仅茶具或未用餐具且稳定在座、已超时、未催才可 chase。空椅且有用过餐具，manual 核实收台条件。无异常 monitor。待上和登记为零本身不矛盾，未明确见菜不得称冲突或漏记。",
      "理由只写当前证据和下一步，不要重复规则，绝不可反转本椅占用状态。",
    ].join("");
  if (input.facts?.live && input.history)
    return (
      instructions +
      " 实机约束优先。只返回 action、reason、after。额外允许 away 暂离复查、departure 核实离席、withdraw 回座撤销。history 是本次授权内的多帧座位证据。遮挡、起身、模糊不判空座。桌心单独授权不能判座位。seat.state=seated 且绑定订单或确认未点单时，座位稳定优先于桌面：history.stable 为真，曾在座且现在椅子可见空置，尚无复查可选 away，满120秒且 review.state=away 且 due 才可选 departure，已有核实不重复。稳定坐回本椅且复查存在选 withdraw。不能断言离席或身份。其余证据不足等待或人工核实。只有同框且 facts.stable，才可据餐桌事实建议接待、催菜、核款、复查。超时待上且仅有茶或未用餐具且未催才可 chase，有菜且已上为零时 manual 核对送达。"
    );
  return input.facts?.live
    ? instructions +
        " 实机约束优先。stable 不为 true 时等待复核。起身、遮挡、看不清选 manual。不可单凭颜色、餐具、人数或残留推断已上菜。超时仍待上且稳定就座，只有 surface 为 tea 且未催才可 chase。dishes 且已上为零时选 manual 核对送达，不得认定上齐。"
    : instructions;
}
export function decisionInput(input) {
  const { facts: f, history: h, review: r, order: o, seat: s } = input;
  if (!f?.live || !f.panorama || !h) return input;
  return {
    当前画面: {
      目标座位: !f.visible
        ? "看不清"
        : {
            supported: "有人坐在本椅",
            vacant: "本椅空置",
            uncertain: "不确定",
          }[f.relation],
      桌面: !f.visible
        ? "看不清"
        : {
            dishes: "看见成菜",
            tea: "仅茶具或未用餐具",
            clean: "桌面清空",
            remnants: "用过的杯盘或残留",
            unknown: "看不清",
          }[f.surface],
      明确看见成菜: f.visible ? f.plated : null,
      残留: f.visible ? f.remains : null,
      桌面与座位组合稳定: f.stable,
    },
    座位连续证据: {
      曾经确认过在座: h.previouslySeated,
      本次连续证据:
        !f.visible || f.seated == null
          ? "不确定"
          : (h.stable ? "稳定" : "尚未稳定的") + (f.seated ? "在座" : "空椅"),
      本状态连续帧: h.frames,
      当前座位状态稳定: h.stable,
      连续空椅秒: h.emptySeconds,
    },
    已有复查: r
      ? r.state === "away"
        ? { 状态: "暂离计时", 暂离计时已到: r.due, 剩余秒: r.secondsToReview }
        : {
            状态: {
              published: "核实离席卡已发布且有效",
              expired: "原卡已过期",
              pending: "复查待核",
            }[r.state],
          }
      : { 状态: "无复查" },
    登记桌次: s ? "已有桌次" : null,
    模拟订单:
      o?.state === "ordered"
        ? {
            已登记上菜数: o.served,
            待登记数: o.pending,
            超时: o.overdue,
            已催: o.chased,
            核款: o.paid,
          }
        : o,
  };
}
export const fingerprint = (input) =>
  hash(
    JSON.stringify({
      model,
      instructions: instructionsFor(input),
      input: decisionInput(input),
    }),
  );
export function unpack(raw) {
  try {
    return JSON.parse(raw.trim().replace(/^\x60{3}(json)?\s*|\x60{3}$/g, ""));
  } catch {
    return null;
  }
}
export async function consult(input, key, { signal } = {}) {
  if (!key) throw Error("云端未配置");
  const instructions = instructionsFor(input);
  const body = JSON.stringify({
    model,
    temperature: 0,
    max_tokens: 2800,
    chat_template_kwargs: { enable_thinking: false },
    messages: [
      {
        role: "user",
        content: instructions + "\n" + JSON.stringify(decisionInput(input)),
      },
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
    signal: AbortSignal.any([
      AbortSignal.timeout(input.history ? 18000 : 30000),
      ...(signal ? [signal] : []),
    ]),
  });
  if (!res.ok) throw Error("HTTP " + res.status);
  const result = await res.json(),
    raw = result.choices[0].message.content;
  if (input.facts?.live && result.model !== model)
    throw Error("决策模型不匹配");
  if (
    typeof raw !== "string" ||
    !raw ||
    raw.includes(key) ||
    result.choices[0].finish_reason !== "stop"
  )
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
