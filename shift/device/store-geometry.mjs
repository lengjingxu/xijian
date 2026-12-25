// Store policy has no HTTP, capture or model capability. It returns only
// geometry for an offline survey. A survey grant is not a controlled V2 grant.
import { randomUUID } from "node:crypto";
import { hash } from "../../edge-runtime/device.mjs";
import { landmarkReference, registerView } from "./registration.mjs";
import {
  detectTables,
  distance,
  contains,
  shape,
  point,
  corners,
  localQuad,
} from "./table-contours.mjs";

const W = 640,
  H = 480,
  ttl = 120000;
export const storeSource = "store-layout-v1";
function reject(msg) {
  throw Error(msg + "，请复标");
}
const outside = (q) =>
  q.some(([x, y]) => !(x >= 0 && y >= 0 && x <= W && y <= H));
// A gap along any separating axis is sufficient. Avoid overlapping
// approvals even when the two crops within them happen to be small.
function separate(a, b, gap = 8) {
  return [a, b].some((p, i) =>
    p.some(([x, y], j) => {
      const [r, t] = p[(j + 1) % 4];
      return (i ? a : b).every(
        ([u, v]) =>
          (r - x) * (v - y) - (t - y) * (u - x) <=
          -gap * Math.hypot(r - x, t - y),
      );
    }),
  );
}
function luma(rgb) {
  const y = new Uint8Array(W * H);
  for (let i = 0; i < y.length; i++)
    y[i] = (77 * rgb[i * 3] + 150 * rgb[i * 3 + 1] + 29 * rgb[i * 3 + 2]) >> 8;
  return y;
}
// A low-resolution texture witness tied to the detected surface, invariant
// to a common affine change of illumination. A mismatch can only veto.
function witness(y, quad) {
  const grid = [];
  for (let j = 0; j < 8; j++)
    for (let i = 0; i < 8; i++) {
      let sum = 0;
      for (let v = 0; v < 4; v++)
        for (let u = 0; u < 4; u++) {
          const [x, t] = point(
            quad,
            (i * 4 + u + 0.5) / 32,
            (j * 4 + v + 0.5) / 32,
          );
          sum += y[Math.floor(t) * W + Math.floor(x)];
        }
      grid.push(sum / 16);
    }
  const avg = grid.reduce((s, v) => s + v, 0) / grid.length;
  return grid.map((v) => (v - avg) / Math.max(60, avg));
}
const delta = (a, b) => a.map((v, i) => Math.abs(v - b[i]));
function difference(a, b) {
  const d = delta(a, b);
  return {
    mean: d.reduce((s, v) => s + v, 0) / d.length,
    peak: Math.max(...d),
  };
}
function checkReferences(boxes) {
  if (!Array.isArray(boxes) || boxes.length < 3 || boxes.length > 8)
    reject("需多处固定参照");
  const polys = [];
  for (const box of boxes) {
    if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isInteger))
      reject("无效参照");
    const [x, y, r, b] = box,
      poly = corners(box);
    if (
      r - x < 32 ||
      b - y < 32 ||
      outside(poly) ||
      polys.some((p) => !separate(p, poly))
    )
      reject("参照越界或重合");
    polys.push(poly);
  }
  if (boxes.reduce((s, [x, y, r, b]) => s + (r - x) * (b - y), 0) > 0.1 * W * H)
    reject("参照过大");
  return polys;
}
function regionFor(q, purpose, box) {
  if (
    !Array.isArray(box) ||
    box.length !== 4 ||
    !Array.from(box).every(Number.isFinite)
  )
    reject("缺少局部授权");
  const [l, t, r, b] = box;
  if (!(l < r && t < b && l >= -1 && r <= 2 && t >= -1 && b <= 2))
    reject("无效局部授权");
  const inside = l >= 0 && r <= 1 && t >= 0 && b <= 1;
  const beside =
    r <= 0 || l >= 1
      ? t >= 0 && b <= 1
      : (b <= 0 || t >= 1) && l >= 0 && r <= 1;
  if (!((purpose === "table" && inside) || (purpose === "seat" && beside)))
    reject("桌心与座位必须独立");
  const poly = localQuad(q, box),
    c = point(poly, 0.5, 0.5);
  if (
    outside(poly) ||
    shape(poly).width * shape(poly).height > 0.35 * W * H ||
    !contains(poly, c, 16) ||
    (purpose === "seat" && !separate(q, poly))
  )
    reject("授权越界或串区");
  return poly;
}
// Center follows this table. All four output corners must be inset from
// BOTH the immutable physical grant and this frame's independent detection.
function innerBox(local, physical, uncertainty = 0) {
  const {
    center: [x, y],
    width: w,
    height: h,
  } = shape(local);
  for (let f = 1; f >= 0.2; f -= 0.02) {
    const r = [
      Math.ceil((x - (f * w) / 2) / 2) * 2,
      Math.ceil((y - (f * h) / 2) / 2) * 2,
      Math.floor((x + (f * w) / 2) / 2) * 2,
      Math.floor((y + (f * h) / 2) / 2) * 2,
    ];
    const area = (r[2] - r[0]) * (r[3] - r[1]);
    if (r[2] - r[0] < 32 || r[3] - r[1] < 32) return null;
    if (
      area <= W * H * 0.35 &&
      corners(r).every(
        (p) => contains(local, p, 5) && contains(physical, p, 5 + uncertainty),
      )
    )
      return r;
  }
  return null;
}
function geometryMatch(current, target) {
  const q = shape(target);
  const ratio =
    distance(q.center, current.center) / Math.min(q.width, q.height);
  const deviation = Math.max(
    ...q.side.map((d, i) => Math.abs(current.side[i] / d - 1)),
  );
  const angle = Math.abs(
    Math.atan2(
      current.quad[1][1] - current.quad[0][1],
      current.quad[1][0] - current.quad[0][0],
    ) - Math.atan2(target[1][1] - target[0][1], target[1][0] - target[0][0]),
  );
  return ratio <= 0.25 && deviation <= 0.16 && angle <= 0.12;
}
function consistentNeighbors(a, b) {
  const vec = ([x, y], [r, t]) => [r - x, t - y];
  const v = vec(a.expected, b.expected),
    u = vec(a.candidate.center, b.candidate.center);
  const scale = Math.hypot(...v) * Math.hypot(...u);
  return (
    scale > 0 &&
    v[0] * u[0] + v[1] * u[1] > 0.965 * scale &&
    Math.abs(Math.hypot(...u) / Math.hypot(...v) - 1) < 0.19 &&
    separate(a.candidate.quad, b.candidate.quad)
  );
}
function enroll(rgb, y, refs, bindings) {
  const candidates = detectTables(rgb, W, H),
    used = new Set(),
    ids = new Set(),
    reserved = [...refs];
  if (!Array.isArray(bindings) || !bindings.length || bindings.length > 8)
    reject("缺少已确认布局");
  return bindings.map(({ id, seed, purpose, region }) => {
    if (
      typeof id !== "string" ||
      !/^T0[1-8]$/.test(id) ||
      ids.has(id) ||
      !Array.isArray(seed) ||
      seed.length !== 2 ||
      !seed.every((v) => Number.isFinite(v) && v > 0 && v < 1)
    )
      reject("桌号或确认点无效");
    ids.add(id);
    const list = candidates.filter((c) =>
      contains(c.quad, [seed[0] * W, seed[1] * H], 5),
    );
    if (list.length !== 1 || used.has(list[0])) reject("须逐桌确认唯一轮廓");
    const self = list[0],
      q = self.quad;
    used.add(self);
    const area = regionFor(q, purpose, region);
    if (
      !innerBox(area, area) ||
      reserved.some((a) => !separate(a, area)) ||
      refs.some((a) => !separate(a, q)) ||
      candidates.some(
        (other) =>
          other !== self &&
          (!separate(other.quad, q) || !separate(other.quad, area)),
      )
    )
      reject("参照或桌区间距不足");
    reserved.push(area);
    return {
      id,
      quad: q,
      purpose,
      region: [...region],
      area,
      baseline: areaDigest(rgb, innerBox(area, area)),
      print: witness(y, q),
      coverage: self.coverage,
      areaPrint: witness(y, area),
    };
  });
}
function areaDigest(rgb, [x, y, r, b]) {
  const bytes = Buffer.alloc((r - x) * (b - y) * 3);
  for (let j = y; j < b; j++)
    rgb.copy(bytes, (j - y) * (r - x) * 3, (j * W + x) * 3, (j * W + r) * 3);
  const digest = hash(bytes);
  bytes.fill(0);
  return digest;
}
function associate(layout, rgb, y, view, previous) {
  const candidates = detectTables(rgb, W, H);
  for (const c of candidates) c.print = witness(y, c.quad);
  const matches = [];
  const refused = {};
  const deny = (id, reason) => {
    refused[id] = reason + "，暂停本桌并复核";
  };
  for (const row of layout) {
    const { id } = row,
      expected = row.quad.map(view.project),
      base = shape(expected);
    if (outside(expected)) {
      deny(id, "桌面越界");
      continue;
    }
    const list = candidates.filter((c) => geometryMatch(c, expected));
    if (list.length !== 1) {
      deny(id, "轮廓缺失或对应不唯一");
      continue;
    }
    const c = list[0],
      d = difference(c.print, row.print);
    const ambiguous =
      candidates.some(
        (o) => o !== c && difference(o.print, row.print).mean <= d.mean + 0.022,
      ) ||
      layout.some(
        (other) =>
          other !== row &&
          difference(c.print, other.print).mean <= d.mean + 0.022,
      );
    if (
      ambiguous ||
      d.mean > 0.102 ||
      d.peak > 0.52 ||
      Math.abs(row.coverage - c.coverage) > 0.14
    ) {
      deny(id, "桌形或纹理发生遮挡、换位或歧义");
      continue;
    }
    const last = previous.get(id);
    const relative = c.center.map(
      (v, i) => (v - base.center[i]) / Math.min(base.width, base.height),
    );
    if (last && distance(relative, last) > 0.22) {
      deny(id, "桌位跳变");
      continue;
    }
    const physical = row.area.map(view.project),
      local = localQuad(c.quad, row.region);
    const crop = innerBox(
      local,
      physical,
      view.metrics.residual + view.metrics.disagreement,
    );
    if (
      !crop ||
      outside(local) ||
      outside(physical) ||
      shape(local).width * shape(local).height > W * H * 0.35 ||
      (row.purpose === "seat" && !separate(local, c.quad)) ||
      candidates.some(
        (o) =>
          o !== c &&
          (!separate(c.quad, o.quad) ||
            !separate(local, o.quad) ||
            !separate(physical, o.quad)),
      )
    ) {
      deny(id, "裁区越界、串桌或余量不足");
      continue;
    }
    const localDelta = difference(witness(y, local), row.areaPrint);
    if (localDelta.peak > 0.55 || localDelta.mean > 0.12) {
      deny(id, "授权区域纹理不确定");
      continue;
    }
    matches.push({
      id,
      candidate: c,
      expected: base.center,
      relative,
      local,
      crop,
      physical,
      purpose: row.purpose,
    });
  }
  for (const a of matches)
    for (const b of matches) {
      if (a === b) continue;
      if (
        a.candidate === b.candidate ||
        !consistentNeighbors(a, b) ||
        !separate(a.local, b.local) ||
        !separate(a.local, b.physical)
      ) {
        deny(a.id, "邻桌关系冲突");
        deny(b.id, "邻桌关系冲突");
      }
    }
  return {
    matches: matches.filter((m) => !refused[m.id]),
    refused,
    detected: candidates.length,
  };
}

