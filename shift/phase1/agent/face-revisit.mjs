export const FACE_LIBRARY_DEFAULTS = Object.freeze({
  threshold: 0.72,
  maxVisitors: 500,
  maxPrototypes: 3,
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
  return dot / Math.sqrt(left * right);
}

function validateOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw Error("invalid_face_config");
  const config = { ...FACE_LIBRARY_DEFAULTS, ...options };
  if (!finite(config.threshold) || config.threshold <= 0 || config.threshold > 1)
    throw Error("invalid_face_config");
  if (!Number.isInteger(config.maxVisitors) || config.maxVisitors < 1)
    throw Error("invalid_face_config");
  if (!Number.isInteger(config.maxPrototypes) || config.maxPrototypes < 1)
    throw Error("invalid_face_config");
  return config;
}

function blankVisitor(visitorId, at) {
  return {
    visitorId,
    prototypes: [],
    createdAt: at,
    lastSeenAt: at,
    visits: 1,
    lastVisitId: null,
    lastTableKey: null,
    visitLog: {},
  };
}

export function createFaceLibrary(options = {}) {
  const { clock = () => Date.now(), checkpoint, ...rest } = options || {};
  if (typeof clock !== "function") throw Error("invalid_face_config");
  const config = validateOptions(rest);
  let visitors = new Map();
  let nextVisitor = 1;
  let lastNow = null;

  if (checkpoint !== undefined) {
    if (!checkpoint || typeof checkpoint !== "object" || checkpoint.version !== 1)
      throw Error("invalid_face_checkpoint");
    if (Number.isInteger(checkpoint.nextVisitor) && checkpoint.nextVisitor >= 1)
      nextVisitor = checkpoint.nextVisitor;
    if (checkpoint.visitors && typeof checkpoint.visitors === "object") {
      for (const [key, record] of Object.entries(checkpoint.visitors)) {
        if (!validId(key) || !record || typeof record !== "object") continue;
        if (!Array.isArray(record.prototypes) || !record.prototypes.length) continue;
        const visitor = {
          ...blankVisitor(key, finite(record.createdAt) ? record.createdAt : 0),
          ...structuredClone(record),
        };
        visitors.set(key, visitor);
      }
    }
  }

  function nowOf(at) {
    const value = at === undefined ? clock() : at;
    if (!finite(value)) throw Error("invalid_time");
    lastNow = lastNow === null ? value : Math.max(value, lastNow);
    return lastNow;
  }

  function bestMatch(normalized) {
    let best = null;
    for (const visitor of visitors.values()) {
      for (const prototype of visitor.prototypes) {
        const similarity = cosineSimilarity(normalized, prototype);
        if (!best || similarity > best.similarity) best = { visitor, similarity, prototype };
      }
    }
    return best;
  }

  function addPrototype(visitor, normalized) {
    const first = visitor.prototypes[0];
    if (!first) {
      visitor.prototypes.push(normalized);
      return;
    }
    if (first.length !== normalized.length) return;
    if (visitor.prototypes.length < config.maxPrototypes) {
      const tooClose = visitor.prototypes.some((item) => cosineSimilarity(item, normalized) >= 0.98);
      if (!tooClose) visitor.prototypes.push(normalized);
      return;
    }
    let closest = 0;
    let value = -1;
    for (let index = 0; index < visitor.prototypes.length; index++) {
      const similarity = cosineSimilarity(visitor.prototypes[index], normalized);
      if (similarity > value) {
        value = similarity;
        closest = index;
      }
    }
    const count = Math.min(visitor.visits, 64);
    visitor.prototypes[closest] = visitor.prototypes[closest].map(
      (item, index) => item * (count / (count + 1)) + normalized[index] / (count + 1),
    );
  }

  function observe(embedding, { at, tableKey = null, visitId = null } = {}) {
    const now = nowOf(at);
    const normalized = normalizeEmbedding(embedding);
    if (tableKey !== null && !validId(tableKey)) throw Error("invalid_table");
    if (visitId !== null && !validId(visitId)) throw Error("invalid_visit");
    const match = bestMatch(normalized);
    if (match && match.similarity >= config.threshold) {
      const { visitor } = match;
      const returning = visitor.visits > 0 && (visitId === null || visitor.lastVisitId !== visitId);
      if (returning) visitor.visits++;
      if (visitId !== null) {
        visitor.lastVisitId = visitId;
        visitor.visitLog[visitId] = now;
      }
      visitor.lastSeenAt = now;
      if (tableKey !== null) visitor.lastTableKey = tableKey;
      addPrototype(visitor, normalized);
      return {
        visitorId: visitor.visitorId,
        returning,
        visits: visitor.visits,
        similarity: match.similarity,
        isNew: false,
      };
    }
    if (visitors.size >= config.maxVisitors) {
      let oldest = null;
      for (const visitor of visitors.values())
        if (!oldest || visitor.lastSeenAt < oldest.lastSeenAt) oldest = visitor;
      if (oldest) visitors.delete(oldest.visitorId);
    }
    const visitorId = `V${nextVisitor++}`;
    const visitor = blankVisitor(visitorId, now);
    visitor.prototypes.push(normalized);
    visitor.lastTableKey = tableKey;
    if (visitId !== null) {
      visitor.lastVisitId = visitId;
      visitor.visitLog[visitId] = now;
    }
    visitors.set(visitorId, visitor);
    return {
      visitorId,
      returning: false,
      visits: 1,
      similarity: match ? match.similarity : null,
      isNew: true,
    };
  }

  function inspect() {
    return [...visitors.values()].map((visitor) => ({
      visitorId: visitor.visitorId,
      visits: visitor.visits,
      lastSeenAt: visitor.lastSeenAt,
      lastTableKey: visitor.lastTableKey,
      prototypeCount: visitor.prototypes.length,
    }));
  }

  function snapshot() {
    return {
      version: 1,
      nextVisitor,
      visitors: Object.fromEntries(
        [...visitors].map(([id, visitor]) => [id, structuredClone(visitor)]),
      ),
    };
  }

  return { config: { ...config }, observe, inspect, snapshot };
}
