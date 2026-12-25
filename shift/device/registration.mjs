// Estimate one similarity relative to the immutable enrollment. No chaining.
import { distance } from "./table-contours.mjs";
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
export function landmarkReference(pixels, w, h, boxes) {
  if (!Array.isArray(boxes) || boxes.length < 3 || boxes.length > 8)
    throw Error("至少需要三处独立固定参照");
  const features = (step) =>
    boxes.map(([x, y, r, b]) => {
      const p = [Math.floor((x + r) / 2), Math.floor((y + b) / 2)];
      const data = [];
      for (let j = -13; j <= 13; j += step)
        for (let i = -13; i <= 13; i += step)
          data.push(pixels[(p[1] + j) * w + p[0] + i]);
      const m = mean(data),
        sd = Math.sqrt(mean(data.map((v) => (v - m) ** 2)));
      if (!(sd >= 15)) throw Error("参照纹理不足");
      return { p, unit: data.map((v) => (v - m) / sd / data.length) };
    });
  const refs = features(2);
  let spread = 0;
  for (const { p: a } of refs)
    for (const { p: b } of refs)
      for (const { p: c } of refs)
        spread = Math.max(
          spread,
          Math.abs(
            (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
          ),
        );
  if (spread < w * h * 0.08) throw Error("请分散布置固定参照");
  return { sparse: refs, dense: features(1) };
}
function locate({ p, unit }, data, w, h, step) {
  const radius = Math.ceil(17 + 0.16 * distance(p, [w / 2, h / 2]));
  const hits = [];
  function score(x, y) {
    let s = 0,
      q = 0,
      t = 0,
      n = 0;
    for (let j = y - 13; j <= y + 13; j += step)
      for (let i = j * w + x - 13; i <= j * w + x + 13; i += step) {
        const v = data[i];
        s += v;
        q += v * v;
        t += v * unit[n++];
      }
    const sd = Math.sqrt(q / n - (s / n) ** 2);
    return sd >= 15 ? t / sd : -1;
  }
  let peak = -1,
    pos;
  for (
    let y = Math.max(14, p[1] - radius);
    y <= Math.min(h - 15, p[1] + radius);
    y++
  )
    for (
      let x = Math.max(14, p[0] - radius);
      x <= Math.min(w - 15, p[0] + radius);
      x++
    ) {
      const n = score(x, y);
      if (n > peak) {
        peak = n;
        pos = [x, y];
      }
      if (n > 0.6) hits.push({ x, y, n });
    }
  if (
    peak < 0.68 ||
    hits.some((z) => z.n >= peak - 0.075 && distance(pos, [z.x, z.y]) > 5)
  )
    throw Error("固定参照缺失或多解，请复标");
  if (peak >= 1 - 1e-10) return pos;
  const [x, y] = pos;
  const refine = (a, b) =>
    a + b < 2 * peak
      ? Math.max(-0.5, Math.min(0.5, (a - b) / (2 * (a + b - 2 * peak))))
      : 0;
  return [
    x + refine(score(x - 1, y), score(x + 1, y)),
    y + refine(score(x, y - 1), score(x, y + 1)),
  ];
}
function sample(buf, w, h, x, y) {
  const i = Math.floor(x),
    j = Math.floor(y),
    a = x - i,
    b = y - j,
    k = j * w + i;
  if (i < 0 || i + 1 >= w || j < 0 || j + 1 >= h)
    throw Error("参照越界，请复标");
  return (
    (1 - b) * ((1 - a) * buf[k] + a * buf[k + 1]) +
    b * ((1 - a) * buf[k + w] + a * buf[k + w + 1])
  );
}
export function registerView(refs, pixels, w, h) {
  // Keep all original landmark checks. Inspect every pixel as well, so an
  // even/odd ambiguity on the sparse lattice cannot silently move the crop.
  const a = fit(refs.sparse, pixels, w, h, 2);
  const b = fit(refs.dense, pixels, w, h, 1);
  const disagreement = Math.max(
    ...[
      [0, 0],
      [w, 0],
      [w, h],
      [0, h],
    ].map((p) => distance(a.project(p), b.project(p))),
  );
  if (!(disagreement <= 1.5)) throw Error("参照采样结果不一致，请复标");
  b.metrics.disagreement = disagreement;
  return b;
}
function fit(refs, pixels, w, h, step) {
  const targets = refs.map((ref) => locate(ref, pixels, w, h, step));
  const centroid = (ps) => [0, 1].map((i) => mean(ps.map((p) => p[i])));
  const [x, y] = centroid(refs.map((r) => r.p)),
    [u, v] = centroid(targets);
  let d = 0,
    a = 0,
    b = 0;
  for (const [i, { p }] of refs.entries()) {
    const dx = p[0] - x,
      dy = p[1] - y,
      du = targets[i][0] - u,
      dv = targets[i][1] - v;
    d += dx * dx + dy * dy;
    a += dx * du + dy * dv;
    b += dx * dv - dy * du;
  }
  a /= d;
  b /= d;
  const project = ([i, j]) => [
    u + (i - x) * a - (j - y) * b,
    v + (j - y) * a + (i - x) * b,
  ];
  const center = project([w / 2, h / 2]),
    dx = center[0] - w / 2,
    dy = center[1] - h / 2;
  const scale = Math.hypot(a, b),
    degrees = (Math.atan2(b, a) * 180) / Math.PI;
  const residual = Math.max(
    ...refs.map(({ p }, i) => distance(project(p), targets[i])),
  );
  if (!(
    scale >= 0.9 &&
    scale <= 1.1 &&
    Math.abs(degrees) <= 3 &&
    Math.max(Math.abs(dx), Math.abs(dy)) <= 15 &&
    residual <= 1.5
  ))
    throw Error("多个参照不一致或移动超限，请复标");
  // A point estimate just inside a limit is insufficient. If each fitted
  // landmark has positional error <= e, the induced complex slope error
  // is bounded by e * sum(radius) / sum(radius^2). Use the worst observed
  // residual as a veto, not as proof that systematic errors are absent.
  const error =
    (residual * refs.reduce((sum, { p }) => sum + distance(p, [x, y]), 0)) / d;
  const angular = (Math.asin(error / scale) * 180) / Math.PI;
  const shift = residual + error * distance([x, y], [w / 2, h / 2]);
  if (!(
    scale - error >= 0.9 &&
    scale + error <= 1.1 &&
    Math.abs(degrees) + angular <= 3 &&
    Math.max(Math.abs(dx), Math.abs(dy)) + shift <= 15
  ))
    throw Error("参照偏差可能跨越移动上限，请复标");
  // Verify every patch after registration, including illumination/texture.
  let minScore = 1;
  for (const { p, unit } of refs) {
    const values = [];
    for (let j = -13; j <= 13; j += step)
      for (let i = -13; i <= 13; i += step)
        values.push(sample(pixels, w, h, ...project([p[0] + i, p[1] + j])));
    const m = mean(values),
      sd = Math.sqrt(mean(values.map((v) => (v - m) ** 2)));
    const score = unit.reduce((s, t, i) => s + (t * (values[i] - m)) / sd, 0);
    if (!(sd >= 15 && score >= 0.9)) throw Error("参照复核失败，请复标");
    minScore = Math.min(minScore, score);
  }
  return {
    project,
    metrics: {
      dx,
      dy,
      scale,
      degrees,
      residual,
      minScore,
      margin: { scale: error, degrees: angular, translation: shift },
    },
  };
}
