import { LocalSeat, seatAlerts } from "./local-seat";
import { DeskAdvice } from "./context";
import { Review } from "./review";
import { Hall, TablePhotos } from "./photos";
import { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  BellRing,
  Clock3,
  ChevronRight,
  Check,
  Volume2,
  VolumeX,
  ScanLine,
  SlidersHorizontal,
  Armchair,
  Utensils,
  ReceiptText,
  Plus,
  Minus,
  X,
  RotateCcw,
  ChartNoAxesColumn,
  Printer,
  CircleCheck,
  AlarmClock,
  Camera,
  ArrowUpRight,
  Download,
  LayoutGrid,
  ShieldCheck,
} from "lucide-react";
import { Button } from "./button";
import {
  taskTitle,
  alerts,
  status,
  menu,
  minute,
  kitchenFollowup,
} from "../core.mjs";
import { LiveCamera } from "./live-camera";
import { CameraPanel } from "./camera";
const clock = (at) => new Date(at).toTimeString().slice(0, 5),
  money = (cents) => "¥" + Number((cents / 100).toFixed(2)),
  total = (table) => table.items.reduce((sum, item) => sum + item.cents, 0);
const navigation = [
  ["值班台", LayoutGrid],
  ["机位", ScanLine],
  ["复盘", ChartNoAxesColumn],
  ["设置", SlidersHorizontal],
  ["画面核验", ScanLine],
];
async function request(event) {
  const response = await fetch(
    "/api",
    event
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(event),
        }
      : { cache: "no-store" },
  );
  const data = await response.json();
  if (!response.ok) throw Error(data.error || "请检查服务");
  return data;
}
function speak(text) {
  if (!window.speechSynthesis) return;
  const audio = new SpeechSynthesisUtterance(text);
  audio.lang = "zh-CN";
  speechSynthesis.speak(audio);
}
function Modal({ title, close, children }) {
  const ref = useRef();
  useEffect(() => {
    ref.current.showModal();
  }, []);
  return (
    <dialog ref={ref} onCancel={close}>
      <div className="line">
        <h2>{title}</h2>
        <Button variant="ghost" size="icon" aria-label="关闭" onClick={close}>
          <X />
        </Button>
      </div>
      {children}
    </dialog>
  );
}
function Order({ send }) {
  const [cart, set] = useState([]),
    [choices, change] = useState(menu),
    [name, dish] = useState(""),
    [price, cost] = useState("");
  return (
    <>
      <section>
        {choices.map(([name, price], index) => (
          <div className="line dish" key={index}>
            <strong>{name}</strong>
            <small>¥{price}</small>
            <Button
              variant="secondary"
              size="icon-sm"
              disabled={!cart.includes(index)}
              aria-label={"减少" + name}
              onClick={() =>
                set(cart.filter((_, pos) => pos !== cart.indexOf(index)))
              }
            >
              <Minus />
            </Button>
            {cart.filter((id) => id === index).length}
            <Button
              variant="secondary"
              size="icon-sm"
              aria-label={"添加" + name}
              onClick={() => set([...cart, index])}
            >
              <Plus />
            </Button>
          </div>
        ))}
      </section>
      <details>
        <summary>自定义菜品</summary>
        <form
          className="actions"
          onSubmit={(event) => {
            event.preventDefault();
            if (!name.trim()) return;
            change([...choices, [name.trim(), Number(price)]]);
            set([...cart, choices.length]);
            dish("");
            cost("");
          }}
        >
          <input
            required
            maxLength={36}
            placeholder="菜名"
            aria-label="菜名"
            value={name}
            onChange={(event) => dish(event.target.value)}
          />
          <input
            type="number"
            required
            min="0"
            max="99999"
            step="0.01"
            placeholder="单价"
            aria-label="单价"
            value={price}
            onChange={(event) => cost(event.target.value)}
          />
          <Button variant="secondary">加入</Button>
        </form>
      </details>
      <Button
        className="w-full"
        disabled={!cart.length}
        onClick={() =>
          send("order", {
            items: cart.map((index) => ({
              name: choices[index][0],
              cents: Math.round(choices[index][1] * 100),
            })),
          })
        }
      >
        确认下单　¥
        {Number(
          cart.reduce((sum, index) => sum + choices[index][1], 0).toFixed(2),
        )}
      </Button>
    </>
  );
}
function Report({ state }) {
  const visits = [
      ...state.tables.filter((table) => table.arrived),
      ...state.history,
    ],
    average = (key, start) => {
      const rows = visits.filter((row) => row[key]);
      return rows.length
        ? (
            rows.reduce((sum, row) => sum + row[key] - row[start], 0) /
            minute /
            rows.length
          ).toFixed(1) + " 分"
        : "—";
    };
  return (
    <article className="panel">
      <div className="line">
        <h2>服务复盘 · 全部记录</h2>
        <Button variant="secondary" asChild>
          <a
            download={"shift-" + state.mode + ".json"}
            href={
              "data:application/json;charset=utf-8," +
              encodeURIComponent(JSON.stringify(visits, null, 2))
            }
          >
            <Download />
            导出
          </a>
        </Button>
      </div>
      <div className="stats">
        {[
          ["接待桌次", visits.length],
          ["平均接待", average("greeted", "arrived")],
          ["平均收台", average("cleaned", "left")],
          [
            "已核收款",
            money(
              visits
                .filter((row) => row.paid)
                .reduce((sum, row) => sum + total(row), 0),
            ),
          ],
        ].map(([name, value]) => (
          <div key={name}>
            {name}
            <b>{value}</b>
          </div>
        ))}
      </div>
      {visits.map((table) => (
        <details key={table.id + table.arrived}>
          <summary>
            {table.id}　{new Date(table.arrived).toLocaleDateString()}　
            {clock(table.arrived)}　{table.bill || "未下单"}　
            {money(total(table))} ·{" "}
            {table.paid ? "已核款" : table.items.length ? "待核款" : "—"}
          </summary>
          {table.log.map((entry, index) => (
            <p key={index}>
              {clock(entry.at)}　{entry.text} · {entry.by}
            </p>
          ))}
        </details>
      ))}
    </article>
  );
}
function Settings({ state, send }) {
  return (
    <article className="panel">
      <h2>服务时限 · 分钟</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          send("config", {
            config: Object.fromEntries(
              [...new FormData(event.target)].map(([key, value]) => [
                key,
                Number(value),
              ]),
            ),
          });
        }}
      >
        {Object.entries({
          welcome: "落座后未接待",
          first: "下单后首菜未上",
          dish: "单品未上桌",
        }).map(([key, label]) => (
          <label className="line dish" key={key}>
            {label}
            <input
              type="number"
              required
              min="1"
              max="120"
              defaultValue={state.config[key]}
              name={key}
            />
          </label>
        ))}
        <Button>保存时限</Button>
      </form>
      <div className="line">
        <h2>桌号牌</h2>
        <Button variant="secondary" onClick={() => window.print()}>
          <Printer />
          打印桌牌
        </Button>
      </div>
      <div className="codes">
        {state.tables.map((table, index) => (
          <div key={table.id}>
            <img src={window.codes[index]} />
            {table.id}
          </div>
        ))}
      </div>
      <p>收台复查间隔 180 秒 · 由端侧 Harness 管理</p>
    </article>
  );
}
function Receipt({ job, now, mode }) {
  const facts = job.evidence?.facts,
    reason =
      {
        missing_frame: "当前桌次没有关联新帧",
        uncertain: "画面不确定",
        duplicate_frame: "重复画面",
        occupied: "有人回座",
        unavailable: "服务未连接",
        contradiction: "模型判断矛盾",
        expired: "复查已过期",
        invalid_response: "响应无效",
        stale: "画面已过期",
        invalid_facts: "事实缺失",
        rework: "仍有餐具，请重新收台",
      }[job.reason] || (job.reason?.startsWith("http_") ? "云端暂不可用" : "");
  return (
    <section className="receipt" data-phase={job.phase}>
      <div className="line">
        <strong>
          {["closed", "clear", "cancelled"].includes(job.phase)
            ? taskTitle(job)
            : job.phase === "verify"
              ? "复拍进度"
              : "桌面证据"}
        </strong>
        <small>
          {job.due != null
            ? Math.max(0, Math.ceil((job.due - now) / 1000)) + " 秒"
            : "第 " + job.attempt + " 次检查"}
        </small>
      </div>
      {reason && (
        <p>
          {reason}
          {job.phase === "hold"
            ? " · 请人工核对"
            : job.due != null
              ? " · 等待重拍"
              : ""}
        </p>
      )}
      {facts && (
        <p>
          {facts.clear !== true
            ? "视野不清"
            : facts.occupied === null
              ? "占座不明"
              : facts.occupied
                ? "有人就座"
                : facts.dirty
                  ? "无人 · 待收餐具"
                  : facts.dirty === false
                    ? "无人 · 已清理"
                    : "桌况不明"}
        </p>
      )}
      <small>
        {job.evidence?.decisionSource === "safety"
          ? "端侧拦截 · 未调用决策模型"
          : mode === "cloud"
            ? job.evidence?.decisionSource === "cloud"
              ? "云端决策 · 生成样本"
              : "生成样本 · 暂无决策"
            : job.reason === "missing_frame"
              ? "未调用模型"
              : "测试夹具"}
        　
        {job.taskId
          ? "任务 " + job.taskId.slice(-8)
          : "桌次 " + job.cycle.slice(-8)}
      </small>
    </section>
  );
}
function KitchenProgress({ table, now, config, offline }) {
  const kitchen = kitchenFollowup(table, now, config);
  if (!kitchen || (!kitchen.due && !kitchen.review && !kitchen.firstResolved))
    return null;
  const { pending, first, due, since, dueAt, review, firstResolved } = kitchen;
  const phase = first ? "首菜" : "余菜";
  const facts = !offline && table.station?.result?.input?.facts;
  return (
    <section className="kitchen-progress" aria-label="出菜跟进">
      <div className="line">
        <strong>订单计时 · {clock(since)} 下单</strong>
        <span>
          已上 {table.items.length - pending.length}/{table.items.length} 道
        </span>
      </div>
      <small>
        在席记录 {Math.floor((now - table.arrived) / minute)} 分钟 · 待上{" "}
        {pending.length} 道
      </small>
      {firstResolved && <p>首菜已上，首菜提醒已解除。</p>}
      {review && (
        <p>
          {clock(table.chased)} 已记录催菜 ·{" "}
          {new Date(dueAt).toTimeString().slice(0, 8)} {phase}复查
          {due && "到时"}
        </p>
      )}
      {firstResolved && !due && <p>{clock(dueAt)} 起按余菜时限跟进。</p>}
      {due && (
        <>
          <p>
            {facts?.stable && facts.surface === "dishes"
              ? "有菜品线索，请逐项核对送达记录。"
              : facts?.stable
                ? "请先到桌边核实出菜进度。"
                : "现场证据不足，请先到桌边核实。"}
          </p>
          <small>催菜仅记入服务记录，不通知后厨。</small>
        </>
      )}
    </section>
  );
}
function App() {
  const [state, set] = useState(null),
    [id, select] = useState("T05"),
    [page, go] = useState(4),
    [sound, toggle] = useState(false),
    [modal, show] = useState(""),
    [toast, notify] = useState(""),
    [offline, disconnect] = useState(false),
    [busy, lock] = useState(false),
    [filter, focus] = useState(false);
  const [reviewId, chooseReview] = useState("table-left");
  const [cameraId, bindCamera] = useState(id);
  const sent = useRef(new Set()),
    detail = useRef(),
    latest = useRef(0);
  function sync(data) {
    if (data.now >= latest.current) {
      if (!latest.current && data.mode === "live") {
        go(0);
        if (data.camera?.source === "local-seat") select("T01");
      }
      latest.current = data.now;
      set(data);
      disconnect(false);
    }
  }
  useEffect(() => {
    const poll = () =>
      request()
        .then(sync)
        .catch(() => disconnect(true));
    poll();
    const interval = setInterval(poll, 500);
    return () => clearInterval(interval);
  }, []);
  useEffect(() => {
    if (toast) {
      const timeout = setTimeout(() => notify(""), 3200);
      return () => clearTimeout(timeout);
    }
  }, [toast]);
  const localSeat = state?.camera?.source === "local-seat";
  const rows =
    state?.tables
      .flatMap((table) =>
        [
          ...seatAlerts(table, state.now, localSeat && !offline),
          ...alerts(table, state.now, state.config),
        ].map((alert) => ({
          ...alert,
          id: table.id,
        })),
      )
      .sort((a, b) => b.urgent - a.urgent || b.age - a.age) || [];
  useEffect(() => {
    if (!sound || offline || page === 4) return;
    for (const row of rows) {
      if (
        row.voice &&
        !sent.current.has(row.key) &&
        !localStorage.getItem("said:" + state.mode + row.key)
      ) {
        sent.current.add(row.key);
        localStorage.setItem(
          "said:" + state.mode + row.key,
          String(Date.now()),
        );
        speak(Number(row.id.slice(1)) + "号桌，" + row.voice);
      }
    }
  }, [sound, state, offline, page]);
  if (!state)
    return (
      <main>{offline ? "值班服务未连接，正在重试…" : "正在同步桌况…"}</main>
    );
  const table = state.tables.find((item) => item.id === id),
    now = state.now,
    config = state.config,
    active = table.arrived && !table.left,
    current = rows.filter((row) => row.id === id),
    first = current[0],
    age = (at) => Math.floor((now - at) / minute),
    needs = rows.filter((row) => row.urgent).length;
  async function send(type, more = {}) {
    if (busy) return;
    lock(true);
    try {
      sync(
        await request({
          id,
          revision: table.revision,
          cycle: table.edge?.cycle,
          rev: table.edge?.rev,
          taskId: table.edge?.taskId,
          type,
          ...more,
        }),
      );
      show("");
      notify(
        {
          config: "时限已保存",
          reset: "本轮已归档",
          chase: "催菜已记入服务记录",
          greet: "已记录接待",
          pay: "已记录核款",
          clean: "等待复拍结果",
        }[type] || "桌况已更新",
      );
    } catch (error) {
      show("");
      notify(error.message);
    } finally {
      lock(false);
    }
  }
  function pick(key) {
    select(key);
    if (innerWidth < 900)
      requestAnimationFrame(() =>
        detail.current?.scrollIntoView({ behavior: "smooth" }),
      );
  }
  const confirms = {
    cancel: ["撤销本次落座？", "仅限无订单的误识别，撤销后恢复空桌。"],
    pay: [
      "确认已核实收款 " + money(total(table)) + "？",
      "核对收银记录后确认。此操作只登记状态。",
    ],
    leave: ["确认客人已离席？", "登记本桌离席。没有对应新帧时保留人工核对。"],
    clean: ["提交收台确认？", "复拍验收通过后才能关单。"],
    reset: ["确认翻台？", "本轮记录将归档至服务复盘。"],
  };
  return (
    <>
      <header>
        <div className="bar">
          <div className="brand">
            <i>
              <Utensils size={19} />
            </i>
            席间
          </div>
          <nav>
            {navigation
              .slice(0, state.mode === "live" ? 4 : 5)
              .map(([name, Icon], index) => (
                <button
                  key={name}
                  aria-current={page === index ? "page" : undefined}
                  onClick={() => {
                    if (index === 1) bindCamera(id);
                    go(index);
                  }}
                >
                  <Icon size={16} />
                  {name}
                </button>
              ))}
          </nav>
          <div className="tools">
            <span className="badge">
              {page === 4
                ? "核验模式"
                : state.fixture
                  ? "测试夹具"
                  : state.mode === "live"
                    ? localSeat
                      ? "本地视觉"
                      : state.agentOnline
                        ? "实机 CAM"
                        : "订单值班"
                    : "业务记录"}
            </span>{" "}
            <Button
              variant="ghost"
              size="icon"
              aria-label={sound ? "关闭播报" : "开启播报"}
              onClick={() => {
                if (sound) window.speechSynthesis?.cancel();
                else speak("值班播报已开启");
                toggle(!sound);
              }}
            >
              {sound ? <Volume2 /> : <VolumeX />}
            </Button>
            <b>{clock(now)}</b>
          </div>
        </div>
      </header>
      <main>
        {offline && <p role="alert">值班服务断开 · 正在重连</p>}
        {page === 4 ? (
          <Review initial={reviewId} onSelect={chooseReview} />
        ) : page === 0 ? (
          <>
            <div className="heading">
              <div>
                <small>
                  前厅　/　
                  {state.mode === "live"
                    ? localSeat
                      ? "松果 CAM · 本地座位观察"
                      : state.agentOnline
                        ? "实机取帧 · 松果 CAM"
                        : "订单计时 · 未取帧"
                    : state.mode === "cloud"
                      ? "业务记录 · 不推断历史画面"
                      : state.fixture
                        ? "测试夹具 · 30 倍时钟"
                        : "模拟订单 · 非识别结果"}
                </small>
                <h1>当班总览</h1>
              </div>
              <div className="metrics">
                {[
                  [
                    "在席",
                    state.tables.filter((row) => row.arrived && !row.left)
                      .length,
                  ],
                  ["空桌", state.tables.filter((row) => !row.arrived).length],
                  ["待跟进", rows.length],
                ].map(([label, value]) => (
                  <div key={label}>
                    <span>{label}</span>
                    <b>{value}</b>
                  </div>
                ))}
              </div>
            </div>
            <div
              className={state.mode === "live" ? "layout live-desk" : "layout"}
            >
              <div className="stacker">
                {state.mode !== "live" && (
                  <Hall table={table} rows={rows} pick={pick} />
                )}
                <section className="crease-ink attention">
                  <div className="line">
                    <h2>
                      <BellRing size={19} />
                      优先处理
                    </h2>
                    <small>{needs} 项到时</small>
                  </div>
                  {rows.slice(0, filter ? rows.length : 3).map((row) => (
                    <button
                      className="task"
                      key={row.key}
                      onClick={() => pick(row.id)}
                    >
                      <b>{row.id}</b>
                      <span>{row.title}</span>
                      <small>{row.detail}</small>
                      <em>{row.age} 分</em>
                      <ChevronRight size={16} />
                    </button>
                  ))}
                  {!rows.length && <p>当前没有待处理事项</p>}
                  {rows.length > 3 && (
                    <button className="expand" onClick={() => focus(!filter)}>
                      {filter ? "收起" : "查看全部 " + rows.length + " 项"}
                    </button>
                  )}
                </section>
                {localSeat && (
                  <LocalSeat
                    key={[
                      id,
                      table.version,
                      state.camera.calibration.revision,
                      offline,
                    ].join("/")}
                    table={table}
                    now={now}
                    camera={offline ? null : state.camera}
                    notify={notify}
                  />
                )}
                <article className="panel map">
                  <div className="line">
                    <h2>
                      <Armchair size={20} />
                      桌位
                    </h2>
                    <small>窗边 01 – 04　/　内厅 05 – 08</small>
                  </div>
                  <div className="tables">
                    {state.tables.map((row) => (
                      <button
                        key={row.id}
                        aria-pressed={id === row.id}
                        className={"seat " + (!row.arrived ? "empty" : "")}
                        onClick={() => pick(row.id)}
                      >
                        <div className="line">
                          <b>{row.id}</b>
                          {rows.some(
                            (item) => item.id === row.id && item.urgent,
                          ) && <i />}
                        </div>
                        <span>{status(row, now, config)}</span>
                        <small>
                          {row.arrived
                            ? (row.left ? "离席 " : "在席 ") +
                              age(row.left || row.arrived) +
                              " 分"
                            : "可入座"}
                        </small>
                      </button>
                    ))}
                  </div>
                </article>
              </div>
              <aside ref={detail} className="panel" key={id}>
                <div className="line">
                  <div className="tabletitle">
                    {id}
                    <small>{table.zone}</small>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      bindCamera(id);
                      go(1);
                    }}
                  >
                    <Camera />
                    查看机位
                  </Button>
                </div>
                {state.mode !== "live" && (
                  <TablePhotos
                    key={
                      id +
                      ":" +
                      (table.edge?.cycle || "") +
                      ":" +
                      (table.edge?.rev || 0)
                    }
                    table={table}
                    mode={state.mode}
                    offline={offline}
                  />
                )}
                {!state.fixture && state.mode !== "live" && (
                  <button
                    className="open-review"
                    onClick={() => {
                      chooseReview("hall-" + id);
                      go(4);
                      window.scrollTo(0, 0);
                    }}
                  >
                    查看 {id} 前厅样本实测 <ArrowUpRight size={14} />
                  </button>
                )}
                {!state.fixture && state.mode !== "live" && (
                  <DeskAdvice
                    table={table}
                    online={state.agentOnline}
                    notify={notify}
                  />
                )}
                {!state.fixture && state.mode === "live" && !localSeat && (
                  <DeskAdvice
                    table={table}
                    online={state.agentOnline}
                    notify={notify}
                    live
                    camera={offline ? null : state.camera}
                    sync={sync}
                  />
                )}
                <div className={"state " + (first?.urgent ? "hot" : "")}>
                  <h2>
                    {first?.urgent ? (
                      <AlarmClock size={21} />
                    ) : (
                      <Clock3 size={20} />
                    )}
                    {status(table, now, config)}
                  </h2>
                  <span>
                    {first
                      ? first.age + " 分钟"
                      : active
                        ? "已入座 " + age(table.arrived) + " 分钟"
                        : ""}
                  </span>
                </div>
                <KitchenProgress {...{ table, now, config, offline }} />
                {table.edge && (
                  <Receipt job={table.edge} now={now} mode={state.mode} />
                )}{" "}
                <div className="actions">
                  {!table.arrived ? (
                    <Button onClick={() => send("arrive")}>登记落座</Button>
                  ) : active ? (
                    <>
                      {!state.fixture &&
                        !table.items.length &&
                        !table.orderKnown && (
                          <Button
                            variant="outline"
                            onClick={() => send("noOrder")}
                          >
                            核实未点单
                          </Button>
                        )}
                      {!table.greeted && (
                        <Button onClick={() => send("greet")}>确认接待</Button>
                      )}
                      {first?.code === "kitchen" && (
                        <Button
                          disabled={busy || offline}
                          onClick={() => send("chase")}
                        >
                          记录催菜
                        </Button>
                      )}
                      {!table.paid && (
                        <Button
                          variant={table.items.length ? "secondary" : "default"}
                          onClick={() => show("order")}
                        >
                          <Plus />
                          {table.items.length ? "加菜" : "点菜"}
                        </Button>
                      )}
                      <Button variant="outline" onClick={() => show("leave")}>
                        确认离席
                      </Button>
                      {!table.items.length && (
                        <Button variant="ghost" onClick={() => show("cancel")}>
                          撤销落座
                        </Button>
                      )}
                    </>
                  ) : (
                    <>
                      {!table.cleaned && (
                        <>
                          {table.edge?.phase === "open" && (
                            <Button
                              disabled={busy}
                              onClick={() => show("clean")}
                            >
                              <Check />
                              确认已收台并复拍
                            </Button>
                          )}
                          {table.edge?.phase === "hold" && (
                            <Button onClick={() => send("resume")}>
                              人工核对后重试
                            </Button>
                          )}
                          <Button
                            variant="outline"
                            onClick={() => send("return")}
                          >
                            客人回座
                          </Button>
                        </>
                      )}
                      {table.cleaned && (!table.items.length || table.paid) && (
                        <Button onClick={() => show("reset")}>翻台</Button>
                      )}
                    </>
                  )}
                </div>
                {table.items.length > 0 && (
                  <section className="bill">
                    <div className="line">
                      <h2>
                        <ReceiptText size={18} />
                        订单
                      </h2>
                      <small>{table.bill}</small>
                    </div>
                    {table.items.map((item, index) => (
                      <div className="line food" key={index}>
                        <div>
                          <strong>{item.name}</strong>
                          <small>
                            {item.served
                              ? clock(item.served) + " 已上桌"
                              : "已等 " + age(item.at) + " 分"}
                          </small>
                        </div>
                        <span>{money(item.cents)}</span>
                        {item.served ? (
                          <CircleCheck size={17} />
                        ) : active ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => send("serve", { index })}
                          >
                            上桌
                          </Button>
                        ) : (
                          <small>未确认</small>
                        )}
                      </div>
                    ))}
                    <div className="line amount">
                      <b>{money(total(table))}</b>
                      {table.paid ? (
                        <small>已核款 · {clock(table.paid)}</small>
                      ) : (
                        <Button variant="outline" onClick={() => show("pay")}>
                          <ShieldCheck />
                          核实付款
                        </Button>
                      )}
                    </div>
                  </section>
                )}
                <section className="history">
                  <h2>服务记录</h2>
                  {!table.log.length && <small>暂无记录</small>}
                  {table.log.map((entry, index) => (
                    <div key={index}>
                      <time>{clock(entry.at)}</time>
                      <span>{entry.text}</span>
                      <small>{entry.by}</small>
                    </div>
                  ))}
                </section>
              </aside>
            </div>
          </>
        ) : page === 1 && state.mode === "live" ? (
          <LiveCamera {...{ state, request, sync, notify }} />
        ) : page === 1 ? (
          <CameraPanel
            {...{
              state,
              id: cameraId,
              select: bindCamera,
              request,
              sync,
              notify,
            }}
          />
        ) : page === 2 ? (
          <Report state={state} />
        ) : (
          <Settings {...{ state, send }} />
        )}
      </main>
      {modal && (
        <Modal
          title={id + "　" + (modal === "order" ? "点菜" : confirms[modal][0])}
          close={() => show("")}
        >
          {modal === "order" ? (
            <Order send={send} />
          ) : (
            <>
              <p>{confirms[modal][1]}</p>
              <div className="actions">
                <Button variant="secondary" onClick={() => show("")}>
                  取消
                </Button>
                <Button disabled={busy} onClick={() => send(modal)}>
                  确认
                </Button>
              </div>
            </>
          )}
        </Modal>
      )}
      {toast && <div role="status">{toast}</div>}
    </>
  );
}
createRoot(document.querySelector("#root")).render(<App />);
