export const TRACKER_DEFAULTS = Object.freeze({
  classes: [0],
  minConfidence: 0.35,
  iouThreshold: 0.3,
  centerGate: 0.6,
  maxLostMs: 1500,
  confirmHits: 2,
  historyLength: 16,
  maxTracks: 16,
});

const finite = (value) => typeof value === "number" && Number.isFinite(value);

export function bboxIou(first, second) {
  const left = Math.max(first.x, second.x);
  const top = Math.max(first.y, second.y);
  const right = Math.min(first.x + first.w, second.x + second.w);
  const bottom = Math.min(first.y + first.h, second.y + second.h);
  const intersection = Math.max(0, right - left) * Math.max(0, bottom - top);
  if (intersection <= 0) return 0;
  const union = first.w * first.h + second.w * second.h - intersection;
  return union > 0 ? intersection / union : 0;
}

const diagonal = (box) => Math.hypot(box.w, box.h);

const centerDistance = (first, second) =>
  Math.hypot(
    first.x + first.w / 2 - (second.x + second.w / 2),
    first.y + first.h / 2 - (second.y + second.h / 2),
  );

function buildConfig(options) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw Error("invalid_tracker_config");
  const config = { ...TRACKER_DEFAULTS, ...options };
  if (
    !(
      config.classes === null ||
      (Array.isArray(config.classes) && config.classes.every(Number.isInteger))
    )
  )
    throw Error("invalid_tracker_config");
  if (!finite(config.minConfidence) || config.minConfidence < 0 || config.minConfidence > 1)
    throw Error("invalid_tracker_config");
  if (!finite(config.iouThreshold) || config.iouThreshold < 0 || config.iouThreshold > 1)
    throw Error("invalid_tracker_config");
  if (!finite(config.centerGate) || config.centerGate <= 0) throw Error("invalid_tracker_config");
  if (!finite(config.maxLostMs) || config.maxLostMs < 0) throw Error("invalid_tracker_config");
  if (!Number.isInteger(config.confirmHits) || config.confirmHits < 1)
    throw Error("invalid_tracker_config");
  if (!Number.isInteger(config.historyLength) || config.historyLength < 0)
    throw Error("invalid_tracker_config");
  if (!Number.isInteger(config.maxTracks) || config.maxTracks < 1)
    throw Error("invalid_tracker_config");
  return config;
}

function normalizeDetections(detections, config) {
  let skipped = 0;
  const result = [];
  for (let index = 0; index < detections.length; index++) {
    const box = detections[index];
    if (!box || typeof box !== "object") {
      skipped++;
      continue;
    }
    let x;
    let y;
    let w;
    let h;
    if (finite(box.x) && finite(box.y) && finite(box.w) && finite(box.h)) {
      ({ x, y, w, h } = box);
    } else if (finite(box.x1) && finite(box.y1) && finite(box.x2) && finite(box.y2)) {
      x = box.x1;
      y = box.y1;
      w = box.x2 - box.x1;
      h = box.y2 - box.y1;
    } else {
      skipped++;
      continue;
    }
    if (!(w > 0 && h > 0)) {
      skipped++;
      continue;
    }
    const confidence = box.confidence == null ? 1 : box.confidence;
    if (!finite(confidence) || confidence < 0 || confidence > 1) {
      skipped++;
      continue;
    }
    const classId = box.classId == null ? 0 : box.classId;
    if (!Number.isInteger(classId)) {
      skipped++;
      continue;
    }
    if (config.classes !== null && !config.classes.includes(classId)) continue;
    if (confidence < config.minConfidence) continue;
    result.push({ x, y, w, h, confidence, classId, index });
  }
  return { detections: result, skipped };
}

