import { tableChange, rules } from "./table-change.mjs";
import { panoramaCamera } from "./live-panorama.mjs";
import { randomUUID } from "node:crypto";
import { hash } from "../../edge-runtime/device.mjs";
import {
  consult,
  context,
  decisionModel,
  fingerprint,
  labels,
  protect,
  unpack,
} from "../agent.mjs";
import { stamp, visitOf } from "../station.mjs";
import { calibratedCamera, controlledSource } from "./live-calibration.mjs";
import { advanceEvidence, liveFacts } from "./live-evidence.mjs";
import { recognizeLive, visionModel } from "./live-vision.mjs";
import { seatReview } from "./live-review.mjs";

const budget = 24;
export function createLiveService({
  host,
  user,
  key,
  clock = Date.now,
  readCamera,
  screenProfile,
  tableScene,
  panorama,
}) {
  if (!host) throw Error("需要松果 CAM 地址");
  if (
    panorama !== undefined &&
    (!panorama ||
      !panorama.device?.startsWith("maixcam2@" + host + "#") ||
      readCamera ||
      screenProfile ||
      tableScene ||
      !key)
  )
    throw Error("餐厅全景需独立授权和云端配置");
  const camera =
    panorama !== undefined
      ? panoramaCamera(panorama)
      : calibratedCamera({
          host,
          user,
          clock,
          readCamera,
          timeoutMs: 12000,
          screenProfile,
          tableScene,
        });
  return {
    connect: (snapshot) => liveStation({ camera, key, clock, snapshot }),
  };
}

