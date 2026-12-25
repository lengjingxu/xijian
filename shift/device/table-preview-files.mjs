// macOS private evidence writer for the guarded local tool. Never imported
// by the web service. Each successful write is independent of later frames.
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tablePair } from "./controlled-scene.mjs";
import { controlledSource, gray } from "./live-calibration.mjs";
import { hash } from "../../edge-runtime/device.mjs";

function annotate(jpeg, receipt) {
  const { measured, frameId, sha256 } = receipt;
  const stamp = new Date(measured + 28800000)
    .toISOString()
    .slice(0, 23)
    .replace("T", " ");
  const text = (size, y, color, value) => [
    "-fill",
    color,
    "-pointsize",
    String(size),
    "-annotate",
    "+34+" + y,
    value,
  ];
  // No screenshot. ImageMagick gets the original crop on stdin, and writes
  // the enlarged, labelled copy to memory without a pixel cache on disk.
  const args = [
    "-limit",
    "disk",
    "0",
    "-size",
    "632x560",
    "xc:#112d38",
    "-font",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "-gravity",
    "NorthWest",
    ...text(27, 19, "white", "松果 CAM  /  模拟餐厅拍屏  /  T01 桌心"),
    ...text(20, 65, "#a6dbd4", frameId + "   " + stamp + " 北京时间"),
    "(",
    "jpeg:-",
    "-filter",
    "point",
    "-resize",
    "552x312!",
    ")",
    "-geometry",
    "+40+119",
    "-composite",
    "-stroke",
    "#64dfc3",
    "-strokewidth",
    "3",
    "-fill",
    "none",
    "-draw",
    "rectangle 36,115 596,435",
    "-stroke",
    "none",
    ...text(22, 450, "#f2ca71", "仅本机预览  ·  待本人确认  ·  未送模"),
    ...text(
      18,
      491,
      "white",
      "绿框为后期标注的裁切边界，原图 276 × 156，无模型判断",
    ),
    ...text(16, 527, "#bad9e0", "JPEG SHA-256    " + sha256.slice(0, 28)),
    "-strip",
    "png:-",
  ];
  return new Promise((resolve, reject) => {
    const fail = () => reject(Error("本机标注失败"));
    const child = execFile(
      "magick",
      args,
      {
        encoding: "buffer",
        timeout: 4500,
        maxBuffer: 2000000,
        env: { PATH: process.env.PATH },
      },
      (e, data) => {
        if (
          e ||
          data.length < 24 ||
          data.readUInt32BE(16) !== 632 ||
          data.readUInt32BE(20) !== 560
        )
          return fail();
        resolve(data);
      },
    );
    child.stdin.on("error", fail);
    child.stdin.end(jpeg);
  });
}

export function privatePreviewFiles(root) {
  // Require a fresh directory under an operator-selected private parent.
  mkdirSync(root, { mode: 0o700 });
  return async (crop, receipt, check) => {
    const { frameId, sha256 } = receipt;
    if (
      !/^F[1-9]\d*$/.test(frameId) ||
      receipt.type !== "local-preview" ||
      receipt.source !== controlledSource ||
      receipt.tableScene !== tablePair ||
      receipt.id !== "T01" ||
      receipt.purpose !== "table" ||
      receipt.pending !== true ||
      receipt.sent !== false ||
      receipt.sendCrops !== false ||
      receipt.localOnly !== true ||
      hash(crop) !== sha256
    )
      throw Error("预览凭据无效");
    const decoded = await gray(crop, 276, 156);
    decoded.fill(0);
    if (hash(crop) !== sha256) throw Error("原图摘要不符");
    const dest = join(root, frameId);
    const save = (name, bytes) =>
      writeFileSync(join(dest, name), bytes, {
        mode: 0o600,
        flag: "wx",
        flush: true,
      });
    check();
    mkdirSync(dest, { mode: 0o700 });
    save("original.jpg", crop);
    save("receipt.json", JSON.stringify(receipt, null, 2));
    const copy = await annotate(crop, receipt);
    try {
      check();
      save("annotated.png", copy);
    } finally {
      copy.fill(0);
    }
  };
}
