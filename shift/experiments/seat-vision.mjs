import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hash } from "../../edge-runtime/device.mjs";
import { gray } from "../device/live-calibration.mjs";

const binary = fileURLToPath(new URL("../.build/seat-vision", import.meta.url));
function pipe(command, args, bytes, limit) {
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error("本地视觉不可用"));
    const child = execFile(
      command,
      args,
      {
        timeout: 12000,
        encoding: "buffer",
        maxBuffer: limit,
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: process.env.TMPDIR,
        },
      },
      (error, out) => (error ? fail() : resolve(out)),
    );
    child.stdin.on("error", fail);
    child.stdin.end(bytes);
  });
}

export async function detectSeat({ jpeg, crop: [x, y, r, b], digest }) {
  if (hash(jpeg) !== digest) throw Error("选区校验失败");
  const w = r - x,
    h = b - y;
  const raw = await pipe(
    "ffmpeg",
    [
      "-v",
      "error",
      "-f",
      "mjpeg",
      "-i",
      "pipe:0",
      "-frames:v",
      "1",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    jpeg,
    w * h * 3 + 8,
  );
  if (raw.length !== w * h * 3) throw Error("选区尺寸不符");
  const input = Buffer.alloc(4 + raw.length);
  input.writeUInt16BE(w);
  input.writeUInt16BE(h, 2);
  raw.copy(input, 4);
  raw.fill(0);
  try {
    const numbers = await pipe(
      "sandbox-exec",
      [
        "-p",
        "(version 1)(allow default)(deny network-outbound)(deny network-inbound)",
        binary,
      ],
      input,
      16384,
    );
    const response = JSON.parse(numbers);
    const pixels = await gray(jpeg, w, h);
    try {
      return { digest, response, features: measure(pixels, w, h) };
    } finally {
      pixels.fill(0);
    }
  } finally {
    input.fill(0);
  }
}

// The operator frames one right-hand chair, with a fixed table edge on the left.
// All blocks are strictly inside that grant. No pixels are returned to the desk.
function measure(raw, w, h) {
  function grid(l, t, r, b, n, m) {
    const v = [];
    for (let j = 0; j < m; j++)
      for (let i = 0; i < n; i++) {
        const left = Math.round((l + ((r - l) * i) / n) * w),
          right = Math.round((l + ((r - l) * (i + 1)) / n) * w);
        const top = Math.round((t + ((b - t) * j) / m) * h),
          bottom = Math.round((t + ((b - t) * (j + 1)) / m) * h);
        let sum = 0;
        for (let y = top; y < bottom; y++)
          for (let x = left; x < right; x++) sum += raw[y * w + x];
        v.push(Math.round(sum / ((right - left) * (bottom - top))));
      }
    return v;
  }
  return {
    back: grid(0.51, 0.22, 0.89, 0.9, 14, 20),
    seat: grid(0.53, 0.55, 0.85, 0.9, 12, 12),
    edge: grid(0.03, 0.39, 0.46, 0.69, 15, 10),
    cells: grid(0, 0, 1, 1, 12, 12),
    background: Math.round(mean(grid(0.02, 0.38, 0.15, 0.68, 4, 6))),
  };
}
const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
