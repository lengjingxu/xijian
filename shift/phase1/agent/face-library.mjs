// 人脸库核心复用任务 C（feat/xijian-miloco-extras, PR #2）的 face-revisit.mjs：
// 余弦相似度、阈值匹配、最多 3 个 prototype、容量上限与 checkpoint 往返都由核心实现。
// 本文件只做薄适配：本地 JSON 持久化、访客档案字段、到访时间窗去重与删除/清空。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  createFaceLibrary as createCoreFaceLibrary,
  cosineSimilarity,
  normalizeEmbedding,
  FACE_LIBRARY_DEFAULTS as CORE_DEFAULTS,
} from "./face-revisit.mjs";

export { cosineSimilarity, normalizeEmbedding };

export const FACE_LIBRARY_DEFAULTS = Object.freeze({
  ...CORE_DEFAULTS,
  visitWindowMs: 30 * 60 * 1000,
  persist: null,
});

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const validId = (value) => typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value);

export function createFaceLibrary(options = {}) {
  const {
    persist = null,
    checkpoint,
    clock = () => Date.now(),
    visitWindowMs = FACE_LIBRARY_DEFAULTS.visitWindowMs,
    ...rest
  } = options || {};
  if (persist !== null && (typeof persist !== "string" || !persist.trim()))
    throw Error("invalid_face_config");
  if (typeof clock !== "function") throw Error("invalid_face_config");
  if (!finite(visitWindowMs) || visitWindowMs < 1) throw Error("invalid_face_config");
  if (rest.margin !== undefined) throw Error("invalid_face_config");

  let saved = null;
  if (checkpoint === undefined && persist && existsSync(persist)) {
    try {
      saved = JSON.parse(readFileSync(persist, "utf8"));
    } catch {
      throw Error("invalid_face_store");
    }
    if (!saved || saved.version !== 1 || !saved.visitors || typeof saved.visitors !== "object")
      throw Error("invalid_face_store");
  }
  let core = createCoreFaceLibrary({
    ...rest,
    clock,
    checkpoint: checkpoint ?? saved ?? undefined,
  });

  function snapshot() {
    const raw = core.snapshot();
    const visitors = {};
    for (const [visitorId, record] of Object.entries(raw.visitors)) {
      const visited = Object.values(record.visitLog || {}).filter(finite);
      const firstVisit = finite(record.createdAt)
        ? record.createdAt
        : Math.min(...(visited.length ? visited : [0]));
      const lastVisit = Math.max(
        finite(record.lastSeenAt) ? record.lastSeenAt : 0,
        ...(visited.length ? visited : [0]),
      );
      visitors[visitorId] = {
        ...record,
        visitorId,
        personId: visitorId,
        visits: record.visits,
        visitCount: record.visits,
        firstVisit,
        lastVisit,
        tables: record.tables && typeof record.tables === "object" ? record.tables : {},
        history: Array.isArray(record.history) ? record.history : [],
      };
    }
    return { version: 1, nextVisitor: raw.nextVisitor, visitors };
  }

  function save(now) {
    if (!persist) return;
    mkdirSync(dirname(persist), { recursive: true, mode: 0o700 });
    const record = snapshot();
    record.savedAt = finite(now) ? now : clock();
    const temp = persist + ".tmp-" + process.pid;
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 });
    renameSync(temp, persist);
  }

  function decorated(result) {
    if (!result) return null;
    const visitCount = result.visits || 0;
    const isReturning = visitCount >= 2;
    return {
      personId: result.visitorId ?? null,
      visitorId: result.visitorId ?? null,
      score: result.similarity == null ? 0 : Math.max(-1, Math.min(1, result.similarity)),
      similarity: result.similarity ?? null,
      isReturning,
      returning: !!result.returning,
      visitCount,
      visits: visitCount,
      isNew: !!result.isNew,
      visitIncremented: !!result.returning && !result.isNew,
      label: isReturning ? `回头客 第 ${visitCount} 次到访` : "新客",
    };
  }

  function bestMatch(embedding) {
    const normalized = normalizeEmbedding(embedding);
    const raw = core.snapshot();
    let best = null;
    for (const [visitorId, record] of Object.entries(raw.visitors)) {
      for (const prototype of record.prototypes || []) {
        const score = cosineSimilarity(normalized, prototype);
        if (!best || score > best.score) best = { visitorId, score };
      }
    }
    return best;
  }

  function matchOnly(embedding) {
    const best = bestMatch(embedding);
    const accepted = !!best && best.score >= core.config.threshold;
    if (!accepted) {
      return {
        personId: null,
        visitorId: null,
        score: best ? Math.max(-1, Math.min(1, best.score)) : 0,
        similarity: best ? best.score : null,
        isReturning: false,
        returning: false,
        visitCount: 0,
        visits: 0,
        isNew: false,
        visitIncremented: false,
        label: null,
      };
    }
    const raw = core.snapshot();
    const record = raw.visitors[best.visitorId];
    const visitCount = record?.visits || 0;
    return {
      personId: best.visitorId,
      visitorId: best.visitorId,
      score: Math.max(-1, Math.min(1, best.score)),
      similarity: best.score,
      isReturning: visitCount >= 2,
      returning: false,
      visitCount,
      visits: visitCount,
      isNew: false,
      visitIncremented: false,
      label: visitCount >= 2 ? `回头客 第 ${visitCount} 次到访` : "新客",
    };
  }

  function visitWindow(embedding, at) {
    const best = bestMatch(embedding);
    if (best && best.score >= core.config.threshold) {
      const raw = core.snapshot();
      const visitor = raw.visitors[best.visitorId];
      if (
        visitor &&
        visitor.lastVisitId !== null &&
        Math.abs(at - (visitor.lastSeenAt || 0)) < visitWindowMs
      )
        return visitor.lastVisitId;
    }
    return "w:" + Math.floor(at / visitWindowMs);
  }

  function updateMeta(before, after, visitorId, visitId, at, tableKey) {
    const record = after.visitors[visitorId];
    if (!record) return;
    const previously = before.visitors[visitorId];
    const freshVisit = !(previously && previously.visitLog && previously.visitLog[visitId] !== undefined);
    const tables = { ...(record.tables || {}) };
    const history = Array.isArray(record.history) ? [...record.history] : [];
    if (freshVisit) {
      if (tableKey !== null) tables[tableKey] = (tables[tableKey] || 0) + 1;
      history.push({ visitId, tableKey, at });
      if (history.length > 64) history.splice(0, history.length - 64);
    }
    record.tables = tables;
    record.history = history;
  }

  function observe(embedding, { at, tableKey = null, visitId = null } = {}) {
    const seenAt = at === undefined ? clock() : at;
    if (!finite(seenAt)) throw Error("invalid_time");
    if (tableKey !== null && !validId(tableKey)) throw Error("invalid_table");
    if (visitId !== null && (!validId(visitId) || visitId.length > 80)) throw Error("invalid_visit");
    const effectiveVisit = visitId === null ? visitWindow(embedding, seenAt) : visitId;
    const before = core.snapshot();
    const result = core.observe(embedding, { at: seenAt, tableKey, visitId: effectiveVisit });
    const after = core.snapshot();
    updateMeta(before, after, result.visitorId, effectiveVisit, seenAt, tableKey);
    core = createCoreFaceLibrary({ ...rest, clock, checkpoint: after });
    save(seenAt);
    return decorated(result);
  }

  function identify(embedding, { at, tableKey = null, visitId = null, autoEnroll = true } = {}) {
    const seenAt = at === undefined ? clock() : at;
    if (!finite(seenAt)) throw Error("invalid_time");
    if (!autoEnroll) return matchOnly(embedding);
    return observe(embedding, { at: seenAt, tableKey, visitId });
  }

  function resetVisit(personId) {
    if (typeof personId !== "string") return false;
    const raw = core.snapshot();
    const record = raw.visitors[personId];
    if (!record) return false;
    const visitors = { ...raw.visitors };
    visitors[personId] = { ...record, lastVisitId: null };
    core = createCoreFaceLibrary({
      ...rest,
      clock,
      checkpoint: { version: 1, nextVisitor: raw.nextVisitor, visitors },
    });
    save();
    return true;
  }

  function inspect(personId) {
    const all = snapshot().visitors;
    if (personId !== undefined) return all[personId] ? structuredClone(all[personId]) : null;
    return Object.values(all).map((visitor) => structuredClone(visitor));
  }

  function resetCore(raw) {
    core = createCoreFaceLibrary({
      ...rest,
      clock,
      checkpoint: { version: 1, nextVisitor: raw.nextVisitor, visitors: raw.visitors },
    });
  }

  function remove(personId) {
    if (typeof personId !== "string") return false;
    const raw = core.snapshot();
    if (!Object.prototype.hasOwnProperty.call(raw.visitors, personId)) return false;
    const visitors = { ...raw.visitors };
    delete visitors[personId];
    resetCore({ nextVisitor: raw.nextVisitor, visitors });
    save();
    return true;
  }

  function clear() {
    resetCore({ nextVisitor: 1, visitors: {} });
    save();
  }

  function exportJSON() {
    return snapshot();
  }

  function importJSON(data) {
    if (!data || data.version !== 1 || !data.visitors || typeof data.visitors !== "object")
      throw Error("invalid_face_store");
    resetCore({
      nextVisitor: Number.isInteger(data.nextVisitor) && data.nextVisitor >= 1 ? data.nextVisitor : 1,
      visitors: data.visitors,
    });
    save();
    return snapshot();
  }

  function digest() {
    const body = JSON.stringify(snapshot());
    let hash = 2166136261;
    for (let index = 0; index < body.length; index++) {
      hash ^= body.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  return {
    config: { ...core.config, visitWindowMs, persist },
    observe,
    identify,
    match: (embedding) => matchOnly(embedding),
    lookup: (embedding) => matchOnly(embedding),
    enroll: (embedding, { at, tableKey = null, visitId = null } = {}) =>
      observe(embedding, { at, tableKey, visitId }),
    resetVisit,
    inspect,
    snapshot,
    exportJSON,
    importJSON,
    remove,
    clear,
    digest,
  };
}
