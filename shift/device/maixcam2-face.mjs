import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { hash } from "../../edge-runtime/device.mjs";
import { createFaceLibrary } from "../phase1/agent/face-library.mjs";
import { renderFaceOverlay } from "./face-overlay.mjs";

const SCRIPT = fileURLToPath(new URL("./maixcam2_face.py", import.meta.url));
const MARKER = "XIJIAN_FACE_JSON ";

export class FaceBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = "FaceBusyError";
  }
}

export function parseFaceOutput(stdout) {
  const line = String(stdout || "")
    .split("\n")
    .find((item) => item.startsWith(MARKER));
  if (!line) throw Error("板端人脸无输出");
  return JSON.parse(line.slice(MARKER.length));
}

export function validateFaceResult(header) {
  if (!header || typeof header !== "object") throw Error("板端人脸结果无效");
  if (!header.ok) {
    const error = new FaceBusyError(
      header.error === "busy"
        ? `busy: ${header.detail || "设备忙"}`
        : `face: ${header.error || "unknown"}${header.detail ? ": " + header.detail : ""}`,
    );
    throw error;
  }
  if (header.camera_closed === false) throw Error("相机未确认释放");
  if (header.busy_acquired && !header.busy_released) throw Error("忙碌标记未释放");
  if (header.busy_exists_after) throw Error("忙碌标记仍存在");
  if (!Array.isArray(header.faces)) throw Error("板端人脸结果缺少 faces");
  return header;
}

function ssh(host, user, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=3",
        "-o", "LogLevel=ERROR",
        `${user}@${host}`,
        ...args,
      ],
      { timeout, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          if (stdout && stdout.includes(MARKER)) {
            resolve(stdout);
            return;
          }
          reject(
            new FaceBusyError(
              error.killed || error.code === "ETIMEDOUT"
                ? "板端人脸识别超时"
                : "板端人脸识别失败" + (stderr ? ": " + stderr.trim().slice(0, 160) : ""),
            ),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export async function ensureFaceScript({ host, user = "root", remote = "/tmp/xijian-maixcam2/face.py" }) {
  const source = readFileSync(SCRIPT);
  const directory = dirname(remote);
  const command = `mkdir -p ${directory} && cat > ${remote} && chmod 755 ${remote} && echo READY`;
  return new Promise((resolve, reject) => {
    const proc = execFile(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "ConnectTimeout=3",
        "-o", "LogLevel=ERROR",
        `${user}@${host}`,
        command,
      ],
      { timeout: 8000 },
      (error, stdout, stderr) => {
        if (error || !stdout.includes("READY"))
          reject(Error("板端人脸脚本安装失败" + (stderr ? ": " + stderr.trim().slice(0, 120) : "")));
        else resolve(remote);
      },
    );
    proc.stdin.end(source);
  });
}

function buildArgs(remote, options) {
  const args = [`python3 ${remote}`];
  if (options.image) args.push(`--image ${options.image}`);
  else args.push(`--width ${options.width}`, `--height ${options.height}`);
  if (options.conf != null) args.push(`--conf ${options.conf}`);
  if (options.iou != null) args.push(`--iou ${options.iou}`);
  if (options.compare != null) args.push(`--compare ${options.compare}`);
  if (options.faces) args.push(`--faces ${options.faces}`);
  if (options.enroll) args.push(`--enroll ${options.enroll}`);
  if (options.saveFaces) args.push(`--save-faces ${options.saveFaces}`);
  if (options.noEmbedding) args.push("--no-embedding");
  else args.push("--digits 6");
  if (options.getFace) args.push("--get-face");
  return args.join(" ");
}

export async function faceMaixcam2({
  host,
  user = "root",
  width = 640,
  height = 480,
  image,
  conf = 0.5,
  iou = 0.45,
  compare = 0.85,
  faces,
  saveFaces,
  enroll,
  noEmbedding = false,
  getFace = false,
  timeoutMs = 20000,
  busyRetries = 2,
  retryMs = 800,
  remote = "/tmp/xijian-maixcam2/face.py",
  saveDir,
  clock = Date.now,
} = {}) {
  if (!host) throw Error("需要松果 CAM 地址");
  const remoteScript = await ensureFaceScript({ host, user, remote });
  const command = buildArgs(remoteScript, {
    width,
    height,
    image,
    conf,
    iou,
    compare,
    faces,
    saveFaces,
    enroll,
    noEmbedding,
    getFace,
  });
  for (let attempt = 0; attempt <= busyRetries; attempt++) {
    let stdout;
    try {
      stdout = await ssh(host, user, [command], timeoutMs);
    } catch (error) {
      if (/busy/.test(error.message) && attempt < busyRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }
      throw error;
    }
    let header;
    try {
      header = parseFaceOutput(stdout);
      validateFaceResult(header);
    } catch (error) {
      if (error instanceof FaceBusyError && /busy/.test(error.message) && attempt < busyRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryMs));
        continue;
      }
      throw error;
    }
    let saved = null;
    let overlay = null;
    if (saveDir && header.faces?.length) {
      mkdirSync(saveDir, { recursive: true, mode: 0o700 });
      saved = join(saveDir, `face-${header.finished_at_ms || clock()}.json`);
      writeFileSync(saved, JSON.stringify(header, null, 2), { mode: 0o600 });
    }
    if (saveDir && image && header.faces?.length) {
      const jpegPath = join(dirname(saveDir), "renders", `face-overlay-${header.finished_at_ms || clock()}.jpg`);
      mkdirSync(dirname(jpegPath), { recursive: true, mode: 0o700 });
      const source = execFileSyncSsh(host, user, `cat ${image}`);
      overlay = await renderFaceOverlay(source, {
        faces: header.faces,
        face: null,
        width: header.width,
        height: header.height,
        out: jpegPath,
      });
    }
    return {
      at: header.finished_at_ms || clock(),
      source: header.source,
      width: header.width,
      height: header.height,
      faces: header.faces,
      telemetry: {
        hostname: header.hostname,
        firmware: header.firmware,
        maixpy: header.maixpy,
        pid: header.pid,
        frames: header.frames,
        settle_s: header.settle_s,
        camera_closed: header.camera_closed,
        busy_acquired: header.busy_acquired,
        busy_released: header.busy_released,
        busy_exists_after: header.busy_exists_after,
        temp_mc_after: header.temp_mc_after,
        mem_available_kb_after: header.mem_available_kb_after,
        detect_attempts: header.detect_attempts,
      },
      saved,
      overlay: overlay ? { bytes: overlay.jpeg.length, sha256: hash(overlay.jpeg), filter: overlay.filter } : null,
    };
  }
  throw Error("板端人脸识别失败");
}

function execFileSyncSsh(host, user, command) {
  // 仅用于把测试照片/空画面取回本机叠加，不经过相机或模型。
  const result = spawnSync("ssh", [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=3",
    "-o", "LogLevel=ERROR",
    `${user}@${host}`,
    command,
  ], { maxBuffer: 16 * 1024 * 1024 });
  if (result.status !== 0) throw Error("读取板端图片失败");
  return result.stdout;
}

export function facesToLibrary(faces, library, { at, tableKey } = {}) {
  if (!library) throw Error("需要人脸库实例");
  if (!Array.isArray(faces)) return [];
  const results = [];
  for (const item of faces) {
    if (!Array.isArray(item.embedding) || item.embedding.length < 2) continue;
    results.push(library.identify(item.embedding, { at, tableKey }));
  }
  return results;
}
