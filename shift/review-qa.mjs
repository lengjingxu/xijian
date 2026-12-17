import { chromium } from "playwright-core";
import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
const base = "http://127.0.0.1:" + (process.env.PORT || 5181),
  out = process.env.OUT || "data/accept/ui";
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" }),
  page = await browser.newPage({
    viewport: { width: 1440, height: 944 },
    deviceScaleFactor: 1.25,
    reducedMotion: "reduce",
  });
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("request", (req) => {
  if (
    !req.url().startsWith(base) &&
    !req.url().startsWith("blob:") &&
    !req.url().startsWith("data:")
  )
    errors.push("unexpected network");
});
page.setDefaultTimeout(6000);
const tap = (name) =>
  page.getByRole("button", { name, exact: true }).first().click();
async function show(item, shot) {
  await page.locator('[data-frame="' + item.id + '"]').waitFor();
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll(".rv-photo img")].length === 2 &&
      [...document.querySelectorAll(".rv-photo img")].every(
        (img) => img.complete && img.naturalWidth,
      ),
  );
  const res = await page.evaluate(async () => {
    const images = [...document.querySelectorAll(".rv-photo img")],
      rect = (elem) => elem.getBoundingClientRect(),
      orig = rect(images[0]),
      box = rect(document.querySelector(".rv-rect"));
    return {
      sha: await Promise.all(
        images.map(async (img) => {
          const raw = await (await fetch(img.src)).arrayBuffer();
          return Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", raw)),
            (v) => v.toString(16).padStart(2, "0"),
          ).join("");
        }),
      ),
      rect: [
        (box.left - orig.left) / orig.width,
        (box.top - orig.top) / orig.height,
        box.width / orig.width,
        box.height / orig.height,
      ],
      width: document.body.scrollWidth,
      height: document.body.scrollHeight,
      action: document.querySelector(".rv-facts .conclusion b").textContent,
    };
  });
  assert.deepEqual(res.sha, [item.sourceSha, item.sha]);
  assert.equal(res.width, page.viewportSize().width);
  for (let i = 0; i < 4; i++)
    assert.ok(
      Math.abs(
        res.rect[i] - item.rect[i] / (i % 2 ? item.height : item.width),
      ) < 0.002,
      item.id + " rect " + res.rect,
    );
  if (shot) {
    await page.screenshot({ path: out + "/" + shot + ".png", fullPage: true });
    console.log(shot, res.action, res.width, res.height);
  }
}
try {
  await page.goto(base);
  const catalog = await (await fetch(base + "/review")).json();
  const byId = (id) => catalog.samples.find((item) => item.id === id);
  const titles = {
    table: "T05 · 桌面",
    hall: "前厅 · 八桌",
    v2: "视频 · 入座",
    v1: "视频 · 空桌",
  };
  let group = "";
  for (const item of catalog.samples) {
    if (group !== item.group) {
      group = item.group;
      await tap(titles[group]);
    }
    const label = item.video
      ? item.video.seconds.toFixed(3) + " s"
      : group === "hall"
        ? item.id.slice(5)
        : {
            "table-left": "初检图",
            "table-review": "复查图",
            "table-rework": "返工图",
            "table-clean": "清台后",
          }[item.id];
    await tap(label);
    await show(item, item.id);
  }
  await tap("T05 · 桌面");
  await show(byId("table-left"));
  await page.locator(".rv-photo").first().click();
  await page.keyboard.press("Escape");
  await page.locator(".rv-bottom summary").click();
  await page.locator(".rv-bottom pre").waitFor();
  await page.locator(".rv-bottom summary").click();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 870 });
    await show(byId("table-left"), "width-" + width);
  }
  await tap("接待与出菜");
  await show(byId("v2-120"), "phone-contrast");
  assert.equal(await page.locator(".experiment").count(), 4);
  await tap("离席与核款");
  await show(byId("v1-75"), "phone-payment");
  assert.equal(await page.locator(".experiment").count(), 3);
  await page.setViewportSize({ width: 1440, height: 944 });
  await tap("接待与出菜");
  await tap("离席与核款");
  await show(byId("v1-75"));
  await page.waitForTimeout(200);
  assert.equal(
    await page.locator(".rv-body").getAttribute("data-frame"),
    "v1-75",
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS",
    catalog.samples.length,
    "source and sent hashes; ROI pixels; no external network",
  );
} finally {
  console.log(errors);
  await browser.close();
}
