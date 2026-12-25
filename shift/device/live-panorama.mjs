// Explicit, in-process only, for a protected projection of a simulated restaurant.
// It has no HTTP acquisition or approval token. The presenter owns its physical
// window, exposure guard, exclusive device and durable capture ledger.
import { randomUUID } from "node:crypto";
import { hash } from "../../edge-runtime/device.mjs";
import { cropJpeg } from "./maixcam2.mjs";
import { controlledSource, gray } from "./live-calibration.mjs";

import { features, zones } from "./table-change.mjs";
const boardHash =
  "6ec767aa7e52c3fde943c2ccd868108482bd1478828458240ff9fb8ce775757b";
const scenes = {
  zones: {
    targets: Object.fromEntries(
      Object.keys(zones([0, 0])).map((id) => [id, "本桌及本桌座位"]),
    ),
  },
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
const movie =
  "b6e67e7787173fe96afb04394549775c2450b0e2ece1b9a07066f77da79d936b";
const control = Symbol("guarded panorama");
export const openPanorama = (station) =>
  station.calibrate({ type: "approve", control });
export function panoramaCamera({
  scene,
  sendPanorama,
  sendTables,
  controlled,
  device,
  read,
  guard,
  register,
  save,
  stream,
}) {
  const split = scene === "zones";
  if (
    !Object.hasOwn(scenes, scene) ||
    (split
      ? sendPanorama !== false || sendTables !== true || !stream
      : sendPanorama !== true || sendTables === true) ||
    controlled !== true ||
    !/^maixcam2@[^#]+#[^#]+$/.test(device) ||
    ![read, guard, register, save].every((f) => typeof f === "function")
  )
    throw Error("缺少独立餐厅全景授权");
  const { assets, targets } = scenes[scene];
  // The exclusive stream is an explicit in-process capability. Snapshot
  // its identity, never guess capture mode from frame metadata.
  const continuous = stream !== undefined;
  const streamId = stream?.id;
  const owns = stream?.owns;
  if (
    continuous &&
    ((!split && scene !== "hall") ||
      typeof streamId !== "string" ||
      !/^[0-9a-f]{32}$/.test(streamId) ||
      typeof owns !== "function")
  )
    throw Error("缺少受保护的全景视频会话");
  function protectedNow() {
    try {
      return guard() === true && (!continuous || owns(streamId) === true);
    } catch {
      return false;
    }
  }
  let lastFrame = 0,
    lastDeviceAt = 0;
  function exclusive(m, at) {
    if (!continuous)
      return (
        m.camera_closed === true &&
        !!m.busy_acquired &&
        !!m.busy_released &&
        m.busy_exists_after === false &&
        m.stream_id === undefined
      );
    return (
      m.camera_closed === false &&
      m.busy_acquired === true &&
      m.busy_released === false &&
      m.busy_exists_after === true &&
      m.stream_id === streamId &&
      Number.isSafeInteger(m.frame_no) &&
      m.frame_no > lastFrame &&
      at > lastDeviceAt
    );
  }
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
        !protectedNow())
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
        !protectedNow() ||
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
        (continuous
          ? sourceHash !== (split ? boardHash : movie)
          : !assets.includes(sourceHash)) ||
        frame.device !== device ||
        !m ||
        m.hostname !== device.split("#")[1] ||
        frame.saved ||
        !exclusive(m, frame.at) ||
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
      if (continuous) {
        lastFrame = m.frame_no;
        lastDeviceAt = frame.at;
      }
      if (split && id) {
        const order = ++seq,
          rev = grant.revision;
        const children = await Promise.all(
          Object.entries(grant.zones).map(async ([key, area]) => {
            const bytes = await cropJpeg(frame.jpeg, area.crop, {
              native: true,
            });
            return {
              id: key,
              at,
              device,
              seq: order,
              digest: hash(bytes),
              revision: rev,
              source: controlledSource,
              crop: area.crop.slice(),
              temperature_c: m.temp_mc / 1000,
              purpose: "both",
              grid: features(pixels, area),
              jpeg: bytes,
              streamFrame: lastFrame,
              frameDigest: frame.digest,
            };
          }),
        );
        verify();
        return children;
      }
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
        ...(continuous
          ? {
              streamFrame: lastFrame,
              deviceAt: lastDeviceAt,
              frameDigest: frame.digest,
            }
          : {}),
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
      !protectedNow()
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
      ...(split
        ? { zones: zones(geometry.crop) }
        : {
            details:
              scene === "four"
                ? {
                    T01: [0, 0, 220, 124],
                    T02: [226, 0, 448, 124],
                    T03: [0, 126, 220, 252],
                    T04: [226, 128, 448, 252],
                  }
                : { T01: [224, 42, 374, 246] },
          }),
      width: 640,
      height: 480,
      anchor: [80, 68, 116, 136],
      regions: Object.fromEntries(
        ids.map((id) => [
          id,
          split ? zones(geometry.crop)[id].crop : geometry.crop.slice(),
        ]),
      ),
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
    async scan(revision) {
      if (!split) throw Error("未授权分桌观察");
      requireRegion("T01", revision);
      return acquire("zones");
    },
    capture(id, revision) {
      if (split) throw Error("分桌观察禁止直传");
      requireRegion(id, revision);
      return acquire(id);
    },
  };
}