export function createTracker(options = {}) {
  const { clock = () => Date.now(), ...rest } = options || {};
  if (typeof clock !== "function") throw Error("invalid_tracker_config");
  const config = buildConfig(rest);
  let tracks = [];
  let nextId = 1;
  let lastNow = null;

  const snapshot = (track, at) => ({
    id: track.id,
    classId: track.classId,
    state: track.state,
    detected: track.detected,
    bbox: { x: track.bbox.x, y: track.bbox.y, w: track.bbox.w, h: track.bbox.h },
    confidence: track.confidence,
    age: track.age,
    hits: track.hits,
    missStreak: track.missStreak,
    firstSeenAt: track.firstSeenAt,
    lastSeenAt: track.lastSeenAt,
    confirmedAt: track.confirmedAt,
    lostSince: track.lostSince,
    lostMs: track.detected ? 0 : Math.max(0, at - track.lastSeenAt),
    durationMs: (track.detected ? at : track.lastSeenAt) - track.firstSeenAt,
    history: track.history.map((point) => ({ ...point })),
  });

  function remember(track, at) {
    if (!config.historyLength) return;
    track.history.push({ at, x: track.bbox.x, y: track.bbox.y, w: track.bbox.w, h: track.bbox.h });
    if (track.history.length > config.historyLength) track.history.shift();
  }

  function update(detections, now = clock()) {
    if (!finite(now)) throw Error("invalid_time");
    const at = lastNow === null ? now : Math.max(now, lastNow);
    lastNow = at;
    if (detections == null || !Array.isArray(detections)) {
      const events = [{ type: "degraded", at }];
      for (const track of tracks) {
        events.push({
          type: "removed",
          id: track.id,
          at,
          reason: "degraded",
          confirmed: track.state === "confirmed",
          firstSeenAt: track.firstSeenAt,
          lastSeenAt: track.lastSeenAt,
          durationMs: track.lastSeenAt - track.firstSeenAt,
        });
      }
      tracks = [];
      return { at, degraded: true, skipped: 0, tracks: [], events };
    }
    const normalized = normalizeDetections(detections, config);
    const events = [];
    const matchedTracks = new Set();
    const matchedDetections = new Set();
    for (const track of tracks) track.detected = false;

    const pairs = [];
    for (const track of tracks) {
      for (let index = 0; index < normalized.detections.length; index++) {
        const detection = normalized.detections[index];
        if (detection.classId !== track.classId) continue;
        const overlap = bboxIou(track.bbox, detection);
        const distance = centerDistance(track.bbox, detection);
        const scale = Math.max(diagonal(track.bbox), diagonal(detection), 1e-6);
        const distanceRatio = distance / scale;
        if (overlap < config.iouThreshold && distanceRatio > config.centerGate) continue;
        pairs.push({
          track,
          detection,
          cost: 1 - overlap + 0.25 * distanceRatio,
        });
      }
    }
    pairs.sort(
      (first, second) =>
        first.cost - second.cost ||
        first.track.id - second.track.id ||
        first.detection.index - second.detection.index,
    );
    for (const pair of pairs) {
      if (matchedTracks.has(pair.track.id) || matchedDetections.has(pair.detection.index)) continue;
      matchedTracks.add(pair.track.id);
      matchedDetections.add(pair.detection.index);
      const { track, detection } = pair;
      const wasLost = track.lostSince !== null;
      const lostMs = wasLost ? at - track.lostSince : 0;
      track.bbox = { x: detection.x, y: detection.y, w: detection.w, h: detection.h };
      track.confidence = detection.confidence;
      track.hits++;
      track.missStreak = 0;
      track.age++;
      track.detected = true;
      track.lastSeenAt = at;
      track.lostSince = null;
      remember(track, at);
      if (wasLost)
        events.push({
          type: "reappeared",
          id: track.id,
          at,
          lostMs,
          confirmed: track.state === "confirmed",
        });
      if (track.state === "tentative" && track.hits >= config.confirmHits) {
        track.state = "confirmed";
        track.confirmedAt = at;
        events.push({
          type: "confirmed",
          id: track.id,
          at,
          hits: track.hits,
          firstSeenAt: track.firstSeenAt,
        });
      }
    }

    const survivors = [];
    for (const track of tracks) {
      if (matchedTracks.has(track.id)) {
        survivors.push(track);
        continue;
      }
      track.missStreak++;
      track.age++;
      if (track.lostSince === null) {
        track.lostSince = at;
        events.push({
          type: "lost",
          id: track.id,
          at,
          lastSeenAt: track.lastSeenAt,
          confirmed: track.state === "confirmed",
        });
      }
      if (at - track.lastSeenAt > config.maxLostMs) {
        events.push({
          type: "removed",
          id: track.id,
          at,
          reason: "timeout",
          confirmed: track.state === "confirmed",
          firstSeenAt: track.firstSeenAt,
          lastSeenAt: track.lastSeenAt,
          durationMs: track.lastSeenAt - track.firstSeenAt,
        });
        continue;
      }
      survivors.push(track);
    }

    const unmatched = normalized.detections
      .filter((detection) => !matchedDetections.has(detection.index))
      .sort((first, second) => second.confidence - first.confidence || first.index - second.index);
    for (const detection of unmatched) {
      if (survivors.length >= config.maxTracks) break;
      const track = {
        id: nextId++,
        classId: detection.classId,
        bbox: { x: detection.x, y: detection.y, w: detection.w, h: detection.h },
        confidence: detection.confidence,
        state: "tentative",
        detected: true,
        age: 0,
        hits: 1,
        missStreak: 0,
        firstSeenAt: at,
        lastSeenAt: at,
        confirmedAt: null,
        lostSince: null,
        history: [],
      };
      remember(track, at);
      survivors.push(track);
      events.push({
        type: "created",
        id: track.id,
        at,
        classId: track.classId,
        bbox: { ...track.bbox },
        confidence: track.confidence,
      });
      if (track.hits >= config.confirmHits) {
        track.state = "confirmed";
        track.confirmedAt = at;
        events.push({ type: "confirmed", id: track.id, at, hits: track.hits, firstSeenAt: at });
      }
    }
    tracks = survivors;
    return {
      at,
      degraded: false,
      skipped: normalized.skipped,
      tracks: tracks.map((track) => snapshot(track, at)),
      events,
    };
  }

  function reset() {
    tracks = [];
    lastNow = null;
  }

  function inspect() {
    const at = lastNow ?? clock();
    return { tracks: tracks.map((track) => snapshot(track, at)), nextId, config: { ...config } };
  }

  return { update, reset, inspect, config: { ...config } };
}
