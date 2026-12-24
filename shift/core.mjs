export const limits = { welcome: 1, first: 12, dish: 20 };
export const menu = [
  ["葱油鸡", 38],
  ["松鼠桂鱼", 98],
  ["清炒时蔬", 22],
  ["米饭", 3],
  ["蟹粉豆腐", 46],
  ["桂花藕", 26],
];
export const minute = 60000;
export const chaseInterval = 5 * minute;
export const tables = () =>
  Array.from({ length: 8 }, (_, i) => ({
    id: "T0" + (i + 1),
    zone: i < 4 ? "窗边" : "内厅",
    log: [],
    items: [],
    revision: 0,
  }));
export function taskTitle(job) {
  if (job.reason === "rework") return "复拍未通过 · 仍需收台";
  return {
    check: "离席初检",
    review: "等待复查",
    open: "待收台",
    verify: "复拍验收中",
    closed: "验收通过 · 已关单",
    clear: "无需收台",
    hold: "待人工核对",
    cancelled: "回座 · 已撤销",
  }[job.phase];
}
// The alert, the desk and the write guard must agree at the review boundary.
export function kitchenFollowup(table, now, config = limits) {
  if (!table.arrived || table.left) return null;
  const pending = table.items.filter((item) => !item.served);
  if (!pending.length) return null;
  const first = pending.length === table.items.length;
  const since = pending[0].at;
  const deadline = since + (first ? config.first : config.dish) * minute;
  const dueAt = Math.max(
    deadline,
    table.chased ? table.chased + chaseInterval : 0,
  );
  const followed = table.chased != null && table.chased >= since;
  const firstResolved = followed && !first && table.chasedFirst === true;
  return {
    pending,
    first,
    since,
    dueAt,
    due: now >= dueAt,
    firstResolved,
    review: followed && !firstResolved,
  };
}
export function alerts(table, now, config = limits) {
  const list = [],
    elapsed = (at) => Math.max(0, Math.floor((now - at) / minute));
  function add(code, title, at, threshold, voice, detail = "") {
    const age = elapsed(at),
      urgent = age >= threshold;
    list.push({
      code,
      title,
      age,
      urgent,
      voice: urgent ? voice : null,
      detail,
      key: [table.id, table.arrived, code, at].join("/"),
    });
  }
  if (!table.arrived) return list;
  if (table.left) {
    const job = table.edge;
    if (job && !table.cleaned) {
      add(
        "clean",
        taskTitle(job),
        job.left,
        ["open", "hold"].includes(job.phase) ? 0 : Infinity,
        job.phase === "open" ? "客人已离席，请安排收台" : null,
      );
      list.at(-1).key = job.taskId || job.cycle;
    }
    if (table.items.length && !table.paid)
      add("pay", "私下核对账单", table.left, 0, null, "未收到付款确认");
  } else {
    if (!table.greeted)
      add("welcome", "新客待接待", table.arrived, config.welcome, "请安排接待");
    const kitchen = kitchenFollowup(table, now, config);
    if (kitchen?.due) {
      const { first, since, pending, review } = kitchen;
      add(
        "kitchen",
        first ? "首菜超时" : "余菜超时",
        since,
        0,
        review ? "请复查出菜进度" : "请跟进出菜",
        pending.map((item) => item.name).join("、"),
      );
      // Repeated polls share a key. A new review or a change of course does not.
      list.at(-1).key +=
        "/" + (first ? "first" : "rest") + "/" + (table.chased ?? "");
    }
  }
  return list;
}
export function status(table, now, config) {
  return (
    alerts(table, now, config)[0]?.title ||
    (!table.arrived
      ? "空闲"
      : table.left
        ? "可翻台"
        : !table.items.length
          ? "待点单"
          : table.items.some((item) => !item.served)
            ? "等菜"
            : "用餐中")
  );
}
function requireState(ok) {
  if (!ok) throw Error("当前状态不支持此操作，请刷新后核对");
}
export function apply(table, event, now, config = limits) {
  const note = (text) =>
    table.log.unshift({ at: now, text, by: event.by || "值班经理" });
  const active = table.arrived && !table.left;
  switch (event.type) {
    case "arrive":
      requireState(!table.arrived);
      table.arrived = now;
      note("新客落座");
      break;
    case "noOrder":
      requireState(active && !table.items.length && !table.orderKnown);
      table.orderKnown = true;
      table.noOrderAt = now;
      note("已核实未点单");
      break;
    case "greet":
      requireState(active && !table.greeted);
      table.greeted = now;
      note("已接待");
      break;
    case "order": {
      requireState(
        active &&
          !table.paid &&
          Array.isArray(event.items) &&
          event.items.length &&
          event.items.length <= 80,
      );
      if (table.bill && event.bill && table.bill !== event.bill)
        throw Error("订单号不一致");
      table.bill ||=
        event.bill || table.id + "-" + now.toString(36).toUpperCase();
      requireState(typeof table.bill === "string" && table.bill.length <= 64);
      for (const item of event.items) {
        requireState(
          typeof item.name === "string" &&
            item.name.trim() &&
            item.name.length <= 48 &&
            Number.isSafeInteger(item.cents) &&
            item.cents >= 0 &&
            item.cents < 10000000,
        );
        table.items.push({ name: item.name, cents: item.cents, at: now });
      }
      table.greeted ||= now;
      note("下单 · " + event.items.map((item) => item.name).join("、"));
      break;
    }
    case "serve": {
      const item = table.items[event.index];
      requireState(active && item && !item.served);
      item.served = now;
      note("上桌 · " + item.name);
      break;
    }
    case "chase": {
      const kitchen = kitchenFollowup(table, now, config);
      requireState(kitchen?.due);
      table.chased = now;
      table.chasedFirst = kitchen.first;
      note("已催菜 · 5 分钟后复查");
      break;
    }
    case "pay":
      requireState(table.items.length && !table.paid);
      table.paid = now;
      note("已核实收款");
      break;
    case "cancel":
      requireState(active && !table.items.length);
      note("撤销误识别");
      break;
    case "reset":
      requireState(table.cleaned && (table.paid || !table.items.length));
      note("翻台 · 本轮归档");
      break;
    case "observe": {
      const { occupied, dirty } = event;
      requireState(
        [true, false, null].includes(occupied) &&
          [true, false, null].includes(dirty),
      );
      requireState(!table.streak || now > table.streak.at);
      const prev = table.streak,
        continuous =
          prev &&
          now - prev.at <= 45000 &&
          prev.occupied === occupied &&
          prev.dirty === dirty;
      table.streak = {
        at: now,
        occupied,
        dirty,
        count: continuous ? prev.count + 1 : 1,
        start: continuous ? prev.start : now,
        model: event.model,
        ms: event.ms,
      };
      if (!continuous || occupied === null) table.away = null;
      if (
        occupied === null ||
        table.streak.count < 3 ||
        now - table.streak.start < 8000
      )
        break;
      if (occupied && !table.arrived)
        apply(table, { type: "arrive", by: "连续画面" }, now);
      if (occupied === false && active && dirty !== null)
        table.away = table.streak.start;
      break;
    }
    default:
      throw Error("未知操作");
  }
  table.revision++;
  return table;
}
export function update(state, event, now) {
  const table = state.tables.find((row) => row.id === event.id);
  requireState(table);
  if (event.revision != null && table.revision !== event.revision)
    throw Error("桌况有更新，请重试");
  if (event.bill && event.type !== "order" && event.bill !== table.bill)
    throw Error("订单号不一致");
  apply(table, event, now, state.config);
  if (event.type === "cancel") {
    const next = table.revision;
    Object.keys(table).forEach((key) => delete table[key]);
    Object.assign(
      table,
      tables().find((row) => row.id === event.id),
      { revision: next },
    );
  }
  if (event.type === "reset") {
    state.history.unshift(structuredClone(table));
    Object.keys(table).forEach((key) => delete table[key]);
    Object.assign(
      table,
      tables().find((row) => row.id === event.id),
      { revision: state.history[0].revision },
    );
  }
}
export const sample = menu
  .slice(0, 3)
  .map(([name, price]) => ({ name, cents: price * 100 }));
export function initial(demo, now) {
  const state = { config: { ...limits }, tables: tables(), history: [] };
  if (demo) {
    function stage(index, events) {
      for (const [age, type, more] of events)
        update(
          state,
          { id: state.tables[index - 1].id, type, ...more, by: "演练" },
          now - age * minute,
        );
    }
    const seated = [
        [31, "arrive"],
        [30, "greet"],
        [26, "order", { items: sample }],
      ],
      eating = [
        ...seated,
        [21, "serve", { index: 0 }],
        [19, "serve", { index: 1 }],
        [17, "serve", { index: 2 }],
      ];
    stage(1, eating);
    stage(2, [[2, "arrive"]]);
    stage(3, [
      [22, "arrive"],
      [21, "greet"],
      [18, "order", { items: sample, bill: "A-1038" }],
    ]);
    stage(5, [...eating, [6, "pay"]]);
    stage(6, [
      [6, "arrive"],
      [5, "greet"],
    ]);
    stage(8, eating);
  }
  return state;
}
