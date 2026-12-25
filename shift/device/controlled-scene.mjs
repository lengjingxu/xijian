// This check may reject a frame. It never produces a fact or selects an action.
// References are generated restaurant assets pinned by the server, not supplied
// by the browser. No template number or similarity is passed to either model.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { hash } from "../../edge-runtime/device.mjs";

import { nativeStructure, texture } from "./screen-response.mjs";
const pins = [
  [0, "64ddbac65f80acb40dab92e7defbcd50ab8631ef368b0d7d5d353080180bdd06"],
  [120, "12d356ed3dc79f42aca39b383f56c81526d06f9a4e29e2e3313ec10a98526f72"],
  [145, "a6ea1cb735bc3a3167113b46fbe79c0cdf182867b0cc1babca7628d8b4c98dd3"],
];
const windows = {
  seat: "266:462:784:188",
  table: "242:226:544:374",
  both: "548:516:516:158",
};
// Separate from the three default V2 views. Only the server may bind this
// pair, before the first capture. The index is never a semantic observation.
export const tablePair = "t01-center-v1";
const tablePins = [
  ["clean", "0d9d9a3e87d6924f13fbe91638d593578222a8afba04d72aa921f18f223d7cf3"],
  ["left", "7a65db5060566a90cd7d8ef8df7563907bc2448d1f3f04bc5b1e9462d5842cff"],
];
export function requireTablePair(regions, purposes) {
  const box = regions.T01;
  if (
    Object.keys(regions).length !== 1 ||
    !box ||
    purposes.T01 !== "table" ||
    box[2] - box[0] !== 276 ||
    box[3] - box[1] !== 156
  )
    throw Error("此受控素材仅限 T01 桌心 276×156");
}
async function tableReferences() {
  if (!references.has(tablePair)) {
    const load = Promise.all(
      tablePins.map(async ([name, pin]) => {
        const bytes = readFileSync(
          new URL("../frames/T01-" + name + ".jpg", import.meta.url),
        );
        if (hash(bytes) !== pin) throw Error("桌心素材版本不符");
        return {
          small: await rgb(
            bytes,
            "crop=276:156:456:218,scale=48:48:flags=area",
            48,
            48,
          ),
          native: await rgb(bytes, "crop=276:156:456:218", 276, 156),
        };
      }),
    );
    references.set(tablePair, load);
  }
  return references.get(tablePair);
}
const references = new Map();

function rgb(bytes, filter, width, height) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error("模拟餐厅内容校验失败"));
    const child = execFile(
      "ffmpeg",
      [
        "-v",
        "error",
        "-i",
        "pipe:0",
        "-vf",
        filter,
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ],
      {
        encoding: "buffer",
        timeout: 5000,
        maxBuffer: 640 * 480 * 3,
        env: { PATH: process.env.PATH },
      },
      (err, data) =>
        err || data.length !== width * height * 3 ? fail() : resolve(data),
    );
    child.stdin.on("error", fail);
    child.stdin.end(bytes);
  });
}
function templates(scope, native = false) {
  const key = native ? scope + ":native" : scope;
  if (!Object.hasOwn(windows, scope)) throw Error("须明确桌心或座位授权");
  if (!references.has(key)) {
    const operation = Promise.all(
      pins.map(async ([n, pin]) => {
        const bytes = readFileSync(
          new URL("../review/media/v2-" + n + ".png", import.meta.url),
        );
        if (hash(bytes) !== pin) throw Error("受控素材版本不符");
        if (native)
          return rgb(
            bytes,
            "crop=" + windows.seat + ",scale=154:268:flags=area",
            154,
            268,
          );
        return rgb(
          bytes,
          "crop=" + windows[scope] + ",scale=48:48:flags=area",
          48,
          48,
        );
      }),
    ).catch(() => {
      references.delete(key);
      throw Error("受控素材不可用");
    });
    references.set(key, operation);
  }
  return references.get(key);
}
function matches(actual, expected) {
  let x = 0,
    y = 0,
    xx = 0,
    yy = 0,
    xy = 0,
    error = 0;
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i],
      b = expected[i];
    x += a;
    y += b;
    xx += a * a;
    yy += b * b;
    xy += a * b;
    error += Math.abs(a - b);
  }
  // Local texture must also agree at the first calibration. A small
  // foreign patch can disappear in a whole-window correlation score.
  for (let y = 0; y < 48; y += 3)
    for (let x = 0; x < 48; x += 3) {
      let delta = 0;
      for (let j = y; j < y + 3; j++)
        for (let i = x; i < x + 3; i++)
          for (let k = (j * 48 + i) * 3, end = k + 3; k < end; k++)
            delta += Math.abs(actual[k] - expected[k]);
      if (delta > 27 * 60) return false;
    }
  const n = actual.length,
    variance = xx - (x * x) / n;
  return (
    variance >= n * 18 * 18 &&
    error / n <= 30 &&
    (xy - (x * y) / n) / Math.sqrt(variance * (yy - (y * y) / n)) >= 0.9
  );
}
// Compare the entire outgoing crop, including the borders, to ONE of the
// two operator-approved views. A constant landmark cannot approve an overlay.
function compatible(actual, reference, w, h) {
  let total = 0;
  for (let y = 0; y < h; y += 4)
    for (let x = 0; x < w; x += 4) {
      let local = 0,
        n = 0;
      for (let j = y; j < Math.min(y + 4, h); j++)
        for (let i = x; i < Math.min(x + 4, w); i++) {
          for (let k = (j * w + i) * 3, end = k + 3; k < end; k++) {
            const d = Math.abs(actual[k] - reference[k]);
            if (d > 72) return false;
            local += d;
            n++;
          }
        }
      if (local > n * 24) return false;
      total += local;
    }
  return total <= actual.length * 12;
}

