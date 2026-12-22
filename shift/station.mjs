import { consult, context, protect, unpack, observation } from "./agent.mjs";
import { samples, readRecord, recognize, parse } from "./review.mjs";
import { hash } from "../edge-runtime/device.mjs";
import { createCircuitBreaker, CircuitState } from "./circuit-breaker.mjs";
import { createSemanticDeduper } from "./semantic-dedup.mjs";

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

const TERMINAL_ERRORS = ["旧帧", "只允许已授权生成选区", "标定已更新", "旧桌次、旧画面或乱序"];
const CAMERA_INTERVAL_MS = 3000; // global same-camera-IP rate limit
const CAMERA_TABLE_INTERVAL_MS = 5000; // each table samples at most once per 5s
const CLOUD_INTERVAL_MS = 3000; // per-table cloud throttle
const FRAME_MAX_AGE_MS = 15000;
const JOB_MAX_AGE_MS = 45000;

export function registerStation({
  db,
  clock,
  host,
  snapshot,
  apply,
  decide = consult,
  key = process.env.MODELBEST_API_KEY,
  authorize,
  semanticDedup = false,
  semanticThreshold = 0.72,
  semanticTtlMs = 300000,
  breaker = null,
  visionBreaker = null,
  cameraIntervalMs = CAMERA_INTERVAL_MS,
  cameraTableIntervalMs = CAMERA_TABLE_INTERVAL_MS,
  cloudIntervalMs = CLOUD_INTERVAL_MS,
  breakerOptions = {},
} = {}) {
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
      token: null,
      status: "refresh",
      next: clock(),
    });

  // Per-table state replaces the old global pending/lastCall pair. Camera access
  // is still serialized by the global FIFO below because the board has one camera;
  // cloud vision/decision calls are allowed to overlap across tables.
  const perTable = new Map();
  const stateOf = (id) => {
    if (!perTable.has(id)) {
      perTable.set(id, {
        inflight: false,
        processing: false,
        lastCall: -Infinity,
        nextCamera: 0,
      });
    }
    return perTable.get(id);
  };

  const cloudBreaker =
    breaker ||
    createCircuitBreaker({
      clock,
      name: "modelbest",
      ...breakerOptions,
    });
  const visionCircuit =
    visionBreaker ||
    (breaker
      ? breaker
      : createCircuitBreaker({
          clock,
          name: "modelbest-vision",
          ...breakerOptions,
        }));
  const semantic =
    semanticDedup === true
      ? createSemanticDeduper({
          threshold: semanticThreshold,
          ttlMs: semanticTtlMs,
          clock,
        })
      : typeof semanticDedup === "function" ||
          (semanticDedup && typeof semanticDedup.seen === "function")
        ? semanticDedup
        : null;

  const captureQueue = [];
  let capturePumping = false;
  let lastCaptureAt = -Infinity;

  function enqueueCapture(id, run, { force = false } = {}) {
    const existing = captureQueue.find((item) => item.id === id);
    if (existing) {
      if (force) existing.force = true;
      const promise = new Promise((resolve, reject) => {
        existing.waiters.push({ resolve, reject });
      });
      return promise;
    }
    const item = { id, run, force, resolve: null, reject: null, waiters: [] };
    const promise = new Promise((resolve, reject) => {
      item.resolve = resolve;
      item.reject = reject;
    });
    captureQueue.push(item);
    pumpCapture().catch(() => {});
    return promise;
  }

  async function pumpCapture() {
    if (capturePumping) return;
    capturePumping = true;
    try {
      while (captureQueue.length) {
        const next = captureQueue[0];
        const now = clock();
        const state = stateOf(next.id);
        const wait = Math.max(
          0,
          lastCaptureAt + cameraIntervalMs - now,
          state.nextCamera - now,
        );
        if (wait > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 50)));
          continue;
        }
        captureQueue.shift();
        const startedAt = clock();
        lastCaptureAt = startedAt;
        state.nextCamera = startedAt + cameraTableIntervalMs;
        try {
          const value = await next.run({ force: next.force });
          next.resolve(value);
          for (const waiter of next.waiters) waiter.resolve(value);
        } catch (error) {
          next.reject(error);
          for (const waiter of next.waiters) waiter.reject(error);
        }
      }
    } finally {
      capturePumping = false;
      if (captureQueue.length) pumpCapture().catch(() => {});
    }
  }

  function circuitSnapshot(circuit) {
    try {
      return typeof circuit?.snapshot === "function" ? circuit.snapshot() : null;
    } catch {
      return null;
    }
  }

  async function runCircuit(circuit, fn) {
    const snapshotState = circuitSnapshot(circuit);
    if (snapshotState && snapshotState.state !== CircuitState.CLOSED) {
      if (!circuit.tryArmProbe()) {
        const error = Error(snapshotState.message || "云端调用已熔断");
        error.circuit = snapshotState;
        throw error;
      }
      circuit.markHalfOpen();
      try {
        const value = await fn();
        circuit.recordProbeResult(true);
        return value;
      } catch (error) {
        circuit.recordProbeResult(false, error);
        if (error && typeof error === "object")
          error.circuit = circuitSnapshot(circuit);
        throw error;
      }
    }
    circuit.beforeCall();
    try {
      const value = await fn();
      circuit.recordSuccess();
      return value;
    } catch (error) {
      circuit.recordFailure(error);
      if (circuitSnapshot(circuit)?.state !== CircuitState.CLOSED && error && typeof error === "object")
        error.circuit = circuitSnapshot(circuit);
      throw error;
    }
  }

  function callCircuit(circuit, fn) {
    const snapshotState = circuitSnapshot(circuit);
    if (snapshotState && snapshotState.state !== CircuitState.CLOSED)
      return runCircuit(circuit, fn);
    circuit.beforeCall();
    let value;
    try {
      value = fn();
    } catch (error) {
      circuit.recordFailure(error);
      if (circuitSnapshot(circuit)?.state !== CircuitState.CLOSED && error && typeof error === "object")
        error.circuit = circuitSnapshot(circuit);
      throw error;
    }
    if (value && typeof value.then === "function") {
      return value.then(
        (resolved) => {
          circuit.recordSuccess();
          return resolved;
        },
        (error) => {
          circuit.recordFailure(error);
          if (circuitSnapshot(circuit)?.state !== CircuitState.CLOSED && error && typeof error === "object")
            error.circuit = circuitSnapshot(circuit);
          throw error;
        },
      );
    }
    circuit.recordSuccess();
    return value;
  }

  const runCloud = (fn) => callCircuit(cloudBreaker, fn);
  const runVision = (fn) => callCircuit(visionCircuit, fn);

  function inspect(id) {
    const job = read(id);
    if (!job) return null;
    const { row, version } = table(id);
    if (visitOf(row) !== job.visit) return null;
    if (job.status === "offline")
      return { id, status: "offline", next: job.next };
    if (
      version !== job.version ||
      clock() - job.at > JOB_MAX_AGE_MS ||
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

  function offlineNext(attempt, error) {
    const circuit = error?.circuit || cloudBreaker.snapshot();
    if (circuit && circuit.state !== CircuitState.CLOSED && circuit.nextProbeAt != null)
      return circuit.nextProbeAt;
    return clock() + Math.min(300000, 5000 * 2 ** (attempt - 1));
  }

  function noteFailure(error) {
    if (!error || typeof error !== "object") return;
    if (error.circuit) return;
    if (/HTTP\s+\d{3}|timeout|超时|fetch failed|ECONN|ENOTFOUND|限流|熔断/i.test(String(error.message || ""))) {
      try {
        const snap = cloudBreaker.recordFailure(error);
        if (snap.state !== CircuitState.CLOSED) error.circuit = snap;
      } catch {}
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
      now - at > FRAME_MAX_AGE_MS ||
      at < (row.log[0]?.at || 0) ||
      !digest ||
      (prev && (seq <= prev.seq || at <= prev.at))
    )
      throw Error("旧桌次、旧画面或乱序");
    const state = stateOf(id);
    if (state.inflight || (!force && now - state.lastCall < cloudIntervalMs))
      return { status: "limited" };
    if (!force && prev?.status === "offline" && now < prev.next)
      return { status: "limited" };
    if (prev?.digest === digest && prev.version === version && now < prev.next)
      return { status: "unchanged" };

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
      rect: frame.rect || row.rect,
    };
    state.inflight = true;
    save(job);
    const fresh = () =>
      read(id)?.seq === seq &&
      table(id).version === version &&
      clock() - at <= JOB_MAX_AGE_MS;

    try {
      let facts;
      if (frame.providerError) {
        const providerError = Error(frame.providerError);
        noteFailure(providerError);
        throw providerError;
      }
      facts = await runVision(() => observe(frame, job.rect));
      if (!fresh()) return { status: "stale" };
      if (!facts) throw Error("无视觉结果");
      const input = { facts, ...context(row, at, config) };
      const answer = await runCloud(() => decide(input, key));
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
      let tokenOut = token;
      let semanticMatch = null;
      if (semantic) {
        const eventKey = `${id}/${visit}/${final.action}`;
        const eventText = `${final.action} ${final.title} ${final.why}`;
        const match = semantic.seen(eventKey, eventText, {
          now: clock(),
          threshold: semanticThreshold,
        });
        const duplicateSince = prev?.semantic?.firstAt ?? prev?.at ?? at;
        if (
          match.duplicate &&
          (prev?.token !== token || prev?.semantic?.text !== eventText) &&
          clock() - duplicateSince <= semanticTtlMs
        ) {
          tokenOut = prev?.token || token;
          semanticMatch = {
            duplicate: true,
            similarity: match.similarity,
            matched: match.matched,
            firstAt: duplicateSince,
            text: eventText,
          };
          result.semantic = semanticMatch;
        } else if (prev?.token === tokenOut && prev?.semantic) {
          semanticMatch = prev.semantic;
          result.semantic = semanticMatch;
        }
      }
      state.lastCall = clock();
      const saved = save({
        ...job,
        result,
        token: tokenOut,
        status: "ready",
        next: clock() + final.after * 1000,
        attempt: 0,
        ...(semanticMatch ? { semantic: semanticMatch } : {}),
      });
      if (prev?.token !== tokenOut) {
        try {
          host.screen?.({
            id,
            visit,
            version: stamp(row),
            token: tokenOut,
            action: final.action,
            title: final.title,
            next: saved.next,
          });
        } catch {}
      }
      return saved;
    } catch (error) {
      if (!fresh()) return { status: "stale" };
      const attempt = (prev?.attempt || 0) + 1;
      state.lastCall = clock();
      return save({
        ...job,
        status: "offline",
        attempt,
        next: offlineNext(attempt, error),
        error: error?.message || null,
        ...(error?.circuit
          ? { circuit: visionCircuit.snapshot?.() || cloudBreaker.snapshot?.() || null }
          : {}),
      });
    } finally {
      state.inflight = false;
    }
  }

  async function captureFrame(id, { force = false } = {}) {
    const { row, version } = table(id),
      visit = visitOf(row);
    const previous = read(id);
    if (!force && previous?.status === "offline" && clock() < previous.next)
      return null;
    const frame = await host.capture({
      id,
      visit,
      rect: row.rect,
      allowedCrop: authorize
        ? null
        : samples.find((item) => item.id === "hall-" + id)?.rect,
      regionVersion: stamp(row),
      after: previous?.at || 0,
    });
    if (
      !frame ||
      table(id).version !== version ||
      frame.id !== id ||
      frame.visit !== visit
    )
      return null;
    if (frame.seq <= previous?.seq || frame.at <= previous?.at) throw Error("旧帧");
    if (frame.regionVersion !== stamp(row)) throw Error("标定已更新");
    return { ...frame, source: frame.source || "maixcam2" };
  }

  async function processFrame(frame, id) {
    const { row, version } = table(id),
      visit = visitOf(row),
      previous = read(id);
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
      const reply = await runVision(() => (host.vision || recognize)(sample, key));
      const providerError = reply?.error || (!reply?.raw ? "无视觉结果" : null);
      return await capture(
        { ...frame, source: check.source || "maixcam2", providerError },
        async () => observation({ ...reply, facts: parse(reply.raw) }),
        { force: frame.force },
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
    const reply = await runVision(() => (host.vision || recognize)(sample, key));
    const providerError = reply?.error || (!reply?.raw ? "无视觉结果" : null);
    return await capture(
      { ...frame, source: sample.id, providerError },
      async () => observation({ ...reply, facts: parse(reply.raw) }),
      { force: frame.force },
    );
  }

  const camera = async (id, options = {}) => {
    const force = !!options.force;
    if (!host.capture) return;
    const now = clock();
    const state = stateOf(id);
    if (state.processing || state.inflight) return { status: "limited" };
    if (!force && now - state.lastCall < cloudIntervalMs) return { status: "limited" };
    const prior = read(id);
    if (!force && prior?.status === "offline" && clock() < prior.next)
      return { status: "limited" };
    state.processing = true;
    try {
      const frame = await enqueueCapture(id, () => captureFrame(id, { force }), {
        force,
      });
      if (!frame) return;
      return await processFrame({ ...frame, force }, id);
    } catch (error) {
      if (TERMINAL_ERRORS.includes(error.message)) throw error;
      noteFailure(error);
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
        next: offlineNext(attempt, error),
        error: error?.message || null,
        ...(error?.circuit
          ? { circuit: visionCircuit.snapshot?.() || cloudBreaker.snapshot?.() || null }
          : {}),
      });
    } finally {
      state.processing = false;
    }
  };

  async function refresh(id) {
    if (!host.capture) return { status: "unsupported" };
    const state = stateOf(id);
    if (state.processing || state.inflight) return { status: "limited" };
    const prior = read(id);
    if (prior && clock() - (prior.at || 0) < cloudIntervalMs)
      return { status: "limited" };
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
        rect: row.rect,
      },
      () => observation(record),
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
    const now = clock();
    const jobs = due().sort((a, b) => a.next - b.next);
    for (const job of jobs) {
      if (job.next > now) continue;
      const state = stateOf(job.id);
      if (state.processing || state.inflight) continue;
      if (host.capture) {
        if (now >= state.nextCamera) {
          camera(job.id).catch(() => {});
        }
        continue;
      }
      if (
        job.static &&
        job.status === "refresh" &&
        job.version !== table(job.id).version &&
        now - job.at < JOB_MAX_AGE_MS &&
        job.visit === visitOf(table(job.id).row)
      ) {
        await preview(job.id, stamp(table(job.id).row));
        continue;
      }
    }
    if (host.capture) {
      const targets = snapshot().tables.filter((row) => {
        const state = stateOf(row.id);
        return (
          row.arrived &&
          !read(row.id) &&
          !state.processing &&
          !state.inflight &&
          now >= state.nextCamera
        );
      });
      for (const target of targets) {
        camera(target.id).catch(() => {});
      }
    }
  };

  host.tool("camera.fresh", camera);
  host.tool("screen.confirm", confirm);
  host.tool("screen.inspect", inspect);
  host.skill("store.context", {
    onTimer: timer,
    tools: ["camera.fresh", "screen.confirm", "screen.inspect"],
  });
  return {
    preview,
    refresh,
    inspect,
    invalidate,
    capture,
    timer,
    confirm,
    camera,
    circuit: cloudBreaker,
    visionCircuit,
    semantic,
    state: (id) => stateOf(id),
  };
}
