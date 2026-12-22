import { createHash, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync, unlinkSync, existsSync, readdirSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { visitOf } from "./station.mjs";
import { hash } from "../edge-runtime/device.mjs";

export const MAX_BODY = 2 * 1024 * 1024;
export const MAX_FRAME_AGE_MS = 15000;

const digestOf = (value) =>
  createHash("sha256").update(String(value)).digest();

export function deviceDigest(token) {
  return createHash("sha256").update(String(token)).digest("hex");
}

export function loadDevices(raw, env = process.env) {
  const text = String(raw || env.SHIFT_INGEST_DEVICES || "");
  if (!text.trim()) return [];
  const parsed = JSON.parse(text);
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray(parsed.devices)
      ? parsed.devices
      : [parsed];
  return list.map((item) => {
    if (
      !item ||
      typeof item.id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id) ||
      typeof item.token !== "string" ||
      item.token.length < 16 ||
      !Array.isArray(item.tables) ||
      !item.tables.every((table) => /^T0[1-8]$/.test(table))
    )
      throw Error("设备登记无效：需要 id、至少 16 位的 token、T01–T08 的 tables");
    return { id: item.id, token: item.token, tables: item.tables };
  });
}

export function loadDeviceFile(path, env = process.env) {
  const file = path || env.SHIFT_INGEST_DEVICES_FILE || "";
  if (!file) return [];
  const raw = readFileSync(file, "utf8");
  return loadDevices(raw, { SHIFT_INGEST_DEVICES: raw });
}

export function authenticateDevice(header, devices) {
  const value = String(header || "");
  const match = /^Bearer\s+(.+)$/.exec(value);
  if (!match) return null;
  const given = digestOf(match[1]);
  let found = null;
  for (const device of devices) {
    const other = digestOf(device.token);
    if (given.length === other.length && timingSafeEqual(given, other)) found = device;
  }
  return found;
}

export function publicDevice(device) {
  return { id: device.id, tables: device.tables };
}

export function validatePayload(payload, device, { now = Date.now(), tables = [] } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw Error("上传内容必须是 JSON 对象");
  const id = payload.table;
  if (typeof id !== "string" || !device.tables.includes(id))
    throw Error("桌号未授权");
  if (!tables.includes(id)) throw Error("未知桌号");
  const frame = payload.frame;
  if (!frame || typeof frame !== "object" || Array.isArray(frame))
    throw Error("缺少 frame");
  if (typeof frame.jpeg !== "string" || !frame.jpeg)
    throw Error("缺少 jpeg");
  const jpeg = Buffer.from(frame.jpeg, "base64");
  if (!jpeg.length || jpeg.length > MAX_BODY)
    throw Error("图片大小无效");
  if (jpeg.length < 2 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8)
    throw Error("不是 JPEG");
  if (typeof frame.sha256 !== "string" || hash(jpeg) !== frame.sha256)
    throw Error("帧哈希不匹配");
  const at = Number(frame.at);
  if (!Number.isSafeInteger(at) || Math.abs(now - at) > MAX_FRAME_AGE_MS)
    throw Error("画面过期或时钟漂移");
  const seq = Number(frame.seq);
  if (!Number.isSafeInteger(seq) || seq < 0)
    throw Error("帧序号无效");
  if (typeof payload.visit !== "string" || !payload.visit)
    throw Error("缺少桌次");
  if (
    payload.face !== undefined &&
    payload.face !== null &&
    (typeof payload.face !== "object" ||
      Array.isArray(payload.face) ||
      (payload.face.embedding !== undefined &&
        (!Array.isArray(payload.face.embedding) ||
          !payload.face.embedding.every(Number.isFinite))))
  )
    throw Error("人脸摘要无效");
  return {
    table: id,
    visit: payload.visit,
    jpeg,
    sha256: frame.sha256,
    at,
    seq,
    width: Number.isFinite(frame.width) ? frame.width : null,
    height: Number.isFinite(frame.height) ? frame.height : null,
    crop: Array.isArray(frame.crop) && frame.crop.length === 4 ? frame.crop : null,
    face: payload.face || null,
    device: flowValue(payload.device),
    telemetry: payload.telemetry || null,
  };
}

function flowValue(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && typeof value.id === "string")
    return value.id;
  return "";
}