// There is no "use store mode" boolean on the live server. This capability
// is scoped to one explicit layout revision and one local frame source.
export function createStoreSurvey({
  device,
  version,
  source,
  read,
  clock = Date.now,
}) {
  if (
    source !== storeSource ||
    typeof read !== "function" ||
    typeof device !== "string" ||
    !device ||
    typeof version !== "string" ||
    !version
  )
    reject("缺少门店机位及版本");
  let session = null,
    busy = false,
    lastAt = -1;
  const current = (s) => {
    const now = clock();
    if (
      !s ||
      session !== s ||
      !Number.isSafeInteger(now) ||
      now < s.start ||
      now >= s.until
    ) {
      if (s === session) session = null;
      reject("授权失效");
    }
  };
  const revoke = () => {
    session = null;
  };
  async function take(s) {
    current(s);
    if (busy) reject("采样冲突");
    busy = true;
    try {
      const frame = await read();
      current(s);
      const { rgb, at, digest } = frame;
      if (
        frame.source !== source ||
        frame.device !== device ||
        frame.version !== version ||
        frame.width !== W ||
        frame.height !== H ||
        !Number.isSafeInteger(at) ||
        at < (s.approvedAt ?? s.start) ||
        at <= lastAt ||
        clock() < at ||
        clock() - at > 15000 ||
        !Buffer.isBuffer(rgb) ||
        rgb.length !== W * H * 3 ||
        hash(rgb) !== digest
      )
        reject("来源、帧或机位版本不符");
      lastAt = at;
      return { rgb: Buffer.from(rgb), y: luma(rgb), digest, at };
    } finally {
      busy = false;
    }
  }
  async function start({ confirmed, anchors, bindings }) {
    if (confirmed !== true || busy) reject("请先确认门店布局");
    const s = (session = {
      start: clock(),
      until: clock() + ttl,
      token: randomUUID(),
      previous: new Map(),
      pending: new Map(),
    });
    try {
      const settings = structuredClone({ anchors, bindings });
      const fixed = checkReferences(settings.anchors);
      const a = await take(s);
      current(s);
      s.refs = landmarkReference(a.y, W, H, settings.anchors);
      registerView(s.refs, a.y, W, H);
      s.layout = enroll(a.rgb, a.y, fixed, settings.bindings);
      s.baseline = a.digest;
      s.fixed = fixed;
      return {
        token: s.token,
        source,
        device,
        version,
        baseline: a.digest,
        contours: structuredClone(
          s.layout.map(({ id, quad, purpose, area }) => ({
            id,
            quad,
            purpose,
            area,
          })),
        ),
      };
    } catch (e) {
      if (session === s) revoke();
      throw e;
    }
  }
  async function inspect(token, review) {
    const s = session;
    current(s);
    if (
      busy ||
      s.token !== token ||
      Boolean(s.review) === review ||
      (!review && !s.approved)
    )
      reject("需核对当前来源和授权");
    try {
      s.latest = null;
      const f = await take(s);
      current(s);
      const view = registerView(s.refs, f.y, W, H);
      if (s.fixed.some((q) => outside(q.map(view.project))))
        reject("固定参照越界");
      const { matches, refused, detected } = associate(
        s.layout,
        f.rgb,
        f.y,
        view,
        s.previous,
      );
      const tables = {};
      for (const row of s.layout)
        if (refused[row.id]) {
          s.pending.set(row.id, null);
          s.previous.delete(row.id);
        }
      for (const {
        id,
        relative,
        candidate,
        local,
        crop,
        physical,
        purpose,
      } of matches) {
        if (s.fixed.some((q) => !separate(q.map(view.project), local)))
          reject("参照与区域相交");
        const digest = areaDigest(f.rgb, crop);
        if (review && digest === s.layout.find((row) => row.id === id).baseline)
          reject("本桌缺少独立复核帧");
        if (s.pending.has(id)) {
          const last = s.pending.get(id);
          if (
            !last ||
            last.digest === digest ||
            distance(relative, last.relative) > 0.04 ||
            f.at - last.at > 15000
          ) {
            s.pending.set(id, { relative, digest, at: f.at });
            refused[id] = "等待第二张独立复核帧";
            continue;
          }
          s.pending.delete(id);
        }
        s.previous.set(id, relative);
        tables[id] = {
          purpose,
          digest,
          contour: candidate.quad,
          physical,
          local,
          crop,
        };
      }
      if (review) {
        if (f.digest === s.baseline || Object.keys(refused).length)
          reject("双帧不一致" + JSON.stringify(refused));
        s.review = f.digest;
        s.token = randomUUID();
      }
      current(s);
      if (!review)
        s.latest = {
          at: f.at,
          digest: f.digest,
          tables: structuredClone(tables),
        };
      return {
        source,
        device,
        version,
        ...(!review ? { revision: s.token } : {}),
        at: f.at,
        digest: f.digest,
        ...(review ? { token: s.token } : {}),
        registration: view.metrics,
        detected,
        tables,
        refused,
        canUpload: false,
      };
    } catch (e) {
      if (session === s) revoke();
      throw e;
    }
  }
  // Consumers must resolve by the latest frame and revision immediately
  // before use. A stale descriptor cannot retrieve a previous accepted crop.
  function resolve(revision, frameDigest, id, purpose) {
    const s = session;
    current(s);
    const latest = s.latest;
    if (
      !s.approved ||
      s.token !== revision ||
      !latest ||
      latest.digest !== frameDigest ||
      clock() < latest.at ||
      clock() - latest.at > 15000 ||
      typeof id !== "string" ||
      !Object.hasOwn(latest.tables, id) ||
      latest.tables[id].purpose !== purpose
    )
      reject("裁区或用途已失效");
    return structuredClone(latest.tables[id]);
  }
  return {
    start,
    resolve,
    review: (token) => inspect(token, true),
    approve({ token, baseline, review, confirmed }) {
      const s = session;
      current(s);
      if (
        confirmed !== true ||
        s.approved ||
        !s.review ||
        token !== s.token ||
        s.baseline !== baseline ||
        s.review !== review
      )
        reject("未确认两帧");
      s.approved = true;
      s.token = randomUUID();
      s.approvedAt = clock();
      s.until = s.approvedAt + 600000;
      return {
        revision: s.token,
        source,
        device,
        version,
        until: s.until,
        canUpload: false,
      };
    },
    sample: (revision) => inspect(revision, false),
    revoke,
  };
}
