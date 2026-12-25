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
