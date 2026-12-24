// Offline browser exercise. No listener, board adapter, credentials or model traffic.
import { chromium } from "playwright-core";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { floor } from "../floor.mjs";
import { hash } from "../../edge-runtime/device.mjs";
import { createLiveService } from "./live-service.mjs";
import { liveApi, livePath } from "./live-api.mjs";
import { livePayload } from "./live-vision.mjs";

const files = process.argv.slice(2);
if (files.length && files.length !== 2)
  throw Error("需要一对 640×480 离线基准帧与复核帧");
const inputs = files.length
  ? files.map((path) => readFileSync(path))
  : [
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=640x480,drawgrid=w=67:h=53:t=3:c=white",
        "-frames:v",
        "1",
        "-f",
        "mjpeg",
        "pipe:1",
      ]),
    ];
const origin = "http://127.0.0.1:51679";
let seq = 0,
  offset = 0;
const clock = () => Date.now() + offset;
const sent = [];
const live = createLiveService({
  host: "fixture",
  key: "offline",
  clock,
  readCamera: async () => {
    const jpeg = inputs[seq % inputs.length];
    return {
      jpeg,
      at: ++seq,
      width: 640,
      height: 480,
      device: "fixture",
      bootId: hash("offline"),
      digest: hash(jpeg),
      telemetry: {
        camera_closed: true,
        busy_acquired: true,
        busy_released: true,
        busy_exists_after: false,
      },
    };
  },
  visionRun: async (jpeg) => {
    const bytes = Buffer.from(
      livePayload(jpeg).messages[0].content[0].image_url.url.split(",")[1],
      "base64",
    );
    assert.deepEqual(bytes, jpeg);
    sent.push(hash(bytes));
    return {
      sentSha: hash(bytes),
      model: "fixture",
      facts: { occupied: false, dirty: false, clear: true },
    };
  },
  decide: async () => ({
    model: "fixture",
    raw: JSON.stringify({ action: "wait", after: 30, reason: "模拟" }),
  }),
});
const app = floor(":memory:", "live", undefined, clock, { live });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname;
    if (url.origin !== origin) {
      errors.push("unexpected origin");
      return route.abort();
    }
    const send = (json, status = 200) =>
      route.fulfill({ status, json, headers: { "cache-control": "no-store" } });
    try {
      if (livePath(path))
        return await liveApi(
          app,
          url,
          {
            method: request.method(),
            headers: request.headers(),
            async *[Symbol.asyncIterator]() {
              yield request.postData() || "";
            },
          },
          send,
          (body) => route.fulfill({ body, contentType: "image/jpeg" }),
          origin,
        );
      if (path === "/api") return send({ ...app.view(), agentOnline: true });
      if (!["/", "/app.js", "/app.css", "/ui.css", "/codes.js"].includes(path))
        return send({}, 404);
      return route.fulfill({
        path: "public/" + (path === "/" ? "index.html" : path.slice(1)),
      });
    } catch (e) {
      return send({ error: e.message }, 409);
    }
  });
  await page.goto(origin);
  const button = (name) => page.getByRole("button", { name, exact: true });
  assert.equal(await button("画面核验").count(), 0);
  await button("机位").click();
  await button("仅本机取基准帧").click();
  const img = page.locator(".feed img");
  await img.waitFor();
  await img.evaluate((el) => el.decode());
  async function drag([x, y, r, b]) {
    const rect = await img.boundingBox();
    const move = (i, j) =>
      page.mouse.move(
        rect.x + (i * rect.width) / 640,
        rect.y + (j * rect.height) / 480,
      );
    await move(x - 0.5, y - 0.5);
    await page.mouse.down();
    await move(r + 0.5, b + 0.5);
    await page.mouse.up();
  }
  await drag([32, 16, 112, 112]);
  for (let i = 0; i < 8; i++) {
    await button("T0" + (i + 1)).click();
    const x = 64 + 128 * (i % 4),
      y = 144 + 112 * Math.floor(i / 4);
    await drag([x, y, x + 96, y + 88]);
  }
  await button("取第二帧复核").click();
  await page.getByRole("checkbox").waitFor();
  assert.ok(await button("确认授权").isDisabled());
  const widths = {};
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    widths[width] = await page.evaluate(
      () => document.documentElement.scrollWidth,
    );
    assert.equal(widths[width], width);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("checkbox").check();
  await button("确认授权").click();
  await page.getByText("当前授权", { exact: true }).waitFor();
  const { revision, regions } = app.view().camera.calibration;
  assert.equal(Object.keys(regions).length, 8);
  await button("值班台").click();
  await button("立即取帧 / 复评").click();
  await page.locator(".desk-agent .conclusion").waitFor();
  const src = await page.locator(".live-frame img").getAttribute("src");
  const status = (path, method = "GET") =>
    page.evaluate(
      async ([path, method]) =>
        (
          await fetch(path, {
            method,
            headers: { "Content-Type": "application/json" },
          })
        ).status,
      [path, method],
    );
  assert.equal(await status(src), 200);
  assert.equal(await status(src.split("?")[0]), 404);
  assert.equal(await status("/assess/T05", "POST"), 404);
  assert.equal(await status("/live/refresh/T05", "POST"), 409);
  assert.equal(await status("/live/frame/T03?" + src.split("?")[1]), 404);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      width,
    );
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  // Replay the identical first source for all eight crops with virtual time only.
  for (const id of Object.keys(regions)) {
    if (id === "T05") continue;
    offset += 3500;
    if (inputs.length === 2 && seq % 2) seq++;
    assert.equal((await app.refresh(id, revision)).status, "ready");
  }
  const results = app.view().camera.tables;
  assert.equal(Object.keys(results).length, 8);
  assert.equal(new Set(sent).size, 8);
  for (const [id, frame] of Object.entries(results)) {
    assert.deepEqual(frame.crop, regions[id]);
    assert.equal(
      hash(app.station.frame(id, frame.token)),
      frame.vision.sentSha,
    );
  }
  await button("机位").click();
  await button("撤销授权").click();
  await page.getByText(/授权已撤销/).waitFor();
  assert.equal(await status(src), 404);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({ source: inputs.map(hash), widths, regions, sent, errors }),
  );
} finally {
  await browser.close();
  await app.close();
}
