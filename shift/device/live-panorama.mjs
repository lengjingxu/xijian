// Explicit, in-process only, for a protected projection of a simulated restaurant.
// It has no HTTP acquisition or approval token. The presenter owns its physical
// window, exposure guard, exclusive device and durable capture ledger.
import { randomUUID } from "node:crypto";
import { hash } from "../../edge-runtime/device.mjs";
import { cropJpeg } from "./maixcam2.mjs";
import { controlledSource, gray } from "./live-calibration.mjs";

const scenes = {
  four: {
    assets: [
      "292f37e9e0b8e425fc652dcecfd95d69c73b340fb39770a6961600bca3b56eb1",
    ],
    targets: {
      T01: "左上方的方桌和其座位",
      T02: "右上方的方桌和其座位",
      T03: "左下方的方桌和其座位",
      T04: "右下方的方桌和其座位",
    },
  },
  hall: {
    assets: [
      "64ddbac65f80acb40dab92e7defbcd50ab8631ef368b0d7d5d353080180bdd06",
      "a6ea1cb735bc3a3167113b46fbe79c0cdf182867b0cc1babca7628d8b4c98dd3",
    ],
    targets: {
      T01: "画面最前方正中的大方桌，座位只看它右手边靠镜头的椅子，不计背景人或别桌",
    },
  },
};
const control = Symbol("guarded panorama");
export const openPanorama = (station) =>
  station.calibrate({ type: "approve", control });
