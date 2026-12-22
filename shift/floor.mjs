import { registerStation, stamp } from "./station.mjs";
import { bindReplay, pictures, picture } from "./photos.mjs";
import { randomUUID, createHash } from "node:crypto";
import { Manager } from "../edge-runtime/engine.mjs";
import { device, roi } from "../edge-runtime/device.mjs";
import { register } from "../edge-runtime/harness.mjs";
import { initial, limits, update, taskTitle } from "./core.mjs";
export function floor(path, mode, scenario, testClock, adapter = {}) {
  const fixture = mode === "replay" && Array.isArray(scenario);
  const speed = fixture ? 30 : 1;
  let anchor = Date.now(),
    origin = anchor;
  const clock = testClock || (() => origin + (Date.now() - anchor) * speed);
  const source = fixture
    ? device(mode, null, scenario)
    : {
        mode,
        async run() {
          throw Error("missing_frame");
        },
      };
  if (fixture) bindReplay(source, scenario);
  const manager = new Manager(path, source, clock);
  const { db } = manager,
    tools = {},
    skills = {};
  register(
    {
      tool: (name, fn) => (tools[name] = fn),
      skill: (name, skill) => (skills[name] = skill),
    },
    manager,
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,body TEXT);CREATE TABLE IF NOT EXISTS imports(id TEXT PRIMARY KEY,digest TEXT);CREATE TABLE IF NOT EXISTS epoch(id INTEGER PRIMARY KEY,start INTEGER)",
  );
  db.prepare("INSERT OR IGNORE INTO epoch VALUES(1,?)").run(anchor);
  origin = anchor = db
    .prepare("SELECT start FROM epoch WHERE id=1")
    .get().start;
  const save = (state) =>
    db
      .prepare("INSERT OR REPLACE INTO orders VALUES(1,?)")
      .run(JSON.stringify(state));
  if (!db.prepare("SELECT id FROM orders").get())
    save(initial(mode === "replay", clock()));
  if (mode === "live" && adapter.regions) {
    for (const [id, rect] of Object.entries(adapter.regions)) {
      const exists = db.prepare("SELECT id FROM regions WHERE id=?").get(id);
      if (!exists)
        manager.event({
          id,
          type: "calibrate",
          eventId: randomUUID(),
          at: clock(),
          rect,
        });
    }
  }
  const load = () =>
    JSON.parse(db.prepare("SELECT body FROM orders").get().body);
  function project(state) {
    const snap = tools["store.inspect"]();
    for (const table of state.tables) {
      const runtime = snap.tables.find((item) => item.id === table.id);
      const edge = runtime.edge;
      table.dirty = null;
      table.rect =
        JSON.parse(
          db.prepare("SELECT body FROM regions WHERE id=?").get(table.id)
            ?.body || "null",
        ) || roi;
      if (table.streak && snap.now - table.streak.at > 45000) table.away = null;
      if (!edge || edge.cycle === table.archived) continue;
      table.edge = edge;
      table.left = null;
      if (edge.phase !== "cancelled") {
        table.left = edge.left;
        table.dirty = runtime.dirty ?? null;
        if (["closed", "clear"].includes(edge.phase))
          table.cleaned = edge.updated;
      }
      const feed = db
        .prepare(
          "SELECT body FROM feed WHERE json_extract(body,'$.cycle')=? ORDER BY seq DESC",
        )
        .all(edge.cycle);
      const events = feed.map((item) => JSON.parse(item.body));
      table.pictures = pictures(edge, events, mode);
      for (const job of events) {
        table.log.push({
          at: job.updated,
          text: job.reason === "clean" ? "员工确认 · 发起复拍" : taskTitle(job),
          by: job.reason === "clean" ? "前厅" : "Harness",
        });
      }
      table.log.sort((a, b) => b.at - a.at);
    }
    return {
      ...state,
      mode,
      speed,
      fixture,
      now: snap.now,
      tasks: snap.tasks,
      dispatch: false,
    };
  }
  const view = () => project(load());
  function act(input, external = false) {
    const { id, type } = input,
      base = load(),
      state = project(structuredClone(base)),
      now = clock();
    const table = state.tables.find((row) => row.id === id),
      job = table?.edge;
    if (type === "config" && !external) {
      for (const name in limits) {
        const value = input.config[name];
        if (!Number.isInteger(value) || value < 1 || value > 120)
          throw Error("时限应为 1–120 分钟");
        base.config[name] = value;
      }
      save(base);
      return view();
    }
    if (!table) throw Error("未知桌号");
    const digest = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex");
    if (external) {
      if (
        (type !== "observe" &&
          (!["order", "serve", "pay"].includes(type) ||
            !input.bill ||
            typeof input.bill !== "string")) ||
        !/^[a-zA-Z0-9_-]{1,80}$/.test(input.eventId || "")
      )
        throw Error("订单事件无效");
      const prior = db
        .prepare("SELECT digest FROM imports WHERE id=?")
        .get(input.eventId);
      if (prior) {
        if (prior.digest !== digest) throw Error("事件号冲突");
        return { duplicate: true };
      }
    } else if (
      input.revision !== table.revision ||
      input.cycle !== job?.cycle ||
      input.rev !== job?.rev
    )
      throw Error("桌况已更新，请重新核对");
    if (type === "observe") {
      if (
        !external ||
        !Number.isSafeInteger(input.at) ||
        input.at > now ||
        input.at < now - 15000 ||
        table.cleaned
      )
        throw Error("画面过期或未经授权");
      const row = base.tables.find((item) => item.id === id);
      if (job && input.at <= job.updated) throw Error("过期桌次");
      if (job && row.streak?.at <= job.updated) {
        row.streak = null;
        row.away = null;
      }
      update(
        base,
        { type, id, occupied: input.occupied, dirty: input.dirty },
        input.at,
      );
      if (!table.left && row.away && input.at - row.away >= 120000)
        tools["store.leave"]({ id, eventId: randomUUID(), at: now });
      if (
        table.left &&
        input.occupied &&
        row.streak.count >= 3 &&
        input.at - row.streak.start >= 8000 &&
        now - table.left < 60000
      )
        tools["store.return"]({
          id,
          eventId: randomUUID(),
          at: now,
          cycle: job.cycle,
        });
      manager.tx(() => {
        save(base);
        db.prepare("INSERT INTO imports VALUES(?,?)").run(
          input.eventId,
          digest,
        );
      });
    } else if (
      ["leave", "return", "resume", "clean", "calibrate"].includes(type)
    ) {
      if (type === "leave" && (!table.arrived || table.left))
        throw Error("当前无法登记离席");
      if (type === "clean" && (!job?.taskId || input.taskId !== job.taskId))
        throw Error("任务已变化");
      const tool = type === "clean" ? "confirm" : type;
      tools["store." + tool]({
        id,
        at: now,
        eventId: randomUUID(),
        rect: input.rect,
        cycle: job?.cycle,
        taskId: job?.taskId,
      });
    } else {
      const row = base.tables.find((item) => item.id === id);
      if (table.left && !["pay", "reset"].includes(type))
        throw Error("请先完成上一桌");
      const event = {
        id,
        type,
        items: input.items,
        index: input.index,
        bill: input.bill,
        by: external ? "订单接口" : "值班经理",
      };
      if (type === "reset") {
        update(state, event, now);
        base.history = state.history;
        base.tables[base.tables.indexOf(row)] = {
          ...state.tables.find((item) => item.id === id),
          archived: job.cycle,
        };
      } else {
        if (external && type === "order" && !row.arrived)
          update(base, { type: "arrive", id, by: "订单接口" }, now);
        const archived =
          type === "cancel" ? job?.cycle || row.archived : row.archived;
        update(base, event, now);
        if (archived) row.archived = archived;
      }
      manager.tx(() => {
        save(base);
        if (external)
          db.prepare("INSERT INTO imports VALUES(?,?)").run(
            input.eventId,
            digest,
          );
      });
    }
    return external ? { ok: true } : view();
  }
  const station = registerStation({
    db,
    clock,
    snapshot: view,
    apply: execute,
    decide: adapter.decide,
    key: adapter.key,
    authorize: adapter.authorize,
    semanticDedup: adapter.semanticDedup,
    semanticThreshold: adapter.semanticThreshold,
    semanticTtlMs: adapter.semanticTtlMs,
    breaker: adapter.breaker,
    visionBreaker: adapter.visionBreaker,
    breakerOptions: adapter.breakerOptions,
    cameraIntervalMs: adapter.cameraIntervalMs,
    cameraTableIntervalMs: adapter.cameraTableIntervalMs,
    cloudIntervalMs: adapter.cloudIntervalMs,
    host: {
      tool: (name, fn) => (tools[name] = fn),
      skill: (name, skill) => (skills[name] = skill),
      capture: adapter.capture,
      screen: adapter.screen,
      vision: adapter.vision,
    },
  });
  function execute(input, external = false) {
    const res = act(input, external);
    station.invalidate(input.type === "config" ? null : input.id);
    return external ? res : dashboard();
  }
  function dashboard() {
    const state = view();
    for (const row of state.tables) {
      row.version = stamp(row);
      row.station = station.inspect(row.id);
    }
    return state;
  }
  adapter.host?.tool?.("camera.fresh", station.camera);
  adapter.host?.tool?.("screen.confirm", station.confirm);
  adapter.host?.tool?.("screen.inspect", station.inspect);
  adapter.host?.skill?.("store.context", skills["store.context"]);
  let pending,
    closing = false;
  return {
    view: dashboard,
    station,
    live: adapter.live || null,
    refresh: (id) => station.refresh(id),
    image: (request) => {
      const id = request.split("/")[2];
      if (
        !view()
          .tables.find((row) => row.id === id)
          ?.pictures?.some((item) => item.src === request)
      )
        return;
      return picture(manager, request);
    },
    act: execute,
    tick() {
      if (closing) throw Error("服务正在停止");
      pending ??= Promise.all([
        skills["store.turnover"].onTimer(),
        skills["store.context"].onTimer(),
      ]).finally(() => {
        pending = null;
      });
      return pending;
    },
    async close() {
      closing = true;
      try {
        await pending;
      } finally {
        db.close();
      }
    },
    changes: tools["store.changes"],
  };
}
