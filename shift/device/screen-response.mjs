// Server-only, one-use photometric calibration for the controlled V2 seat.
// The checkerboards precede the restaurant pair. No seat or model data is
// accepted as a calibration target. Nothing here transforms the outgoing JPEG.
const pending = new WeakMap();
const axes = [0, 1, 2];
const knots = [0, 42, 85, 128, 170, 213, 255];
const validation = [19, 61, 106, 149, 192, 232, 245];
const reject = () => {
  throw Error("独立灰阶或机位不可信，请重新标定");
};
const mean = (a) => a.reduce((s, n) => s + n, 0) / a.length;
const median = (a) => a.toSorted((p, q) => p - q)[a.length >> 1];
export function neutralAt(col, row, holdout) {
  return holdout
    ? validation[(5 * col + 3 * row + 4) % 7]
    : knots[(3 * col + 2 * row) % 7];
}
function samples(data, w, h, holdout) {
  if (!Buffer.isBuffer(data) || data.length !== w * h * 3) reject();
  const points = [];
  for (let y = 0; y < 12; y++)
    for (let x = 0; x < 7; x++) {
      const col = Math.floor(((x + 0.5) * w) / 7),
        row = Math.floor(((y + 0.5) * h) / 12);
      const channels = axes.map((c) => {
        const v = [];
        for (let j = row - 4; j < row + 4; j++)
          for (let i = col - 4; i < col + 4; i++)
            v.push(data[3 * (w * j + i) + c]);
        const a = mean(v);
        if (Math.sqrt(mean(v.map((z) => (z - a) ** 2))) > 9) reject();
        return a;
      });
      if (Math.max(...channels) - Math.min(...channels) > 36) reject();
      points.push({ input: neutralAt(x, y, holdout), channels });
    }
  return points;
}
export function measureScreenResponse({ first, second, region }) {
  if (
    !Array.isArray(region) ||
    region.length !== 4 ||
    !region.every(Number.isInteger)
  )
    reject();
  const [x, y, r, b] = region,
    w = r - x,
    h = b - y;
  if (
    w !== 154 ||
    h !== 268 ||
    x < 0 ||
    y < 0 ||
    r > 640 ||
    b > 480 ||
    !/^[a-f0-9]{64}$/.test(first.device) ||
    first.device !== second.device ||
    !Number.isSafeInteger(first.at) ||
    !Number.isSafeInteger(second.at) ||
    second.at <= first.at ||
    second.at - first.at > 30000
  )
    reject();
  const train = samples(first.rgb, w, h, false);
  const curves = axes.map((c) =>
    knots.map((v) =>
      median(train.filter((p) => p.input === v).map((p) => p.channels[c])),
    ),
  );
  const lut = curves.map((curve) => {
    if (curve[0] > 85 || curve[6] < 176 || curve[6] - curve[0] < 116) reject();
    for (let j = 1; j < 7; j++) {
      const step = curve[j] - curve[j - 1];
      if (step < 5 || step > 72) reject();
    }
    return Array.from({ length: 256 }, (_, n) => {
      const i = knots.findIndex((k) => k >= n);
      return i === 0
        ? curve[0]
        : curve[i - 1] +
            ((curve[i] - curve[i - 1]) * (n - knots[i - 1])) /
              (knots[i] - knots[i - 1]);
    });
  });
  // Independent order and intermediate tones. Never learn from this split.
  const held = samples(second.rgb, w, h, true);
  const errors = [train, held].map((rows) => {
    const e = rows.flatMap((p) =>
      axes.map((c) => Math.abs(lut[c][p.input] - p.channels[c])),
    );
    const avg = mean(e),
      peak = Math.max(...e);
    if (avg > 12 || peak > 32) reject();
    return { avg, peak };
  });
  const profile = Object.freeze({ errors, curves });
  pending.set(profile, {
    at: second.at,
    device: first.device,
    region: region.slice(),
    lut,
  });
  return profile;
}
export function bindScreenResponse(
  profile,
  { device, at, regions, purposes, source },
) {
  const m = pending.get(profile);
  pending.delete(profile);
  if (
    !m ||
    source !== "controlled-v2" ||
    device !== m.device ||
    !Number.isSafeInteger(at) ||
    at <= m.at ||
    at - m.at > 90000 ||
    JSON.stringify(regions) !== JSON.stringify({ T01: m.region }) ||
    JSON.stringify(purposes) !== '{"T01":"seat"}'
  )
    reject();
  return Object.freeze({
    predict(ref) {
      const out = Buffer.alloc(ref.length);
      for (let i = 0; i < out.length; i++)
        out[i] = Math.round(m.lut[i % 3][ref[i]]);
      return out;
    },
  });
}

// Independent of the RGB error gates. Strong local changes on otherwise
// uniform borders cannot be averaged away by downsampling to 48 x 48.
export function nativeStructure(actual, ref, w, h) {
  if (actual.length !== 3 * w * h || ref.length !== actual.length) return false;
  for (let top = 0; top < h; top += 4)
    for (let left = 0; left < w; left += 4) {
      let excess = 0,
        n = 0;
      for (let y = top; y < Math.min(top + 4, h); y++)
        for (let x = left; x < Math.min(left + 4, w); x++) {
          const i = (y * w + x) * 3;
          for (let c = 0; c < 3; c++) {
            const a = actual[i + c];
            let lo = ref[i + c],
              hi = lo;
            for (let j = Math.max(0, y - 3); j <= Math.min(h - 1, y + 3); j++)
              for (
                let k = Math.max(0, x - 3);
                k <= Math.min(w - 1, x + 3);
                k++
              ) {
                const z = ref[(j * w + k) * 3 + c];
                lo = Math.min(lo, z);
                hi = Math.max(hi, z);
              }
            const delta = Math.max(0, lo - a, a - hi);
            if (delta > 72) return false;
            excess += delta;
            n++;
          }
        }
      if (excess > 24 * n) return false;
    }
  return true;
}
export function texture(actual, ref) {
  let xx = 0,
    yy = 0,
    xy = 0;
  for (let j = 0; j < 46; j++)
    for (let i = 0; i < 46; i++) {
      const k = 3 * (j * 48 + i);
      for (const d of [6, 288]) {
        const x =
          actual[k] -
          actual[k + d] +
          (actual[k + 1] - actual[k + d + 1]) +
          (actual[k + 2] - actual[k + d + 2]);
        const y =
          ref[k] -
          ref[k + d] +
          (ref[k + 1] - ref[k + d + 1]) +
          (ref[k + 2] - ref[k + d + 2]);
        xx += x * x;
        yy += y * y;
        xy += x * y;
      }
    }
  return xy > 0 && xy >= 0.72 * Math.sqrt(xx * yy);
}
