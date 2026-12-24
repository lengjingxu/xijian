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
export function DeskAdvice({ table, online, notify, live, camera, sync }) {
  const [busy, set] = useState(false),
    [loaded, setLoaded] = useState(null),
    region = camera?.calibration,
    frame = camera?.tables?.[table.id],
    blocked = !live
      ? null
      : !camera
        ? "值班服务已断开"
        : !camera.hasKey
          ? "云端未配置，未取帧"
          : region?.reason ||
            (!region?.regions[table.id] ? "请在机位页标定并授权本桌" : null),
    job =
      live &&
      (blocked ||
        (table.station?.result &&
          (!frame ||
            frame.token !== table.station.token ||
            frame.digest !== table.station.digest ||
            frame.revision !== region.revision)))
        ? null
        : table.station;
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
  async function refresh() {
    set(true);
    try {
      const response = await fetch("/live/refresh/" + table.id, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-region-version": region.revision,
          "x-visit": table.version,
        },
        body: "{}",
      });
      const answer = await response.json();
      if (response.ok && answer && answer.now >= 0) sync(answer);
      notify(
        !response.ok
          ? answer?.error || "取帧失败"
          : answer?.message ||
              (answer?.status === "limited"
                ? "取帧过快，稍后再试"
                : answer?.status === "unsupported"
                  ? "当前模式不取帧"
                  : answer.status === "stale"
                    ? "桌况已变化，结果未采用"
                    : "已触发取帧"),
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
        {live ? (
          <button disabled={busy || !!blocked} onClick={refresh}>
            {busy ? "取帧中…" : "立即取帧 / 复评"}
          </button>
        ) : (
          online && (
            <button disabled={busy} onClick={assess}>
              {busy ? "复评中…" : "结合本桌复评"}
            </button>
          )
        )}
      </div>
      {live && job?.result && (
        <div className="live-frame">
          <img
            key={frame.token}
            onLoad={() => setLoaded(frame.token)}
            onError={() => setLoaded(null)}
            style={{ aspectRatio: "auto", objectFit: "contain" }}
            alt={table.id + " 实机取帧"}
            src={"/live/frame/" + table.id + "?v=" + frame.token}
          />
          <div>
            <small>
              {camera.tables[table.id].at
                ? new Date(camera.tables[table.id].at)
                    .toTimeString()
                    .slice(0, 8)
                : "—"}{" "}
              · {live.label || "MaixCAM2"}
              {camera.tables[table.id].temperature_c != null
                ? " · " +
                  camera.tables[table.id].temperature_c.toFixed(1) +
                  "°C"
                : ""}
            </small>
            <small>
              {camera.tables[table.id].vision
                ? (camera.tables[table.id].vision.model || "视觉") +
                  (camera.tables[table.id].vision.ms
                    ? " · " + camera.tables[table.id].vision.ms + " ms"
                    : "") +
                  (camera.tables[table.id].vision.facts?.evidence
                    ? " · " + camera.tables[table.id].vision.facts.evidence
                    : "")
                : "等待视觉观察"}
            </small>
          </div>
        </div>
      )}
      {blocked ? (
        <small>{blocked}</small>
      ) : live && job?.result && loaded !== job.token ? (
        <small>等待匹配画面</small>
      ) : job?.result ? (
        <>
          <small>
            {live
              ? "实机采集 · 实时云端"
              : job.static
                ? "前厅生成图 · 模拟关联"
                : "授权采集样本"}{" "}
            · 云端决策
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
            ...(live ? { idle: "尚未取帧 · 点「立即取帧 / 复评」开始" } : {}),
            refresh: "席位或订单已更新 · 等待新帧",
            offline: job?.message || "暂时离线 · 等待重新取帧",
            running: "正在复评",
            duplicate: "未取得新帧",
          }[job?.status] ||
            (live
              ? "尚未取帧 · 点「立即取帧 / 复评」开始"
              : "未绑定本桌次新画面")}
        </small>
      )}
    </section>
  );
}
