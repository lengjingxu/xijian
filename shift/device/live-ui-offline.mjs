// Software regression only. A private headless browser, a loopback server,
// generated charts, a virtual clock and intercepted ModelBest contracts.
import { chromium } from "playwright-core";
import { once } from "node:events";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { startServer } from "../server.mjs";
import { hash } from "../../edge-runtime/device.mjs";
import { cropJpeg } from "./maixcam2.mjs";
import {
  chart,
  shot,
  seat,
  vacant,
  protocol,
  action,
  models,
  credential,
  anchor,
  regions,
} from "./fixtures/controlled.mjs";

delete process.env.MODELBEST_API_KEY;
const output = process.argv[2];
const make = (left, variation = 0, right = 0) =>
  chart({ left, right, variation, purpose: "seat" });
const inputs = [make(145), make(0)];
const answers = new Map();
for (const [n, total] of [
  [145, 3],
  [0, 15],
  [145, 3],
]) {
  for (let i = 0; i < total; i++) {
    const frame = make(
      n,
      n === 0 ? i - 7 : inputs.length > 5 ? i + 4 : i,
      inputs.length === 3 ? 145 : 0,
    );
    const digest = hash(await cropJpeg(frame, regions.T01, { native: true }));
    assert.ok(!answers.has(digest));
    answers.set(digest, n === 145 ? seat : vacant);
    inputs.push(frame);
  }
}
let reads = 0;
const wire = protocol({
  vision: (bytes) => {
    const fact = answers.get(hash(bytes));
    assert.ok(
      fact,
      "Only the intended generated fixture crop may reach the interceptor",
    );
    return fact;
  },
  decision: ({ facts, history, review }) => {
    if (!history.stable) return action("wait");
    if (facts.seated) return action(review ? "withdraw" : "monitor");
    if (!history.previouslySeated) return action("manual");
    if (!review) return action("away");
    return action(review.state === "away" && review.due ? "departure" : "wait");
  },
});
globalThis.fetch = wire.intercept;
const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--disable-background-networking"],
});
let app;
const realNow = Date.now;
let now = realNow();
try {
  Date.now = () => now;
  Object.assign(process.env, {
    SHIFT_MODE: "live",
    SHIFT_VISION: "cloud",
    PORT: "0",
    STORE_DB: ":memory:",
    MODELBEST_API_KEY: credential,
  });
  app = startServer({
    readCamera: async () => {
      assert.ok(reads < inputs.length);
      return shot(inputs[reads], ++reads);
    },
  });
  delete process.env.MODELBEST_API_KEY;
  await once(app.server, "listening");
  const origin = "http://127.0.0.1:" + app.server.address().port;
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin !== origin) {
      errors.push("Unexpected origin");
      return route.abort();
    }
    return route.continue();
  });
  await page.clock.install({ time: now });
  page.setDefaultTimeout(7000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const api = () => page.evaluate(async () => (await fetch("/api")).json());
  const read = async () => (await api()).tables[0];
  const widths = {};
  async function sizing() {
    for (const width of [1440, 320, 390]) {
      await page.setViewportSize({ width, height: 900 });
      widths[width] = await page.evaluate(
        () => document.documentElement.scrollWidth,
      );
      assert.equal(widths[width], width);
    }
  }
  await page.goto(origin);
  await button("登记落座").click();
  await button("确认接待").click();
  await button("点菜").click();
  await page.locator('button[aria-label^="添加"]').first().click();
  await page.getByRole("button", { name: /确认下单/ }).click();
  await button("加菜").waitFor();
  const original = await read();
  assert.equal(original.items.length, 1);
  assert.equal(reads, 0);
  assert.equal(wire.calls.length, 0);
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
  await drag(anchor);
  await button("T01").click();
  await page.getByLabel("授权范围", { exact: true }).selectOption("seat");
  await drag(regions.T01);
  await button("取第二帧复核").click();
  await page.getByRole("checkbox").waitFor();
  assert.ok(await button("确认授权").isDisabled());
  await sizing();
  await page.getByRole("checkbox").check();
  await button("确认授权").click();
  await page.getByText("当前授权", { exact: true }).waitFor();
  assert.deepEqual((await api()).camera.calibration.regions, {
    T01: regions.T01,
  });
  assert.equal(wire.calls.length, 0);
  await button("值班台").click();
  const mark = page.locator(".cloud-observation");
  await mark.waitFor();
  await page.addStyleTag({
    content:
      '.cloud-observation::before { content:"软件回归 · 接口拦截 · 测试时钟"; display:block; color:#684302; padding-bottom:10px; font-size:13px; }',
  });
  async function check(i) {
    const row = await read(),
      job = row.station;
    assert.equal(job?.status, "ready", job?.message);
    assert.equal(job.seq, i + 3);
    assert.equal(job.vision.model, models[0]);
    assert.equal(job.result.model, models[1]);
    assert.equal(job.vision.sentSha, wire.calls[i * 2].digest);
    assert.equal(wire.calls.length, 2 * (i + 1));
    assert.equal(row.version, original.version);
    assert.deepEqual(row.items, original.items);
    assert.equal(job.result.input.order.served, 0);
    assert.ok(!JSON.stringify(await api()).includes(credential));
    assert.equal(job.result.final.dispatch, false);
    return job;
  }
  async function advance(ms) {
    now += ms;
    await page.clock.fastForward(ms);
  }
  const next = () =>
    page.waitForResponse(
      (r) =>
        r.url() === origin + "/live/refresh/T01" &&
        ["once", "next"].includes(r.request().headers()["x-observe"]),
    );
  const first = next();
  await button("单次观察").click();
  await (await first).finished();
  await check(0);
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
  assert.equal(await status("/live/frame/T02?" + src.split("?")[1]), 404);
  assert.equal(await status("/assess/T01", "POST"), 404);
  assert.equal(await status("/facts", "POST"), 403);
  assert.equal(await status("/live/refresh/T01", "POST"), 409);
  await sizing();
  await advance(11000);
  let end;
  for (let i = 1; i < answers.size; i++) {
    const response = next();
    if (i === 1) await button("连续观察").click();
    else await advance(11000);
    const result = await (await response).json();
    assert.equal(result.status, "ready", i + " " + JSON.stringify(result));
    end = await check(i);
    await page.locator('.live-frame img[src*="' + end.token + '"]').waitFor();
    if (i === 17) {
      assert.equal(end.advice.length, 1);
      await page
        .locator(".attention .task")
        .filter({ hasText: "核实离席" })
        .waitFor();
      if (output)
        await mark.screenshot({ path: join(output, "publish-software.png") });
    }
  }
  await button("停止观察").click();
  await page.getByText(/取消关联复查/).waitFor();
  assert.equal(
    await page
      .locator(".attention .task")
      .filter({ hasText: "核实离席" })
      .count(),
    0,
  );
  assert.deepEqual(
    end.changes.map((e) => e.op),
    ["schedule", "publish", "withdraw", "cancel"],
  );
  assert.equal(new Set(end.changes.map((e) => e.reviewId)).size, 1);
  assert.equal(end.advice.length + end.reviews.length, 0);
  if (output)
    await mark.screenshot({ path: join(output, "withdraw-software.png") });
  await advance(22000);
  assert.equal(reads, 23);
  await button("机位").click();
  await button("撤销授权").click();
  await page.getByText(/授权已撤销/).waitFor();
  assert.equal(await status(src), 404);
  assert.equal((await read()).station, null);
  assert.deepEqual(errors, []);
  assert.deepEqual(wire.errors, []);
  const report = {
    test: "软件回归 · 本地协议拦截与测试时钟",
    widths,
    models,
    externalModelCalls: 0,
    fixtureReads: reads,
    intercepted: wire.calls.length,
    manual: 1,
    continuous: answers.size - 1,
    unchangedOrder: true,
    events: end.changes.map(({ op, reviewId, at, adviceId }) => ({
      op,
      reviewId,
      adviceId,
      offsetSeconds: (at - original.arrived) / 1000,
    })),
    errors,
  };
  console.log(JSON.stringify(report));
  if (output)
    writeFileSync(
      join(output, "ui-software.json"),
      JSON.stringify(report, null, 2),
    );
} finally {
  Date.now = realNow;
  await browser.close();
  await app?.shutdown();
}
