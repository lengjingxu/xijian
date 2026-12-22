import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";

function runFfmpeg(args, input, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const proc = execFile(
      "ffmpeg",
      args,
      { maxBuffer: 16 * 1024 * 1024, timeout: timeoutMs, encoding: "buffer" },
      (error, stdout, stderr) => {
        if (error) {
          reject(Error("ffmpeg 失败" + (stderr ? ": " + stderr.toString().trim().slice(0, 160) : "")));
          return;
        }
        resolve(stdout);
      },
    );
    if (input) proc.stdin.end(input);
    else proc.stdin.end();
  });
}

export function escapeFilterText(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/:/g, "\\:")
    .replace(/%/g, "\\%");
}

export function faceOverlayFilter({ faces = [], face = null, width, height } = {}) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    throw Error("需要图片宽高");
  const parts = [];
  const label = face?.label || face?.personId || "未识别";
  const hit = faces.find((item) => item.known) || faces[0] || null;
  for (const [index, item] of faces.entries()) {
    const x = Math.max(0, Math.min(width - 1, Number(item.x) || 0));
    const y = Math.max(0, Math.min(height - 1, Number(item.y) || 0));
    const w = Math.max(1, Math.min(width - x, Number(item.w) || 1));
    const h = Math.max(1, Math.min(height - y, Number(item.h) || 1));
    const color = item.known ? "0x3ddc84" : "0xff9f43";
    parts.push(`drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}:thickness=3`);
    const bar = Math.max(18, Math.round(w * 0.28));
    parts.push(`drawbox=x=${x}:y=${Math.max(0, y - bar)}:w=${Math.min(w, width - x)}:h=${bar}:color=${color}:t=fill`);
  }
  if (face) {
    const color = face.isReturning ? "0x3ddc84" : face.personId ? "0x4da3ff" : "0xff9f43";
    parts.push(
      `drawbox=x=12:y=${height - 22}:w=240:h=10:color=black@0.65:t=fill`,
      `drawbox=x=12:y=${height - 22}:w=${Math.max(24, Math.round((Number(face.score) || 0) * 240))}:h=10:color=${color}:t=fill`,
    );
  }
  return parts.length ? parts.join(",") : "null";
}

export async function renderFaceOverlay(jpeg, { faces, face, width, height, out } = {}) {
  if (!jpeg?.length) throw Error("缺少图片");
  const filter = faceOverlayFilter({ faces, face, width, height });
  const data = await runFfmpeg(
    [
      "-v", "error",
      "-f", "image2pipe",
      "-vcodec", "mjpeg",
      "-i", "pipe:0",
      "-vf", filter,
      "-frames:v", "1",
      "-f", "image2pipe",
      "-vcodec", "mjpeg",
      "-q:v", "3",
      "pipe:1",
    ],
    jpeg,
  );
  if (out) writeFileSync(out, data, { mode: 0o600 });
  return { jpeg: data, filter };
}
