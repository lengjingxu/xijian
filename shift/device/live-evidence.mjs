// A live observation concerns only the approved rectangle. Never infer missing
// seats from a table-only crop or recover a missing field from the order.
const posture = new Map([
  ["seated", true],
  ["unseen", false],
  ["standing", null],
  ["unknown", null],
]);
const surfaces = new Set(["dishes", "tea", "remnants", "clean", "unknown"]);
const text = (s) =>
  typeof s === "string" && s.trim().length > 0 && s.length <= 100;

// On the live wire only the authorized dimensions can be reported. Silence
// about the other dimension means null, never a guessed negative.
export function validEvidence(raw, purpose) {
  if (purpose) {
    if (!["seat", "table", "both"].includes(purpose) || !raw) return false;
    if (
      Object.keys(raw).some(
        (k) =>
          ![
            "clear",
            "occupied",
            "dirty",
            "posture",
            "surface",
            "plated",
            "setting",
            "relation",
            "evidence",
            "seatEvidence",
            "surfaceEvidence",
          ].includes(k),
      )
    )
      return false;
    if (purpose === "table") {
      if (
        raw.occupied !== null ||
        raw.posture !== "unknown" ||
        raw.seatEvidence !== null ||
        raw.relation !== null
      )
        return false;
    } else {
      const relation =
        raw.posture === "seated"
          ? "supported"
          : raw.posture === "unseen"
            ? "vacant"
            : "uncertain";
      if (raw.relation !== relation) return false;
    }
    if (
      purpose === "seat" &&
      (raw.dirty !== null ||
        raw.plated !== null ||
        raw.surface !== "unknown" ||
        raw.surfaceEvidence !== null)
    )
      return false;
    if (raw.surface !== "tea" && raw.setting != null) return false;
  }
  return (
    posture.has(raw?.posture) &&
    posture.get(raw.posture) === raw.occupied &&
    surfaces.has(raw.surface) &&
    [true, false, null].includes(raw.plated) &&
    (raw.surface === "dishes" ? raw.plated === true : raw.plated !== true) &&
    (!["tea", "clean"].includes(raw.surface) || raw.plated === false) &&
    // A repeated negative answer cannot establish a waiting table.
    (raw.surface !== "tea" || ["tea", "unused"].includes(raw.setting)) &&
    (purpose === "table" || text(raw.seatEvidence)) &&
    (purpose === "seat" || text(raw.surfaceEvidence)) &&
    text(raw.evidence) &&
    [true, false, null].includes(raw.clear) &&
    [true, false, null].includes(raw.dirty) &&
    (raw.surface !== "remnants" || raw.dirty === true) &&
    (!["clean", "tea"].includes(raw.surface) || raw.dirty === false)
  );
}

export function liveFacts(raw, purpose) {
  const valid = validEvidence(raw, purpose);
  return {
    live: true,
    ...(purpose ? { purpose, relation: valid ? raw.relation : null } : {}),
    visible: valid && raw.clear === true,
    seated: valid ? raw.occupied : null,
    remains: valid ? raw.dirty : null,
    posture: valid ? raw.posture : "unknown",
    surface: valid ? raw.surface : "unknown",
    setting: valid && raw.surface === "tea" ? raw.setting : null,
    conflict: !valid,
  };
}

// The station owns scope and time, the model cannot supply its own history.
// Retain metadata only. A digest replay is never another independent vote.
export function advanceEvidence(previous, sample, facts) {
  if (
    !facts.visible ||
    facts.seated == null ||
    facts.remains == null ||
    facts.surface === "unknown" ||
    facts.conflict
  )
    return null;
  const { at, seq, digest } = sample;
  const key = JSON.stringify([
    facts.posture,
    facts.surface,
    facts.setting,
    facts.remains,
  ]);
  const continuous =
    previous?.key === key &&
    Array.isArray(previous.times) &&
    seq > previous.seq &&
    at > previous.at &&
    at - previous.at < 45000 &&
    !previous.digests.includes(digest);
  const digests = continuous
    ? [...previous.digests.slice(-2), digest]
    : [digest];
  const times = continuous ? [...previous.times.slice(-2), at] : [at];
  const start = times[0];
  return {
    key,
    start,
    at,
    seq,
    digests,
    times,
    stable: digests.length >= 3 && at - start >= 8000 && at - start < 45000,
  };
}
