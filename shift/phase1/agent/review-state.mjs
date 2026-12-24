export const REVIEW_DEFAULTS = Object.freeze({
  recheckMs: 30_000,
  firstRecheckMs: 15_000,
  phenomenonMs: 15_000,
  phenomenonFirstMs: 5_000,
  hysteresis: 2,
  confirmCount: 2,
  pendingTimeoutMs: 60_000,
  trackTtlMs: 10_000,
  lowConfidence: 0.5,
});

const finite = (value) => typeof value === "number" && Number.isFinite(value);
const positiveInteger = (value) => Number.isInteger(value) && value >= 1;
const nonNegative = (value) => finite(value) && value >= 0;

function validId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,96}$/.test(value);
}

function normalizeOptions(options) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw Error("invalid_review_config");
  const config = { ...REVIEW_DEFAULTS, ...options };
  if (!nonNegative(config.recheckMs) || config.recheckMs <= 0) throw Error("invalid_review_config");
  if (!nonNegative(config.firstRecheckMs)) throw Error("invalid_review_config");
  if (!nonNegative(config.phenomenonMs) || config.phenomenonMs <= 0)
    throw Error("invalid_review_config");
  if (!nonNegative(config.phenomenonFirstMs)) throw Error("invalid_review_config");
  if (!positiveInteger(config.hysteresis)) throw Error("invalid_review_config");
  if (!positiveInteger(config.confirmCount)) throw Error("invalid_review_config");
  if (!nonNegative(config.pendingTimeoutMs)) throw Error("invalid_review_config");
  if (!nonNegative(config.trackTtlMs)) throw Error("invalid_review_config");
  if (finite(config.lowConfidence) === false || config.lowConfidence < 0 || config.lowConfidence > 1)
    throw Error("invalid_review_config");
  return config;
}

function blankTrack() {
  return {
    status: "none",
    inflight: false,
    lastReviewAt: null,
    pendingSince: null,
    confirmedAt: null,
    reviews: 0,
    mismatches: 0,
    firstReview: true,
    lastSeenAt: null,
  };
}

function blankPhenomenon() {
  return {
    status: "pending",
    inflight: false,
    inflightAt: null,
    lastReviewAt: null,
    nextDueAt: null,
    stableCount: 0,
    mismatches: 0,
    reviews: 0,
    lastOutcome: null,
  };
}

