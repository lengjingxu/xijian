const find = (id) => document.getElementById(id);
const names = { T1: "东厅 01", T2: "西厅 01", T3: "东厅 02" };
const actions = {
  welcome: "核实接待",
  chase: "核实送达",
  payment: "私下核款",
  away: "暂离跟进",
  departure: "核实离席",
  recheck: "复查桌面",
};
const states = { seated: "在座登记", away: "暂离", departed: "已登记离席" };
const operations = {
  publish: "建议出现",
  read: "店长已阅",
  withdraw: "建议撤回",
  expire: "证据到期",
  cancel: "取消复查",
  pending: "到期待核",
};
const reasons = {
  binding: "桌次或绑定变更",
  resolved: "新事实已解除",
  updated: "证据已更新",
  expired: "证据已过期",
  due: "无新证据",
  stale: "记录已过期",
  revoked: "权限已撤销",
};
const formatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const time = (stamp) =>
  Number.isFinite(stamp) ? formatter.format(stamp) : "待确认";
function node(tag, text, style) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (style) element.className = style;
  return element;
}
function group(style, ...children) {
  const element = node("div", null, style);
  element.append(...children.filter((child) => child != null));
  return element;
}
const label = (item) => names[item.tableKey] + " · " + item.cycle;
function card(item, view) {
  const read = node(
    "button",
    item.readAt ? "已阅 " + time(item.readAt) : "标为已阅",
    "primary",
  );
  read.disabled = !!item.readAt;
  read.onclick = () => {
    const { adviceId, version, cycle, occupancy, bindingRev } = item;
    submit("/ack", {
      runId: view.runId,
      adviceId,
      version,
      cycle,
      occupancy,
      bindingRev,
    });
  };
  const evidence = [
    ["落座", item.facts.seatedAt],
    ["下单", item.facts.orderedAt],
    ["记录划菜", item.facts.markedAt],
    ["离席登记", item.facts.departedAt],
    ["桌面采样", item.facts.sampledAt],
  ]
    .filter(([, stamp]) => Number.isFinite(stamp))
    .map(([name, stamp]) => time(stamp) + " " + name);
  const facts = evidence.join(" · ") || "本桌次记录";
  const refs = node("details");
  refs.append(node("summary", "证据编号"), node("p", item.evidence.join("、")));
  return group(
    "card",
    group(
      "row",
      node("strong", label(item)),
      node("span", time(item.createdAt) + " 提示"),
    ),
    node("h3", actions[item.action]),
    node("div", item.reason, "reason"),
    node("p", facts),
    item.face
      ? node(
          "p",
          "人脸提示：" +
            item.face.label +
            (Number.isFinite(item.face.score)
              ? " · 相似度 " + item.face.score.toFixed(2)
              : "") +
            "（仅店长提示，不派单、不关单）",
          "face-note",
        )
      : null,
    refs,
    group(
      "row bottom",
      group(
        "timing",
        node("b", time(item.expiresAt) + " 前有效"),
        node("p", time(item.dueAt) + " 复查"),
      ),
      read,
    ),
  );
}
function desk(item) {
  const order = item.conflict
    ? "记录冲突"
    : item.paymentReview
      ? "账款待核"
      : item.orderKnown === true
        ? "订单已关联"
        : item.orderKnown === false
          ? "已确认未点单"
          : "订单未知";
  const status = item.cycle ? states[item.state] || "待核实" : "暂无桌次";
  const fact = item.departedAt
    ? "离席 " + time(item.departedAt)
    : item.greetedAt
      ? "接待 " + time(item.greetedAt)
      : item.seatedAt
        ? "落座 " + time(item.seatedAt)
        : "暂无现场记录";
  return group(
    "row",
    group(
      "",
      node("strong", item.cycle ? label(item) : names[item.tableKey]),
      node("p", fact),
    ),
    group("end", node("b", status), node("p", item.cycle ? order : "—")),
  );
}
function review(item) {
  const pending = item.state === "pending";
  return group(
    "row",
    group("", node("strong", actions[item.action]), node("p", label(item))),
    group(
      "end",
      node("b", time(item.dueAt)),
      node(
        "p",
        pending
          ? item.pendingReason === "manual"
            ? "不可观测，待人工核实"
            : "到期待核"
          : "计划复查",
      ),
    ),
  );
}
function change(item) {
  return group(
    "event",
    node("time", time(item.at)),
    group(
      "",
      node("b", operations[item.op] + " · " + actions[item.action]),
      node(
        "p",
        [label(item), reasons[item.reason]].filter(Boolean).join(" / "),
      ),
    ),
  );
}
function show(view) {
  find("workspace").hidden = false;
  find("logout").hidden = false;
  find("message").hidden = true;
  find("clock").textContent = time(view.now);
  find("date").textContent = "2026 年 12 月 16 日　/　模拟餐厅";
  find("progress").value = (view.now - view.start) / 1000;
  find("mode").textContent = {
    play: "播放中",
    fast: "30 倍速",
    next: "正在推进到下一条建议",
    pause: "已暂停",
    done: "已交班",
  }[view.mode];
  const playing = ["play", "fast", "next"].includes(view.mode);
  find("play").textContent = playing ? "暂停" : "播放";
  find("play").dataset.command = playing ? "pause" : "play";
  for (const button of document.querySelectorAll("[data-command]"))
    button.disabled =
      button.dataset.command !== "restart" &&
      (view.mode === "done" || (playing && button.dataset.command !== "pause"));
  for (const [target, render, empty] of [
    [
      "advice",
      card,
      view.mode === "done" ? "本次午市回放结束" : "暂无有效建议",
    ],
    ["desks", desk],
    ["reviews", review, "暂无复查计时"],
    ["changes", change, "暂无建议变化"],
  ]) {
    const items = view[target];
    const signature = JSON.stringify([view.runId, items]);
    if (
      target === "advice" &&
      items.length &&
      find(target).dataset.signature === signature &&
      find(target).children.length
    )
      continue;
    if (target === "advice") find(target).dataset.signature = signature;
    find(target).replaceChildren(
      ...(items.length
        ? items.map((item) => render(item, view))
        : [node("p", empty, "empty")]),
    );
  }
  find("total").textContent = view.advice.length;
}
const invite = location.hash.slice(1);
history.replaceState(null, "", "/");
let session = sessionStorage.getItem("manager"),
  busy = false,
  version = 0,
  timer;
