const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function clampRect([x1, y1, x2, y2], width, height) {
  return [clamp(x1, 0, width), clamp(y1, 0, height), clamp(x2, 0, width), clamp(y2, 0, height)];
}

export const SMART_CROP_DEFAULTS = Object.freeze({
  expandH: 0.4,
  expandV: 0.3,
  minAreaRatio: 0.1,
  maxAreaRatio: 0.49,
});

export function normalizedToPixels(rect, width, height) {
  if (!Array.isArray(rect) || rect.length !== 4) throw Error("选区无效");
  const [x, y, w, h] = rect;
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0 || x < 0 || y < 0 || x + w > 1.001 || y + h > 1.001)
    throw Error("选区越界");
  return [
    Math.round(x * width),
    Math.round(y * height),
    Math.round((x + w) * width),
    Math.round((y + h) * height),
  ];
}

export function pixelsToNormalized(rect, width, height) {
  const [x1, y1, x2, y2] = clampRect(rect, width, height);
  if (x2 <= x1 || y2 <= y1) return null;
  return [x1 / width, y1 / height, (x2 - x1) / width, (y2 - y1) / height];
}

function enforceMinArea(region, width, height, minRatio) {
  const [x1, y1, x2, y2] = region;
  const frameArea = width * height;
  const w = x2 - x1;
  const h = y2 - y1;
  if (w <= 0 || h <= 0 || frameArea <= 0) return region;
  if ((w * h) / frameArea >= minRatio) return region;
  const scale = Math.sqrt((minRatio * frameArea) / (w * h));
  const cx = (x1 + x2) / 2;
  const cy = (y1 + y2) / 2;
  const nw = w * scale;
  const nh = h * scale;
  return clampRect(
    [
      Math.floor(cx - nw / 2),
      Math.floor(cy - nh / 2),
      Math.ceil(cx + nw / 2),
      Math.ceil(cy + nh / 2),
    ],
    width,
    height,
  );
}

/**
 * Compute an active-region crop from subject detections and motion blocks.
 * Boxes are [x1, y1, x2, y2] in frame pixels. The result always contains
 * every input box; when the expanded region exceeds maxAreaRatio it returns
 * a null region so callers fall back to the full frame.
 */
export function computeSmartCrop({ width, height, detections = [], motion = [], config = {} } = {}) {
  const cfg = { ...SMART_CROP_DEFAULTS, ...config };
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    return { region: null, reason: "no_frames" };
  const boxes = [...detections, ...motion]
    .filter((box) => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite))
    .map((box) => clampRect(box, width, height))
    .filter(([x1, y1, x2, y2]) => x2 > x1 && y2 > y1);
  if (!boxes.length) return { region: null, reason: "no_activity" };

  const ux1 = Math.min(...boxes.map((box) => box[0]));
  const uy1 = Math.min(...boxes.map((box) => box[1]));
  const ux2 = Math.max(...boxes.map((box) => box[2]));
  const uy2 = Math.max(...boxes.map((box) => box[3]));
  const uw = ux2 - ux1;
  const uh = uy2 - uy1;
  const ex = Math.round(uw * cfg.expandH);
  const ey = Math.round(uh * cfg.expandV);
  let region = clampRect([ux1 - ex, uy1 - ey, ux2 + ex, uy2 + ey], width, height);
  region = enforceMinArea(region, width, height, cfg.minAreaRatio);
  const [rx1, ry1, rx2, ry2] = region;
  if (rx2 <= rx1 || ry2 <= ry1) return { region: null, reason: "degenerate" };
  const areaRatio = ((rx2 - rx1) * (ry2 - ry1)) / (width * height);
  if (areaRatio > cfg.maxAreaRatio) return { region: null, reason: "area_too_large" };
  if (areaRatio < cfg.minAreaRatio) return { region: null, reason: "area_too_small" };
  const containsAll = boxes.every(
    ([x1, y1, x2, y2]) => rx1 <= x1 && ry1 <= y1 && rx2 >= x2 && ry2 >= y2,
  );
  if (!containsAll) return { region: null, reason: "subject_outside" };
  return { region, reason: "ok", areaRatio };
}

export function smartCropNormalized({ width, height, detections = [], motion = [], config = {} } = {}) {
  const widthPx = Math.round(width);
  const heightPx = Math.round(height);
  const toPx = (rect) => {
    if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isFinite)) return null;
    const [x, y, w, h] = rect;
    if (w <= 0 || h <= 0) return null;
    return [
      Math.round(x * widthPx),
      Math.round(y * heightPx),
      Math.round((x + w) * widthPx),
      Math.round((y + h) * heightPx),
    ];
  };
  const result = computeSmartCrop({
    width: widthPx,
    height: heightPx,
    detections: detections.map(toPx).filter(Boolean),
    motion: motion.map(toPx).filter(Boolean),
    config,
  });
  if (!result.region) return result;
  const rect = pixelsToNormalized(result.region, widthPx, heightPx);
  if (!rect) return { region: null, reason: "degenerate", ...result };
  return { ...result, rect };
}

export function smartCropForTable({ tableRect, detections = [], motion = [], width = 640, height = 480, config = {} } = {}) {
  const result = smartCropNormalized({ width, height, detections, motion, config });
  if (!result.region || !tableRect) return result;
  const [tx, ty, tw, th] = tableRect;
  const outside = result.rect.some((value) => value < 0 || value > 1.001);
  if (outside) return { region: null, reason: "subject_outside" };
  return result;
}

function allBoxesInside(tableRect, detections, motion, width, height) {
  const [tx, ty, tw, th] = tableRect;
  const boxes = [...detections, ...motion]
    .filter((box) => Array.isArray(box) && box.length === 4 && box.every(Number.isFinite))
    .map(([x, y, w, h]) => [x * width, y * height, (x + w) * width, (y + h) * height]);
  return boxes.every(([x1, y1, x2, y2]) =>
    x1 >= tx * width - 1 &&
    y1 >= ty * height - 1 &&
    x2 <= (tx + tw) * width + 1 &&
    y2 <= (ty + th) * height + 1,
  );
}

export function refineTableRect({
  tableRect,
  detections = [],
  motion = [],
  width = 640,
  height = 480,
  config = {},
  allowOutsideTable = false,
} = {}) {
  const hasSubjects = detections.length > 0 || motion.length > 0;
  const result = smartCropNormalized({ width, height, detections, motion, config });
  if (!result.region || !result.rect) {
    // 没有检测/运动时继续使用现有标定桌区；有主体但动态选区超限或退化时
    // 回退整帧，全帧天然包住所有主体。
    if (hasSubjects) return { rect: [0, 0, 1, 1], reason: result.reason, fullFrame: true };
    return { rect: tableRect, reason: result.reason };
  }
  if (!allowOutsideTable) {
    const [tx, ty, tw, th] = tableRect;
    const tx2 = tx + tw;
    const ty2 = ty + th;
    const [rx, ry, rw, rh] = result.rect;
    const overlaps = rx < tx2 && rx + rw > tx && ry < ty2 && ry + rh > ty;
    if (!overlaps) return { rect: tableRect, reason: "outside_table" };
  }
  if (!allBoxesInside(result.rect, detections, motion, width, height))
    return { rect: [0, 0, 1, 1], reason: "subject_outside", fullFrame: true };
  return { rect: result.rect, reason: "ok", areaRatio: result.areaRatio };
}
