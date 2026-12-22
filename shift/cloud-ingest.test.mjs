import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { floor } from "./floor.mjs";
import { createCloudAdapter } from "./device/cloud-adapter.mjs";
import {
  createIngest,
  loadDevices,
  authenticateDevice,
  validatePayload,
  deviceDigest,
} from "./cloud-ingest.mjs";
import { frameEnvelope, createCloudUploader } from "./device/cloud-uploader.mjs";
import { hash } from "../edge-runtime/device.mjs";

const jpeg = readFileSync(new URL("./frames/T03-left.jpg", import.meta.url));
const TOKEN = "test-device-token-0123456789";
const DEVICE = { id: "cam-01", token: TOKEN, tables: ["T03"] };

function makeService({ now = () => Date.now(), key = "test-key", visionCalls = [] } = {}) {
  const adapter = createCloudAdapter({
    clock: now,
    vision: async (sample, realKey) => {
      visionCalls.push({ sha: sample.sha, key: realKey });
      return {
        raw: JSON.stringify({ clear: true, occupied: true, dirty: false }),
        model: "MiniCPM-V-4.7-35B-A3B",
        ms: 12,
      };
    },
  });
  return {
    adapter,
    visionCalls,
    service: floor(":memory:", "live", undefined, now, {
      capture: null,
      authorize: adapter.authorize,
      ingest: adapter.ingest,
      vision: adapter.vision,
      key,
      decide: async (input) => ({ raw: null, model: null, input }),
    }),
  };
}

function tableRow(service) {
  return service.view().tables.find((row) => row.id === "T03");
}

test("设备登记：校验 token 长度、桌号白名单和恒定时间认证", () => {
  const devices = loadDevices(JSON.stringify([DEVICE]));
  assert.equal(devices.length, 1);
  assert.equal(authenticateDevice("Bearer " + TOKEN, devices).id, "cam-01");
  assert.equal(authenticateDevice("Bearer wrong", devices), null);
  assert.equal(authenticateDevice("", devices), null);
  assert.throws(() => loadDevices(JSON.stringify([{ id: "x", token: "short", tables: ["T03"] }])));
  assert.throws(() => loadDevices(JSON.stringify([{ ...DEVICE, tables: ["T09"] }])));
  assert.equal(deviceDigest(TOKEN).length, 64);
});

test("上传帧校验：哈希、过期、桌号白名单与 JSON 结构", () => {
  const now = Date.now();
  const base = {
    table: "T03",
    visit: "empty:",
    frame: {
      jpeg: jpeg.toString("base64"),
      sha256: hash(jpeg),
      at: now,
      seq: 1,
      width: 640,
      height: 480,
      crop: [0, 0, 640, 480],
    },
  };
  assert.equal(validatePayload(base, DEVICE, { now, tables: ["T03"] }).table, "T03");
  assert.throws(() => validatePayload({ ...base, table: "T01" }, DEVICE, { now, tables: ["T03"] }), /未授权/);
  assert.throws(() => validatePayload({ ...base, frame: { ...base.frame, sha256: "0".repeat(64) } }, DEVICE, { now, tables: ["T03"] }), /哈希/);
  assert.throws(() => validatePayload({ ...base, frame: { ...base.frame, at: now - 60000 } }, DEVICE, { now, tables: ["T03"] }), /过期/);
});

