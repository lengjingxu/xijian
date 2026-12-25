import { useEffect, useRef, useState } from "react";
import { Button } from "./button";

const time = (at) => new Date(at).toTimeString().slice(0, 8);
const labels = {
  schedule: "安排暂离复查",
  publish: "发布离席核实",
  withdraw: "撤回离席核实",
  cancel: "取消关联复查",
  expire: "核实卡已到期",
  pending: "复查到时 · 请现场核对",
};
export const scopes = {
  seat: "仅座位",
  table: "仅桌心",
  both: "座位与桌心同框",
};
export function seatAlerts(table, now, online) {
  if (!online) return [];
  return (table.station?.advice || [])
    .filter((c) => c.action === "departure" && now < c.expiresAt)
    .map((c) => ({
      key: c.adviceId + "-" + c.version,
      urgent: true,
      title: "核实离席",
      detail: "双模型 · 暂离满两分钟",
      code: "seat",
      age: Math.floor((now - c.createdAt) / 60000),
    }));
}

export function CloudObservation({ table, camera, now, notify }) {
  const [busy, setBusy] = useState(false);
  const [watch, setWatch] = useState(false);
  const ticket = useRef(null),
    timer = useRef(),
    epoch = useRef(0);
  const id = table.id,
    grant = camera?.calibration;
  const job = table.station,
    review = job?.reviews?.[0];
  const history = job?.result?.input.history;
  const ready = camera?.hasKey && grant?.regions[id] && camera.remaining > 0;
  const disabled =
    busy ||
    !ready ||
    now < Math.max(camera.next, camera.tableNext[id] ?? 0) ||
    !!camera.watching;
  const reason = !camera
    ? "值班台连接中断"
    : !camera.hasKey
      ? "云端未配置，未取帧"
      : grant.reason ||
        (!grant.regions[id]
          ? "请在机位页授权本桌"
          : !camera.remaining
            ? "授权次数已用完"
            : null);
  async function request(action, token) {
    const res = await fetch("/live/refresh/" + id, {
      method: "POST",
      keepalive: action === "stop",
      headers: {
        "Content-Type": "application/json",
        "x-visit": table.version,
        "x-region-version": grant.revision,
        "x-observe": action,
        ...(token ? { "x-watch": token } : {}),
      },
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || "观察中止");
    return data;
  }
  function stop() {
    epoch.current++;
    clearTimeout(timer.current);
    const token = ticket.current;
    ticket.current = null;
    if (token) request("stop", token).catch(() => {});
    setWatch(false);
    setBusy(false);
  }
  useEffect(() => {
    function hide() {
      if (document.hidden) stop();
    }
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", stop);
    return () => {
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", stop);
      stop();
    };
  }, [id, table.version, grant?.revision]);
  async function capture(multiple) {
    if (disabled || document.hidden) return;
    const turn = ++epoch.current;
    setBusy(true);
    try {
      if (multiple) {
        const start = await request("start");
        if (!start.ticket) throw Error(start.message || "请稍后开始观察");
        if (turn !== epoch.current || document.hidden) {
          await request("stop", start.ticket);
          return;
        }
        ticket.current = start.ticket;
        setWatch(true);
      }
      async function step() {
        if (turn !== epoch.current || document.hidden) return;
        const start = performance.now();
        try {
          const result = await request(
            multiple ? "next" : "once",
            ticket.current,
          );
          if (turn !== epoch.current) return;
          if (!["ready", "unchanged"].includes(result.status))
            throw Error(
              result.message ||
                (result.status === "limited"
                  ? "取帧过快，请稍候"
                  : "本次观察已失效"),
            );
          if (result.continuing && result.remaining > 0 && multiple) {
            timer.current = setTimeout(
              step,
              Math.max(500, 10500 - (performance.now() - start)),
            );
          } else {
            if (result.status === "unchanged") notify("裁图重复，未请求模型");
            stop();
          }
        } catch (e) {
          if (turn === epoch.current) {
            stop();
            notify(e.message);
          }
        }
      }
      await step();
    } catch (e) {
      if (turn === epoch.current) {
        stop();
        notify(e.message);
      }
    }
  }
  if (camera?.local) {
    const { rows, rules } = camera.local;
    const labels = {
      baseline: "初次建档",
      change: "变化已确认",
      unchanged: "未变 · 跳过",
      settling: "等待稳定",
      sampling: "本地采样",
      duplicate: "重复帧",
    };
    const seats = {
      seated: "在座",
      standing: "起身",
      unseen: "空椅",
      unknown: "座位不明",
    };
    const surfaces = {
      dishes: "见菜",
      remnants: "用过的餐具或残留",
      tea: "茶水或未用餐具",
      clean: "桌面清空",
      unknown: "桌面不明",
    };
    const pct = (x) => (x == null ? "—" : (x * 100).toFixed(1) + "%");
    return (
      <section className="panel cloud-observation" aria-label="四桌变化观察">
        <div className="line">
          <h2>四桌变化观察</h2>
          <small>松果 CAM · 分桌送模</small>
        </div>
        <p>
          本地门槛 {pct(rules.change)} · 连续 {rules.frames} 帧跨{" "}
          {rules.span / 1000} 秒 · 剩余 {camera.remaining} 次
        </p>
        {Object.keys(grant.zones).map((key) => {
          const r = rows[key],
            last = r?.last;
          return (
            <div className="seat-log" key={key}>
              <strong>{key}</strong>
              <div>
                {r ? (
                  <>
                    <time>{time(r.at)}</time>　{labels[r.reason]}　桌面{" "}
                    {pct(r.score?.table)} / 座位 {pct(r.score?.seat)}
                    {r.status === "running"
                      ? " · 正在判断"
                      : r.status === "offline"
                        ? " · 远程失败"
                        : r.status === "limited"
                          ? " · 已限流"
                          : null}
                  </>
                ) : (
                  "等待采样"
                )}
                {last && (
                  <p>
                    上次 {time(last.at)} · {seats[last.seat]} /{" "}
                    {surfaces[last.surface]} · 席间{last.accepted}
                  </p>
                )}
                {r?.review && (
                  <strong>
                    {r.review.due
                      ? "已到复查时间，请现场核实"
                      : "待复查 · " + r.review.secondsToReview + " 秒"}
                  </strong>
                )}
              </div>
            </div>
          );
        })}
      </section>
    );
  }
  return (
    <section className="panel cloud-observation" aria-label="双模型观察">
      <div className="line">
        <h2>{id} 双模型观察</h2>
        <small>松果 CAM</small>
      </div>
      {reason ? (
        <p>{reason}</p>
      ) : (
        <>
          <p>
            {grant.panorama
              ? "模拟餐厅全景与同帧局部"
              : scopes[grant.purposes[id]]}{" "}
            · 本次授权余 {camera.remaining} 帧
          </p>
          <small>
            {grant.panorama ? "发送全景、局部和脱敏摘要" : "发送裁图和脱敏摘要"}
            ，可能计费。连续观察最多 5 分钟，每帧至多两次请求。
          </small>
        </>
      )}
      <div className="actions">
        <Button disabled={disabled} onClick={() => capture(false)}>
          {busy && !watch ? "观察中…" : "单次观察"}
        </Button>
        <Button
          variant="outline"
          disabled={!watch && disabled}
          onClick={() => (watch ? stop() : capture(true))}
        >
          {watch ? "停止观察" : "连续观察"}
        </Button>
      </div>
      {camera && (
        <div aria-live="polite">
          {job?.status === "offline" && <small>{job.message}</small>}
          {history && (
            <p>
              座位证据 · {history.stable ? "稳定" : "不足"} · {history.frames}{" "}
              帧 / {history.spanSeconds} 秒
            </p>
          )}
          {review && (
            <p>
              {review.state === "pending"
                ? "复查待核"
                : time(review.dueAt) + " 复查座位"}
            </p>
          )}
          {job?.changes?.slice(-5).map((e) => (
            <div className="seat-log" key={e.changeSeq}>
              <time>{time(e.at)}</time>
              {labels[e.op]} · {e.reviewId}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
