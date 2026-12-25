// macOS private evidence writer for the guarded local tool. Never imported
// by the web service. Each successful write is independent of later frames.
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claimPreview } from "./table-preview.mjs";
import { gray } from "./live-calibration.mjs";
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
    "632x608",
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
    ...text(22, 449, "#f2ca71", "仅本人本机查看 · 内容未核验 · 禁止外发"),
    ...text(
      18,
      487,
      "white",
      "待本人复核 · 未送模 · 未识别 · 绿框仅标注裁切边界",
    ),
    ...text(
      17,
      523,
      "#f2ca71",
      receipt.anomalies.length
        ? "参照差异  " + receipt.anomalies.join("、")
        : "未发现参照差异，仍须本人核对",
    ),
    ...text(
      16,
      563,
      "#bad9e0",
      "276 × 156   JPEG SHA-256    " + sha256.slice(0, 28),
    ),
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
          data.readUInt32BE(20) !== 608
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
  return async (crop, ticket, check) => {
    const receipt = claimPreview(crop, ticket, check);
    const { frameId, sha256 } = receipt;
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
    const copy = await annotate(crop, receipt);
    try {
      if (hash(crop) !== sha256) throw Error("原图摘要不符");
      check();
      mkdirSync(dest, { mode: 0o700 });
      try {
        save("original.jpg", crop);
        save("annotated.png", copy);
        save("receipt.json", JSON.stringify(receipt, null, 2));
        check();
      } catch (error) {
        // Only this newly created frame directory belongs to this attempt.
        rmSync(dest, { recursive: true, force: true });
        throw error;
      }
    } finally {
      copy.fill(0);
    }
  };
}
