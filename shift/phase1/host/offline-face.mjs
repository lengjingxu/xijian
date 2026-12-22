// 离线 M2 回放的可选人脸样本源。只读 JSON，按回放时钟把 embedding 送进本地人脸库，
// 再把安全摘要交给 managerView 展示；不改动任何建议、回执或业务事实。
import { existsSync, readFileSync } from "node:fs";
import { createFaceLibrary, normalizeEmbedding } from "../agent/face-library.mjs";

export function loadOfflineFaceSamples(path, log = console.error) {
  if (typeof path !== "string" || !path.trim())
    return { version: 1, samples: [], threshold: undefined, source: path };
  try {
    if (!existsSync(path)) return { version: 1, samples: [], threshold: undefined, source: path };
    const raw = JSON.parse(readFileSync(path, "utf8"));
    if (!raw || raw.version !== 1 || !Array.isArray(raw.samples)) {
      log("人脸样本格式无效，已忽略：" + path);
      return { version: 1, samples: [], threshold: undefined, source: path };
    }
    const samples = raw.samples
      .filter(
        (sample) =>
          sample &&
          Number.isSafeInteger(sample.atMs) &&
          typeof sample.tableKey === "string" &&
          Array.isArray(sample.embedding),
      )
      .map((sample) => ({
        atMs: sample.atMs,
        tableKey: sample.tableKey,
        visit: typeof sample.visit === "string" ? sample.visit : null,
        embedding: sample.embedding,
      }));
    return {
      version: 1,
      samples,
      threshold: Number.isFinite(raw.threshold) ? raw.threshold : undefined,
      source: path,
    };
  } catch (error) {
    log("人脸样本读取失败，已忽略：" + (error?.message || error));
    return { version: 1, samples: [], threshold: undefined, source: path };
  }
}

function validEmbedding(embedding) {
  try {
    normalizeEmbedding(embedding);
    return true;
  } catch {
    return false;
  }
}

function eventKey(sample) {
  return [sample.tableKey, sample.visit ?? "", sample.atMs].join(":");
}

function safeSummary(summary, sample, cycle, visit) {
  return {
    personId: summary.personId,
    score: summary.score,
    isReturning: summary.isReturning,
    visitCount: summary.visitCount,
    label: summary.label,
    visitIncremented: summary.visitIncremented,
    isNew: summary.isNew,
    tableKey: sample.tableKey,
    cycle,
    visit,
  };
}

// 每轮回放一个实例；只保存安全摘要，不保存 raw embedding。
export function createOfflineFace({
  spec,
  clock = Date.now,
  resolveCycle = () => null,
} = {}) {
  const samples = (spec?.samples || [])
    .filter((sample) => validEmbedding(sample.embedding))
    .slice()
    .sort((left, right) => left.atMs - right.atMs);
  const libraryOptions = spec?.threshold ? { threshold: spec.threshold } : {};
  let library;
  let pending;
  let consumed;
  let byVisit;

  function reset() {
    library = createFaceLibrary(libraryOptions);
    pending = new Map();
    for (const sample of samples) {
      const key = eventKey(sample);
      if (!pending.has(key)) pending.set(key, sample);
    }
    consumed = new Set();
    byVisit = new Map();
  }
  reset();

  function apply(snapshot, agent, now = clock()) {
    if (!pending.size) return;
    if (!Number.isFinite(now)) return;
    const active = new Map();
    for (const table of Object.values(snapshot?.tables || {})) {
      if (!table || typeof table.tableKey !== "string" || typeof table.cycle !== "string")
        continue;
      const row = snapshot.cycles?.[table.cycle];
      if (!row || row.endedAt != null || row.state === "ended") continue;
      active.set(table.tableKey, table.cycle);
    }
    for (const [key, sample] of [...pending]) {
      if (sample.atMs > now) continue;
      const cycle = active.get(sample.tableKey) ?? resolveCycle(sample.tableKey, sample);
      if (!cycle) continue;
      const visit = sample.visit ?? cycle;
      if (sample.visit && sample.visit !== cycle) continue;
      const live = (agent?.advice || []).filter(
        (card) =>
          card.tableKey === sample.tableKey &&
          card.cycle === cycle &&
          card.expiresAt > now,
      );
      if (!live.length) continue;
      let summary;
      try {
        summary = library.identify(sample.embedding, {
          at: sample.atMs,
          tableKey: sample.tableKey,
          visitId: visit,
        });
      } catch {
        pending.delete(key);
        continue;
      }
      consumed.add(key);
      pending.delete(key);
      const safe = safeSummary(summary, sample, cycle, visit);
      const record = { ...safe, cycle };
      byVisit.set(sample.tableKey + ":" + cycle, record);
      byVisit.set(sample.tableKey + ":" + visit, record);
    }
  }

  function resolve(item) {
    if (!item || typeof item.tableKey !== "string" || typeof item.cycle !== "string")
      return null;
    const summary = byVisit.get(item.tableKey + ":" + item.cycle);
    return summary ? { ...summary } : null;
  }

  return {
    apply,
    resolve,
    reset,
    snapshot: () => library.snapshot(),
    stats: () => ({
      loaded: samples.length,
      applied: consumed.size,
      pending: pending.size,
      visits: byVisit.size,
      visitors: Object.keys(library.snapshot().visitors).length,
    }),
  };
}
