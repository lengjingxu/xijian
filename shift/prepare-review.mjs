import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { hash } from "../edge-runtime/device.mjs";
const samples = [];
function capture(id, group, source, rect, video = null) {
  const original = readFileSync(source);
  const [width, height] = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      source,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(",")
    .map(Number);
  const [x, y, w, h] = rect;
  if (x < 0 || y < 0 || x + w > width || y + h > height) throw Error(id);
  const input = "review/media/" + id + ".jpg";
  const filter = "crop=" + [w, h, x, y].join(":") + ":exact=1,scale=768:-2";
  const jpeg = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-i",
    source,
    "-vf",
    filter,
    "-frames:v",
    "1",
    "-map_metadata",
    "-1",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "-q:v",
    "2",
    "pipe:1",
  ]);
  writeFileSync(input, jpeg);
  samples.push({
    id,
    group,
    source,
    width,
    height,
    rect,
    input,
    sourceSha: hash(original),
    sha: hash(jpeg),
    video,
  });
}
for (const stage of ["left", "review", "rework", "clean"])
  capture(
    "table-" + stage,
    "table",
    "frames/T05-" + stage + ".jpg",
    [150, 98, 700, 560],
  );
for (const version of ["v2", "v1"]) {
  const file = "review/media/" + version + ".mp4",
    sha = hash(readFileSync(file)),
    probe = JSON.parse(
      execFileSync("ffprobe", [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_frames",
        "-show_entries",
        "frame=best_effort_timestamp,best_effort_timestamp_time:stream=time_base",
        "-of",
        "json",
        file,
      ]),
    );
  for (const index of version === "v2"
    ? [0, 30, 60, 90, 120, 145]
    : [0, 75, 145]) {
    const frame = probe.frames[index],
      id = version + "-" + index,
      source = "review/media/" + id + ".png";
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      file,
      "-vf",
      "select=eq(n\\," + index + ")",
      "-frames:v",
      "1",
      source,
    ]);
    capture(id, version, source, [96, 44, 1088, 648], {
      file,
      sha,
      index,
      pts: frame.best_effort_timestamp,
      timeBase: probe.streams[0].time_base,
      seconds: Number(frame.best_effort_timestamp_time),
    });
  }
}
const boxes = [
  [0.312, 0.56],
  [0.384, 0.395],
  [0.218, 0.686],
  [0.245, 0.355],
  [0.803, 0.674],
  [0.835, 0.49],
  [0.65, 0.43],
  [0.775, 0.325],
];
boxes.forEach(([x, y], i) => {
  const width = [2, 4].includes(i) ? 820 : 680,
    height = Math.floor(width * 0.6);
  capture("hall-T0" + (i + 1), "hall", "public/hall.jpg", [
    Math.floor(x * 2688 - width * 0.5),
    Math.floor(y * 1536 - height * 0.55),
    width,
    height,
  ]);
});
if (new Set(samples.map((s) => s.sha)).size !== samples.length)
  throw Error("duplicate input");
writeFileSync("review/samples.json", JSON.stringify(samples, null, 2));