// A run has one owner and no independent background capture. A foreground
// request must consume each observation, even for continuous observation.
export function liveStation({ camera, key, clock, snapshot }) {
  // Pixel baselines belong to the camera grant, not to POS versions.
  // Discard in-flight images and all business facts on an order update.
  const gates = new Map(),
    sessions = new Map(),
    trace = [];
  let next = 0,
    closed = false,
    flight = null,
    watch = null,
    remaining = 0;
  function current(id, view = snapshot()) {
    const row = view.tables.find((t) => t.id === id);
    if (!row) throw Error("无此桌位");
    const { revision } = camera.status();
    return {
      id,
      row,
      config: view.config,
      visit: visitOf(row),
      revision,
      version: JSON.stringify([id, stamp(row), view.config, revision]),
    };
  }
  function valid(s, view) {
    return (
      !closed &&
      sessions.get(s.id) === s &&
      current(s.id, view).version === s.version
    );
  }
  function discard(s) {
    s.gate?.clear();
    s.controller?.abort();
    if (flight?.s === s) flight.controller.abort();
    if (watch?.s === s) watch = null;
    sessions.delete(s.id);
  }
  function invalidate(id) {
    for (const s of sessions.values())
      if ((!id || id === s.id) && !valid(s)) discard(s);
  }
  function reset() {
    for (const s of sessions.values()) discard(s);
    gates.clear();
    watch = null;
    remaining = 0;
  }
  async function calibrate(event) {
    if (closed) throw Error("服务正在停止");
    if (
      event.type === "revoke" ||
      (event.type === "baseline" && event.localOnly === true)
    )
      reset();
    const result = await camera.calibrate(event);
    if (event.type === "approve") remaining = budget;
    return result;
  }
  function inspect(id, view) {
    const s = sessions.get(id);
    if (!s || !valid(s, view)) return null;
    const now = clock();
    const events = s.book.view(now);
    const job = s.job;
    if (!job) return null;
    if (job.status === "ready" && (now < job.at || now >= job.at + 45000))
      return { id, status: "refresh", ...events };
    const { jpeg, ...publicJob } = job;
    return { ...publicJob, ...events };
  }
  function frame(id, token) {
    const job = inspect(id);
    if (job?.status !== "ready" || job.token !== token) return null;
    const jpeg = sessions.get(id).job.jpeg;
    return hash(jpeg) === job.digest ? jpeg : null;
  }
  function state(tables) {
    const list = {};
    for (const { id, station } of tables)
      if (station?.status === "ready") {
        const {
          at,
          seq,
          digest,
          crop,
          token,
          revision,
          device,
          visit,
          vision,
          temperature_c,
          purpose,
        } = station;
        list[id] = {
          at,
          seq,
          digest,
          crop,
          token,
          revision,
          device,
          visit,
          vision,
          temperature_c,
          purpose,
        };
      }
    return {
      source: "modelbest",
      camera: "maixcam2",
      hasKey: !!key,
      models: [visionModel, decisionModel],
      next,
      tableNext: Object.fromEntries(
        [...sessions].map(([id, s]) => [id, s.next]),
      ),
      remaining,
      limit: budget,
      watching: watch?.s.id,
      recent: structuredClone(trace),
      calibration: camera.status(),
      ...(camera.status().zones
        ? {
            local: {
              rules,
              rows: Object.fromEntries(
                [...sessions]
                  .filter(([, s]) => s.local)
                  .map(([id, s]) => [
                    id,
                    {
                      ...structuredClone(s.local),
                      review: s.book.view(clock()).review,
                    },
                  ]),
              ),
            },
          }
        : {}),
      tables: list,
    };
  }
  function timer() {
    if (closed) return;
    if (!camera.status().revision) return reset();
    invalidate();
    const now = clock();
    if (watch && (now >= watch.until || now < watch.start)) stop();
    for (const s of sessions.values()) {
      s.book.expire(now);
      if (
        s.job?.status === "ready" &&
        (now < s.job.at || now >= s.job.at + 45000)
      )
        s.job = { id: s.id, status: "refresh" };
    }
  }
  function stop() {
    if (watch && flight?.s === watch.s) flight.controller.abort();
    watch = null;
  }
  async function run(s, info, signal, group) {
    const { id, visit, version, revision, row, config } = info;
    const before = s.job;
    const base = {
      id,
      visit,
      revision,
      source: "maixcam2",
      startedAt: clock(),
    };
    s.job = { ...base, status: "running" };
    const fresh = () => {
      if (watch && (clock() < watch.start || clock() >= watch.until)) stop();
      return !signal.aborted && valid(s) && (!group || clock() < s.scanUntil);
    };
    let stage = "采集",
      details = {},
      failure = "失败";
    const attempt = { id, revision, at: base.startedAt };
    trace.push(attempt);
    if (trace.length > budget) trace.shift();
    try {
      const sample = group ? group.at(-1) : await camera.capture(id, revision);
      if (!fresh()) return { status: "stale" };
      const layout = camera.requireRegion(id, revision);
      const { at, seq, digest, device, crop, jpeg, purpose } = sample;
      const age = () => clock() - at;
      if (
        group &&
        (!layout.zones ||
          group.length !== 3 ||
          at - group[0].at < rules.span ||
          clock() - group[0].at > 15000 ||
          new Set(group.map((x) => x.digest)).size !== 3 ||
          group.some(
            (x, i) =>
              x.id !== id ||
              x.device !== device ||
              x.revision !== revision ||
              x.source !== controlledSource ||
              x.purpose !== "both" ||
              JSON.stringify(x.crop) !== JSON.stringify(layout.regions[id]) ||
              hash(x.jpeg) !== x.digest ||
              s.seen.has(x.digest) ||
              x.at < layout.approvedAt ||
              x.at <= (i ? group[i - 1].at : s.at) ||
              x.seq <= (i ? group[i - 1].seq : s.seq),
          ))
      )
        throw Error("分桌采样无效");
      if (
        sample.source !== controlledSource ||
        layout.source !== controlledSource ||
        sample.id !== id ||
        sample.revision !== revision ||
        layout.device !== device ||
        !["table", "seat", "both"].includes(purpose) ||
        purpose !== layout.purposes[id] ||
        JSON.stringify(layout.regions[id]) !== JSON.stringify(crop) ||
        !Number.isSafeInteger(at) ||
        !Number.isSafeInteger(seq) ||
        (!group && at < base.startedAt) ||
        age() < 0 ||
        age() > 15000 ||
        at <= s.at ||
        seq <= s.seq ||
        hash(jpeg) !== digest
      )
        throw Error("画面过期或授权不符");
      s.at = at;
      s.seq = seq;
      if (s.seen.has(digest)) {
        attempt.status = "duplicate";
        s.job = before?.digest === digest ? before : { id, status: "refresh" };
        if (before?.digest !== digest) {
          s.streak = null;
          s.book.interrupt();
        }
        return { status: "unchanged" };
      }
      s.seen.add(digest);
      if (group) for (const x of group) s.seen.add(x.digest);
      const token = hash(
        JSON.stringify([
          version,
          device,
          purpose,
          crop,
          seq,
          at,
          group ? group.map((x) => x.digest) : digest,
        ]),
      );
      details = { at, seq, token, digest, device, crop, purpose };
      const business = context(row, at, config);
      stage = "视觉";
      Object.assign(attempt, {
        token,
        seq,
        purpose,
        vision: visionModel,
        visionAt: clock(),
      });
      const focus = layout.panorama ? layout.targets[id] : undefined;
      const response = await recognizeLive(jpeg, key, {
        purpose,
        signal,
        ...(group ? { series: group.map((x) => x.jpeg) } : { focus }),
        detail: layout.details?.[id],
        ...(focus ? { current: fresh } : {}),
      });
      if (!fresh()) return { status: "stale" };
      if (
        response.error ||
        response.sentSha !== digest ||
        hash(jpeg) !== digest ||
        !response.facts
      ) {
        failure = response.error || "摘要不符";
        throw Error();
      }
      if (age() < 0 || age() >= 45000) {
        failure = "已过期";
        throw Error();
      }
      const facts = liveFacts(response.facts, purpose);
      const votes = group?.map((x, i) => ({
        at: x.at,
        seq: x.seq,
        digest: x.digest,
        facts: liveFacts(response.series[i], purpose),
      }));
      const streak = votes
        ? votes.reduce(
            (previous, v) => advanceEvidence(previous, v, v.facts),
            null,
          )
        : advanceEvidence(s.streak, sample, facts);
      const event = s.book.prepare(sample, facts, clock(), votes);
      const input = {
        facts: {
          ...facts,
          ...(focus ? { panorama: true, plated: response.facts.plated } : {}),
          stable: streak?.stable === true,
        },
        ...business,
        history: event.history,
        review: event.review,
      };
      stage = "决策";
      Object.assign(attempt, { decision: decisionModel, decisionAt: clock() });
      const answer = await consult(input, key, { signal });
      if (!fresh()) return { status: "stale" };
      const now = clock();
      if (now < at || now - at >= 45000 || !event.valid(now)) {
        failure = "已过期";
        throw Error();
      }
      const decision = unpack(answer.raw);
      if (
        answer.model !== decisionModel ||
        answer.binding !== fingerprint(input) ||
        !decision ||
        typeof decision.action !== "string" ||
        !Object.hasOwn(labels, decision.action) ||
        typeof decision.reason !== "string" ||
        !decision.reason.trim() ||
        decision.reason.length > 100 ||
        !Number.isInteger(decision.after) ||
        decision.after < 5 ||
        decision.after > 300 ||
        Object.keys(decision).some(
          (k) => !["reason", "action", "after"].includes(k),
        )
      ) {
        failure = "响应无效";
        throw Error();
      }
      const final = protect(input, decision);
      s.streak = streak;
      event.commit(final, now, token);
      Object.assign(attempt, {
        status: "ready",
        action: decision.action,
        accepted: final.action,
      });
      s.job = {
        ...base,
        ...details,
        status: "ready",
        completedAt: now,
        jpeg,
        temperature_c: sample.temperature_c,
        ...(focus ? { panorama: layout.panorama, focus } : {}),
        vision: {
          ...(group
            ? {
                series: group.map((x, i) => ({
                  streamFrame: x.streamFrame,
                  frameDigest: x.frameDigest,
                  at: x.at,
                  digest: x.digest,
                  facts: response.series[i],
                })),
              }
            : {}),
          model: response.responseModel,
          ms: response.ms,
          requested: response.requested,
          facts: response.facts,
          sentSha: digest,
          ...(focus
            ? { detail: response.detail, detailSha: response.detailSha }
            : {}),
          requestSha: response.bodySha,
        },
        result: {
          input,
          decision,
          final,
          model: answer.model,
          requested: answer.requested,
          ms: answer.ms,
          requestSha: answer.requestSha,
        },
        next: now + final.after * 1000,
      };
      return { status: "ready", token };
    } catch (error) {
      if (!camera.status().revision) reset();
      if (!fresh()) {
        if (!camera.status().revision) attempt.failure = "授权失效";
        return { status: "stale" };
      }
      s.streak = null;
      s.book.interrupt();
      if (error?.name === "TimeoutError" || error?.message === "板端采集超时")
        failure = "超时";
      else if (stage === "采集" && error?.message === "设备忙，未采集")
        failure = "设备忙";
      else if (
        stage === "决策" &&
        /^HTTP [0-9]{3}$|^决策模型不匹配$/.test(error?.message)
      )
        failure = error.message;
      Object.assign(attempt, { status: "offline", failure });
      const message = stage + " · " + failure + "，未采用新建议";
      const failures = (before?.attempt || 0) + 1;
      const until = clock() + Math.min(300000, 5000 * 2 ** (failures - 1));
      s.job = {
        ...base,
        ...details,
        status: "offline",
        stage,
        message,
        completedAt: clock(),
        attempt: failures,
        next: until,
      };
      return { status: "offline", message };
    } finally {
      attempt.completedAt = clock();
      attempt.stage = stage;
      attempt.status ??= "stale";
      if (
        (signal.aborted || (group && clock() >= s.scanUntil)) &&
        valid(s) &&
        s.job?.status === "running"
      ) {
        s.job = { id, status: "offline", message: "已停止观察" };
        s.streak = null;
        s.book.interrupt();
      }
    }
  }
  function session(info, grant) {
    let s = sessions.get(info.id);
    if (!s) {
      if (grant.zones && gates.get(info.id)?.revision !== grant.revision)
        gates.set(info.id, { revision: grant.revision, gate: tableChange() });
      s = {
        id: info.id,
        version: info.version,
        seen: new Set(),
        at: 0,
        seq: 0,
        book: seatReview({ ...info, until: grant.until }),
        ...(grant.zones
          ? {
              gate: gates.get(info.id).gate,
              scanUntil: grant.approvedAt + 300000,
            }
          : {}),
      };
      sessions.set(info.id, s);
    }
    return s;
  }
  // The guarded host can request a new local sample, never select a
  // target table, supply a crop or force a submission. At most one batch.
  async function scan(revision) {
    if (closed || !key) throw Error("分桌观察不可用");
    timer();
    const grant = camera.status();
    if (!grant.zones || !revision || revision !== grant.revision)
      throw Error("需授权四桌分区");
    if (flight || camera.busy || clock() < next) return { status: "limited" };
    if (!remaining || clock() - grant.approvedAt >= 300000)
      throw Error("本次分桌观察已结束");
    next = clock() + 3000;
    const entries = Object.keys(grant.zones).map((id) => {
      const info = current(id);
      return { info, s: session(info, grant) };
    });
    const task = (flight = {});
    task.promise = (async () => {
      const samples = await camera.scan(revision);
      const rows = await Promise.all(
        entries.map(async ({ info, s }, i) => {
          const { id } = info,
            x = samples[i];
          if (
            !valid(s) ||
            id !== x.id ||
            clock() - grant.approvedAt >= 300000
          ) {
            x.jpeg.fill(0);
            return { id, status: "stale" };
          }
          const { group, ...gate } = s.gate.accept(x);
          const local = (s.local = {
            ...gate,
            at: x.at,
            last: s.local?.last,
            status: "local",
            frame: x.streamFrame,
          });
          if (!group) return { id, ...local };
          const previous = s.job;
          s.controller = new AbortController();
          const series = group.map(({ at, seq, digest, streamFrame }) => ({
            at,
            seq,
            digest,
            streamFrame,
          }));
          try {
            if (
              !remaining ||
              (previous?.status === "offline" && clock() < previous.next)
            ) {
              local.status = "limited";
              return { id, ...local };
            }
            remaining--;
            local.status = "running";
            const result = await run(s, info, s.controller.signal, group);
            local.status = result.status;
            const job = s.job;
            if (result.status === "ready") {
              local.last = {
                at: x.at,
                seat: job.vision.facts.posture,
                surface: job.vision.facts.surface,
                action: job.result.decision.action,
                accepted: job.result.final.title,
              };
            } else local.last = null;
            return { id, ...local, series };
          } finally {
            for (const entry of group)
              if (s.job?.jpeg !== entry.jpeg) entry.jpeg.fill(0);
            s.controller = null;
          }
        }),
      );
      return {
        status: "scanned",
        at: samples[0].at,
        frame: samples[0].streamFrame,
        rows,
        remaining,
      };
    })();
    try {
      return await task.promise;
    } finally {
      flight = null;
      if (!camera.status().revision) reset();
    }
  }
  async function refresh(id, revision, { action = "once", ticket } = {}) {
    if (!key) throw Error("云端未配置，未取帧");
    if (closed) throw Error("服务正在停止");
    const grant = camera.requireRegion(id, revision);
    if (grant.zones) throw Error("分桌模式只能由本地变化触发");
    timer();
    const info = current(id);
    let s = sessions.get(id);
    if (action === "stop" || action === "next") {
      if (!watch || watch.s !== s || ticket !== watch.ticket)
        throw Error("连续观察已结束");
      if (action === "stop") {
        stop();
        return { status: "stopped" };
      }
    } else if (!["once", "start"].includes(action) || watch)
      throw Error("请先停止连续观察");
    if (!remaining) throw Error("本次授权次数已用完，请重新标定");
    const now = clock();
    if (flight || camera.busy || now < next || now < (s?.next ?? 0))
      return { status: "limited" };
    if (s?.job?.status === "offline" && s.job.next > now)
      return { status: "offline", message: s.job.message };
    s = session(info, grant);
    if (action === "start") {
      watch = {
        s,
        start: now,
        until: Math.min(now + 300000, grant.until),
        ticket: randomUUID(),
      };
      return { status: "started", ticket: watch.ticket };
    }
    next = now + 3000;
    s.next = now + (watch ? 10000 : 5000);
    remaining--;
    const controller = new AbortController();
    const task = (flight = { s, controller });
    task.promise = run(s, info, controller.signal);
    try {
      const result = await task.promise;
      if (!remaining || !["unchanged", "ready"].includes(result.status))
        watch = null;
      return { ...result, remaining, continuing: !!watch };
    } finally {
      flight = null;
    }
  }
  async function close() {
    closed = true;
    reset();
    camera.revoke();
    if (flight) await Promise.allSettled([flight.promise]);
  }
  return {
    inspect,
    state,
    frame,
    calibrate,
    refresh,
    scan,
    timer,
    invalidate,
    close,
  };
}
