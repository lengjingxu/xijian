import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const FACE_LIBRARY_DEFAULTS = Object.freeze({
  threshold: 0.72,
  margin: 0.05,
  maxSamples: 8,
  maxVisitors: 2000,
  dedupeSample: 0.98,
  visitWindowMs: 30 * 60 * 1000,
});

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const validId = (value) =>
  typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value);

export function normalizeEmbedding(embedding) {
  if (!Array.isArray(embedding) || embedding.length < 2 || embedding.length > 4096)
    throw Error("invalid_embedding");
  let norm = 0;
  for (const value of embedding) {
    if (!finite(value)) throw Error("invalid_embedding");
    norm += value * value;
  }
  if (!(norm > 0)) throw Error("invalid_embedding");
  const scale = 1 / Math.sqrt(norm);
  return embedding.map((value) => value * scale);
}

export function cosineSimilarity(first, second) {
  if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length)
    throw Error("invalid_embedding");
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let index = 0; index < first.length; index++) {
    const a = first[index];
    const b = second[index];
    if (!finite(a) || !finite(b)) throw Error("invalid_embedding");
    dot += a * b;
    left += a * a;
    right += b * b;
  }
  if (!(left > 0) || !(right > 0)) throw Error("invalid_embedding");
  return Math.max(-1, Math.min(1, dot / Math.sqrt(left * right)));
}

function validateOptions(options, allowPersist) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw Error("invalid_face_config");
  const config = { ...FACE_LIBRARY_DEFAULTS, ...options };
  if (!finite(config.threshold) || config.threshold <= 0 || config.threshold > 1)
    throw Error("invalid_face_config");
  if (!finite(config.margin) || config.margin < 0 || config.margin >= 1)
    throw Error("invalid_face_config");
  if (!Number.isInteger(config.maxSamples) || config.maxSamples < 1)
    throw Error("invalid_face_config");
  if (!Number.isInteger(config.maxVisitors) || config.maxVisitors < 1)
    throw Error("invalid_face_config");
  if (!finite(config.dedupeSample) || config.dedupeSample <= 0 || config.dedupeSample > 1)
    throw Error("invalid_face_config");
  if (!finite(config.visitWindowMs) || config.visitWindowMs < 1)
    throw Error("invalid_face_config");
  if (config.persist != null && (!allowPersist || typeof config.persist !== "string"))
    throw Error("invalid_face_config");
  if (config.persist === "" || (config.persist && !config.persist.trim()))
    throw Error("invalid_face_config");
  return config;
}

function visitorFromRecord(record) {
  return {
    personId: record.personId,
    createdAt: record.createdAt,
    firstVisit: record.firstVisit,
    lastVisit: record.lastVisit,
    visitCount: record.visitCount,
    lastTableKey: record.lastTableKey ?? null,
    samples: record.samples,
    tables: record.tables || {},
    history: record.history || [],
    ...(record.visitClosed ? { visitClosed: true } : {}),
  };
}