export function createReviewState(options = {}) {
  const { clock = () => Date.now(), checkpoint, ...rest } = options || {};
  if (typeof clock !== "function") throw Error("invalid_review_config");
  const config = normalizeOptions(rest);
  let tracks = new Map();
  let phenomena = new Map();
  let lastNow = null;

  if (checkpoint !== undefined) {
    if (!checkpoint || typeof checkpoint !== "object" || checkpoint.version !== 1)
      throw Error("invalid_review_checkpoint");
    if (checkpoint.tracks && typeof checkpoint.tracks === "object")
      for (const [id, state] of Object.entries(checkpoint.tracks))
        if (validId(id) && state && typeof state === "object")
          tracks.set(id, { ...blankTrack(), ...structuredClone(state) });
    if (checkpoint.phenomena && typeof checkpoint.phenomena === "object")
      for (const [key, state] of Object.entries(checkpoint.phenomena))
        if (key.length <= 256 && state && typeof state === "object")
          phenomena.set(key, { ...blankPhenomenon(), ...structuredClone(state) });
    if (finite(checkpoint.lastNow)) lastNow = checkpoint.lastNow;
  }

  function nowOf(value) {
    const at = value === undefined ? clock() : value;
    if (!finite(at)) throw Error("invalid_time");
    lastNow = lastNow === null ? at : Math.max(at, lastNow);
    return lastNow;
  }

  function ensureTrack(trackId) {
    if (!validId(trackId)) throw Error("invalid_track_id");
    if (!tracks.has(trackId)) tracks.set(trackId, blankTrack());
    return tracks.get(trackId);
  }

  function ensurePhenomenon(key) {
    if (typeof key !== "string" || !key.length || key.length > 256) throw Error("invalid_phenomenon");
    if (!phenomena.has(key)) phenomena.set(key, blankPhenomenon());
    return phenomena.get(key);
  }

  function trackView(trackId, track) {
    return { trackId, ...track };
  }

  function promote(trackId, at) {
    const track = ensureTrack(trackId);
    const now = nowOf(at);
    track.lastSeenAt = now;
    if (track.status === "none") {
      track.status = "pending";
      track.pendingSince = now;
    }
    return trackView(trackId, track);
  }

  function touchTrack(trackId, at) {
    const track = ensureTrack(trackId);
    const now = nowOf(at);
    track.lastSeenAt = now;
    if (track.status === "unknown") {
      track.status = "pending";
      track.pendingSince = now;
      track.mismatches = 0;
    }
    return trackView(trackId, track);
  }

  function trackTimeout(trackId, at) {
    const track = tracks.get(trackId);
    if (!track) return false;
    const now = nowOf(at);
    if (track.status !== "pending") return false;
    if (now - (track.pendingSince ?? now) < config.pendingTimeoutMs) return false;
    track.status = "unknown";
    track.inflight = false;
    track.mismatches = 0;
    return true;
  }

  function needsRecheck(trackId, at) {
    const track = tracks.get(trackId);
    if (!track) return false;
    const now = nowOf(at);
    if (track.status === "none" || track.inflight) return false;
    if (track.status === "pending") return true;
    if (track.lastReviewAt === null) return true;
    if (track.status === "confirmed") return now - track.lastReviewAt >= config.recheckMs;
    if (track.status === "unknown") {
      const wait = track.firstReview ? config.firstRecheckMs : config.recheckMs;
      return now - track.lastReviewAt >= wait;
    }
    return false;
  }

  function beginRecheck(trackId, at) {
    const track = tracks.get(trackId);
    const now = nowOf(at);
    if (!track || track.status === "none" || track.inflight) return false;
    track.inflight = true;
    track.lastReviewAt = now;
    track.reviews++;
    return true;
  }

  function recordRecheck(trackId, at, result, confidence) {
    const track = tracks.get(trackId);
    const now = nowOf(at);
    if (!track) throw Error("invalid_track_id");
    track.inflight = false;
    track.lastReviewAt = now;
    const lowConfidence = finite(confidence) && confidence < config.lowConfidence;
    const outcome = lowConfidence ? "abstain" : result;
    if (outcome === "consistent") {
      track.mismatches = 0;
      if (track.status === "pending" || track.status === "unknown") {
        track.status = "confirmed";
        track.confirmedAt = now;
        track.firstReview = false;
        return true;
      }
      track.firstReview = false;
      return false;
    }
    if (outcome === "contradiction") {
      track.mismatches++;
      if (track.status === "confirmed" && track.mismatches >= config.hysteresis) {
        track.status = "pending";
        track.pendingSince = now;
        track.mismatches = 0;
        return true;
      }
      if (track.status === "pending" || track.status === "unknown") {
        track.firstReview = false;
        return true;
      }
      return false;
    }
    if (track.status === "unknown") track.firstReview = false;
    return false;
  }

  function removeTrack(trackId) {
    return tracks.delete(trackId);
  }

  function expireTracks(at) {
    const now = nowOf(at);
    const removed = [];
    for (const [trackId, track] of tracks) {
      if (track.lastSeenAt === null || now - track.lastSeenAt > config.trackTtlMs) {
        removed.push(trackId);
        tracks.delete(trackId);
      }
    }
    return removed;
  }

  function phenomenonDue(key, at) {
    const now = nowOf(at);
    const state = phenomena.get(key);
    if (!state) return true;
    if (state.inflight) return false;
    return state.nextDueAt === null || now >= state.nextDueAt;
  }

  function beginPhenomenon(key, at) {
    const state = ensurePhenomenon(key);
    const now = nowOf(at);
    if (state.inflight) return false;
    if (state.nextDueAt !== null && now < state.nextDueAt) return false;
    state.inflight = true;
    state.inflightAt = now;
    state.lastReviewAt = now;
    state.reviews++;
    return true;
  }

  function finishPhenomenon(key, at, outcome = "unclear") {
    const state = ensurePhenomenon(key);
    const now = nowOf(at);
    if (!state.inflight) return false;
    state.inflight = false;
    state.inflightAt = null;
    state.lastOutcome = outcome;
    let changed = false;
    if (outcome === "same") {
      state.stableCount++;
      state.mismatches = 0;
      if (state.status === "pending" && state.stableCount >= config.confirmCount) {
        state.status = "confirmed";
        changed = true;
      }
      if (state.status === "unknown") {
        state.status = "confirmed";
        changed = true;
      }
    } else if (outcome === "changed") {
      state.stableCount = 0;
      state.mismatches++;
      if (state.status === "confirmed" && state.mismatches >= config.hysteresis) {
        state.status = "pending";
        state.mismatches = 0;
        state.nextDueAt = now + config.phenomenonFirstMs;
        return true;
      }
      if (state.status === "confirmed") {
        state.nextDueAt = now + config.phenomenonFirstMs;
        return changed;
      }
    }
    const interval =
      state.status === "pending" || state.status === "unknown"
        ? config.phenomenonFirstMs
        : config.phenomenonMs;
    state.nextDueAt = now + interval;
    return changed;
  }

  function statusOfPhenomenon(key) {
    const state = phenomena.get(key);
    return state ? { key, ...state } : null;
  }

  function statusOfTrack(trackId) {
    const state = tracks.get(trackId);
    return state ? trackView(trackId, state) : null;
  }

  function snapshot() {
    return {
      version: 1,
      lastNow,
      tracks: Object.fromEntries([...tracks].map(([id, state]) => [id, { ...state }])),
      phenomena: Object.fromEntries([...phenomena].map(([key, state]) => [key, { ...state }])),
    };
  }

  return {
    config: { ...config },
    promote,
    touchTrack,
    trackTimeout,
    needsRecheck,
    beginRecheck,
    recordRecheck,
    removeTrack,
    expireTracks,
    statusOfTrack,
    phenomenonDue,
    beginPhenomenon,
    finishPhenomenon,
    statusOfPhenomenon,
    snapshot,
  };
}
