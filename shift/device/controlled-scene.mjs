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
