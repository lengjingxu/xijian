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
  const sessions = new Map(),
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
  async function run(s, info, signal) {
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
      return !signal.aborted && valid(s);
    };
    let stage = "采集",
      details = {},
      failure = "失败";
    const attempt = { id, revision, at: base.startedAt };
    trace.push(attempt);
    if (trace.length > budget) trace.shift();
    try {
      const sample = await camera.capture(id, revision);
      if (!fresh()) return { status: "stale" };
      const layout = camera.requireRegion(id, revision);
      const { at, seq, digest, device, crop, jpeg, purpose } = sample;
      const age = () => clock() - at;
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
        at < base.startedAt ||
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
      const token = hash(
        JSON.stringify([version, device, purpose, crop, seq, at, digest]),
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
        focus,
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
      const streak = advanceEvidence(s.streak, sample, facts);
      const event = s.book.prepare(sample, facts, clock());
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
      if (signal.aborted && valid(s) && s.job?.status === "running") {
        s.job = { id, status: "offline", message: "已停止观察" };
        s.streak = null;
        s.book.interrupt();
      }
    }
  }
  async function refresh(id, revision, { action = "once", ticket } = {}) {
    if (!key) throw Error("云端未配置，未取帧");
    if (closed) throw Error("服务正在停止");
    const grant = camera.requireRegion(id, revision);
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
    if (!s) {
      s = {
        id,
        version: info.version,
        seen: new Set(),
        at: 0,
        seq: 0,
        book: seatReview({ ...info, until: grant.until }),
      };
      sessions.set(id, s);
    }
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
    timer,
    invalidate,
    close,
  };
}