export function createIngest({
  devices = [],
  service,
  saveDir = "data/ingest",
  byteLimit = MAX_BODY,
  retentionMs = 0,
  clock = Date.now,
  idempotency = new Map(),
  onFrame = null,
} = {}) {
  mkdirSync(saveDir, { recursive: true, mode: 0o700 });
  const stats = new Map();
  function touch(device, ok, error = null) {
    const entry = stats.get(device.id) || {
      id: device.id,
      ok: 0,
      rejected: 0,
      lastAt: null,
      lastError: null,
    };
    if (ok) {
      entry.ok += 1;
      entry.lastAt = clock();
      entry.lastError = null;
    } else {
      entry.rejected += 1;
      entry.lastError = error;
    }
    stats.set(device.id, entry);
  }
  function heartbeat(device, payload = {}) {
    touch(device, true);
    return {
      ok: true,
      device: device.id,
      serverAt: clock(),
      tables: device.tables,
      heartbeat: payload,
    };
  }
  async function ingest(payload, device, headers = {}) {
    const now = clock();
    const view = service.view();
    const tables = view.tables.map((row) => row.id);
    let frame;
    try {
      frame = validatePayload(payload, device, { now, tables });
    } catch (error) {
      touch(device, false, error.message);
      throw Object.assign(error, { status: 400 });
    }
    if (frame.device && frame.device !== device.id) {
      touch(device, false, "设备与上传不匹配");
      throw Object.assign(Error("设备与上传不匹配"), { status: 403 });
    }
    const key = device.id + ":" + frame.table + ":" + frame.sha256;
    const prior = idempotency.get(key);
    if (prior && now - prior.at < 60_000) {
      if (prior.state === "done") {
        touch(device, true);
        return { duplicate: true, ...prior.result };
      }
      touch(device, false, "相同帧正在处理");
      throw Object.assign(Error("相同帧正在处理"), { status: 409 });
    }
    const row = view.tables.find((item) => item.id === frame.table);
    if (!row) {
      touch(device, false, "未知桌号");
      throw Object.assign(Error("未知桌号"), { status: 404 });
    }
    if (frame.visit && frame.visit !== visitOf(row)) {
      touch(device, false, "桌次已变化");
      throw Object.assign(Error("桌次已变化"), { status: 409 });
    }
    const file = join(saveDir, `${device.id}-${frame.table}-${frame.sha256.slice(0, 16)}.jpg`);
    writeFileSync(file, frame.jpeg, { mode: 0o600 });
    const reply = { ok: true, acceptedAt: now, sha256: frame.sha256, table: frame.table };
    let saved = false;
    idempotency.set(key, { at: now, state: "running" });
    try {
      saved = true;
      if (typeof service.ingestFrame === "function") {
        const ingestFrame = service.ingestFrame({
          id: frame.table,
          visit: frame.visit,
          at: frame.at,
          seq: frame.seq,
          digest: frame.sha256,
          jpeg: frame.jpeg,
          rect: frame.crop,
          width: frame.width,
          height: frame.height,
          face: frame.face,
          device: frame.device || device.id,
          telemetry: frame.telemetry,
        });
        const result = await Promise.race([
          ingestFrame,
          new Promise((_, reject) =>
            setTimeout(() => reject(Object.assign(Error("已受理，等待处理"), { status: 202 })), 5000).unref?.(),
          ),
        ]);
        reply.station = result?.status || "accepted";
      }
      idempotency.set(key, { at: now, state: "done", result: reply });
      touch(device, true);
      try {
        await onFrame?.({ frame, device, file });
      } catch {}
      return reply;
    } catch (error) {
      idempotency.delete(key);
      if (saved) {
        try {
          unlinkSync(file);
        } catch {}
      }
      if (error.status === 202) {
        touch(device, true);
        return { ...reply, processing: true };
      }
      touch(device, false, error.message);
      throw Object.assign(error, { status: error.status || 500 });
    }
  }
  function handleHttp(req, res, url, send) {
    const device = authenticateDevice(req.headers.authorization, devices);
    if (!device)
      return send({ error: "设备未授权" }, 401);
    if (req.method === "GET" && url.pathname === "/ingest/me")
      return send({ ok: true, ...publicDevice(device), serverAt: clock() });
    if (req.method === "POST" && url.pathname === "/ingest/heartbeat") {
      let body = "";
      req.setEncoding("utf8");
      return (async () => {
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 16_000) return send({ error: "请求过大" }, 413);
        }
        let payload = {};
        try {
          payload = body ? JSON.parse(body) : {};
        } catch {
          return send({ error: "JSON 无效" }, 400);
        }
        return send(heartbeat(device, payload));
      })();
    }
    if (req.method !== "POST" || url.pathname !== "/ingest")
      return send({ error: "不支持的上传接口" }, 405);
    if (!req.headers["content-type"]?.startsWith("application/json"))
      return send({ error: "仅接收 JSON" }, 415);
    let body = "";
    req.setEncoding("utf8");
    return (async () => {
      try {
        for await (const chunk of req) {
          body += chunk;
          if (Buffer.byteLength(body) > byteLimit)
            return send({ error: "请求过大" }, 413);
        }
        const payload = JSON.parse(body);
        const result = await ingest(payload, device);
        return send(result);
      } catch (error) {
        if (error instanceof SyntaxError) return send({ error: "JSON 无效" }, 400);
        return send({ error: error.message }, error.status || 500);
      }
    })();
  }
  function prune(now = clock()) {
    if (!retentionMs) return 0;
    let removed = 0;
    if (!existsSync(saveDir)) return 0;
    for (const name of readdirSync(saveDir)) {
      const path = join(saveDir, name);
      try {
        if (now - statSync(path).mtimeMs > retentionMs) {
          unlinkSync(path);
          removed += 1;
        }
      } catch {}
    }
    return removed;
  }
  return {
    devices,
    ingest,
    handleHttp,
    prune,
    heartbeat,
    stats: () => [...stats.values()],
  };
}
