import { createHash } from "node:crypto";

export const hash = (value) =>
  createHash("sha256")
    .update(JSON.stringify(value ?? null))
    .digest("hex");
export const id = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z0-9_.:-]{1,96}$/.test(value) &&
  !Object.hasOwn(Object.prototype, value);
export const time = (value) => Number.isSafeInteger(value) && value >= 0;
const gray = (value) => Number.isInteger(value) && value >= 0 && value <= 255;
const difference = (before, after) =>
  after.reduce((count, value, index) => count + (Math.abs(value - before[index]) > 8 ? 1 : 0), 0) /
  after.length;

export function cropDigest(frame, region) {
  return hash([
    frame.device,
    frame.boot,
    frame.regionRev,
    frame.frameSeq,
    frame.capturedAt,
    region.tableKey,
    region.cells,
    region.excluded,
    region.sample,
  ]);
}

function quality(frame, region, calibration) {
  // 2026-12-22 主人拍板允许人脸识别与保存；人脸可见不再作为拒拍/拒推理门槛。
  if (region.privacySafe !== true || region.reflection || region.receipt)
    return "privacy";
  if (region.occluded || region.overexposed || region.overlap || region.outOfBounds) return "obstructed";
  if (region.regionRev != null && region.regionRev !== frame.regionRev) return "region";
  if (
    calibration &&
    (calibration.device !== frame.device ||
      calibration.regionRev !== frame.regionRev ||
      hash(calibration.rect) !== hash(region.rect))
  )
    return "region";
  const { cells, excluded = [] } = region;
  if (
    !Array.isArray(cells) ||
    !cells.length ||
    cells.length > 4096 ||
    !cells.every(gray) ||
    !Array.isArray(excluded) ||
    !excluded.every((index) => time(index) && index < cells.length)
  )
    return "grid";
  if (region.cropDigest != null && cropDigest(frame, region) !== region.cropDigest) return "digest";
  if (region.sample != null && !id(region.sample)) return "sample";
}

function compare(state, cells) {
  if (!state.base) {
    state.base = cells;
    state.armed = true;
    return "baseline";
  }
  state.ratio = difference(state.base, cells);
  if (state.armed) {
    state.high = state.ratio >= 0.15 ? (state.high || 0) + 1 : 0;
    if (state.high < 3) return "sampling";
    state.armed = false;
    state.high = 0;
    state.round++;
    state.stable = [];
  }
  if (state.stable.some((other) => difference(other, cells) >= 0.05)) state.stable = [];
  state.stable.push(cells);
  if (state.stable.length === 3) {
    state.base = cells;
    state.armed = true;
    delete state.stable;
  }
  return "settling";
}

export function createGate({ cursors = [], calibration } = {}) {
  const devices = new Map(cursors.map((cursor) => [cursor.device, cursor]));
  const zones = new Map();
  function sample(frame, now) {
    const { device, boot, frameSeq, capturedAt, regionRev, regions, background = 0 } = frame;
    const output = [];
    function reset(reason) {
      for (const [tableKey, zone] of zones) if (zone.device === device) zones.delete(tableKey);
      return [{ device, reason }];
    }
    if (id(device) && (frame.busy || frame.closed === false)) return reset("busy");
    if (
      !id(device) ||
      !id(boot) ||
      !time(frameSeq) ||
      !time(capturedAt) ||
      !time(regionRev) ||
      !Array.isArray(regions) ||
      !gray(background)
    )
      return reset("format");
    let cursor = devices.get(device);
    if (cursor && (cursor.retired.includes(boot) || regionRev < cursor.regionRev))
      return reset("retired");
    if (capturedAt > now || now - capturedAt > 15000) return reset("age");
    if (
      cursor &&
      (capturedAt <= cursor.capturedAt || (boot === cursor.boot && frameSeq <= cursor.frameSeq))
    )
      return reset("frozen");
    if (!cursor || boot !== cursor.boot || regionRev !== cursor.regionRev) {
      const retired = cursor?.retired || [];
      if (cursor && boot !== cursor.boot) retired.push(cursor.boot);
      cursor = {
        device,
        boot,
        regionRev,
        retired,
        moved: cursor?.moved && cursor.regionRev === regionRev,
      };
      devices.set(device, cursor);
      reset("reset");
    }
    const jump = Math.abs((cursor.background ?? background) - background) > 30;
    Object.assign(cursor, { frameSeq, capturedAt, background });
    if (frame.moved || frame.anchorShift) cursor.moved = true;
    if (cursor.moved) return reset("moved");
    if (frame.live !== true || frame.cached) return reset("frozen");
    if (frame.globalLight || frame.overexposed || jump) return reset("light");
    if (frame.orientation != null && frame.orientation !== 0) return reset("orientation");
    const keys = regions.map((region) => region?.tableKey);
    if (!keys.every(id) || new Set(keys).size !== keys.length) return reset("region");
    for (const [tableKey, zone] of zones) {
      if (zone.device === device && !keys.includes(tableKey)) {
        zones.delete(tableKey);
        output.push({ tableKey, device, reason: "missing" });
      }
    }
    for (const region of regions) {
      const { tableKey, cells, excluded = [], sample } = region;
      const stamp = { device, boot, regionRev, tableKey, frameSeq, capturedAt };
      const zone = zones.get(tableKey) || { device, round: 0 };
      const expected = calibration?.[tableKey];
      const reason =
        (calibration && !expected) || zone.device !== device
          ? "region"
          : quality(frame, region, expected);
      const mask = hash([cells?.length, excluded, region.rect]);
      if (reason || (zone.mask && zone.mask !== mask)) {
        zones.delete(tableKey);
        output.push({ ...stamp, reason: reason || "region" });
        continue;
      }
      const skip = new Set(excluded);
      const values = cells.filter((_, index) => !skip.has(index)).map((value) => value - background);
      if (!values.length) {
        zones.delete(tableKey);
        output.push({ ...stamp, reason: "empty" });
        continue;
      }
      const previous = zone.round;
      const status = compare(zone, values);
      Object.assign(zone, { mask, stamp });
      zones.set(tableKey, zone);
      output.push({
        ...stamp,
        status,
        sample,
        ratio: zone.ratio || 0,
        round: zone.round,
        changed: previous !== zone.round,
      });
    }
    return output;
  }
  return {
    sample,
    reset: (tableKey) => (tableKey ? zones.delete(tableKey) : zones.clear()),
    cursors: () => Array.from(devices.values()),
    inspect: () =>
      Array.from(zones.values(), (zone) => ({
        ...zone.stamp,
        round: zone.round,
        ratio: zone.ratio || 0,
        armed: zone.armed,
      })),
  };
}
