import { useState } from "react";
const terms = {
  manual: "人工核对",
  wait: "等待",
  monitor: "继续观察",
  welcome: "安排接待",
  chase: "跟进出菜",
  payment: "私下核款",
  recheck: "复查桌面",
};
function seatText(seat) {
  if (!seat) return "没有历史记录";
  if (seat.previous)
    return (
      "此前 " +
      seat.frames +
      " 帧" +
      (seat.previous === "empty" ? "无人" : "有人") +
      " · " +
      (seat.state === "unknown" ? "未稳定" : "已稳定")
    );
  return (
    (seat.state === "departed" ? "已离席" : "在席") +
    " " +
    Math.floor(seat.seconds / 60) +
    " 分 · " +
    (seat.greeted ? "已接待" : "未接待")
  );
}
function orderText(order) {
  return !order
    ? "未绑定订单"
    : order === "none"
      ? "已确认未下单"
      : "已上 " +
        order.served +
        " 道 · 待上 " +
        order.pending +
        " 道" +
        (order.pending
          ? " · 已等 " + Math.floor(order.waiting / 60) + " 分"
          : "") +
        " · " +
        (order.paid === "verified" ? "已核款" : "待核款");
}
export function Suggestion({ advice }) {
  if (!advice) return null;
  const { input, decision, final } = advice;
  return (
    <>
      <div className="context-line">
        <div>
          <small>近期席位</small>
          <strong>{seatText(input.seat)}</strong>
        </div>
        <div>
          <small>订单状态</small>
          <strong>{orderText(input.order)}</strong>
        </div>
      </div>
      <div className="conclusion">
        <div className="line">
          <b>{final.title}</b>
          <span>{final.after} 秒后建议复查</span>
        </div>
        <p>{final.why}</p>
        {decision?.action !== final.action && (
          <small>
            云端建议「{terms[decision?.action] || "无有效动作"}」 · 端侧已拦截
          </small>
        )}
      </div>
    </>
  );
}
export function Contrast({ experiments }) {
  if (!experiments?.length) return null;
  return (
    <section className="contrast">
      <div className="line">
        <h2>同图对照</h2>
        <small>模拟席位与订单 · MiniCPM5-15B-A2.5B 实测</small>
      </div>
      {experiments.map(({ key, input, decision, final }) => (
        <div className="experiment" key={key}>
          <div>
            <strong>{seatText(input.seat)}</strong>
            <small>{orderText(input.order)}</small>
          </div>
          <div>
            <strong>云端 · {terms[decision?.action] || "未取得判断"}</strong>
            <small>{decision?.reason || "—"}</small>
          </div>
          <div>
            <strong>{final.title}</strong>
            <small>
              {decision?.action !== final.action ? "端侧拦截 · " : ""}
              {final.after} 秒后复查
            </small>
          </div>
        </div>
      ))}
    </section>
  );
}
export function DeskAdvice({ table, online, notify }) {
  const [busy, set] = useState(false),
    job = table.station;
  async function assess() {
    if (
      !confirm(
        "将本桌当前席位与脱敏订单摘要、前厅静图的已保存观察交给云端复评。样本仅模拟关联，45 秒内本桌状态更新会重新请求决策。继续吗？",
      )
    )
      return;
    set(true);
    try {
      const res = await fetch("/assess/" + table.id, {
        method: "POST",
        headers: { "x-visit": table.version },
      });
      const answer = await res.json();
      notify(
        answer.error ||
          {
            ready: "判断已更新",
            stale: "状态已变，丢弃迟到结果",
            limited: "稍后再试",
            offline: "服务不可用",
            duplicate: "等待新帧",
            unchanged: "画面未变化",
          }[answer.status] ||
          "等待新帧",
      );
    } catch {
      notify("连接中断");
    } finally {
      set(false);
    }
  }
  return (
    <section className="desk-agent">
      <div className="line">
        <strong>本桌 Agent</strong>
        {online && (
          <button disabled={busy} onClick={assess}>
            {busy ? "复评中…" : "结合本桌复评"}
          </button>
        )}
      </div>
      {job?.result ? (
        <>
          <small>
            {job.static ? "前厅生成图 · 模拟关联" : "授权采集样本"} · 云端决策
          </small>
          <p>
            {job.result.input.facts.seated === null
              ? "占座未知"
              : job.result.input.facts.seated
                ? "样本有人就座"
                : "样本未见就座"}{" "}
            ·{" "}
            {job.result.input.facts.remains === null
              ? "残留未知"
              : job.result.input.facts.remains
                ? "桌面有残留"
                : "未见残留"}
          </p>
          <Suggestion advice={job.result} />
        </>
      ) : (
        <small>
          {{
            refresh: "席位或订单已更新 · 等待新帧",
            offline: "暂时离线 · 等待重新取帧",
            running: "正在复评",
            duplicate: "未取得新帧",
          }[job?.status] || "未绑定本桌次新画面"}
        </small>
      )}
    </section>
  );
}
