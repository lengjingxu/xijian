#!/usr/bin/env node
// 松果 CAM 实机闭环：真实取帧 → 授权选区裁剪 → 视觉理解 → station.camera 建议路径。
// 默认不外发：没有 MODELBEST_API_KEY 时视觉步骤标为 blocked，不伪造云端结果。
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  captureMaixcam2,
  captureLocalVlm,
  createMaixcam2Adapter,
  cropJpeg,
  rectToPixels,
} from "./maixcam2.mjs";
import { execFileSync } from "node:child_process";
import { recognizeLive, liveObservation } from "./live-vision.mjs";
import { consult } from "../agent.mjs";
import { floor } from "../floor.mjs";
import { samples } from "../review.mjs";
import { hash } from "../../edge-runtime/device.mjs";

function parseArgs(argv) {
  const out = { host: "10.228.11.1", user: "root", table: "T03" };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--host") out.host = argv[++i];
    else if (arg === "--user") out.user = argv[++i];
    else if (arg === "--table") out.table = argv[++i];
    else if (arg === "--reopen") out.reopen = true;
    else if (arg === "--save") out.save = argv[++i];
    else if (arg === "--no-vision") out.noVision = true;
    else if (arg === "--local-vlm") out.localVlm = true;
  }
  return out;
}

const options = parseArgs(process.argv.slice(2));
const key = process.env.MODELBEST_API_KEY || "";
const startedAt = Date.now();
const saveDir =
  options.save ||
  join(
    fileURLToPath(new URL("../", import.meta.url)),
    "data/maixcam2",
    String(startedAt),
  );
mkdirSync(saveDir, { recursive: true, mode: 0o700 });
const report = {
  product: "xijian-maixcam2-e2e",
  version: 1,
  startedAt: new Date(startedAt).toISOString(),
  host: options.host,
  table: options.table,
  saveDir,
  steps: {},
  assertions: {},
};
function assert(name, ok, detail = "", blocked = false) {
  report.assertions[name] = {
    ok: !!ok,
    ...(blocked ? { blocked: true } : {}),
    ...(detail ? { detail } : {}),
  };
}