export async function checkScene(
  jpeg,
  scope,
  [l, t, r, b],
  approved,
  response,
) {
  const w = r - l,
    h = b - t;
  const refs = await templates(scope);
  const preview = await rgb(jpeg, "scale=48:48:flags=area", 48, 48);
  if (response === undefined && !refs.some((ref) => matches(preview, ref)))
    throw Error("受控模拟餐厅画面不匹配");
  const pixels = await rgb(jpeg, "null", w, h);
  if (response !== undefined) {
    if (!response || scope !== "seat" || w !== 154 || h !== 268)
      throw Error("灰阶与授权范围不符");
    const native = await templates(scope, true);
    // The two supported V2 states (0, 145) must have a unique match.
    const matchesPinned = [0, 2].filter((i) => {
      const predicted = response.predict(refs[i]);
      return (
        matches(preview, predicted) &&
        texture(preview, predicted) &&
        nativeStructure(pixels, response.predict(native[i]), w, h)
      );
    });
    if (matchesPinned.length !== 1) throw Error("受控模拟餐厅画面不匹配");
  }
  if (approved && !approved.some((ref) => compatible(pixels, ref, w, h)))
    throw Error("受控区域变化超出已复核的两帧");
  return pixels;
}

// Require different, uniquely matched views for the local review. After
// approval the live pixels must also match that same reviewed view.
export async function checkTablePair(jpeg, box, { index, approved }) {
  const [x, y, r, b] = box;
  const w = r - x,
    h = b - y;
  if (w !== 276 || h !== 156) throw Error("桌心尺寸不符");
  const refs = await tableReferences();
  const preview = await rgb(jpeg, "scale=48:48:flags=area", 48, 48);
  const ids = [0, 1].filter(
    (i) => matches(preview, refs[i].small) && texture(preview, refs[i].small),
  );
  if (ids.length !== 1 || (approved === undefined && ids[0] !== index))
    throw Error("受控桌心内容或双帧顺序不符");
  const pixels = await rgb(jpeg, "null", w, h);
  if (
    approved !== undefined &&
    (!Array.isArray(approved) ||
      approved.length !== 2 ||
      approved[ids[0]]?.length !== pixels.length ||
      !compatible(pixels, approved[ids[0]], w, h))
  )
    throw Error("桌心超出复核范围");
  return pixels;
}

// A preview checks spatial structure in its own right. Compare signed local
// changes on both axes, not absolute levels. No response fitted to the frame.
function differences(pixels, vertical) {
  const result = new Int16Array(pixels.length);
  for (let y = 0; y < 156; y++)
    for (let x = 0; x < 276; x++) {
      const i = 3 * (276 * y + x);
      const before = vertical
        ? 3 * (276 * Math.max(0, y - 3) + x)
        : i - 3 * Math.min(x, 3);
      const after = vertical
        ? 3 * (276 * Math.min(155, y + 3) + x)
        : i + 3 * Math.min(275 - x, 3);
      for (let c = 0; c < 3; c++)
        result[i + c] = pixels[after + c] - pixels[before + c];
    }
  return result;
}

// Owner-only diagnostics. Compute both axes even when the thumbnail differs.
// These comparisons cannot certify a crop or authorize its use in live mode.
export async function previewDiagnostics(jpeg, index) {
  const refs = await tableReferences();
  if (!refs[index]) throw Error("预览素材未绑定");
  const small = await rgb(jpeg, "scale=48:48:flags=area", 48, 48);
  let pixels, horizontal, vertical;
  try {
    pixels = await rgb(jpeg, "null", 276, 156);
    horizontal = differences(pixels, false);
    vertical = differences(pixels, true);
    return refs.map(({ small: r, native }) => {
      const mae =
        small.reduce((sum, v, i) => sum + Math.abs(v - r[i]), 0) / small.length;
      const thumbnailTexture = texture(small, r);
      return {
        mae: Number(mae.toFixed(3)),
        colorWithinLimit: mae <= 30,
        thumbnailTexture,
        horizontalStructure: nativeStructure(
          horizontal,
          differences(native, false),
          276,
          156,
        ),
        verticalStructure: nativeStructure(
          vertical,
          differences(native, true),
          276,
          156,
        ),
        matches: matches(small, r) && thumbnailTexture,
      };
    });
  } finally {
    small.fill(0);
    pixels?.fill(0);
    horizontal?.fill(0);
    vertical?.fill(0);
  }
}
