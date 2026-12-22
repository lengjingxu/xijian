import { readFileSync } from "node:fs";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hash } from "../../edge-runtime/device.mjs";

export function frameEnvelope({
  table,
  visit,
  jpeg,
  at = Date.now(),
  seq = at,
  width,
  height,
  crop = null,
  face = null,
  telemetry = null,
  device = "maixcam2",
}) {
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4) throw Error("没有可上传的 JPEG 帧");
  return {
    table,
    visit,
    device,
    telemetry,
    face,
    frame: {
      jpeg: jpeg.toString("base64"),
      sha256: hash(jpeg),
      at: Number(at),
      seq: Number(seq),
      width: width ?? null,
      height: height ?? null,
      crop,
    },
  };
}

export function createCloudUploader({
  baseUrl,
  token,
  deviceId = "maixcam2",
  cacheDir,
  fetchImpl = fetch,
  timeoutMs = 8000,
  busyMs = 8000,
} = {}) {
  if (!baseUrl) throw Error("需要上传地址");
  if (!token) throw Error("需要设备 token");
  if (cacheDir) mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  let busy = false;

  async function request(path, { method = "POST", body, headers = {} } = {}) {
    const response = await fetchImpl(new URL(path, baseUrl), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: "Bearer " + token,
        "X-Device-Id": deviceId,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    if (!response.ok)
      throw Object.assign(Error(data?.error || "上传失败 HTTP " + response.status), {
        status: response.status,
      });
    return data;
  }

  async function upload(payload) {
    if (busy) throw Object.assign(Error("busy: 已有上传正在进行"), { code: "busy" });
    busy = true;
    const cacheFile = cacheDir
      ? join(cacheDir, `${payload.table}-${payload.frame.sha256.slice(0, 16)}.json`)
      : null;
    try {
      if (cacheFile) writeFileSync(cacheFile, JSON.stringify(payload), { mode: 0o600 });
      const reply = await request("/ingest", { body: payload });
      return reply;
    } catch (error) {
      throw error;
    } finally {
      busy = false;
    }
  }

  async function heartbeat(extra = {}) {
    return request("/ingest/heartbeat", { body: extra });
  }

  return { upload, heartbeat, request, get busy() { return busy; }, cacheFile: (payload) => cacheDir ? readFileSync(join(cacheDir, `${payload.table}-${payload.frame.sha256.slice(0, 16)}.json`)) : null };
}
