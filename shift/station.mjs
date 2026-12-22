import { consult, context, protect, unpack, observation } from "./agent.mjs";
import { samples, readRecord, recognize, parse } from "./review.mjs";
import { hash } from "../edge-runtime/device.mjs";
export const visitOf = (table) =>
  String(table.arrived ?? "empty") + ":" + (table.archived || "");
export const stamp = (table) =>
  [
    visitOf(table),
    table.revision,
    table.edge?.cycle,
    table.edge?.rev,
    table.rect.join(","),
  ].join("/");
export function registerStation({
  db,
  clock,
  host,
  snapshot,
  apply,
  decide = consult,
  key = process.env.MODELBEST_API_KEY,
  authorize,
  ingest,
}) {
  db.exec("CREATE TABLE IF NOT EXISTS station(id TEXT PRIMARY KEY,body TEXT)");
  const read = (id) =>
    JSON.parse(
      db.prepare("SELECT body FROM station WHERE id=?").get(id)?.body || "null",
    );
  function save(job) {
    db.prepare("INSERT OR REPLACE INTO station VALUES(?,?)").run(
      job.id,
      JSON.stringify(job),
    );
    return job;
  }
  const table = (id) => {
    const view = snapshot(),
      row = view.tables.find((item) => item.id === id);
    if (!row) throw Error("无此桌位");
    return {
      row,
      config: view.config,
      version: stamp(row) + JSON.stringify(view.config),
    };
  };
  let pending = false,
    lastCall = -Infinity,
    reading = false;
  const nextCamera = new Map();
  const due = () =>
    db
      .prepare("SELECT id FROM station")
      .all()
      .map(({ id }) => read(id));
  for (const job of due())
    save({
      ...job,
      static: false,
      result: null,
      status: "refresh",
      next: clock(),
    });
  function inspect(id) {
    const job = read(id);
    if (!job) return null;
    const { row, version } = table(id);
    if (visitOf(row) !== job.visit) return null;
    if (job.status === "offline")
      return { id, status: "offline", next: job.next };
    if (
      version !== job.version ||
      clock() - job.at > 45000 ||
      (job.status === "ready" && clock() >= job.next)
    )
      return { id, status: "refresh" };
    return job;
  }
  function invalidate(id) {
    const ids = id ? [id] : due().map((job) => job.id);
    for (const key of ids) {
      const job = read(key);
      if (!job) continue;
      const { row, version } = table(key);
      if (job.visit !== visitOf(row)) {
        db.prepare("DELETE FROM station WHERE id=?").run(key);
        continue;
      }
      if (version !== job.version)
        save({ ...job, status: "refresh", result: null, next: clock() });
    }
  }
  async function capture(frame, observe, { force = false } = {}) {
    const { id, visit, at, seq, digest } = frame,
      now = clock(),
      { row, version, config } = table(id),
      prev = read(id);
    if (
      visit !== visitOf(row) ||
      !Number.isSafeInteger(at) ||
      !Number.isSafeInteger(seq) ||
      at > now ||
      now - at > 15000 ||
      at < (row.log[0]?.at || 0) ||
      !digest ||
      (prev && (seq <= prev.seq || at <= prev.at))
    )
      throw Error("旧桌次、旧画面或乱序");
    if (pending || (!force && now - lastCall < 3000)) return { status: "limited" };
    if (!force && prev?.status === "offline" && now < prev.next)
      return { status: "limited" };
    const job = {
      id,
      visit,
      seq,
      at,
      digest,
      version,
      source: frame.source,
      static: !!frame.static,
      status: "running",
      next: now + 30000,
    };
    if (prev?.digest === digest && prev.version === version && now < prev.next)
      return { status: "unchanged" };
    pending = true;
    lastCall = now;
    save(job);
    function fresh() {
      return (
        read(id)?.seq === seq &&
        table(id).version === version &&
        clock() - at <= 45000
      );
    }
    try {
      const facts = await observe(frame, row.rect);
      if (!fresh()) return { status: "stale" };
      if (!facts) throw Error("无视觉结果");
      const input = { facts, ...context(row, at, config) };
      const answer = await decide(input, key);
      if (!fresh()) return { status: "stale" };
      const decision = unpack(answer.raw),
        final = protect(input, decision);
      const result = {
        input,
        decision,
        final,
        model: answer.model,
        ms: answer.ms,
        raw: answer.raw,
        requestSha: answer.requestSha,
      };
      const token = [
        id,
        visit,
        row.edge?.cycle,
        final.action,
        row.greeted,
        row.chased,
        row.paid,
        input.order?.pending,
      ].join("/");
      const saved = save({
        ...job,
        result,
        token,
        status: "ready",
        next: clock() + final.after * 1000,
        attempt: 0,
      });
      if (prev?.token !== token) {
        try {
          host.screen?.({
            id,
            visit,
            version: stamp(row),
            token,
            action: final.action,
            title: final.title,
            next: saved.next,
          });
        } catch {}
      }
      return saved;
    } catch {
      if (!fresh()) return { status: "stale" };
      const attempt = (prev?.attempt || 0) + 1;
      return save({
        ...job,
        status: "offline",
        attempt,
        next: clock() + Math.min(300000, 5000 * 2 ** (attempt - 1)),
      });
    } finally {
      pending = false;
    }
  }
  const camera = async (id, options = {}) => {
    const force = !!options.force;
    if (
      !host.capture ||
      pending ||
      reading ||
      (!force &&
        (clock() - lastCall < 3000 || clock() < (nextCamera.get(id) || 0)))
    )
      return;
    reading = true;
    nextCamera.set(id, clock() + 5000);
    try {
      const { row, version } = table(id),
        visit = visitOf(row);
      const prior = read(id);
      if (!force && prior?.status === "offline" && clock() < prior.next) return;
      const frame = await host.capture({
        id,
        visit,
        rect: row.rect,
        allowedCrop: authorize
          ? null
          : samples.find((item) => item.id === "hall-" + id)?.rect,
        regionVersion: stamp(row),
        after: prior?.at || 0,
      });
      if (
        !frame ||
        table(id).version !== version ||
        frame.id !== id ||
        frame.visit !== visit
      )
        return;
      if (frame.seq <= prior?.seq || frame.at <= prior?.at) throw Error("旧帧");
      if (frame.regionVersion !== stamp(row)) throw Error("标定已更新");
      if (authorize) {
        // 实机帧没有历史生成样本的哈希；由调用方按绑定设备/区域/白名单逐帧授权。
        const check = await authorize({
          ...frame,
          id,
          visit,
          regionVersion: frame.regionVersion,
        });
        if (!check || check.allowed !== true)
          throw Error(check?.reason || "只允许已授权生成选区");
        const sample = {
          id: check.sample?.id || "maixcam2-" + id,
          sha: frame.digest,
          rect: frame.rect,
          jpeg: frame.jpeg,
          ...(check.sample || {}),
        };
        const reply = await (host.vision || recognize)(sample, key);
        return await capture(
          { ...frame, source: check.source || "maixcam2" },
          async () => observation({ ...reply, facts: parse(reply.raw) }),
          { force },
        );
      }
      const sample = samples.find(
        (item) => item.id === "hall-" + id && item.sha === frame.digest,
      );
      if (
        !sample ||
        !frame.jpeg ||
        hash(frame.jpeg) !== sample.sha ||
        JSON.stringify(frame.rect) !== JSON.stringify(sample.rect)
      )
        throw Error("只允许已授权生成选区");
      return await capture({ ...frame, source: sample.id }, async () => {
        const reply = await (host.vision || recognize)(sample, key);
        return observation({ ...reply, facts: parse(reply.raw) });
      }, { force });
    } catch (error) {
      if (
        [
          "旧帧",
          "只允许已授权生成选区",
          "标定已更新",
          "旧桌次、旧画面或乱序",
        ].includes(error.message)
      )
        throw error;
      const { row, version } = table(id),
        prev = read(id),
        attempt = (prev?.attempt || 0) + 1;
      return save({
        id,
        version,
        visit: visitOf(row),
        at: prev?.at || 0,
        seq: prev?.seq || 0,
        status: "offline",
        attempt,
        next: clock() + Math.min(300000, 5000 * 2 ** (attempt - 1)),
      });
    } finally {
      reading = false;
    }
  };
  async function refresh(id) {
    if (!host.capture) return { status: "unsupported" };
    if (pending || reading) return { status: "limited" };
    const prior = read(id);
    if (prior && clock() - (prior.at || 0) < 3000) return { status: "limited" };
    return camera(id, { force: true });
  }
  async function preview(id, expected) {
    const { row } = table(id);
    if (expected !== stamp(row)) throw Error("桌况已更新");
    const sample = samples.find((item) => item.id === "hall-" + id),
      record = readRecord(sample),
      at = clock();
    return capture(
      {
        id,
        visit: visitOf(row),
        at,
        seq: at,
        digest: sample.sha,
        source: sample.id,
        static: true,
      },
      () => observation(record),
    );
  }
  async function ingestFrame(frame) {
    if (!ingest) throw Error("未配置上传接收");
    return capture(
      { ...frame, source: "maixcam2" },
      async () => {
        return ingest(
          frame,
          async ({ jpeg }) => {
            if (!key) throw Error("MODELBEST_API_KEY 未配置");
            const reply = await (host.vision || recognize)(
              { id: "maixcam2-" + frame.id, sha: frame.digest, rect: frame.rect, jpeg },
              key,
            );
            return observation({ ...reply, facts: parse(reply.raw) });
          },
          { force: false },
        );
      },
      { force: false },
    );
  }
  function confirm(event) {
    const { row } = table(event.id);
    if (
      event.visit !== visitOf(row) ||
      event.version !== stamp(row) ||
      !["greet", "chase", "return", "clean", "resume", "review"].includes(
        event.type,
      )
    )
      throw Error("无效确认");
    if (event.type === "review") {
      const job = inspect(row.id);
      if (!job?.result || job.status !== "ready" || job.token !== event.token)
        throw Error("建议已失效");
      return save({ ...job, status: "reviewed" });
    }
    return apply({
      id: row.id,
      revision: row.revision,
      cycle: row.edge?.cycle,
      rev: row.edge?.rev,
      taskId: row.edge?.taskId,
      type: event.type,
    });
  }
  const timer = async () => {
    if (pending || reading || clock() - lastCall < 3000) return;
    const now = clock();
    for (const job of due().sort((a, b) => a.next - b.next)) {
      if (job.next > now) continue;
      if (host.capture && (nextCamera.get(job.id) || 0) <= now)
        return camera(job.id);
      if (
        job.static &&
        job.status === "refresh" &&
        job.version !== table(job.id).version &&
        now - job.at < 45000 &&
        job.visit === visitOf(table(job.id).row)
      )
        return preview(job.id, stamp(table(job.id).row));
    }
    if (host.capture) {
      const target = snapshot().tables.find(
        (row) =>
          row.arrived && !read(row.id) && now >= (nextCamera.get(row.id) || 0),
      );
      if (target) await camera(target.id);
    }
  };
  host.tool("camera.fresh", camera);
  host.tool("screen.confirm", confirm);
  host.tool("screen.inspect", inspect);
  host.skill("store.context", {
    onTimer: timer,
    tools: ["camera.fresh", "screen.confirm", "screen.inspect"],
  });
  return { preview, refresh, inspect, invalidate, capture, timer, confirm, camera, ingestFrame };
}