try {
  // 1. 实机采集：一次取帧，校验哈希、close、busy 释放。
  const frame = await captureMaixcam2({
    host: options.host,
    user: options.user,
    reopen: !!options.reopen,
    saveDir,
  });
  report.steps.capture = {
    ok: true,
    at: frame.at,
    iso: new Date(frame.at).toISOString(),
    width: frame.width,
    height: frame.height,
    sha256: frame.digest,
    bytes: frame.jpeg.length,
    saved: frame.saved,
    telemetry: frame.telemetry,
  };
  assert("frame_sha_matches_board", hash(frame.jpeg) === frame.digest);
  assert("camera_closed_before_model", frame.telemetry.camera_closed === true);
  assert("busy_acquired", frame.telemetry.busy_acquired === true);
  assert("busy_released", frame.telemetry.busy_released === true);
  assert("busy_file_absent_after", frame.telemetry.busy_exists_after === false);
  if (options.reopen) assert("reopen_after_close", frame.telemetry.reopen_closed === true);

  // 2. 授权选区：按已登记样本的矩形等比例换算到实机帧并裁剪。
  const sample = samples.find((item) => item.id === "hall-" + options.table);
  if (!sample) throw Error("无已登记选区样本 " + options.table);
  const left = sample.rect[0] / sample.width,
    top = sample.rect[1] / sample.height,
    width = sample.rect[2] / sample.width,
    height = sample.rect[3] / sample.height;
  const crop = rectToPixels([left, top, width, height], frame.width, frame.height);
  const cropped = await cropJpeg(frame.jpeg, crop);
  const cropFile = join(saveDir, "crop.jpg");
  writeFileSync(cropFile, cropped, { mode: 0o600 });
  report.steps.crop = {
    ok: true,
    sample: sample.id,
    sourceRect: sample.rect,
    normalizedRect: [left, top, width, height].map((v) => Number(v.toFixed(4))),
    crop,
    sha256: hash(cropped),
    bytes: cropped.length,
    file: cropFile,
  };
  assert(
    "crop_from_authorized_rectangle",
    cropped.length > 0 && crop[2] > crop[0] && crop[3] > crop[1],
  );
  assert("crop_differs_from_full_frame", hash(cropped) !== frame.digest);

  // 3. 视觉理解：只在用户提供 MODELBEST_API_KEY 时发送裁剪图。
  let record = null;
  let observed = null;
  let localLlm = null;
  if (options.noVision) {
    report.steps.vision = { ok: false, blockedBy: "--no-vision" };
  } else if (!key) {
    report.steps.vision = {
      ok: false,
      blockedBy: "MODELBEST_API_KEY 未配置",
      note: "裁剪图已保存到本地；未向云端发送任何图片",
    };
  } else {
    record = await recognizeLive(cropped, key);
    observed = liveObservation(record);
    const recordFile = join(saveDir, "vision.json");
    writeFileSync(recordFile, JSON.stringify(record, null, 2), { mode: 0o600 });
    report.steps.vision = {
      ok: !record.error,
      model: record.responseModel || record.model,
      ms: record.ms,
      sentSha: record.sentSha,
      raw: record.raw || null,
      facts: record.facts || null,
      error: record.error || null,
      file: recordFile,
    };
    assert("vision_request_sha_matches_crop", record.sentSha === hash(cropped));
    assert("vision_parsed_facts", !!observed);
  }

  // 3b. 可选：板载 SmolVLM-256M（SmolVLM 是英文小模型，结果只做本地能力证据，不进入席间判定）。
  if (options.localVlm) {
    try {
      const frameRemote = "/tmp/xijian-maixcam2/frame.jpg";
      execFileSync(
        "scp",
        ["-o", "BatchMode=yes", "-q", frame.saved, `root@${options.host}:${frameRemote}`],
        { timeout: 10000 },
      );
      localLlm = await captureLocalVlm({ host: options.host, user: options.user, imageRemote: frameRemote });
      report.steps.localVlm = {
        ok: !!localLlm.ok,
        model: localLlm.model,
        load_s: localLlm.load_s,
        ms: localLlm.ms,
        raw: localLlm.raw || null,
        error: localLlm.error || null,
      };
      assert("local_vlm_returned_text", !!localLlm.ok && !!localLlm.raw, String(localLlm.raw || localLlm.error));
    } catch (error) {
      report.steps.localVlm = { ok: false, error: error.message };
      assert("local_vlm_returned_text", false, error.message);
    }
  }

  // 4. 业务闭合：用 floor + station 走 camera.fresh，让同一授权选区进入端侧建议路径。
  //    这一步另取一帧真实画面，验证 host.capture 适配器与 station 的契约。
  // 用固定基准的虚拟时钟，和 floor 的 epoch 对齐；每取一帧推进 5 秒。
  let now = Date.now();
  const clock = () => now;
  const visionCalls = [];
  let currentRecord = record;
  const adapter = createMaixcam2Adapter({
    host: options.host,
    user: options.user,
    reopen: !!options.reopen,
    saveDir,
    clock,
    vision: async (sample, realKey) => {
      visionCalls.push({ id: sample.id, sha: sample.sha });
      if (!realKey) return { raw: null, model: null, error: "密钥未配置" };
      if (currentRecord && currentRecord.facts && currentRecord.sentSha === sample.sha) {
        return { raw: currentRecord.raw, model: currentRecord.responseModel };
      }
      currentRecord = await recognizeLive(sample.jpeg, realKey);
      return { raw: currentRecord.raw, model: currentRecord.responseModel };
    },
  });
  // T03 使用样本登记过的归一化选区；capture 按此选区裁剪。
  const tableRect = [
    sample.rect[0] / sample.width,
    sample.rect[1] / sample.height,
    sample.rect[2] / sample.width,
    sample.rect[3] / sample.height,
  ].map((v) => Number(v.toFixed(6)));
  const app = floor(":memory:", "replay", undefined, clock, {
    capture: adapter.capture,
    authorize: adapter.authorize,
    vision: adapter.vision,
    // 有 Key 时走真实业务决策（MiniCPM5-15B-A2.5B），无 Key 时用本地桩仅验证授权链路，
    // 不伪造云端结论；station 在无视觉事实时仍按设计 fail-closed 到 offline。
    decide: (input) =>
      key
        ? consult(input, key)
        : Promise.resolve({
            model: "xiaoxi-station-check",
            raw: JSON.stringify({
              action: input.seat?.welcomeDue ? "welcome" : "monitor",
              reason: "实机帧已授权，核对接待记录",
              after: 30,
            }),
            requestSha: hash(input),
          }),
  });
  try {
    const base = app.view().tables.find((item) => item.id === options.table);
    app.act(
      { id: options.table, type: "calibrate", revision: base.revision, rect: tableRect },
      false,
    );
    const row0 = app.view().tables.find((item) => item.id === options.table);
    const before = row0.station;
    await app.station.camera(options.table);
    const row2 = app.view().tables.find((item) => item.id === options.table);
    const captureLog = adapter.log.find((entry) => entry.event === "capture");
    const fixture = captureLog && adapter.history.find((entry) => entry.seq === captureLog.seq);
    report.steps.station = {
      ok: row2.station?.status === "ready" && !row2.station?.result?.error,
      table: options.table,
      beforeStatus: before?.status || null,
      afterStatus: row2.station?.status || null,
      next: row2.station?.next || null,
      result: row2.station?.result || null,
      capture: fixture
        ? {
            at: fixture.at,
            seq: fixture.seq,
            digest: fixture.digest,
            rect: fixture.rect,
            crop: fixture.meta?.crop,
            boardSha: fixture.meta?.boardSha256,
            telemetry: fixture.meta?.telemetry,
          }
        : null,
      visionCalls,
    };
    if (key) {
      // 真实云端闭环：station 要到达 ready，且 vision + decision 都是真实模型返回。
      assert(
        "station_camera_reaches_ready",
        row2.station?.status === "ready" && !!row2.station?.result,
        JSON.stringify({ status: row2.station?.status }),
      );
      assert(
        "vision_cloud_model_used",
        row2.station?.result?.model === "MiniCPM5-15B-A2.5B" &&
          report.steps.vision?.model === "MiniCPM-V-4.7-35B-A3B",
        JSON.stringify({
          vision: report.steps.vision?.model,
          decision: row2.station?.result?.model,
        }),
      );
      // 建议动作由真实决策模型给出，端侧 protect 只做安全收敛（证据不足可转 manual）。
      assert(
        "station_decision_respects_seat_state",
        ["welcome", "wait", "monitor", "chase", "payment", "recheck", "manual"].includes(
          row2.station?.result?.final?.action,
        ),
        String(row2.station?.result?.final?.action),
      );
      assert(
        "station_no_auto_dispatch",
        row2.station?.result?.final?.dispatch === false,
      );
    } else {
      assert(
        "station_camera_reaches_ready",
        false,
        "未配置 MODELBEST_API_KEY，vision 无结果；station 按设计转 offline",
        true,
      );
      assert(
        "station_fails_closed_without_vision",
        row2.station?.status === "offline" && !row2.station?.result,
        JSON.stringify({ status: row2.station?.status }),
      );
    }
    assert(
      "vision_used_authorized_crop",
      visionCalls.length === 1 && visionCalls[0]?.sha === captureLog?.digest,
      JSON.stringify(visionCalls),
    );
    if (!key) {
      report.steps.station.blockedBy = "MODELBEST_API_KEY 未配置：vision 回调未发云端，观察为空";
    }
  } finally {
    await app.close();
  }
} catch (error) {
  report.error = error.message;
  report.assertions.run = { ok: false, detail: error.message };
}

report.finishedAt = new Date().toISOString();
report.durationMs = Date.now() - startedAt;
const reportFile = join(saveDir, "report.json");
writeFileSync(reportFile, JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(JSON.stringify(report, null, 2));
if (report.error) process.exitCode = 1;
