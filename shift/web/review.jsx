import { useState, useEffect, useRef } from "react";
import { Maximize2, ShieldCheck, RefreshCw, X } from "lucide-react";
import { Button } from "./button";
import { Contrast, Suggestion } from "./context";
const groups = {
  table: "T05 · 桌面",
  hall: "前厅 · 八桌",
  v2: "视频 · 入座",
  v1: "视频 · 空桌",
};
const names = {
  "table-left": "初检图",
  "table-review": "复查图",
  "table-rework": "返工图",
  "table-clean": "清台后",
};
const title = (item) =>
  item.video
    ? item.video.seconds.toFixed(3) + " s"
    : names[item.id] || item.id.slice(5);
const yn = (flag) => (flag === true ? "是" : flag === false ? "否" : "未知");
async function json(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw Error(data.error || "请求失败");
  return data;
}
async function check(path, digest) {
  const response = await fetch(path);
  if (!response.ok) throw Error("图片读取失败");
  const blob = await response.blob();
  const bytes = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  const sha = Array.from(new Uint8Array(bytes), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
  if (sha !== digest) throw Error("图片摘要不一致");
  return blob;
}
function Frame({ item, live, session }) {
  const [data, set] = useState({}),
    [zoom, open] = useState(""),
    dialog = useRef(),
    [pending, wait] = useState(false);
  const path = "/review/" + item.id;
  useEffect(() => {
    let alive = true;
    const urls = [];
    Promise.all([
      check(path + "/original", item.sourceSha),
      check(path + "/input", item.sha),
      session.get(item.id) || json(path),
    ])
      .then(([original, input, result]) => {
        if (!alive) return;
        urls.push(URL.createObjectURL(original), URL.createObjectURL(input));
        set({ ...result, original: urls[0], input: urls[1] });
      })
      .catch((error) => alive && set({ error: error.message }));
    return () => {
      alive = false;
      urls.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [item.id]);
  async function rerun() {
    if (
      !confirm(
        "向视觉模型发送本帧裁剪图，向决策模型发送结构化摘要。最多调用 " +
          (item.group === "table" ? 3 : 2) +
          " 次并计费。继续吗？",
      )
    )
      return;
    wait(true);
    set((old) => ({
      ...old,
      record: null,
      audit: null,
      advice: null,
      experiments: null,
    }));
    const run = json(path + "/run", {
      method: "POST",
      headers: { "x-frame-sha": item.sha },
    })
      .then((value) => ({ ...value, live: true }))
      .catch((error) => ({ record: { error: error.message }, live: true }));
    session.set(item.id, run);
    const result = await run;
    set((old) => ({ ...old, ...result }));
    wait(false);
  }
  if (data.error)
    return (
      <div className="lost" role="alert">
        {data.error} · 不使用历史判断
      </div>
    );
  if (!data.input) return <div className="lost">正在校验原图与输入…</div>;
  const { record, audit } = data;
  const bound = [record, audit]
    .filter(Boolean)
    .every(
      (row) =>
        !row.sentSha ||
        (row.sentSha === item.sha &&
          row.sample?.sourceSha === item.sourceSha &&
          row.sample?.id === item.id),
    );
  if (!bound) return <div role="alert">画面与识别记录不匹配，已停止显示</div>;
  const [x, y, w, h] = item.rect,
    video = item.video;
  const facts = record?.facts,
    count = audit?.facts;
  const label = video
    ? "第 " + video.index + " 帧 · " + title(item)
    : item.group === "table"
      ? "T05 · " + title(item)
      : "前厅 · " + title(item);
  const source = video
    ? "生成视频 · " + item.group.toUpperCase()
    : item.group === "table"
      ? "3D 渲染 · 独立静图"
      : "生成门店图 · 标定区域";
  const image = (type) => (
    <span className="rv-img">
      <img
        src={data[type]}
        alt={type === "original" ? "原始画面" : "模型实际输入"}
      />
      {type === "original" && (
        <span
          className="rv-rect"
          style={{
            left: (100 * x) / item.width + "%",
            top: (100 * y) / item.height + "%",
            width: (100 * w) / item.width + "%",
            height: (100 * h) / item.height + "%",
          }}
        />
      )}
    </span>
  );
  return (
    <div data-frame={item.id} className="rv-body">
      <div className="rv-meta">
        <strong>{label}</strong>
        <small>{source}</small>
        <span>
          {pending
            ? "云端识别中"
            : data.live
              ? record?.error
                ? "本次调用失败"
                : "本次实时调用"
              : record?.facts
                ? "已保存的云端实测"
                : record?.error
                  ? "记录无效"
                  : "尚未识别"}
        </span>
      </div>
      <div className="rv-images">
        {["original", "input"].map((type) => (
          <article key={type}>
            <div className="line">
              <b>{type === "original" ? "原始画面" : "模型实际输入"}</b>
              <small>
                {type === "original"
                  ? item.width + " × " + item.height
                  : "JPEG · SHA-256 " + item.sha.slice(0, 12)}
              </small>
            </div>
            <button
              className="rv-photo"
              onClick={() => {
                open(type);
                dialog.current.showModal();
              }}
            >
              {image(type)}
              <Maximize2 size={16} />
            </button>
          </article>
        ))}
      </div>
      <dialog className="viewer" ref={dialog} onCancel={() => open("")}>
        <div className="line">
          {label}
          <Button
            variant="ghost"
            onClick={() => {
              open("");
              dialog.current.close();
            }}
          >
            <X />
            关闭
          </Button>
        </div>
        {zoom && image(zoom)}
      </dialog>
      <div className="rv-facts">
        <article>
          <div className="line">
            <b>画面描述</b>
            <small>
              {record?.model} {record?.ms && " · " + record.ms + " ms"}
            </small>
          </div>
          <div className="rv-flags">
            {[
              ["视野清晰", facts?.clear],
              ["有人就座", facts?.occupied],
              ["餐后残留", facts?.dirty],
            ].map(([key, value]) => (
              <span key={key}>
                {key} <b>{yn(value)}</b>
              </span>
            ))}
          </div>
          <p>{facts?.evidence || record?.error || "未取得判断"}</p>
          {audit && (
            <div className="rv-audit">
              同图复核　
              {count
                ? "餐盘 " +
                  (count.plates ?? "未知") +
                  "　杯子 " +
                  (count.cups ?? "未知") +
                  "　有食物 " +
                  yn(count.food)
                : audit.error || "未知"}
            </div>
          )}
        </article>
        <article className="crease-ink">
          <div className="line">
            <b>店长 Agent</b>
            <small>MiniCPM5 · 不派单</small>
          </div>
          {data.advice && record?.facts ? (
            <Suggestion advice={data.advice} />
          ) : (
            <h2>
              {pending ? "识别中" : record?.error ? "识别失败" : "未识别"}
            </h2>
          )}
        </article>
      </div>
      <Contrast experiments={data.experiments} />
      <div className="rv-bottom">
        <details>
          <summary>
            <ShieldCheck size={16} />
            {record?.sentSha === item.sha ? "发送与显示图一致" : "请求信息"} ·
            查看原始响应
          </summary>
          <pre>
            {JSON.stringify(
              {
                sample: item,
                record,
                audit,
                agent: data.advice,
                comparisons: data.experiments,
              },
              null,
              2,
            )}
          </pre>
        </details>
        {live && (
          <Button
            size="sm"
            variant="outline"
            onClick={rerun}
            disabled={pending}
          >
            <RefreshCw />
            重新识别
          </Button>
        )}
      </div>
    </div>
  );
}
export function Review({ initial, onSelect }) {
  const [catalog, load] = useState(null),
    id = initial,
    pick = onSelect,
    cache = useRef(new Map());
  useEffect(() => {
    json("/review")
      .then(load)
      .catch(() => load({ error: true }));
  }, []);
  if (!catalog || catalog.error)
    return (
      <div className="lost">{catalog ? "无法读取素材" : "正在读取素材"}</div>
    );
  const active = catalog.samples.find((sample) => sample.id === id);
  return (
    <section className="rv">
      <div className="rv-top">
        <h1>画面核验</h1>
        <div>
          {Object.entries(groups).map(([key, label]) => (
            <button
              key={key}
              aria-pressed={active.group === key}
              onClick={() =>
                pick(catalog.samples.find((sample) => sample.group === key).id)
              }
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="rv-tabs">
        {catalog.samples
          .filter((sample) => sample.group === active.group)
          .map((sample) => (
            <button
              key={sample.id}
              aria-pressed={sample.id === id}
              onClick={() => pick(sample.id)}
            >
              {title(sample)}
            </button>
          ))}
      </div>
      <div className="compare-links">
        <b>固定画面对照</b>
        <button onClick={() => pick("v2-120")}>接待与出菜</button>
        <button onClick={() => pick("v1-75")}>离席与核款</button>
      </div>
      <Frame
        key={id}
        item={active}
        live={catalog.live}
        session={cache.current}
      />
    </section>
  );
}
