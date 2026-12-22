import { createGate, hash, id, time } from "./gate.mjs";
import { createVisualGate } from "./visual-gate.mjs";
import { project, serviceTasks, observeScene } from "./skills.mjs";
import { ledger } from "./ledger.mjs";

const forever = Number.MAX_SAFE_INTEGER;
const counts = () => ({ V: 0, D: 0, failed: 0, rejected: 0, cost: 0 });
const stamp = (row) => row?.stamp ?? "idle";
const compare = (first, second) =>
  first.queuedAt - second.queuedAt || first.tableKey.localeCompare(second.tableKey);
const identity = (frame) => hash([frame.device, frame.boot, frame.regionRev, frame.round]);
const limited = (value, keys) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  Object.keys(value).every((key) => keys.includes(key));
const validVision = (value) =>
  limited(value, ["visible", "seated", "remains", "conflict"]) &&
  [value.visible, value.seated, value.remains].every(
    (item) => item === null || typeof item === "boolean",
  ) &&
  (value.conflict === undefined || typeof value.conflict === "boolean");

export function createAgent({
  clock,
  storeKey = "lunch",
  runId = "demo",
  observe,
  decide,
  checkpoint,
  calibration,
  rates = { V: 0, D: 0 },
  save,
} = {}) {
  if (typeof clock !== "function" || !id(storeKey) || !id(runId)) throw Error("agent_scope");
  if (
    checkpoint &&
    (checkpoint.version !== 1 ||
      checkpoint.state?.storeKey !== storeKey ||
      checkpoint.state.runId !== runId ||
      hash(checkpoint.state) !== checkpoint.digest)
  )
    throw Error("invalid_checkpoint");
  const state = checkpoint
    ? structuredClone(checkpoint.state)
    : {
        storeKey,
        runId,
        now: 0,
        lastSeq: 0,
        authorized: true,
        authUntil: forever,
        authRev: 1,
        configRev: 1,
        online: true,
        advice: [],
        reviews: [],
        changes: [],
        receipts: [],
        requests: [],
        errors: [],
        versions: {},
        counters: { ...counts(), byTable: {} },
        cursors: [],
        clues: {},
        suspended: {},
        lastStart: -3000,
        lastVision: {},
        streak: 0,
        backoff: {},
        generation: 0,
      };
  const book = ledger(state);
  const gate = createGate({ cursors: state.cursors, calibration });
  const visualGate = createVisualGate();
  let rows = new Map(),
    busy = false,
    trusted = !checkpoint;
  const queue = new Map(),
    regions = new Map();
  for (const review of state.reviews)
    if (review.state === "queued") book.pending(review, state.now, "interrupted");
  for (const request of state.requests) if (request.status === "sent") request.status = "interrupted";

  function snapshot() {
    state.cursors = gate.cursors();
    const copy = JSON.parse(JSON.stringify(state));
    return { version: 1, state: copy, digest: hash(copy) };
  }
  function persist() {
    if (save && save(snapshot()) === false) throw Error("checkpoint_rejected");
  }
  function permitted(now) {
    return trusted && time(now) && now >= state.now && state.authorized && now < state.authUntil;
  }
  function inspect() {
    const now = clock();
    const allowed = permitted(now);
    return structuredClone({
      now,
      advice: allowed ? state.advice.filter((item) => item.expiresAt > now) : [],
      reviews: allowed ? state.reviews : [],
      receipts: allowed ? state.receipts : [],
      changes: allowed ? state.changes : [],
      counters: state.counters,
      requests: state.requests,
      errors: state.errors,
      backoff: state.backoff,
      online: state.online,
      authorized: allowed,
      regions: gate.inspect(),
      queue: [...queue.values()],
    });
  }
  function reject(reason, tableKey, stage = "local", now = clock()) {
    state.counters.rejected++;
    state.errors.push({ at: now, reason, stage, tableKey });
    if (state.errors.length > 256) state.errors.shift();
  }
  function fault(channel, reason, now) {
    const previous = state.backoff[channel];
    if (previous && previous.next > now) return;
    const delay = Math.min(300000, (previous?.delay || 2500) * 2);
    state.backoff[channel] = { reason, delay, next: now + delay };
    reject(reason, undefined, channel, now);
  }
  function ack(input = {}) {
    const result = permitted(clock()) ? book.ack(input, clock()) : { status: "denied" };
    if (result.status === "denied" || result.status === "expired")
      reject(result.status, undefined, "ack");
    persist();
    return result;
  }
  function stop(reason, now) {
    state.generation++;
    state.clues = {};
    for (const row of rows.values()) state.suspended[row.tableKey] = row.stamp;
    rows.clear();
    gate.reset();
    visualGate.reset();
    for (const review of [...state.reviews]) book.cancel(review, now, reason);
    queue.clear();
    regions.clear();
  }
  function schedule(tableKey, now, priority, extra) {
    const job = queue.get(tableKey) ?? {
      tableKey,
      stamp: stamp(rows.get(tableKey)),
      queuedAt: now,
      priority,
      generation: state.generation,
    };
    job.priority = Math.min(priority, job.priority);
    Object.assign(job, extra);
    queue.set(tableKey, job);
  }
  function reconcile(now, observed) {
    for (const [tableKey, job] of queue)
      if (job.stamp !== stamp(rows.get(tableKey)) || now - job.queuedAt >= 45000) queue.delete(tableKey);
    for (const item of [...state.reviews])
      if (rows.get(item.tableKey)?.scope !== item.scope) book.cancel(item, now, "binding");
    for (const [key, clue] of Object.entries(state.clues)) {
      const row = rows.get(key);
      if (
        row?.scope !== clue.scope ||
        row.returnedAt !== clue.returnedAt ||
        (time(clue.awayAt) && row.leftAt != null) ||
        (time(clue.sampleAt) && (!row.paid || row.cleaned || row.leftAt == null))
      )
        delete state.clues[key];
    }
    for (const row of rows.values()) {
      if (state.suspended[row.tableKey] === row.stamp && !state.clues[row.tableKey]) continue;
      delete state.suspended[row.tableKey];
      const tasks = serviceTasks(row, now, state.clues[row.tableKey]);
      const wanted = new Set(tasks.map((task) => hash([task.action, task.target])));
      for (const review of [...state.reviews])
        if (review.scope === row.scope && !wanted.has(hash([review.action, review.target])))
          book.cancel(review, now, "resolved");
      for (const task of tasks) {
        const review = book.issue(row, task, now);
        if (
          review.state === "queued" &&
          now >= Math.min(review.trigger + 45000, review.until ?? forever)
        )
          book.pending(review, now, "expired");
        if (review.state === "queued" && !state.online) book.pending(review, now, "offline");
        if (
          review.state === "queued" &&
          !review.sent &&
          row.tableKey !== observed &&
          review.action !== "recheck"
        )
          schedule(row.tableKey, now, review.priority, { text: true, dueAt: review.dueAt });
      }
    }
    book.expire(now);
  }
  function samples(frames, now) {
    const fresh = new Map();
    for (const frame of frames) {
      if (
        !frame ||
        (frame.storeKey != null && frame.storeKey !== storeKey) ||
        (frame.runId != null && frame.runId !== runId)
      ) {
        reject("scope", undefined, "camera", now);
        continue;
      }
      for (const result of gate.sample(frame, now)) {
        const { tableKey, reason, device } = result;
        // Miloco 风格二级门：YOLO 端侧粗筛或宿主帧差分标出的 changed/score
        // 只决定“要不要叫醒视觉”，静帧（changed=false）不排 V；首窗由 gate 的
        // 冷启动/基线放行来建立基准。门控值写成 f- 临时引用，只在本地使用。
        // 只有当宿主/板端提供显式视觉信号（YOLO 粗筛或灰度帧差）时，才用二级门
        // 收窄 V；未提供时保持一期 gate 自身的判定，兼容全部既有模拟与测试。
        const hasVisualSignal =
          typeof frame.changed === "boolean" ||
          Number.isFinite(frame.visualScore) ||
          Number.isFinite(result.visualScore);
        const motion = hasVisualSignal
          ? visualGate.sample(
              {
                device: result.device + "#" + (tableKey || "all"),
                changed:
                  typeof frame.changed === "boolean" ? frame.changed === true : result.changed === true,
                score: Number.isFinite(result.visualScore)
                  ? result.visualScore
                  : Number.isFinite(frame.visualScore)
                    ? frame.visualScore
                    : undefined,
                intraMax: Number.isFinite(result.visualIntraMax)
                  ? result.visualIntraMax
                  : Number.isFinite(frame.visualIntraMax)
                    ? frame.visualIntraMax
                    : undefined,
                crossMax: Number.isFinite(result.visualCrossMax)
                  ? result.visualCrossMax
                  : Number.isFinite(frame.visualCrossMax)
                    ? frame.visualCrossMax
                    : undefined,
                forced: result.status === "baseline",
              },
              now,
            )
          : null;
        // 提供显式信号时，门控通过才允许排 V；未提供信号时沿用一期 gate 的判定。
        const motionChanged = motion ? result.changed && motion.changed : result.changed;
        const motionEvidence = !motion
          ? null
          : motion.forced
            ? "f-baseline"
            : motion.changed
              ? "f-motion"
              : "f-still";
        for (const [key, clue] of Object.entries(state.clues)) {
          if (clue.device !== device || (tableKey && tableKey !== key)) continue;
          const review = state.reviews.find(
            (item) => item.tableKey === key && item.action === "recheck",
          );
          if (reason || result.changed) {
            if (review) book.hide(review, now, reason || "change");
            if (review && review.dueAt <= now && reason) review.pendingReason = "manual";
          }
          if ((result.regionRev != null && result.regionRev !== clue.regionRev) || reason === "moved") {
            delete state.clues[key];
            if (review) book.cancel(review, now, "region");
          }
        }
        if (reason) {
          if (reason === "busy") fault("camera", reason, now);
          else reject(reason, tableKey, "camera", now);
          for (const [key, region] of regions)
            if (region.device === device && (!tableKey || key === tableKey)) {
              regions.delete(key);
              fresh.delete(key);
              if (queue.get(key)?.visual) queue.delete(key);
            }
          continue;
        }
        delete state.backoff.camera;
        const token = identity(result);
        regions.set(tableKey, { device, token, at: now });
        fresh.set(tableKey, result);
        if (queue.get(tableKey)?.visual && queue.get(tableKey).visual !== token) queue.delete(tableKey);
        if (
          motionChanged &&
          state.online &&
          result.capturedAt >=
            Math.max(
              rows.get(tableKey)?.seatedAt ?? 0,
              rows.get(tableKey)?.returnedAt ?? 0,
              rows.get(tableKey)?.leftAt ?? 0,
            )
        )
          schedule(
            tableKey,
            now,
            rows.get(tableKey)?.leftAt != null ? 1 : 3,
            motionEvidence ? { visual: token, visionSignal: motionEvidence } : { visual: token },
          );
      }
    }
    for (const [key, region] of regions) {
      if (now - region.at < 1000 || fresh.has(key)) continue;
      gate.reset(key);
      visualGate.reset(region.device + "#" + key);
      regions.delete(key);
      if (queue.get(key)?.visual) queue.delete(key);
      const review = state.reviews.find((item) => item.tableKey === key && item.action === "recheck");
      if (review) book.hide(review, now, "missing");
      reject("missing", key, "camera", now);
    }
    for (const review of state.reviews) {
      if (review.action === "recheck" && review.state === "pending" && !fresh.has(review.tableKey))
        review.pendingReason = "manual";
    }
    return fresh;
  }
  function current(job, now) {
    return (
      permitted(now) &&
      state.online &&
      state.generation === job.generation &&
      job.stamp === stamp(rows.get(job.tableKey)) &&
      (!job.visual || regions.get(job.tableKey)?.token === job.visual) &&
      now < job.queuedAt + 45000
    );
  }
  function choose(now, fresh) {
    if (busy || now - state.lastStart < 3000 || !state.online) return;
    const ready = [...queue.values()].filter(
      (job) =>
        current(job, now) &&
        (!job.visual ||
          (fresh.has(job.tableKey) && now - (state.lastVision[job.tableKey] ?? -5000) >= 5000)),
    );
    const oldest = ready.sort(compare)[0];
    if (!oldest) return;
    const job =
      state.streak >= 3
        ? oldest
        : ready.sort(
            (first, second) =>
              first.priority - second.priority ||
              (first.dueAt ?? forever) - (second.dueAt ?? forever) ||
              compare(first, second),
          )[0];
    state.streak = job === oldest ? 0 : state.streak + 1;
    queue.delete(job.tableKey);
    return job;
  }
  async function request(job, stage, adapter, input, until, validate) {
    const now = clock();
    const { tableKey } = job;
    if (!current(job, now) || now >= until) return;
    if (typeof adapter !== "function" || state.backoff[stage]?.next > now) {
      reject(adapter ? "backoff" : "unavailable", tableKey, stage, now);
      return;
    }
    const record = {
      stage,
      tableKey,
      at: now,
      reason: input.action ?? "change",
      wait: now - job.queuedAt,
      roundId: job.roundId,
      stamp: job.stamp,
      status: "sent",
      cost: Number.isFinite(rates[stage]) && rates[stage] > 0 ? rates[stage] : 0,
    };
    if (stage === "V") {
      record.frameAge = now - input.capturedAt;
      record.frameSeq = input.frameSeq;
      state.lastVision[tableKey] = now;
    }
    const totals = state.counters;
    const perTable = (totals.byTable[tableKey] ??= counts());
    for (const count of [totals, perTable]) {
      count[stage]++;
      count.cost += record.cost;
    }
    state.requests.push(record);
    persist();
    try {
      const result = await adapter(structuredClone(input));
      const finished = clock();
      if (!current(job, finished) || finished >= until) record.status = "stale";
      else if (!validate(result)) record.status = "invalid";
      else {
        record.status = "ok";
        delete state.backoff[stage];
        return result;
      }
      perTable.rejected++;
      reject(record.status, tableKey, stage, finished);
    } catch (error) {
      totals.failed++;
      perTable.failed++;
      record.status = error?.code === "denied" ? "denied" : "unavailable";
      if (record.status === "denied") {
        state.authorized = false;
        stop("denied", clock());
        reject("denied", tableKey, stage);
      } else fault(stage, record.status, clock());
    }
  }
  async function decideOne(job, review) {
    const { action, after, trigger } = review;
    const evidence = review.evidence.slice(-8).map((_, index) => "f" + (index + 1));
    const input = { action, after, evidence };
    if (action === "chase")
      Object.assign(input, {
        marked: review.marked,
        waitSeconds: time(review.started) ? Math.floor((clock() - review.started) / 1000) : null,
      });
    review.sent = true;
    const reply = await request(
      job,
      "D",
      decide,
      input,
      Math.min(trigger + 45000, review.until ?? forever),
      (value) =>
        limited(value, ["action", "after", "evidence"]) &&
        [action, "wait", "monitor", "manual"].includes(value.action) &&
        value.after === after &&
        hash(value.evidence) === hash(evidence),
    );
    const now = clock();
    if (!state.reviews.includes(review) || review.state !== "queued") return;
    if (reply?.action === action && current(job, now)) book.publish(review, now);
    else book.pending(review, now, reply ? "manual" : "unconfirmed");
  }
  async function run(job, frame, now) {
    busy = true;
    state.lastStart = now;
    job.roundId = hash([job.tableKey, job.stamp, job.visual, job.queuedAt]).slice(0, 24);
    try {
      if (job.visual) {
        const { sample, frameSeq, capturedAt } = frame;
        const facts = await request(
          job,
          "V",
          observe,
          { sample, frameSeq, capturedAt },
          capturedAt + 45000,
          validVision,
        );
        const row = rows.get(job.tableKey);
        if (!facts || !row || !current(job, clock())) return;
        const clue = observeScene(row, frame, facts, state.clues[job.tableKey]);
        if (clue) state.clues[job.tableKey] = clue;
        else delete state.clues[job.tableKey];
        reconcile(clock(), job.tableKey);
        if (clue?.blocked || facts.visible !== true || facts.seated === null) return;
      }
      const review = state.reviews
        .filter((item) => item.tableKey === job.tableKey && item.state === "queued" && !item.sent)
        .sort((first, second) => first.priority - second.priority || first.dueAt - second.dueAt)[0];
      if (
        review &&
        (review.action !== "recheck" || (job.visual && review.sampleAt === frame.capturedAt))
      )
        await decideOne(job, review);
    } finally {
      busy = false;
    }
  }
  async function tick({
    now = clock(),
    snapshot: view,
    frames = [],
    online = view?.online,
    authorized = view?.authorized,
    authRev = view?.authRev,
    authUntil = view?.authUntil,
    configRev = view?.configRev,
    clockTrusted = view?.clockTrusted,
    screen,
  } = {}) {
    if (
      !view ||
      view.storeKey !== storeKey ||
      view.runId !== runId ||
      (view.env && view.env !== "offline")
    ) {
      reject("scope");
      return {
        authorized: false,
        advice: [],
        reviews: [],
        receipts: [],
        changes: [],
        errors: [{ reason: "scope" }],
      };
    }
    const badClock = !time(now) || clockTrusted === false || now < state.now || now !== clock();
    const stale =
      (authRev != null && (!time(authRev) || authRev < state.authRev)) ||
      (view.lastSeq != null && (!time(view.lastSeq) || view.lastSeq < state.lastSeq)) ||
      (configRev != null && (!time(configRev) || configRev < state.configRev));
    if (badClock || stale) {
      trusted = false;
      if (authorized === false) {
        state.authorized = false;
        stop("denied", badClock ? state.now : now);
      }
      state.generation++;
      queue.clear();
      regions.clear();
      gate.reset();
      reject(badClock ? "clock" : "revision");
      persist();
      return inspect();
    }
    state.now = now;
    trusted = true;
    if (
      (authRev != null && authRev !== state.authRev) ||
      (configRev != null && configRev !== state.configRev)
    )
      stop("revision", now);
    state.authRev = authRev ?? state.authRev;
    state.lastSeq = view.lastSeq ?? state.lastSeq;
    state.configRev = configRev ?? state.configRev;
    state.authUntil = authUntil ?? state.authUntil;
    state.authorized = (authorized ?? state.authorized) === true && time(state.authUntil);
    if (!permitted(now)) {
      stop("denied", now);
      persist();
      return inspect();
    }
    if (online != null && state.online !== online) {
      state.online = online === true;
      state.generation++;
      queue.clear();
    }
    if (!state.online) fault("network", "offline", now);
    else delete state.backoff.network;
    if (screen === false) fault("screen", "display", now);
    if (screen === true) delete state.backoff.screen;
    const next = project(view, now);
    for (const [key, row] of rows)
      if (next.get(key)?.scope !== row.scope) {
        gate.reset(key);
        visualGate.reset();
        regions.delete(key);
      }
    rows = next;
    reconcile(now);
    const fresh = samples(frames, now);
    const released = frames.every((frame) => !frame?.busy && frame?.closed !== false);
    const job = released && choose(now, fresh);
    if (job) await run(job, fresh.get(job.tableKey), now);
    persist();
    return inspect();
  }
  return { tick, ack, inspect, checkpoint: snapshot };
}