export function panoramaCamera({
  scene,
  sendPanorama,
  controlled,
  device,
  read,
  guard,
  register,
  save,
}) {
  if (
    !Object.hasOwn(scenes, scene) ||
    sendPanorama !== true ||
    controlled !== true ||
    !/^maixcam2@[^#]+#[^#]+$/.test(device) ||
    ![read, guard, register, save].every((f) => typeof f === "function")
  )
    throw Error("缺少独立餐厅全景授权");
  const { assets, targets } = scenes[scene];
  let grant,
    geometry,
    boot,
    last = 0,
    seq = 0,
    busy = false,
    generation = 0,
    opened = false;
  const revoke = () => {
    generation++;
    grant = undefined;
    geometry = undefined;
  };
  function status() {
    if (
      grant &&
      (Date.now() < grant.approvedAt ||
        Date.now() >= grant.until ||
        guard() !== true)
    )
      revoke();
    return grant
      ? structuredClone(grant)
      : { regions: {}, reason: "餐厅全景未授权" };
  }
  function requireRegion(id, revision) {
    const state = status();
    if (!revision || revision !== state.revision || !Object.hasOwn(targets, id))
      throw Error("餐厅全景授权不符");
    return state;
  }
  async function acquire(id) {
    if (busy) throw Error("相机正在取帧");
    busy = true;
    const start = Date.now(),
      epoch = generation;
    let frame, pixels, jpeg;
    const verify = () => {
      if (
        guard() !== true ||
        generation !== epoch ||
        Date.now() - start > 15000 ||
        (id && (!grant || Date.now() >= grant.until))
      )
        throw Error("全景保护已中止");
    };
    try {
      verify();
      const result = await read(id);
      frame = result.frame;
      verify();
      const { at, sourceHash } = result;
      const m = frame.telemetry;
      if (
        !assets.includes(sourceHash) ||
        frame.device !== device ||
        !m ||
        m.hostname !== device.split("#")[1] ||
        frame.saved ||
        m.camera_closed !== true ||
        !m.busy_acquired ||
        !m.busy_released ||
        m.busy_exists_after !== false ||
        !Number.isSafeInteger(at) ||
        at < start ||
        at > Date.now() ||
        at <= last ||
        !Number.isSafeInteger(frame.at) ||
        !/^[0-9a-f]{64}$/.test(frame.bootId) ||
        (boot && boot !== frame.bootId) ||
        frame.width !== 640 ||
        frame.height !== 480 ||
        !Buffer.isBuffer(frame.jpeg) ||
        frame.jpeg.length > 2097152 ||
        hash(frame.jpeg) !== frame.digest
      )
        throw Error("全景采集来源、时序或设备异常");
      pixels = await gray(frame.jpeg, 640, 480);
      const marks = register(pixels);
      if (
        !Array.isArray(marks) ||
        marks.length !== 4 ||
        marks.some(
          (m, i) =>
            !Number.isFinite(m.score) ||
            m.score < 0.65 ||
            m.score > 1 ||
            ["x", "y"].some(
              (k) =>
                !Number.isInteger(m[k]) ||
                Math.abs(m[k]) >= 16 ||
                (geometry && Math.abs(m[k] - geometry.marks[i][k]) > 2),
            ),
        )
      )
        throw Error("全景参照异常");
      const shift = ["x", "y"].map(
        (k) => 2 * Math.round(marks.reduce((s, m) => s + m[k], 0) / 8),
      );
      const crop =
        geometry?.crop ?? [128, 48, 576, 300].map((v, i) => v + shift[i % 2]);
      if (
        marks.some(
          (m) =>
            Math.abs(m.x - (crop[0] - 128)) > 7 ||
            Math.abs(m.y - (crop[1] - 48)) > 7,
        )
      )
        throw Error("全景边界不确定");
      geometry ??= structuredClone({ crop, marks });
      boot = frame.bootId;
      last = at;
      jpeg = await cropJpeg(frame.jpeg, crop, { native: true });
      const decoded = await gray(jpeg, 448, 252);
      decoded.fill(0);
      verify();
      const digest = hash(jpeg);
      if (!id) return digest;
      const sample = {
        at,
        seq: ++seq,
        digest,
        device,
        crop: crop.slice(),
        purpose: "both",
        source: controlledSource,
        id,
        revision: grant.revision,
        temperature_c: m.temp_mc / 1000,
      };
      await save(jpeg, {
        ...structuredClone(sample),
        sourceHash,
        marks: structuredClone(marks),
        scene,
      });
      verify();
      if (hash(jpeg) !== digest) throw Error("全景摘要不符");
      return { ...sample, jpeg };
    } catch (e) {
      jpeg?.fill(0);
      revoke();
      throw e;
    } finally {
      pixels?.fill(0);
      if (Buffer.isBuffer(frame?.jpeg)) frame.jpeg.fill(0);
      if (!id) jpeg?.fill(0);
      busy = false;
    }
  }
  async function calibrate(event) {
    if (event.type === "revoke") {
      revoke();
      return status();
    }
    if (event.control !== control || event.type !== "approve" || opened)
      throw Error("只接受专窗一次性全景授权");
    opened = true;
    const start = Date.now(),
      epoch = generation;
    const baseline = await acquire(null),
      review = await acquire(null);
    if (
      baseline === review ||
      generation !== epoch ||
      Date.now() - start > 120000 ||
      guard() !== true
    )
      throw Error("全景双帧无效");
    const approvedAt = Date.now(),
      ids = Object.keys(targets);
    grant = {
      revision: randomUUID(),
      device,
      approvedAt,
      until: approvedAt + 600000,
      baseline,
      review,
      source: controlledSource,
      panorama: scene,
      targets: { ...targets },
      details:
        scene === "four"
          ? {
              T01: [0, 0, 220, 124],
              T02: [226, 0, 448, 124],
              T03: [0, 126, 220, 252],
              T04: [226, 128, 448, 252],
            }
          : { T01: [224, 42, 374, 246] },
      width: 640,
      height: 480,
      anchor: [80, 68, 116, 136],
      regions: Object.fromEntries(ids.map((id) => [id, geometry.crop.slice()])),
      purposes: Object.fromEntries(ids.map((id) => [id, "both"])),
    };
    return status();
  }
  return {
    get busy() {
      return busy;
    },
    status,
    requireRegion,
    revoke,
    calibrate,
    capture(id, revision) {
      requireRegion(id, revision);
      return acquire(id);
    },
  };
}
