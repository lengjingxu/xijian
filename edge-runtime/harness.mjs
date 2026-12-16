import { sample, crop, roi, hash } from "./device.mjs";
import { execFileSync } from "node:child_process";

export function register(host, manager) {
  const tools = {
    "store.calibrate": (input) =>
      manager.event({ ...input, type: "calibrate" }),
    "store.leave": (input) => manager.event({ ...input, type: "leave" }),
    "store.return": (input) => manager.event({ ...input, type: "return" }),
    "store.confirm": (input) => manager.event({ ...input, type: "clean" }),
    "store.resume": (input) => manager.event({ ...input, type: "resume" }),
    "store.inspect": () => manager.view(),
    "store.changes": ({ after = 0 }) => manager.feed(after),
  };
  for (const [name, run] of Object.entries(tools)) host.tool(name, run);
  host.skill("store.turnover", {
    tools: Object.keys(tools),
    onTimer: () => manager.tick(),
  });
}
export function localCheck(path, rect = roi) {
  if (path && !/^\/dev\/video\d+$/.test(path)) throw Error("camera");
  const bytes = path
    ? execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-f",
          "v4l2",
          "-i",
          path,
          "-frames:v",
          "1",
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "pipe:1",
        ],
        { timeout: 8000, maxBuffer: 8000000 },
      )
    : sample(0);
  const jpeg = crop(bytes, rect);
  return {
    source: path || "synthetic",
    size: jpeg.length,
    digest: hash(jpeg),
    uploaded: false,
  };
}
