import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { serve } from "./server.mjs";
import { createController } from "./controller.mjs";
const folder = process.argv[2];
assert.ok(folder, "请指定截图输出目录");
mkdirSync(folder, { recursive: true });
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
    await page.screenshot({
      path: join(folder, name + ".png"),
      fullPage: true,
    });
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
    "PASS 1366/390/320 · 登录、已阅、复查保留、撤回、退出，无页面外部请求",
  );
} finally {
  await browser?.close();
  await server?.close();
  await controller.close();
}
