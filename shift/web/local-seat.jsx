import { useEffect, useRef, useState } from "react";
import { Armchair } from "lucide-react";
import { Button } from "./button";

const time = (at) => new Date(at).toTimeString().slice(0, 8);
const labels = {
  publish: "发布离席核实",
  withdraw: "撤回离席核实",
  cancel: "取消关联复查",
  expire: "核实卡已到期",
  pending: "复查到时 · 请现场核对",
};
export function seatAlerts(table, now, local) {
  if (!local) return [];
  return (table.station?.advice || [])
    .filter((c) => c.action === "departure" && now < c.expiresAt)
    .map((c) => ({
      key: c.adviceId + "-" + c.version,
      urgent: true,
      title: "核实离席",
      detail: "本地视觉 · 暂离满两分钟",
      code: "seat",
      age: Math.floor((now - c.createdAt) / 60000),
    }));
}

export function LocalSeat({ table, camera, now, notify }) {
  const [watch, setWatch] = useState(false),
    [busy, setBusy] = useState(false);
  const running = useRef(false);
  const grant = camera?.calibration,
    id = table.id;
  const ready = !!(grant?.regions[id] && table.arrived && !table.left);
  const job = ready ? table.station : null,
    last = job?.last,
    detail = last?.detail;
  const events =
    job?.changes
      .filter((e) => e.action === "departure" && labels[e.op])
      .slice(-3) || [];
  const active = seatAlerts(table, now, ready).length > 0;
  const review = job?.reviews[0];
  async function capture() {
    if (running.current || !ready) return;
    running.current = true;
    setBusy(true);
    try {
      const res = await fetch("/live/refresh/" + id, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-visit": table.version,
          "x-region-version": grant.revision,
        },
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw Error(data.error || "观察未完成");
    } catch (e) {
      setWatch(false);
      notify(e.message);
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    if (!watch || !ready) return;
    const timer = setInterval(capture, 6500);
    function stop() {
      if (document.hidden) setWatch(false);
    }
    document.addEventListener("visibilitychange", stop);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", stop);
    };
  }, [watch, ready, id, grant?.revision, table.version]);
  const title = !camera
    ? "连接中断"
    : !grant?.regions[id]
      ? "请在机位页授权本座"
      : !ready
        ? "先登记落座"
        : !detail?.referenceReady
          ? "请保持空座，采集参照"
          : last.facts.seated === true
            ? "在座稳定"
            : last.facts.seated === false
              ? "空座特征已恢复"
              : detail.kind === "occluded"
                ? "画面受阻 · 需现场核实"
                : detail.kind === "reference"
                  ? "空座参照已建立"
                  : "在座状态待确认";
  return (
    <section
      className="panel local-seat"
      data-seq={last?.seq}
      aria-label="本地座位观察"
    >
      <div className="line">
        <h2>
          <Armchair size={19} />
          {id} 座位观察
        </h2>
        <small>本机 Vision</small>
      </div>
      <div className="seat-verdict" aria-live="polite">
        <strong>{title}</strong>
        {last && (
          <small>
            {time(last.at)}　{detail.count} 帧 ·{" "}
            {(detail.span / 1000).toFixed(1)} 秒
          </small>
        )}
      </div>
      {active && <p>请核实是否离席，桌次仍在席。</p>}
      {review && (
        <p>
          {review.state === "pending"
            ? "复查待核"
            : time(review.dueAt) +
              (review.action === "away" ? " 核实是否回座" : " 再次复查")}
        </p>
      )}
      {events.map((e) => (
        <div className="seat-log" key={e.changeSeq}>
          <time>{time(e.at)}</time>
          {labels[e.op]}
        </div>
      ))}
      {ready && (
        <div className="actions">
          <Button
            disabled={!watch && (busy || now < camera.next)}
            onClick={() => {
              if (!watch) capture();
              setWatch(!watch);
            }}
          >
            {watch ? "暂停观察" : "连续观察"}
          </Button>
          <Button
            variant="outline"
            disabled={watch || busy || now < camera.next}
            onClick={capture}
          >
            {busy ? "观察中…" : "单次观察"}
          </Button>
        </div>
      )}
    </section>
  );
}
