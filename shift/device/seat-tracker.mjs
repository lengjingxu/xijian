// Fixed framing: authorize the entire right-hand chair and the left table edge.
// Do not infer a vacancy from missing boxes or use table contents as evidence.
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
const spread = (a) => {
  const m = mean(a);
  return Math.sqrt(mean(a.map((x) => (x - m) ** 2)));
};
const corr = (a, b) => {
  const m = mean(a),
    n = mean(b);
  return (
    mean(a.map((x, i) => (x - m) * (b[i] - n))) / (spread(a) * spread(b) || 1)
  );
};
const parts = ["back", "seat", "edge"];
const perPart = (fn) => Object.fromEntries(parts.map((k) => [k, fn(k)]));
const inside = ([p, l, t, r, b]) =>
  p >= 0.45 &&
  (l + r) / 2 >= 0.42 &&
  (l + r) / 2 <= 0.88 &&
  t < 0.465 &&
  b >= 0.53 &&
  b - t > 0.36;
// Compute the changed fraction of each part inside the same detected body.
// Compensate exposure with the fixed table edge. Require separate support
// above and below the seat line, not an arbitrary change within a person box.
function foreground(f, ref, box) {
  const [p, l, t, r, b] = box;
  const light = mean(f.edge) - mean(ref.edge);
  // A torso and a whole-body rectangle have different geometric centers.
  // Track the changed chair cells in native coordinates across both views.
  let sumX = 0,
    count = 0;
  function fraction(key, columns, x, y, w, h, rows) {
    let changed = 0;
    for (let j = 0; j < rows; j++)
      for (let i = 0; i < columns; i++) {
        const u = x + (w * (i + 0.5)) / columns,
          v = y + (h * (j + 0.5)) / rows;
        const k = j * columns + i;
        if (
          u >= l &&
          u <= r &&
          v >= t &&
          v <= b &&
          Math.abs(f[key][k] - ref[key][k] - light) > 24
        ) {
          sumX += u;
          count++;
          changed++;
        }
      }
    return changed / (columns * rows);
  }
  return {
    boxCenter: (l + r) / 2,
    confidence: p,
    back: fraction("back", 14, 0.51, 0.22, 0.38, 0.34, 10),
    seat: fraction("seat", 12, 0.53, 0.55, 0.32, 0.35, 12),
    center: count ? sumX / count : null,
  };
}
export function seatTracker() {
  let ref = null,
    history = [],
    established = false,
    lastAt = -1;
  const seen = new Set();
  return ({ response: v, features: f, digest }, at) => {
    if (
      !Number.isSafeInteger(at) ||
      at <= lastAt ||
      !digest ||
      seen.has(digest)
    )
      throw Error("拒绝复用座位画面");
    const boxes = [v.full, v.mirrorFull, v.upper, v.mirrorUpper];
    if (
      !Number.isFinite(v.people) ||
      v.people < 0 ||
      v.people > 1 ||
      !Number.isInteger(v.joints) ||
      typeof v.upright !== "boolean" ||
      !boxes.every(
        (a) =>
          Array.isArray(a) &&
          a.every((b) => b.length === 5 && b.every(Number.isFinite)),
      )
    )
      throw Error("人体证据不完整");
    seen.add(digest);
    lastAt = at;
    const body = [...v.full, ...v.mirrorFull].some(inside),
      upper = [...v.upper, ...v.mirrorUpper].some(inside);
    const texture = perPart((k) => spread(f[k]));
    const good = texture.back >= 18 && texture.seat >= 15 && texture.edge >= 14;
    const scores = ref && perPart((k) => corr(f[k], ref[k]));
    const clear =
      !v.upright &&
      boxes.every((a) => !a.length) &&
      v.joints < 5 &&
      v.people < 0.4;
    const anchored = scores && scores.edge > 0.85;
    const support =
      ref &&
      boxes
        .flat()
        .filter(inside)
        .map((box) => foreground(f, ref, box))
        .find((x) => x.back >= 0.4 && x.seat >= 0.5);
    let kind = "unknown";
    if (!good) kind = "occluded";
    else if (!ref && clear) kind = "reference";
    else if (anchored && clear && scores.back > 0.9 && scores.seat > 0.9)
      kind = "empty";
    else if (
      anchored &&
      !v.upright &&
      (body || upper) &&
      v.people >= 0.5 &&
      support &&
      boxes.every((a) => a.length <= 1) &&
      scores.back < 0.75 &&
      scores.seat < 0.75
    )
      kind = "occupied";
    const prev = history.at(-1);
    if (prev && (prev.kind !== kind || at - prev.at > 45000)) history = [];
    history.push({ kind, at, f, digest, support });
    history = history.slice(-3);
    const span = at - history[0].at;
    const stable =
      history.length === 3 &&
      span >= 8000 &&
      span <= 45000 &&
      history.every(
        ({ f: a, support: prior }) =>
          (kind !== "occupied" ||
            Math.abs(prior.center - support.center) < 0.12) &&
          parts.every(
            (k) => corr(a[k], f[k]) > (kind === "occupied" ? 0.8 : 0.9),
          ),
      );
    if (kind === "reference" && stable)
      ref = perPart((k) =>
        f[k].map((_, i) => mean(history.map((x) => x.f[k][i]))),
      );
    const seated =
      stable && kind === "occupied"
        ? true
        : stable && kind === "empty" && established
          ? false
          : null;
    if (seated === true) established = true;
    return {
      facts: { visible: seated !== null, seated, remains: null },
      detail: {
        kind,
        good,
        body,
        upper,
        referenceReady: !!ref,
        established,
        scores,
        texture,
        support,
        count: history.length,
        span,
        stable,
        evidence: history.map((x) => ({ at: x.at, digest: x.digest })),
      },
    };
  };
}
