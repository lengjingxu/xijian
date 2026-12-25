import { hash } from "../../edge-runtime/device.mjs";
import { consult, context, protect, unpack } from "../agent.mjs";
import { stamp, visitOf } from "../station.mjs";
import { calibratedCamera } from "./live-calibration.mjs";
import { advanceEvidence, liveFacts } from "./live-evidence.mjs";
import { recognizeLive } from "./live-vision.mjs";

// One camera, three bounded inference slots. A due table keeps its place across
// business updates; repeated manual requests cannot jump the automatic queue.
export function createLiveService({
  host,
  user,
  key,
  clock = Date.now,
  visionRun = recognizeLive,
  decide = consult,
  timeoutMs = Number(process.env.SHIFT_CAMERA_TIMEOUT || 20000),
  readCamera,
}) {
  if (!host) throw Error("需要松果 CAM 地址");
  const camera = calibratedCamera({ host, user, clock, timeoutMs, readCamera });
  return {
    connect: (snapshot) =>
      liveStation({ camera, key, clock, snapshot, visionRun, decide }),
  };
}

export function liveStation({
  camera,
  key,
  clock,
  snapshot,
  visionRun,
  decide,
}) {
  const jobs = new Map(),
    flight = new Map(),
    queue = new Set(),
    watched = new Set();
  let nextCapture = 0,
    closed = false;
  function current(id, view = snapshot()) {
    const { tables, config } = view,
      row = tables.find((r) => r.id === id);
    if (!row) throw Error("无此桌位");
    const { revision } = camera.status();
    return {
      row,
      config,
      revision,
      version: JSON.stringify([id, stamp(row), config, revision]),
    };
  }
  function valid(id, job, view) {
    return !closed && job && current(id, view).version === job.version;
  }
  function inspect(id, view) {
    const job = jobs.get(id);
    if (!valid(id, job, view)) return null;
    if (
      job.status === "ready" &&
      (clock() < job.at || clock() >= job.next || clock() - job.at >= 45000)
    )
      return { id, status: "refresh", next: job.next };
    const { jpeg, streak, ...visible } = job;
    return visible;
  }
  function invalidate(id) {
    const view = snapshot();
    for (const [k, job] of jobs) {
      if ((!id || k === id) && !valid(k, job, view)) {
        jobs.delete(k);
        if (visitOf(current(k, view).row) !== job.visit) watched.delete(k);
      }
    }
  }
  function reset() {
    jobs.clear();
    queue.clear();
    watched.clear();
  }
  async function calibrate(event) {
    if (event.scope != null && event.type !== "revoke") throw Error("请核对视觉模式");
    if (closed) throw Error("服务正在停止");
    if (
      event.type === "revoke" ||
      (event.type === "baseline" && !camera.busy && event.localOnly === true)
    )
      reset();
    return camera.calibrate(event);
  }
  // Read the exact immutable publication, never "latest by table".
  function frame(id, token) {
    const visible = inspect(id);
    if (visible?.status !== "ready" || visible.token !== token) return null;
    const jpeg = jobs.get(id).jpeg;
    return hash(jpeg) === visible.digest ? jpeg : null;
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
        };
      }
    return {
      camera: "maixcam2",
      hasKey: !!key,
      calibration: camera.status(),
      tables: list,
    };
  }
  async function run(id, request) {
    const { row, version, revision, config } = request;
    const base = { id, visit: visitOf(row), version, revision };
    const previous = jobs.get(id);
    jobs.set(id, { ...base, status: "running" });
    const fresh = () => valid(id, base) && jobs.get(id)?.version === version;
    try {
      const sample = await camera.capture(id, revision);
      if (!fresh()) return { status: "stale" };
      const layout = camera.requireRegion(id, revision);
      const { jpeg, at, seq, digest, device, crop } = sample;
      const age = () => clock() - at;
      if (
        sample.id !== id ||
        sample.revision !== revision ||
        layout.device !== device ||
        JSON.stringify(layout.regions[id]) !== JSON.stringify(crop) ||
        !Number.isSafeInteger(at) ||
        !Number.isSafeInteger(seq) ||
        age() < 0 ||
        age() > 15000 ||
        (previous && (at <= previous.at || seq <= previous.seq)) ||
        hash(jpeg) !== digest
      )
        throw Error("画面过期或授权不符");
      if (
        previous?.status === "ready" &&
        previous.digest === digest &&
        previous.version === version &&
        clock() < previous.next &&
        clock() - previous.at < 45000
      ) {
        jobs.set(id, previous);
        return { status: "unchanged" };
      }
      const response = await visionRun(jpeg, key);
      if (!fresh()) return { status: "stale" };
      if (
        response.error ||
        response.sentSha !== digest ||
        hash(jpeg) !== digest ||
        !response.facts
      )
        throw Error("视觉请求失败或发送摘要不一致");
      if (age() < 0 || age() >= 45000) throw Error("画面已过期");
      const facts = liveFacts(response.facts);
      const streak = advanceEvidence(
        previous?.version === version ? previous.streak : null, sample, facts,
      );
      const input = {
        facts: { ...facts, stable: streak?.stable === true },
        ...context(row, at, config),
      };
      const answer = await decide(input, key);
      if (!fresh()) return { status: "stale" };
      if (age() < 0 || age() >= 45000) throw Error("建议已过期");
      const decision = unpack(answer.raw),
        final = protect(input, decision);
      const token = hash(
        JSON.stringify([version, device, seq, at, crop, digest]),
      );
      const job = {
        ...base,
        at,
        seq,
        digest,
        device,
        crop,
        token,
        jpeg,
        status: "ready",
        streak,
        temperature_c: sample.temperature_c,
        vision: {
          model: response.responseModel || response.model,
          ms: response.ms,
          facts: response.facts,
          sentSha: digest,
        },
        result: {
          input,
          decision,
          final,
          model: answer.model,
          ms: answer.ms,
          requestSha: answer.requestSha,
        },
        next: clock() + final.after * 1000,
      };
      jobs.set(id, job);
      return { status: "ready", token };
    } catch (error) {
      if (!camera.status().revision) reset();
      if (!fresh()) return { status: "stale" };
      const attempt = (previous?.attempt || 0) + 1;
      const message = /^(画面|建议|相机|视觉|实帧|机位|固定参照)/.test(
        error?.message,
      )
        ? error.message
        : "采集或研判失败，请检查设备与网络";
      jobs.set(id, {
        ...base,
        status: "offline",
        message,
        attempt,
        next: clock() + Math.min(300000, 5000 * 2 ** (attempt - 1)),
      });
      return { status: "offline", message };
    }
  }
  function enqueue() {
    const now = clock(),
      { regions } = camera.status();
    for (const row of snapshot().tables) {
      const { id } = row,
        job = jobs.get(id);
      if (
        !regions[id] ||
        (!row.arrived && !watched.has(id)) ||
        flight.has(id) ||
        job?.next > now
      )
        queue.delete(id);
      else queue.add(id);
    }
  }
  function available() {
    return !closed && !camera.busy && flight.size < 3 && clock() >= nextCapture;
  }
  function start(id) {
    const request = current(id);
    camera.requireRegion(id, request.revision);
    queue.delete(id);
    nextCapture = clock() + 3000;
    const promise = run(id, request).finally(() => flight.delete(id));
    flight.set(id, promise);
    return promise;
  }
  function timer() {
    if (closed || !key) return;
    if (!camera.status().revision) return reset();
    invalidate();
    enqueue();
    if (available() && queue.size) {
      const id = queue.values().next().value;
      start(id).catch(() => {
        jobs.delete(id);
        console.error(id + " 巡检失败");
      });
    }
  }
  async function refresh(id, revision) {
    if (!key) throw Error("云端未配置，未取帧");
    camera.requireRegion(id, revision);

    invalidate(id);
    const prior = jobs.get(id);
    if (prior?.status === "offline" && prior.next > clock())
      return { status: "offline", message: prior.message };
    enqueue();
    if (
      !available() ||
      flight.has(id) ||
      (queue.size && queue.values().next().value !== id)
    )
      return { status: "limited" };
    watched.add(id);
    return start(id);
  }
  async function close() {
    closed = true;
    camera.revoke();
    reset();
    await Promise.allSettled(flight.values());
  }
  return {
    inspect,
    refresh,
    calibrate,
    frame,
    state,
    timer,
    invalidate,
    close,
  };
}
