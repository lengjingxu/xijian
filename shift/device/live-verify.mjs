#!/usr/bin/env node
// 实机验收：启动 live 主服务 → 真实取帧 → 云端视觉/决策 → 界面与 API 出现真实建议 → 截图与 report。
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = { table: "T03", port: "5183", out: "", host: "10.228.11.1" };
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--table") opt.table = args[++i];
  else if (args[i] === "--port") opt.port = args[++i];
  else if (args[i] === "--out") opt.out = args[++i];
  else if (args[i] === "--host") opt.host = args[++i];
}
const startedAt = new Date().toISOString();
const stamp = Date.now();
const out = opt.out || join(root, "data/maixcam2-live", String(stamp));
mkdirSync(out, { recursive: true, mode: 0o700 });
const report = {
  product: "xijian-live-verify",
  version: 1,
  startedAt,
  table: opt.table,
  port: Number(opt.port),
  out,
  steps: {},
  assertions: {},
};
function assert(name, ok, detail = "") {
  report.assertions[name] = { ok: !!ok, ...(detail ? { detail: String(detail).slice(0, 300) } : {}) };
}
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

const env = {
  ...process.env,
  SHIFT_MODE: "live",
  PORT: String(opt.port),
  SHIFT_CAMERA_HOST: opt.host,
  STORE_DB: join(out, "live.sqlite"),
};
const server = spawn(process.execPath, ["server.mjs"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
server.stdout.on("data", (chunk) => (log += chunk));
server.stderr.on("data", (chunk) => (log += chunk));

async function waitReady(timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${opt.port}/health`);
      if (res.ok && log.includes("127.0.0.1:" + opt.port + " live")) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw Error("live 服务未就绪");
}

function snapshot() {
  return fetch(`http://127.0.0.1:${opt.port}/api`).then((res) => res.json());
}

async function refresh(table, revision, version) {
  const res = await fetch(`http://127.0.0.1:${opt.port}/live/refresh/${table}`, {
    method: "POST",
    headers: {
      Origin: `http://127.0.0.1:${opt.port}`,
      "Content-Type": "application/json",
      "x-region-version": revision,
      "x-visit": version,
    },
    body: "{}",
  });
  const body = await res.json();
  if (!res.ok) throw Error(body.error || "取帧请求失败");
  return body;
}

let browser = null;
try {
  await waitReady();
  report.steps.service = { ok: true, log: log.trim() };

  console.log("请在 5 分钟内打开 http://127.0.0.1:" + opt.port + "/ → 机位，用松果 CAM 标定并复核 " + opt.table + "。确认授权后将调用付费视觉和决策接口。");
  const until = Date.now() + 300000;
  let approved = await snapshot();
  if (!approved.camera?.hasKey) throw Error("云端未配置，已停止付费验收");
  while (!approved.camera.calibration.regions[opt.table]) {
    if (Date.now() >= until) throw Error("未取得实机标定授权");
    await new Promise((resolve) => setTimeout(resolve, 500));
    approved = await snapshot();
  }
  const revision = approved.camera.calibration.revision;
  const version = approved.tables.find((row) => row.id === opt.table).version;
  // Only an operator-approved revision can start the first evaluation.
  const started = Date.now();
  const triggered = await refresh(opt.table, revision, version);
  let state = await snapshot();
  let row = state.tables.find((item) => item.id === opt.table);
  let deadline = Date.now() + 20000;
  while (Date.now() < deadline && !row?.station?.result) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    state = await snapshot();
    row = state.tables.find((item) => item.id === opt.table);
  }
  const camera = state.camera?.tables?.[opt.table] || null;
  report.steps.trigger = {
    ok: true,
    status: triggered.status || null,
    ms: Date.now() - started,
    stationStatus: row?.station?.status || null,
    resultModel: row?.station?.result?.model || null,
    visionModel: camera?.vision?.model || null,
    frameDigest: camera?.digest || null,
    frameAt: camera?.at || null,
    crop: camera?.crop || null,
    temperatureC: camera?.temperature_c ?? null,
  };
  assert("live_service_ready", true);
  assert("station_ready", row?.station?.status === "ready", JSON.stringify({ status: row?.station?.status }));
  assert("real_vision_model_used", row?.station?.result?.model === "MiniCPM5-15B-A2.5B" && camera?.vision?.model === "MiniCPM-V-4.7-35B-A3B", JSON.stringify({ vision: camera?.vision?.model, decision: row?.station?.result?.model }));
  assert("real_decision_and_protect", !!row?.station?.result?.decision && !!row?.station?.result?.final && row.station.result.final.dispatch === false);
  assert("live_frame_exposed", !!camera?.digest && Array.isArray(camera?.crop) && camera.crop.length === 4);

  assert("bound_publication", camera.revision === revision && row.station.token === camera.token && camera.digest === camera.vision.sentSha && camera.digest === row.station.digest);
  // 帧图 HTTP：与 state 摘要一致。
  const imageRes = await fetch(`http://127.0.0.1:${opt.port}/live/frame/${opt.table}?v=${camera.token}`);
  const imageBytes = Buffer.from(await imageRes.arrayBuffer());
  assert("frame_image_matches_digest", imageRes.ok && sha(imageBytes) === camera?.digest, JSON.stringify({ status: imageRes.status, bytes: imageBytes.length, sha: sha(imageBytes).slice(0, 12) }));
  writeFileSync(join(out, "frame.jpg"), imageBytes, { mode: 0o600 });
  report.steps.frame = { ok: imageRes.ok, bytes: imageBytes.length, sha256: sha(imageBytes), file: join(out, "frame.jpg") };

  // 浏览器界面检查（真实 Chrome，不访问外网）。
  const { chromium } = await import("playwright-core");
  browser = await chromium.launch({ channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 1440, height: 944 }, deviceScaleFactor: 1.5, reducedMotion: "reduce", locale: "zh-CN" });
  const errors = [];
  const origin = `http://127.0.0.1:${opt.port}`;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (url.startsWith(origin) || url.startsWith("data:") || url.startsWith("blob:")) return route.continue();
    errors.push("外部访问 " + url.slice(0, 60));
    return route.abort();
  });
  await page.goto(origin);
  await page.getByRole("button", { name: "值班台", exact: true }).click();
  await page.waitForSelector(".seat");
  await page.locator(".seat").filter({ hasText: opt.table }).first().click();
  await page.locator(".desk-agent .live-frame img").waitFor({ timeout: 10000 });
  await page.waitForFunction(
    () => {
      const img = document.querySelector(".desk-agent .live-frame img");
      return !!img && img.complete && img.naturalWidth > 0;
    },
    null,
    { timeout: 10000 },
  );
  await page.waitForFunction(() => {
    const node = document.querySelector(".desk-agent .conclusion b");
    return !!node && node.textContent.trim().length > 0;
  }, null, { timeout: 10000 });
  const ui = await page.evaluate(() => ({
    modeBadge: document.querySelector(".tools .badge")?.textContent?.trim(),
    button: [...document.querySelectorAll(".desk-agent button")].map((node) => node.textContent.trim()),
    frameSrc: document.querySelector(".desk-agent .live-frame img")?.getAttribute("src"),
    conclusion: document.querySelector(".desk-agent .conclusion")?.innerText?.trim(),
    context: document.querySelector(".desk-agent .context-line")?.innerText?.trim(),
    imgOk: (() => { const img = document.querySelector(".desk-agent .live-frame img"); return !!img && img.complete && img.naturalWidth > 0; })(),
  }));
  const shot = join(out, "live-ui.jpg");
  await page.screenshot({ path: shot, quality: 92 });
  report.steps.ui = { ok: true, ...ui, screenshot: shot };
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(200);
    const overflow = await page.evaluate(() => document.body.scrollWidth);
    report.steps["width" + width] = { scrollWidth: overflow };
    assert("no_horizontal_overflow_" + width, overflow === width, String(overflow));
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(out, "live-ui-mobile.jpg"), quality: 92 });
  await page.setViewportSize({ width: 1440, height: 944 });
  // 自动轮询：按 5 秒间隔推进，观察 station 到期并自动再次取帧→ready，不依赖人工点按钮。
  const beforeSeq = (await snapshot()).camera?.tables?.[opt.table]?.seq || 0;
  const autoDeadline = Date.now() + 55000;
  let autoSeq = beforeSeq;
  while (Date.now() < autoDeadline && autoSeq <= beforeSeq) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const next = await snapshot();
    autoSeq = next.camera?.tables?.[opt.table]?.seq || 0;
  }
  const afterAuto = await snapshot();
  const autoRow = afterAuto.tables.find((item) => item.id === opt.table);
  report.steps.autoPoll = {
    beforeSeq,
    afterSeq: autoSeq,
    stationStatus: autoRow?.station?.status || null,
    resultModel: autoRow?.station?.result?.model || null,
    ms: 55000 - Math.max(0, autoDeadline - Date.now()),
  };
  assert("auto_fresh_frame_arrives", autoSeq > beforeSeq && autoRow?.station?.status === "ready", JSON.stringify(report.steps.autoPoll));
  assert("ui_shows_live_mode", ui.modeBadge === "实机 CAM", String(ui.modeBadge));
  assert("ui_shows_frame", ui.imgOk && (ui.frameSrc || "").startsWith("/live/frame/" + opt.table), String(ui.frameSrc));
  assert("ui_shows_suggestion", !!ui.conclusion && ui.conclusion.length > 0, ui.conclusion);
  assert("ui_has_refresh_button", ui.button.some((text) => text.includes("立即取帧")), JSON.stringify(ui.button));
  assert("browser_no_errors", errors.length === 0, errors.join("; "));
  // 已验证按 token 读取，不额外触发可能计费的手动请求。
  console.log("ui", JSON.stringify(ui));
} catch (error) {
  report.error = error.message;
  report.assertions.run = { ok: false, detail: error.message };
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server.exitCode === null) {
    server.kill("SIGTERM");
    await Promise.race([once(server, "exit"), new Promise((r) => setTimeout(r, 5000))]);
  }
}
report.serviceLog = log.trim().split("\n").slice(-20);
report.finishedAt = new Date().toISOString();
writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(JSON.stringify(report, null, 2));
const failed = Object.values(report.assertions).filter((item) => !item.ok);
if (report.error || failed.length) process.exitCode = 1;