export function createFaceLibrary(options = {}) {
  const { clock = () => Date.now(), checkpoint, ...rest } = options || {};
  if (typeof clock !== "function") throw Error("invalid_face_config");
  const config = validateOptions(rest, true);
  let visitors = new Map();
  let nextPerson = 1;

  if (checkpoint !== undefined) {
    if (!checkpoint || checkpoint.version !== 1 || !checkpoint.visitors || typeof checkpoint.visitors !== "object")
      throw Error("invalid_face_checkpoint");
    if (Number.isInteger(checkpoint.nextPerson) && checkpoint.nextPerson >= 1)
      nextPerson = checkpoint.nextPerson;
    for (const [personId, record] of Object.entries(checkpoint.visitors)) {
      if (!validId(personId) || !record || typeof record !== "object" || !Array.isArray(record.samples))
        throw Error("invalid_face_checkpoint");
      const samples = record.samples.map(normalizeEmbedding);
      if (!samples.length) throw Error("invalid_face_checkpoint");
      visitors.set(
        personId,
        visitorFromRecord({
          ...record,
          personId,
          samples,
          createdAt: finite(record.createdAt) ? record.createdAt : 0,
          firstVisit: finite(record.firstVisit) ? record.firstVisit : 0,
          lastVisit: finite(record.lastVisit) ? record.lastVisit : 0,
          visitCount: Number.isInteger(record.visitCount) && record.visitCount >= 1 ? record.visitCount : 1,
        }),
      );
    }
  } else if (config.persist && existsSync(config.persist)) {
    const loaded = JSON.parse(readFileSync(config.persist, "utf8"));
    if (loaded.version !== 1 || !loaded.visitors) throw Error("invalid_face_store");
    if (Number.isInteger(loaded.nextPerson) && loaded.nextPerson >= 1) nextPerson = loaded.nextPerson;
    for (const [personId, record] of Object.entries(loaded.visitors)) {
      if (!validId(personId) || !record || !Array.isArray(record.samples) || !record.samples.length)
        throw Error("invalid_face_store");
      visitors.set(personId, visitorFromRecord({ ...record, personId, samples: record.samples.map(normalizeEmbedding) }));
    }
  }

  function snapshot(now) {
    return {
      version: 1,
      savedAt: finite(now) ? now : clock(),
      nextPerson,
      visitors: Object.fromEntries(
        [...visitors.entries()].map(([personId, record]) => [personId, structuredClone(record)]),
      ),
    };
  }

  function save() {
    if (!config.persist) return;
    mkdirSync(dirname(config.persist), { recursive: true, mode: 0o700 });
    const body = JSON.stringify(snapshot(clock()));
    const temp = config.persist + ".tmp-" + process.pid;
    writeFileSync(temp, body, { mode: 0o600 });
    renameSync(temp, config.persist);
  }

  function scorePerson(normalized, visitor) {
    let best = -1;
    for (const sample of visitor.samples) {
      const score = cosineSimilarity(normalized, sample);
      if (score > best) best = score;
    }
    return best;
  }

  function rank(normalized) {
    const ranking = [];
    for (const visitor of visitors.values())
      ranking.push({ personId: visitor.personId, score: scorePerson(normalized, visitor) });
    ranking.sort((first, second) => second.score - first.score || first.personId.localeCompare(second.personId));
    return ranking;
  }

  function match(embedding) {
    const normalized = normalizeEmbedding(embedding);
    const ranking = rank(normalized);
    const top1 = ranking[0] || null;
    const top2 = ranking[1] || null;
    const margin = top1 && top2 ? top1.score - top2.score : Infinity;
    const accepted = !!top1 && top1.score >= config.threshold && margin >= config.margin;
    const visitor = accepted ? visitors.get(top1.personId) : null;
    return {
      personId: visitor ? visitor.personId : null,
      score: accepted ? top1.score : top1 ? Math.max(0, top1.score) : 0,
      margin: Number.isFinite(margin) ? margin : 1,
      isReturning: !!visitor && visitor.visitCount >= 2,
      visitCount: visitor ? visitor.visitCount : 0,
      firstVisit: visitor ? visitor.firstVisit : null,
      lastVisit: visitor ? visitor.lastVisit : null,
      label: visitor ? `回头客 第 ${visitor.visitCount} 次到访` : null,
      accepted,
      normalized,
    };
  }

  function addSample(visitor, normalized) {
    if (visitor.samples.length < config.maxSamples) {
      const duplicate = visitor.samples.some(
        (sample) => cosineSimilarity(sample, normalized) >= config.dedupeSample,
      );
      if (!duplicate) visitor.samples.push(normalized);
      return;
    }
    let closest = 0;
    let best = -1;
    for (let index = 0; index < visitor.samples.length; index++) {
      const similarity = cosineSimilarity(visitor.samples[index], normalized);
      if (similarity > best) {
        best = similarity;
        closest = index;
      }
    }
    const weight = Math.min(visitor.visitCount, 32);
    visitor.samples[closest] = normalizeEmbedding(
      visitor.samples[closest].map((value, index) => (value * weight + normalized[index]) / (weight + 1)),
    );
  }

  function recordVisit(visitor, at, tableKey) {
    const sameVisit =
      !visitor.visitClosed &&
      at - visitor.lastVisit >= 0 &&
      at - visitor.lastVisit < config.visitWindowMs;
    if (sameVisit) {
      visitor.lastVisit = Math.max(visitor.lastVisit, at);
      const entry = visitor.history.at(-1);
      if (entry) entry.lastAt = visitor.lastVisit;
      if (tableKey !== null) visitor.lastTableKey = tableKey;
      return false;
    }
    delete visitor.visitClosed;
    visitor.visitCount += 1;
    visitor.lastVisit = at;
    if (tableKey !== null) {
      visitor.lastTableKey = tableKey;
      visitor.tables[tableKey] = (visitor.tables[tableKey] || 0) + 1;
    }
    visitor.history.push({ at, tableKey });
    if (visitor.history.length > 64) visitor.history.splice(0, visitor.history.length - 64);
    return true;
  }

  function resetVisit(personId) {
    const visitor = visitors.get(personId);
    if (!visitor) return false;
    visitor.visitClosed = true;
    save();
    return true;
  }

  function enroll(embedding, { at, tableKey = null } = {}) {
    const now = finite(at) ? at : clock();
    if (!finite(now)) throw Error("invalid_time");
    if (tableKey !== null && !validId(tableKey)) throw Error("invalid_table");
    if (visitors.size >= config.maxVisitors) {
      let oldest = null;
      for (const visitor of visitors.values())
        if (!oldest || visitor.lastVisit < oldest.lastVisit) oldest = visitor;
      if (oldest) visitors.delete(oldest.personId);
    }
    const personId = "p-" + nextPerson++;
    const visitor = {
      personId,
      createdAt: now,
      firstVisit: now,
      lastVisit: now,
      visitCount: 1,
      lastTableKey: tableKey,
      samples: [normalizeEmbedding(embedding)],
      tables: tableKey ? { [tableKey]: 1 } : {},
      history: [{ at: now, tableKey }],
    };
    visitors.set(personId, visitor);
    save();
    return {
      personId,
      score: 1,
      margin: 1,
      isReturning: false,
      visitCount: 1,
      firstVisit: now,
      lastVisit: now,
      isNew: true,
      visitIncremented: true,
      label: "新客",
    };
  }

  function identify(embedding, { at, tableKey = null, autoEnroll = true } = {}) {
    const now = finite(at) ? at : clock();
    if (!finite(now)) throw Error("invalid_time");
    if (tableKey !== null && !validId(tableKey)) throw Error("invalid_table");
    const normalized = normalizeEmbedding(embedding);
    const matched = match(normalized);
    if (!matched.personId) {
      if (!autoEnroll) {
        return {
          personId: null,
          score: matched.score,
          margin: matched.margin,
          isReturning: false,
          visitCount: 0,
          firstVisit: null,
          lastVisit: null,
          isNew: false,
          visitIncremented: false,
          label: null,
          at: now,
        };
      }
      const created = enroll(embedding, { at: now, tableKey });
      return { ...created, at: now, known: false };
    }
    const visitor = visitors.get(matched.personId);
    const incremented = recordVisit(visitor, now, tableKey);
    addSample(visitor, normalized);
    save();
    return {
      personId: visitor.personId,
      score: matched.score,
      margin: matched.margin,
      isNew: false,
      visitIncremented: incremented,
      visitCount: visitor.visitCount,
      isReturning: visitor.visitCount >= 2,
      firstVisit: visitor.firstVisit,
      lastVisit: visitor.lastVisit,
      label: visitor.visitCount >= 2 ? `回头客 第 ${visitor.visitCount} 次到访` : "新客",
      known: true,
      at: now,
    };
  }

  const observe = identify;

  function lookup(embedding) {
    const result = match(embedding);
    delete result.normalized;
    return result;
  }

  function inspect(personId) {
    if (personId !== undefined) {
      const visitor = visitors.get(personId);
      return visitor ? structuredClone(visitor) : null;
    }
    return [...visitors.values()].map((visitor) => {
      const record = structuredClone(visitor);
      record.sampleCount = record.samples.length;
      delete record.samples;
      return record;
    });
  }

  function remove(personId) {
    if (!visitors.delete(personId)) return false;
    save();
    return true;
  }

  function clear() {
    visitors = new Map();
    save();
  }

  function exportJSON() {
    return snapshot(clock());
  }

  function importJSON(data) {
    if (!data || data.version !== 1 || !data.visitors || typeof data.visitors !== "object")
      throw Error("invalid_face_store");
    visitors = new Map();
    nextPerson = Number.isInteger(data.nextPerson) && data.nextPerson >= 1 ? data.nextPerson : 1;
    for (const [personId, record] of Object.entries(data.visitors)) {
      if (!validId(personId) || !record || !Array.isArray(record.samples) || !record.samples.length)
        throw Error("invalid_face_store");
      visitors.set(personId, visitorFromRecord({ ...record, personId, samples: record.samples.map(normalizeEmbedding) }));
    }
    save();
    return snapshot(clock());
  }

  function digest() {
    return createHash("sha256").update(JSON.stringify(snapshot())).digest("hex");
  }

  return {
    identify,
    resetVisit,
    match: lookup,
    observe,
    enroll,
    lookup,
    inspect,
    remove,
    clear,
    snapshot,
    exportJSON,
    importJSON,
    digest,
    config: { ...config },
  };
}
