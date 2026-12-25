// A geometry proposal for near-rectangular light timber tops. No occupancy,
// dish or service state is ever inferred here. Detect the entire image anew.
export const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export function point([a, b, c, d], u, v) {
  return [0, 1].map(
    (i) =>
      (1 - v) * ((1 - u) * a[i] + u * b[i]) + v * ((1 - u) * d[i] + u * c[i]),
  );
}
export function contains(poly, p, inset = 0) {
  return poly.every(([x, y], i) => {
    const [r, b] = poly[(i + 1) % poly.length];
    return (
      (r - x) * (p[1] - y) - (b - y) * (p[0] - x) >=
      inset * Math.hypot(r - x, b - y)
    );
  });
}
export const corners = ([l, t, r, b]) => [
  [l, t],
  [r, t],
  [r, b],
  [l, b],
];
export const localQuad = (q, box) =>
  corners(box).map(([u, v]) => point(q, u, v));
export function shape(q) {
  const side = q.map((p, i) => distance(p, q[(i + 1) % 4]));
  return {
    center: point(q, 0.5, 0.5),
    side,
    width: (side[0] + side[2]) / 2,
    height: (side[1] + side[3]) / 2,
  };
}

// Vote for a long supported edge; isolated arms, place settings and small
// protrusions should not define the hull. Model either y=f(x) or x=f(y).
function edge(scan) {
  const a = [...scan];
  if (a.length < 24) return null;
  let best = [],
    cost = Infinity;
  for (let i = 0; i < a.length; i += 3)
    for (let j = i + 1; j < a.length; j += 3) {
      const [x, y] = a[i],
        [u, v] = a[j];
      if (Math.abs(x - u) < a.length * 0.22) continue;
      const slope = (y - v) / (x - u);
      if (Math.abs(slope) > 0.36) continue;
      const hits = [];
      let error = 0;
      for (const p of a) {
        const d = Math.abs(p[1] - y - slope * (p[0] - x));
        if (d <= 1.75) {
          hits.push(p);
          error += d;
        }
      }
      if (
        hits.length > best.length ||
        (hits.length === best.length && error < cost)
      ) {
        best = hits;
        cost = error;
      }
    }
  if (best.length < a.length * 0.23) return null;
  const xs = best.map((p) => p[0]);
  if (Math.max(...xs) - Math.min(...xs) < a.length * 0.3) return null;
  const mx = xs.reduce((s, x) => s + x, 0) / best.length;
  const mean = best.reduce((s, p) => s + p[1], 0) / best.length;
  const k =
    best.reduce((s, [x, y]) => s + (x - mx) * (y - mean), 0) /
    xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  return [k, mean - k * mx];
}
function quad(indices, w) {
  const scans = [new Map(), new Map(), new Map(), new Map()];
  function add(n, x, y) {
    const m = scans[n];
    if (!m.has(x) || (n < 2 ? m.get(x) > y : m.get(x) < y)) m.set(x, y);
  }
  for (const k of indices) {
    const x = k % w,
      y = Math.floor(k / w);
    add(0, x + 0.5, y);
    add(1, y + 0.5, x);
    add(2, x + 0.5, y + 1);
    add(3, y + 0.5, x + 1);
  }
  const [t, l, b, r] = scans.map(edge);
  if (!t || !l || !b || !r) return null;
  const cross = ([k, h], [m, c]) => {
    const x = (m * h + c) / (1 - k * m);
    return [x, k * x + h];
  };
  return [cross(t, l), cross(t, r), cross(b, r), cross(b, l)];
}
export function detectTables(rgb, w, h) {
  if (
    !(rgb instanceof Uint8Array) ||
    !Number.isSafeInteger(w) ||
    !Number.isSafeInteger(h) ||
    w < 64 ||
    h < 64 ||
    w * h > 4e6 ||
    rgb.length !== 3 * w * h
  )
    throw Error("画面格式无效");
  // Colour ratios, not a camera-specific intensity or a layout. Keep a
  // strict lower signal floor; clipped and nearly grey scenes are unsupported.
  const n = w * h,
    raw = new Uint8Array(n),
    mask = new Uint8Array(n);
  const histogram = new Uint32Array(256);
  let warm = 0;
  for (let k = 0; k < 3 * n; k += 3) {
    const r = rgb[k],
      g = rgb[k + 1],
      b = rgb[k + 2];
    if (
      g > 0.65 * r &&
      g < 0.9 * r &&
      b > 0.41 * r &&
      b < 0.74 * r &&
      g - b > 0.09 * r
    ) {
      histogram[r]++;
      warm++;
    }
  }
  // Estimate the bright surface level afresh so dark wood uprights
  // or seats are not joined to a lit tabletop by closing.
  let level = 255,
    count = 0;
  while (level > 0 && (count += histogram[level]) < 0.25 * warm) level--;
  for (let i = 0; i < n; i++) {
    const r = rgb[3 * i],
      g = rgb[3 * i + 1],
      b = rgb[3 * i + 2];
    if (
      r > 90 &&
      g > 0.63 * r &&
      g < 0.9 * r &&
      b > 0.39 * r &&
      b < 0.735 * r &&
      g - b > 0.092 * r
    )
      raw[i] = 1;
  }
  for (let i = w + 1; i < n - w - 1; i++) {
    if (i % w === 0 || i % w === w - 1) continue;
    let votes = 0;
    for (let y = i - w; y <= i + w; y += w)
      votes += raw[y - 1] + raw[y] + raw[y + 1];
    mask[i] = +(votes >= 5);
  }
  // Close narrow breaks across a rim before measuring its edge support.
  // A gap of eight pixels (minimum between authorized regions) stays open.
  const clean = mask.slice();
  for (const step of [1, w]) {
    for (let k = 0; k < n; k++) {
      if (!clean[k]) continue;
      for (let gap = 1; gap <= 6; gap++) {
        const end = k + (gap + 1) * step;
        if (
          !clean[end] ||
          (step === 1 && Math.floor(end / w) !== Math.floor(k / w))
        )
          continue;
        for (let j = k + step; j < end; j += step) mask[j] = 1;
        break;
      }
    }
  }
  const proposals = [];
  for (let start = 0; start < n; start++) {
    if (!mask[start]) continue;
    const list = [start];
    mask[start] = 0;
    for (let j = 0; j < list.length; j++) {
      const i = list[j];
      for (const k of [i + 1, i - 1, i + w, i - w]) {
        if (mask[k]) {
          mask[k] = 0;
          list.push(k);
        }
      }
    }
    if (list.length < Math.max(650, 0.007 * n) || list.length > 0.35 * n)
      continue;
    const core = list.filter((k) => {
      const r = rgb[3 * k];
      return (
        clean[k] &&
        r > 0.7 * level &&
        rgb[3 * k + 1] > 0.68 * r &&
        rgb[3 * k + 2] > 0.45 * r
      );
    });
    if (core.length < 650) continue;
    // Thin chair rails are connected by the permissive colour mask,
    // but lack contiguous surface support on both axes.
    const dense = core.filter((k) => {
      let count = 0;
      for (let v = -3; v <= 3; v++)
        for (let u = -3; u <= 3; u++) {
          const i = k + w * v + u;
          if (
            clean[i] &&
            rgb[3 * i] > 0.7 * level &&
            rgb[3 * i + 1] > 0.68 * rgb[3 * i] &&
            rgb[3 * i + 2] > 0.45 * rgb[3 * i]
          )
            count++;
        }
      return count >= 25;
    });
    const q = quad(dense, w);
    if (!q) continue;
    const { center, width, height, side } = shape(q);
    if (
      !contains(q, center, 16) ||
      Math.min(...side) < 36 ||
      width / height < 0.55 ||
      width / height > 2.1 ||
      width * height > n * 0.35 ||
      q.some(([x, y]) => x < 1 || y < 1 || x > w - 1 || y > h - 1)
    )
      continue;
    let supported = 0;
    for (const k of core)
      if (contains(q, [(k % w) + 0.5, Math.floor(k / w) + 0.5])) supported++;
    const coverage = supported / (width * height);
    if (coverage < 0.28 || supported / core.length < 0.62) continue;
    proposals.push({ quad: q, coverage, center, width, height, side });
  }
  // Dishes can isolate a patch of the same surface within its outer rim.
  return proposals.filter(
    (a) =>
      !proposals.some(
        (b) =>
          a !== b &&
          b.width * b.height > 3 * a.width * a.height &&
          a.quad.every((p) => contains(b.quad, p, -3)),
      ),
  );
}
