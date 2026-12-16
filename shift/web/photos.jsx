import { useRef, useState, useEffect } from "react";
import { Maximize2, X, Columns2, ImageOff } from "lucide-react";
import { Button } from "./button";
const pins = [
  [31.2, 56],
  [38.4, 39.5],
  [21.8, 68.6],
  [24.5, 35.5],
  [80.3, 67.4],
  [83.5, 49],
  [65, 43],
  [77.5, 32.5],
];
const time = (at) => new Date(at).toTimeString().slice(0, 8);
function Photo({ src, label }) {
  const [failed, set] = useState(false);
  return failed ? (
    <span className="lost">
      <ImageOff size={18} />
      画面不可用
    </span>
  ) : (
    <img alt={label} src={src} onError={() => set(true)} />
  );
}
function Viewer({ photos, start, caption, close }) {
  const ref = useRef(),
    [index, set] = useState(start),
    [pair, split] = useState(false);
  useEffect(() => {
    const node = ref.current;
    node.showModal();
    return () => node.close();
  }, []);
  const chosen = pair
    ? [photos[0], photos[index || photos.length - 1]]
    : [photos[index]];
  return (
    <dialog
      className="viewer"
      ref={ref}
      aria-label={caption}
      onCancel={close}
      onClick={(event) => {
        if (event.target === ref.current) close();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
          event.preventDefault();
          set(
            (index + photos.length + (event.key === "ArrowRight" ? 1 : -1)) %
              photos.length,
          );
        }
      }}
    >
      <div className="line">
        <strong>{caption}</strong>
        <Button
          size="icon"
          variant="ghost"
          aria-label="关闭大图"
          onClick={close}
        >
          <X />
        </Button>
      </div>
      <div className={"photoGrid " + (pair ? "two" : "")}>
        {chosen.map((item) => (
          <figure key={item.src}>
            <Photo src={item.src} label={item.label} />
            <figcaption>{item.label}</figcaption>
          </figure>
        ))}
      </div>
      {photos.length > 1 && (
        <div className="switches">
          {photos.map((item, pos) => (
            <button
              key={item.src}
              onClick={() => {
                set(pos);
                if (!pos) split(false);
              }}
              aria-pressed={pos === index}
            >
              {item.number} {item.stage}
            </button>
          ))}
          <button
            aria-pressed={pair}
            onClick={() => {
              if (!index) set(photos.length - 1);
              split(!pair);
            }}
          >
            <Columns2 size={16} />
            {pair ? "单张" : "前后对照"}
          </button>
        </div>
      )}
    </dialog>
  );
}
export function Hall({ table, pick, rows }) {
  const [zoom, open] = useState(false);
  return (
    <section className="hall" aria-label="前厅桌位图">
      <Photo src="/hall.jpg" label="前厅全景 · 生成场景" />
      <span className="hallLabel">前厅全景　·　生成示意</span>
      {pins.map(([x, y], i) => {
        const id = "T0" + (i + 1);
        return (
          <button
            className="pin"
            key={id}
            style={{ left: x + "%", top: y + "%" }}
            aria-label={"定位 " + id}
            aria-pressed={table.id === id}
            onClick={() => pick(id)}
          >
            {rows.some((row) => row.id === id && row.urgent) && <i />}
            {id}
          </button>
        );
      })}
      <button
        aria-label="放大门店全景"
        className="expandHall"
        onClick={() => open(true)}
      >
        <Maximize2 size={17} />
      </button>
      {zoom && (
        <Viewer
          photos={[{ src: "/hall.jpg", label: "生成场景 · 仅供桌位定位" }]}
          start={0}
          caption="前厅全景"
          close={() => open(false)}
        />
      )}
    </section>
  );
}
export function TablePhotos({ table, mode, offline }) {
  const [zoom, open] = useState(null);
  const proof = table.edge && table.edge.phase !== "cancelled";
  const caption = proof
    ? mode === "cloud"
      ? "云端输入 · S1 生成样本"
      : "模拟回放 · 同机位渲染"
    : "桌位局部 · 生成示意";
  const photos = proof
    ? (table.pictures || []).map((item) => ({
        ...item,
        label: item.stage + " · " + item.number + " · " + time(item.at),
      }))
    : [{ src: "/hall-" + table.id + ".jpg", label: table.id + " · 桌位示意" }];
  if (offline || !photos.length)
    return (
      <div className="lost">
        <ImageOff size={17} />
        {offline
          ? "连接中断 · 画面已隐藏"
          : table.edge.phase === "verify"
            ? "等待新复拍画面"
            : "暂无有效画面"}
      </div>
    );
  const last = photos.length - 1;
  return (
    <section className="localPhoto">
      <div className="line">
        <small>{caption}</small>
        {last > 0 && (
          <button className="compare" onClick={() => open(last)}>
            查看 {photos.length} 帧
          </button>
        )}
      </div>
      <div className={"tiles " + (last ? "many" : "")}>
        {photos.map((item, index) => (
          <button
            key={item.src}
            aria-label={"放大 " + item.label}
            onClick={() => open(index)}
          >
            <Photo src={item.src} label={item.label} />
            <span>{item.stage || table.id}</span>
            {last === 0 && <Maximize2 size={16} />}
          </button>
        ))}
      </div>
      {zoom !== null && (
        <Viewer
          photos={photos}
          start={zoom}
          caption={table.id + "　" + caption}
          close={() => open(null)}
        />
      )}
    </section>
  );
}
