import { chromium } from "playwright-core";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
const folder = mkdtempSync(join(tmpdir(), "seat-")),
  base = "http://127.0.0.1:5169",
  cwd = process.env.QA_ROOT || process.cwd();
mkdirSync("data", { recursive: true });
const browser = await chromium.launch({ channel: "chrome" }),
  page = await browser.newPage({
    viewport: { width: 1440, height: 944 },
    deviceScaleFactor: 1.5,
    reducedMotion: "reduce",
  });
let server;
async function stop() {
  if (server && server.exitCode === null && server.signalCode === null) {
    server.kill();
    const [code] = await once(server, "exit");
    assert.equal(code, 0, "服务应正常关库退出");
  }
}
async function boot(scenario = "normal") {
  await stop();
  server = spawn(process.execPath, ["server.mjs"], {
    cwd,
    env: {
      ...process.env,
      SHIFT_MODE: "replay",
      SHIFT_TEST: scenario,
      PORT: "5169",
      STORE_TOKEN: "qa-only",
      STORE_DB: join(folder, scenario + ".db"),
    },
  });
  server.stderr.on("data", (buf) => console.error(buf.toString()));
  await Promise.race([
    once(server.stdout, "data"),
    once(server, "exit").then(() => {
      throw Error("启动失败");
    }),
  ]);
  await page.goto(base);
  await page.getByRole("button", { name: "值班台", exact: true }).click();
  await page.waitForSelector(".seat");
}
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
page.on("request", (request) => {
  if (
    !request.url().startsWith(base) &&
    !request.url().startsWith("blob:" + base + "/") &&
    !request.url().startsWith("data:")
  )
    errors.push(request.url().slice(0, 70));
});
page.setDefaultTimeout(13000);
const tap = (name) =>
    page.getByRole("button", { name, exact: true }).first().click(),
  phase = (name) => page.locator("aside [data-phase=" + name + "]").waitFor(),
  shot = async (name) => {
    await page.waitForTimeout(115);
    await page.screenshot({ path: "data/" + name + ".jpg", quality: 96 });
  },
  snapshot = async () => await (await fetch(base + "/api")).json(),
  post = async (event) =>
    fetch(base + "/api", {
      method: "POST",
      headers: { origin: base, "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
const confirm = async (name) => {
  await tap(name);
  await tap("确认");
};
try {
  await page.addInitScript(() => {
    window.spoken = [];
    speechSynthesis.speak = (utterance) => window.spoken.push(utterance.text);
  });
  await boot();
  const images = async (selector, count) => {
    await page.waitForFunction(
      ({ selector, count }) => {
        const list = [...document.querySelectorAll(selector)];
        return (
          list.length === count &&
          list.every(
            (img) =>
              img.complete &&
              img.naturalWidth > 0 &&
              img.getBoundingClientRect().width > 0,
          )
        );
      },
      { selector, count },
    );
  };
  await images(".hall img,.tiles img", 2);
  await shot("desk");
  await tap("放大门店全景");
  await images(".viewer img", 1);
  await page.keyboard.press("Escape");
  for (const number of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const id = "T0" + number;
    await tap("定位 " + id);
    await images(".tiles img", 1);
    assert.equal(
      await page.locator(".tiles img").getAttribute("src"),
      "/hall-" + id + ".jpg",
    );
  }
  await page.locator(".task").filter({ hasText: "T03" }).first().click();
  await images(".tiles img", 1);
  assert.equal(
    await page.locator(".tiles img").getAttribute("src"),
    "/hall-T03.jpg",
  );
  await page.locator(".tiles button").first().click();
  await images(".viewer img", 1);
  await tap("关闭大图");
  await tap("定位 T05");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("mobile");
  await page.setViewportSize({ width: 1440, height: 944 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator(".seat").filter({ hasText: "T03" }).click();
  await shot("kitchen");
  await page.locator(".seat").filter({ hasText: "T05" }).click();
  await tap("机位");
  await images(".feed img", 1);
  await shot("camera");
  await page.locator(".feed img").evaluate(async (img) => {
    img.src = window.codes[6];
    await img.decode();
  });
  await tap("扫桌牌");
  await page.getByText("已识别 T07").waitFor();
  await tap("值班台");
  await tap("开启播报");
  await confirm("确认离席");
  await phase("review");
  await images(".tiles img", 1);
  await shot("reviewWait");
  assert.equal((await snapshot()).tasks.length, 0);
  await boot();
  await phase("open");
  await tap("开启播报");
  await images(".tiles img", 2);
  await shot("open");
  const open = await snapshot();
  assert.equal(open.tasks.length, 1);
  assert.equal(open.tasks[0].dispatch, false);
  const task = open.tasks[0];
  assert.ok(
    (await page.evaluate(() => window.spoken)).some((text) =>
      text.includes("收台"),
    ),
  );
  await boot();
  await phase("open");
  assert.equal((await snapshot()).tasks[0].taskId, task.taskId);
  await confirm("确认已收台并复拍");
  await phase("closed");
  await images(".tiles img", 3);
  await shot("closed");
  await page.locator(".tiles button").last().click();
  await tap("前后对照");
  await images(".viewer img", 2);
  await shot("compare");
  await tap("关闭大图");
  const closed = await snapshot();
  assert.equal(closed.tasks.length, 0);
  assert.ok(closed.tables[4].edge.confirmed);
  assert.equal(closed.tables[4].edge.taskId, task.taskId);
  assert.equal(closed.tables[4].edge.evidence.facts.dirty, false);
  assert.equal(
    (
      await post({
        id: "T05",
        type: "clean",
        revision: open.tables[4].revision,
        rev: open.tables[4].edge.rev,
        cycle: task.cycle,
        taskId: task.taskId,
      })
    ).status,
    409,
  );
  await boot();
  await phase("closed");
  await confirm("翻台");
  await page.getByText("登记落座").waitFor();
  assert.ok((await snapshot()).history[0].edge.confirmed);
  console.log(
    "PASS review/open/closed restart, speech, QR, stale write and archive",
  );
  await tap("登记落座");
  await tap("确认接待");
  await tap("点菜");
  await tap("添加葱油鸡");
  await page.locator("dialog button").last().click();
  await tap("上桌");
  await confirm("确认离席");
  await phase("open");
  await confirm("确认已收台并复拍");
  await phase("closed");
  assert.equal(await page.getByText("翻台", { exact: true }).count(), 0);
  await confirm("核实付款");
  await confirm("翻台");
  await tap("复盘");
  await shot("review");
  console.log("PASS order, payment, new visit");
  await boot("rework");
  await confirm("确认离席");
  await phase("review");
  await images(".tiles img", 1);
  await shot("reviewWait");
  await phase("open");
  await images(".tiles img", 2);
  await shot("open");
  const prior = (await snapshot()).tasks[0];
  await confirm("确认已收台并复拍");
  await page.locator(".receipt").getByText("仍有餐具，请重新收台").waitFor();
  await images(".tiles img", 3);
  await shot("rework");
  const retry = await snapshot();
  assert.equal(retry.tasks.length, 1);
  assert.equal(retry.tasks[0].taskId, prior.taskId);
  assert.ok(!retry.tables[4].cleaned);
  await boot("rework");
  await phase("open");
  await confirm("确认已收台并复拍");
  await phase("closed");
  await images(".tiles img", 4);
  await shot("closed");
  await page.locator(".tiles button").last().click();
  await tap("前后对照");
  await images(".viewer img", 2);
  await shot("compare");
  await tap("关闭大图");
  assert.equal((await snapshot()).tables[4].edge.taskId, prior.taskId);
  console.log(
    "PASS failed verification blocks close; same task survives restart and closes on retry",
  );
  assert.equal(
    (await post({ type: "scan", image: "data:image/jpeg;base64,AAAA" })).status,
    400,
  );
  await images(".tiles img", 4);
  await page.locator(".tiles button").last().click();
  await tap("前后对照");
  await images(".viewer img", 2);
  await shot("compare");
  await page.setViewportSize({ width: 390, height: 844 });
  await shot("phoneCompare");
  await page.keyboard.press("Escape");
  for (const width of [1440, 1280, 390, 320]) {
    await page.setViewportSize({ width, height: 910 });
    for (const label of ["值班台", "机位", "复盘", "设置"]) {
      await tap(label);
      if (label === "值班台") {
        const overlap = await page.locator(".pin").evaluateAll((nodes) => {
          const boxes = nodes.map((node) => node.getBoundingClientRect());
          return boxes.some((a, i) =>
            boxes
              .slice(i + 1)
              .some(
                (b) =>
                  a.left < b.right &&
                  a.right > b.left &&
                  a.top < b.bottom &&
                  a.bottom > b.top,
              ),
          );
        });
        assert.ok(!overlap, "pin overlap " + width);
      }
      assert.equal(
        await page.evaluate(() => document.body.scrollWidth),
        width,
        label + width,
      );
    }
  }
  assert.deepEqual(errors, []);
  console.log("PASS no outbound, 4 pages × 4 widths");
} finally {
  console.log(errors);
  await browser.close();
  await stop();
  rmSync(folder, { recursive: true, force: true });
}
