import { chromium } from "playwright-core";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { serve } from "./server.mjs";
import { createController } from "./controller.mjs";
const folder = process.argv[2];
assert.ok(folder, "请指定截图输出目录");
const scrollFolder = join(folder, "scroll");
mkdirSync(scrollFolder, { recursive: true });
function rgb(file, width, height) {
  const size = width * height * 3;
  const pixels = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-pix_fmt", "rgb24", "-f", "rawvideo", "-"],
    { maxBuffer: size + 65536 },
  );
  assert.equal(pixels.length, size);
  return pixels;
}
function verifyScreens(name, width, height, contentHeight, screens) {
  const full = rgb(join(folder, name + ".png"), width, contentHeight);
  const hashes = new Set();
  for (const { offset, visible, file } of screens) {
    const actual = rgb(file, width, height);
    const start = offset * width * 3;
    const section = full.subarray(start, start + actual.length);
    const hash = createHash("sha256").update(section).digest("hex");
    assert.ok(!hashes.has(hash), name + " 整屏重复");
    hashes.add(hash);
    let changedPixels = 0;
    for (let index = 0; index < actual.length; index += 3) {
      if (
        actual[index] !== section[index] ||
        actual[index + 1] !== section[index + 1] ||
        actual[index + 2] !== section[index + 2]
      )
        changedPixels++;
    }
    console.log(
      JSON.stringify({
        name,
        width,
        height,
        contentHeight,
        offset,
        visible,
        hash,
        changedPixels,
      }),
    );
    assert.ok(
      changedPixels <= width * height * 0.001,
      name + " 长图与滚动视口不符",
    );
  }
}
const controller = await createController();
let server, browser;
try {
  server = await serve(controller);
  const { origin } = new URL(server.url);
  browser = await chromium.launch({
    channel: "chrome",
    args: ["--disable-background-networking"],
  });
  const page = await browser.newPage({
    viewport: { width: 1366, height: 900 },
    locale: "zh-CN",
    reducedMotion: "reduce",
  });
  const failures = [];
  page.on("pageerror", (error) => failures.push(error.message));
  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin)
      return route.continue();
    failures.push("外部访问");
    return route.abort();
  });
  await page.goto(server.url);
  await page.locator("#workspace").waitFor();
  assert.equal(page.url(), origin + "/");
  const next = async (title) => {
    await page.getByRole("button", { name: "下一条建议" }).click();
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
  };
  const shot = async (name, width, height) => {
    await page.setViewportSize({ width, height });
    await page.mouse.move(1, 1);
    const contentHeight = await page.evaluate(async () => {
      await document.fonts.ready;
      window.scrollTo(0, 0);
      return document.documentElement.scrollHeight;
    });
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
    assert.ok(
      await page.evaluate(() =>
        [...document.querySelectorAll("button, .card, .row, h2")].every(
          (element) => element.scrollWidth <= element.clientWidth + 1,
        ),
      ),
    );
    await page.getByRole("heading", { name: "最近变化" }).waitFor();
    const screens = [];
    const landmarks = new Set([
      "header",
      "h1",
      "aside h2:last-of-type",
      "#changes .event",
      "footer",
    ]);
    const bottom = contentHeight - height;
    for (let offset = 0; ;) {
      await page.waitForFunction((target) => scrollY === target, offset);
      const visible = await page.evaluate(
        (selectors) =>
          selectors.filter((selector) => {
            const element = document.querySelector(selector);
            const { top, bottom, left, width } =
              element.getBoundingClientRect();
            return (
              top >= 0 &&
              bottom <= innerHeight &&
              element.contains(
                document.elementFromPoint(left + width / 2, (top + bottom) / 2),
              )
            );
          }),
        [...landmarks],
      );
      for (const selector of visible) landmarks.delete(selector);
      const file = join(scrollFolder, name + "-" + offset + ".png");
      await page.screenshot({ path: file });
      screens.push({ offset, visible, file });
      if (offset === bottom) break;
      const delta = Math.min(height, bottom - offset);
      await page.mouse.wheel(0, delta);
      offset += delta;
    }
    assert.deepEqual([...landmarks], [], name + " 缺少可见区域");
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.setViewportSize({ width, height: contentHeight });
    await page.screenshot({ path: join(folder, name + ".png") });
    await page.setViewportSize({ width, height });
    verifyScreens(name, width, height, contentHeight, screens);
  };
  await next("核实接待");
  const before = controller.view();
  await page.getByRole("button", { name: "标为已阅" }).click();
  await page.locator("#advice button:disabled").waitFor();
  assert.deepEqual(controller.view().desks, before.desks);
  assert.deepEqual(controller.view().reviews, before.reviews);
  await next("核实送达");
  assert.match(
    await page.locator("#advice").innerText(),
    /11:32:00 下单.*11:44:05 记录划菜/,
  );
  await page.getByText("证据编号").click();
  assert.match(await page.locator("#advice").innerText(), /E44/);
  await page.getByText("证据编号").click();
  await shot("manager-desktop", 1366, 900);
  await shot("manager-mobile", 390, 844);
  await shot("manager-small", 320, 700);
  await page.getByRole("button", { name: "30 倍速" }).click();
  await page.locator("#advice .empty").waitFor();
  await page.getByRole("button", { name: "暂停" }).click();
  await page.locator("#changes").getByText("建议撤回 · 核实送达").waitFor();
  await shot("manager-withdrawal", 390, 844);
  await page.getByRole("button", { name: "退出" }).click();
  await page.locator("#workspace").waitFor({ state: "hidden" });
  assert.deepEqual(failures, []);
  console.log(
    "PASS 1366/390/320 · 逐屏滚动、长图比对、登录、已阅、复查保留、撤回、退出，无页面外部请求",
  );
} finally {
  await browser?.close();
  await server?.close();
  await controller.close();
}
