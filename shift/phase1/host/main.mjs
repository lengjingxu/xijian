import { serve } from "./server.mjs";
import { createController } from "./controller.mjs";
import { createFaceLibrary } from "../agent/face-library.mjs";
import { createOfflineFace, loadOfflineFaceSamples } from "./offline-face.mjs";

const faceLibrary =
  process.env.SHIFT_FACE === "1"
    ? createFaceLibrary({ persist: process.env.SHIFT_FACE_DB || "data/faces.json" })
    : null;
const faceSpec =
  process.env.SHIFT_FACE === "1"
    ? loadOfflineFaceSamples(
        process.env.SHIFT_FACE_SAMPLES === "off"
          ? null
          : process.env.SHIFT_FACE_SAMPLES || "data/face-samples.json",
      )
    : null;
const offlineFace = faceSpec ? createOfflineFace({ spec: faceSpec }) : null;
const controller = await createController({
  offlineFace,
  faceOf: (item, snapshot, agent) => {
    if (!faceLibrary) return null;
    const embedding = item?.faceEmbedding ?? agent?.face?.[item?.tableKey]?.embedding;
    return embedding ? faceLibrary.match(embedding) : null;
  },
});
try {
  const server = await serve(controller);
  console.log("席间 · 离线午市。仅本机店长使用，链接五分钟内有效，仅用一次。");
  if (faceSpec) {
    console.log("人脸提示已启用：" + (faceSpec.source || "按需注入") + "（只给店长提示，不派单、不关单）");
  }
  console.log(server.url);
  await new Promise((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  await server.close();
} finally {
  await controller.close();
}