test("上传帧进入 station：无密钥 fail-closed 且不调用视觉", async () => {
  const now = Date.now();
  const calls = [];
  const { service, visionCalls } = makeService({ now: () => now, key: "", visionCalls: calls });
  const dir = mkdtempSync(join(tmpdir(), "xj-ingest-"));
  const ingest = createIngest({ devices: [DEVICE], service, saveDir: dir, clock: () => now });
  try {
    const result = await ingest.ingest(
      frameEnvelope({ table: "T03", visit: "empty:", jpeg, at: now, seq: 1, device: "cam-01" }),
      DEVICE,
    );
    assert.equal(result.ok, true);
    assert.equal(result.station, "offline");
    assert.equal(visionCalls.length, 0);
    assert.equal(tableRow(service).station.status, "offline");
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("上传帧进入 station：成功识别后落 ready，重复帧幂等", async () => {
  const now = Date.now();
  const visionCalls = [];
  const { service } = makeService({ now: () => now, visionCalls });
  const dir = mkdtempSync(join(tmpdir(), "xj-ingest-"));
  const ingest = createIngest({ devices: [DEVICE], service, saveDir: dir, clock: () => now });
  try {
    const payload = frameEnvelope({ table: "T03", visit: "empty:", jpeg, at: now, seq: 1, device: "cam-01" });
    const first = await ingest.ingest(payload, DEVICE);
    assert.equal(first.ok, true);
    assert.equal(first.station, "ready");
    assert.equal(visionCalls.length, 1);
    assert.equal(tableRow(service).station.status, "ready");
    const second = await ingest.ingest(payload, DEVICE);
    assert.equal(second.duplicate, true);
    assert.equal(visionCalls.length, 1);
    assert.equal(ingest.stats().find((item) => item.id === "cam-01").ok, 2);
    const files = await import("node:fs").then((fs) => fs.readdirSync(dir));
    assert.equal(files.length, 1);
  } finally {
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP /ingest：鉴权、Origin/Host、413、心跳与设备串用拒绝", async () => {
  const now = Date.now();
  const { service } = makeService({ now: () => now });
  const dir = mkdtempSync(join(tmpdir(), "xj-ingest-"));
  const ingest = createIngest({ devices: [DEVICE], service, saveDir: dir, clock: () => now, byteLimit: 64 * 1024 });
  const fullIngest = createIngest({ devices: [DEVICE], service, saveDir: dir, clock: () => now, byteLimit: 300 * 1024 });
  const send = (res) => (body, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    const url = new URL("http://127.0.0.1" + req.url);
    const origin = req.headers.origin || "";
    if (url.pathname.startsWith("/ingest")) {
      if (origin && origin !== "http://127.0.0.1") return send(res)({ error: "来源不允许" }, 403);
      const impl = req.headers["x-full-limit"] ? fullIngest : ingest;
      return await impl.handleHttp(req, res, url, send(res));
    }
    send(res)({ error: "not found" }, 404);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  try {
    const heartbeat = await fetch(base + "/ingest/heartbeat", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ firmware: "test" }),
    });
    assert.equal(heartbeat.status, 200);
    assert.equal((await heartbeat.json()).device, "cam-01");

    const noAuth = await fetch(base + "/ingest", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(noAuth.status, 401);

    const badOrigin = await fetch(base + "/ingest", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, Origin: "https://evil.example", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(badOrigin.status, 403);

    const tooBig = await new Promise((resolve, reject) => {
      const request = import("node:http").then(({ request }) => {
        const req = request(
          base + "/ingest",
          {
            method: "POST",
            headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode);
          },
        );
        req.on("error", () => resolve(413));
        req.end(JSON.stringify({ pad: "x".repeat(70 * 1024) }));
      });
      request.catch(reject);
    });
    assert.equal(tooBig, 413);

    const wrongTable = await fetch(base + "/ingest", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", "X-Full-Limit": "1" },
      body: JSON.stringify(frameEnvelope({ table: "T01", visit: "empty:", jpeg, at: now, seq: 1, device: "cam-01" })),
    });
    assert.equal(wrongTable.status, 400);

    const wrongDevice = await fetch(base + "/ingest", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json", "X-Full-Limit": "1" },
      body: JSON.stringify(frameEnvelope({ table: "T03", visit: "empty:", jpeg, at: now, seq: 1, device: "other-device" })),
    });
    assert.equal(wrongDevice.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
    assert.equal(existsSync(dir), true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("板端上传器原型：把一帧推到本地临时服务并收到 station ready", async () => {
  const now = Date.now();
  const visionCalls = [];
  const { service } = makeService({ now: () => now, visionCalls });
  const dir = mkdtempSync(join(tmpdir(), "xj-upload-"));
  const ingest = createIngest({ devices: [DEVICE], service, saveDir: dir, clock: () => now });
  const send = (res) => (body, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    const url = new URL("http://127.0.0.1" + req.url);
    const wrapped = (body, status = 200) => {
      if (status >= 400) console.error("INGEST ERR", status, body);
      return send(res)(body, status);
    };
    await ingest.handleHttp(req, res, url, wrapped);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const cacheDir = mkdtempSync(join(tmpdir(), "xj-cache-"));
  try {
    const uploader = createCloudUploader({ baseUrl, token: TOKEN, deviceId: "cam-01", cacheDir });
    const payload = frameEnvelope({
      table: "T03",
      visit: "empty:",
      jpeg,
      at: now,
      seq: 1,
      width: 640,
      height: 480,
      crop: [0, 0, 640, 480],
      telemetry: { firmware: "test", camera_closed: true, busy_exists_after: false },
      device: "cam-01",
    });
    const reply = await uploader.upload(payload);
    assert.equal(reply.ok, true);
    assert.equal(reply.station, "ready");
    assert.equal(visionCalls.length, 1);
    const hb = await uploader.heartbeat({ temp_mc: 39000 });
    assert.equal(hb.ok, true);
    assert.equal(hb.tables[0], "T03");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test("上传器 busy 互斥与保留缓存（断网重传基础）", async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const uploader = createCloudUploader({
    baseUrl: "http://127.0.0.1:1",
    token: TOKEN,
    deviceId: "cam-01",
    fetchImpl: async (url, options) => {
      await gate;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  const payload = frameEnvelope({ table: "T03", visit: "empty:", jpeg, at: Date.now(), seq: 1 });
  const first = uploader.upload(payload);
  await assert.rejects(() => uploader.upload(payload), /busy/);
  release();
  assert.equal((await first).ok, true);
});

test("主服务 ingest 模式：临时端口启动并通过 /ingest 上传（不占 5181）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xj-server-"));
  const port = await new Promise((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const value = probe.address().port;
      probe.close(() => resolve(value));
    });
  });
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: {
      ...process.env,
      SHIFT_MODE: "ingest",
      PORT: String(port),
      SHIFT_INGEST_DEVICES: JSON.stringify([DEVICE]),
      SHIFT_INGEST_DIR: join(dir, "ingest"),
      STORE_DB: join(dir, "test.sqlite"),
      MODELBEST_API_KEY: "",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const base = "http://127.0.0.1:" + port;
    let me;
    for (let attempt = 0; attempt < 100 && !me; attempt++) {
      try {
        me = await fetch(base + "/ingest/me", {
          headers: { Authorization: "Bearer " + TOKEN },
        });
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
    if (!me || me.status !== 200) {
      let detail = "服务未在超时内启动";
      try {
        const res = await fetch(base + "/ingest/me", { headers: { Authorization: "Bearer " + TOKEN } });
        detail += " status=" + res.status + " body=" + (await res.text()).slice(0, 200);
      } catch {}
      assert.fail(detail);
    }
    assert.equal((await me.json()).id, "cam-01");
    const denied = await fetch(base + "/ingest/me");
    assert.equal(denied.status, 401);
    const payload = frameEnvelope({ table: "T03", visit: "empty:", jpeg, at: Date.now(), seq: 1, device: "cam-01" });
    const upload = await fetch(base + "/ingest", {
      method: "POST",
      headers: { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert.equal(upload.status, 200);
    const reply = await upload.json();
    assert.equal(reply.ok, true);
    assert.equal(reply.station, "offline");
  } finally {
    child.stdout.destroy();
    child.kill("SIGKILL");
    await once(child, "exit");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Python 板端上传器原型：--image 上传一帧到本地上传服务", async () => {
  const now = Date.now() + 3000;
  const { service } = makeService({ now: () => now });
  const dir = mkdtempSync(join(tmpdir(), "xj-py-"));
  const ingest = createIngest({ devices: [DEVICE], service, saveDir: dir, clock: () => now });
  const send = (res) => (body, status = 200) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    const url = new URL("http://127.0.0.1" + req.url);
    await ingest.handleHttp(req, res, url, send(res));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  try {
    const child = spawn(
      "python3",
      [
        "device/cloud_uploader.py",
        "--base-url", baseUrl,
        "--token", TOKEN,
        "--device-id", "cam-01",
        "--table", "T03",
        "--visit", "empty:",
        "--cache-dir", join(dir, "cache"),
        "--image", "frames/T03-left.jpg",
        "--once",
      ],
      { cwd: new URL(".", import.meta.url), stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const [code] = await once(child, "close");
    assert.equal(code, 0, out);
    assert.equal(JSON.parse(out.trim()).ok, true, out);
    assert.equal(tableRow(service).station.status, "ready", JSON.stringify(ingest.stats()));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

