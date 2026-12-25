import { useEffect, useRef, useState } from "react";
import { scopes } from "./cloud-observation";
import { Button } from "./button";

const landmark = "固定参照";
export function LiveCamera({ state, notify, sync, request }) {
  const [purposes, choose] = useState({});
  const active = state.camera.calibration;
  const [frame, setFrame] = useState(null),
    [boxes, mark] = useState({}),
    [selected, select] = useState(landmark),
    [busy, lock] = useState(false),
    [error, warn] = useState(""),
    [consent, agree] = useState(false);
  const start = useRef(null);
  const review = frame?.stage === "review";
  useEffect(() => {
    if (!frame) return;
    const timeout = setTimeout(
      () => {
        setFrame(null);
        mark({});
        warn("标定帧已过期，请重新取帧");
      },
      Math.max(0, frame.until - Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [frame]);
  async function submit(type) {
    lock(true);
    warn("");
    agree(false);
    const { [landmark]: anchor, ...regions } = boxes;
    try {
      const res = await fetch("/live/calibration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type,
          token: frame?.token,
          scope: "controlled-v1",
          purposes,
          controlled: consent,
          sendCrops: consent,
          localOnly: type === "baseline",
          authorize: type === "approve" && consent,
          anchor,
          regions,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error || "操作失败");
      if (type === "baseline") {
        mark({});
        select(landmark);
        choose({});
      }
      setFrame(data.jpeg ? { ...data, stage: type } : null);
      if (type === "approve" || type === "revoke")
        notify(
          type === "approve" ? "已授权，等待手动开始" : "已停止巡检并撤销授权",
        );
      sync(await request());
    } catch (e) {
      warn(e.message);
    } finally {
      lock(false);
    }
  }
  function point(e) {
    const area = e.currentTarget.getBoundingClientRect();
    return [
      Math.max(0, Math.min(640, (640 * (e.clientX - area.left)) / area.width)),
      Math.max(0, Math.min(480, (480 * (e.clientY - area.top)) / area.height)),
    ];
  }
  function drag(e) {
    if (!start.current || review || busy) return;
    const end = point(e);
    const box = [
      ...end.map((a, i) => 2 * Math.ceil(Math.min(a, start.current[i]) / 2)),
      ...end.map((a, i) => 2 * Math.floor(Math.max(a, start.current[i]) / 2)),
    ];
    if (box[2] > box[0] && box[3] > box[1]) mark({ ...boxes, [selected]: box });
  }
  return (
    <div className="layout cam">
      <article className="panel">
        <h2>
          松果 CAM · {review ? "复核新帧" : frame ? "基准帧标定" : "机位标定"}
        </h2>
        <p>
          取帧将暂停巡检并撤销原授权。两张全景仅在本机用于标定，2
          分钟内有效，不写入磁盘。
        </p>
        {frame && (
          <>
            <div
              className="feed"
              onPointerDown={(e) => {
                if (!review && !busy) {
                  start.current = point(e);
                  e.currentTarget.setPointerCapture(e.pointerId);
                }
              }}
              onPointerMove={drag}
              onPointerUp={(e) => {
                drag(e);
                start.current = null;
              }}
              onPointerCancel={() => (start.current = null)}
            >
              <img
                alt={review ? "复核帧" : "松果 CAM 基准帧"}
                src={"data:image/jpeg;base64," + frame.jpeg}
                draggable={false}
              />
              {Object.entries(boxes).map(([id, [x, y, r, b]]) => (
                <span
                  key={id}
                  style={{
                    position: "absolute",
                    left: x / 6.4 + "%",
                    top: y / 4.8 + "%",
                    width: (r - x) / 6.4 + "%",
                    height: (b - y) / 4.8 + "%",
                    border:
                      "2px solid " + (id === landmark ? "#ffbc30" : "#00eacb"),
                    pointerEvents: "none",
                    background: "#0003",
                    fontSize: 12,
                    textShadow: "0 1px 2px black",
                  }}
                >
                  {id}
                </span>
              ))}
            </div>
            <small>
              设备 {frame.device.slice(0, 10)} · 640×480 · 帧{" "}
              {frame.digest.slice(0, 10)}
            </small>
          </>
        )}
        <div className="actions">
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => submit("baseline")}
          >
            {busy ? "处理中…" : "仅本机取基准帧"}
          </Button>
          {(active.revision || frame) && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => submit("revoke")}
            >
              撤销授权
            </Button>
          )}
        </div>
      </article>
      <aside className="panel">
        <h2>{review ? "逐桌确认" : frame ? "选择后拖框" : "当前授权"}</h2>
        {!frame && (
          <p>
            {active.revision
              ? "设备 " +
                active.device.slice(0, 10) +
                " · 版本 " +
                active.revision.slice(0, 8)
              : active.reason}
          </p>
        )}
        {frame && !review && (
          <>
            <p>
              仅限受控的 V2
              模拟餐厅。先框选高对比固定参照，再逐桌选择用途。基准与复核两帧覆盖本轮允许的两种画面。
              不要包含邻桌、真实人脸、屏幕边缘或叠图。每框至少 32×32，框间至少留
              8
              像素。桌面太小、被遮挡或相邻过近时，请调整机位或分区拍摄，再重新取基准帧。不要扩大选框来包含邻桌。
            </p>
            <div className="choose">
              {[landmark, ...state.tables.map((r) => r.id)].map((id) => (
                <button
                  key={id}
                  disabled={busy}
                  aria-pressed={selected === id}
                  onClick={() => select(id)}
                >
                  {id}
                  {boxes[id] ? " ✓" : ""}
                </button>
              ))}
            </div>
            {selected !== landmark && (
              <label>
                {selected} 授权范围
                <select
                  aria-label="授权范围"
                  disabled={busy}
                  value={purposes[selected] || ""}
                  onChange={(e) =>
                    choose({ ...purposes, [selected]: e.target.value })
                  }
                >
                  <option value="">请选择</option>
                  {Object.entries(scopes).map(([key, text]) => (
                    <option key={key} value={key}>
                      {text}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Button
              variant="outline"
              disabled={busy || !boxes[selected]}
              onClick={() => {
                const copy = { ...boxes };
                delete copy[selected];
                mark(copy);
                const rest = { ...purposes };
                delete rest[selected];
                choose(rest);
              }}
            >
              移除当前框
            </Button>
          </>
        )}
        {Object.entries(frame ? boxes : active.regions).map(([id, box]) => (
          <p key={id}>
            {id} {scopes[(frame ? purposes : active.purposes)?.[id]]}　
            {box.join(" · ")}
          </p>
        ))}
        {frame && !review && (
          <Button disabled={busy} onClick={() => submit("review")}>
            取第二帧复核
          </Button>
        )}
        {review && (
          <>
            <p>核对桌号、单桌边界与固定参照。若有偏差，请重新取基准帧。</p>
            <label>
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => agree(e.target.checked)}
              />{" "}
              已核对两帧均为受控模拟餐厅，无邻桌、叠图和隐私信息。明确授权手动开始后将选区裁图交给
              ModelBest 视觉模型，将脱敏事实与订单摘要交给决策模型。10
              分钟内各桌合计最多 24 帧，可能计费。
            </label>
            <div className="actions">
              <Button
                disabled={busy || !consent}
                onClick={() => submit("approve")}
              >
                确认授权
              </Button>
            </div>
          </>
        )}
        {!state.camera.hasKey && <p>云端未配置，仅可在本机标定。</p>}
        {error && <p role="alert">{error}</p>}
      </aside>
    </div>
  );
}
