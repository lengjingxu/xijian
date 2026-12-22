import { createHash } from "node:crypto";

function normalizeText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function ngrams(text, n = 2) {
  const map = new Map();
  if (!text) return map;
  if (text.length < n) {
    map.set(text, 1);
    return map;
  }
  for (let i = 0; i <= text.length - n; i++) {
    const gram = text.slice(i, i + n);
    map.set(gram, (map.get(gram) || 0) + 1);
  }
  return map;
}

export function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function embedText(text, { dimensions = 384, n = 2 } = {}) {
  const normalized = normalizeText(text);
  const vector = new Float32Array(dimensions);
  const grams = ngrams(normalized, n);
  for (const [gram, count] of grams) {
    const digest = createHash("sha256").update(gram).digest();
    const index = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0;
    const slot = index % dimensions;
    vector[slot] += (digest[4] & 1) === 0 ? count : -count;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

export function textSimilarity(a, b, options = {}) {
  return cosineSimilarity(embedText(a, options), embedText(b, options));
}

/**
 * Optional semantic deduplication for suggestion events. The dependency-free
 * fallback uses normalized character bigrams hashed into an embedding; an
 * already-computed embedding can be supplied by the bge ONNX adapter.
 */
export class SemanticDeduper {
  constructor({
    threshold = 0.72,
    ttlMs = 300000,
    clock = Date.now,
    maxEntries = 256,
    embed = embedText,
    dimensions = 384,
    n = 2,
  } = {}) {
    this.threshold = threshold;
    this.ttlMs = ttlMs;
    this.clock = clock;
    this.maxEntries = maxEntries;
    this.embed = embed;
    this.dimensions = dimensions;
    this.n = n;
    this.entries = new Map();
  }

  _vector(text, vector) {
    return vector || this.embed(text, { dimensions: this.dimensions, n: this.n });
  }

  prune(now = this.clock()) {
    for (const [key, entry] of this.entries) {
      if (now - entry.at > this.ttlMs) this.entries.delete(key);
    }
  }

  seen(key, text, { vector, now = this.clock(), threshold = this.threshold } = {}) {
    this.prune(now);
    const candidate = this._vector(text, vector);
    let best = null;
    for (const entry of this.entries.values()) {
      if (entry.key === key) {
        const similarity = cosineSimilarity(candidate, entry.vector);
        entry.at = now;
        entry.vector = candidate;
        entry.text = text;
        return { duplicate: true, similarity, key, matched: key };
      }
      const similarity = cosineSimilarity(candidate, entry.vector);
      if (!best || similarity > best.similarity) best = { similarity, key: entry.key };
    }
    if (best && best.similarity >= threshold) {
      return { duplicate: true, similarity: best.similarity, key, matched: best.key };
    }
    this.entries.set(key, { key, text, vector: candidate, at: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
    }
    return { duplicate: false, similarity: best?.similarity ?? 0, key, matched: null };
  }

  reset() {
    this.entries.clear();
  }
}

export function createSemanticDeduper(options) {
  return new SemanticDeduper(options);
}