async function request(path, body, token = session) {
  const options = {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(3500),
  };
  if (body) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  if (!response.ok) throw response.status;
  return response.json();
}
function hide(message) {
  delete find("advice").dataset.signature;
  find("workspace").hidden = true;
  find("logout").hidden = true;
  find("message").textContent = message;
  find("message").hidden = false;
  for (const target of ["advice", "desks", "reviews", "changes"])
    find(target).replaceChildren();
}
async function submit(path, body) {
  if (busy) return;
  clearTimeout(timer);
  busy = true;
  const revision = ++version;
  try {
    const view = await request(path, body);
    if (revision !== version) return;
    if (path === "/logout") throw 401;
    show(view);
    timer = setTimeout(
      refresh,
      view.mode === "pause" || view.mode === "done" ? 900 : 350,
    );
  } catch (status) {
    if (status === 401 || status === 403) {
      sessionStorage.removeItem("manager");
      hide("访问已结束，请从本机终端重新启动并使用新链接。");
      return;
    }
    hide(
      status === 409
        ? "这条建议已失效，正在刷新…"
        : "连接中断，建议已隐藏。正在重新连接…",
    );
    timer = setTimeout(refresh, 800);
  } finally {
    busy = false;
  }
}
function refresh() {
  return submit("/view");
}
document.addEventListener("click", (event) => {
  const command = event.target.dataset.command;
  if (command) submit("/clock", { command });
});
find("logout").onclick = () => submit("/logout", {});
window.addEventListener("pagehide", () => {
  version++;
  clearTimeout(timer);
  hide("重新验证中…");
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) refresh();
});
try {
  if (invite) {
    session = (await request("/login", {}, invite)).session;
    sessionStorage.setItem("manager", session);
  }
  if (!session) throw Error();
  await refresh();
} catch {
  hide("店长专用，请使用本机终端提供的一次性链接。");
}
