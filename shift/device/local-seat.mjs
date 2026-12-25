import { randomUUID } from "node:crypto";
import { stamp, visitOf } from "../station.mjs";
import { createAgent } from "../phase1/agent/index.mjs";
import { cropDigest, hash } from "../phase1/agent/gate.mjs";
import { calibratedCamera } from "./live-calibration.mjs";
import { captureMaixcam2 } from "./maixcam2.mjs";
import { detectSeat } from "./seat-vision.mjs";
import { seatTracker } from "./seat-tracker.mjs";

export function readSeatCamera(options) {
  return captureMaixcam2({
    ...options,
    localSeat: true,
    busyRetries: 0,
    timeoutMs: 9800,
  });
}

// The seat policy reads the real visit, never creates or updates a bill.
export function seatSnapshot(row, runId) {
  const tableKey = row.id,
    occupancy = hash(visitOf(row)),
    cycle = hash([tableKey, occupancy]);
  const bills = row.items.length ? [cycle] : [];
  return {
    storeKey: "floor",
    runId,
    tables: {
      [tableKey]: { tableKey, cycle, occupancy, bindingRev: row.revision },
    },
    cycles: {
      [cycle]: {
        cycle,
        bindingRev: row.revision,
        seatedAt: row.arrived,
        greetedAt: row.greeted,
        paidAt: row.paid,
        leftAt: row.left,
        bills,
      },
    },
    bills: row.items.length
      ? {
          [cycle]: {
            cycle,
            status: "ordered",
            sourceVersion: row.revision,
            lines: row.items.map((item, index) => ({
              lineId: String(index),
              count: 1,
              orderedAt: item.at,
              confirmedServed: item.served != null ? 1 : 0,
            })),
          },
        }
      : {},
  };
}

function sessionFor(row, grant, clock) {
  const id = row.id,
    runId = randomUUID(),
    snapshot = seatSnapshot(row, runId);
  const rect = grant.regions[id],
    regionRev = parseInt(hash(grant.revision).slice(0, 12), 16);
  const device = grant.device;
  const track = seatTracker();
  let pending,
    accepted = false;
  const agent = createAgent({
    clock,
    storeKey: snapshot.storeKey,
    runId,
    seatOnly: true,
    calibration: { [id]: { device, rect, regionRev } },
    observe: ({ sample, frameSeq, capturedAt }) => {
      if (
        !pending ||
        pending.seq !== frameSeq ||
        pending.at !== capturedAt ||
        pending.digest !== sample
      )
        throw Error("帧关联失败");
      pending.read = true;
      const facts = pending.facts;
      if (facts.seated === true) accepted = true;
      return facts;
    },
  });
  return {
    version: stamp(row),
    revision: grant.revision,
    at: clock(),
    last: null,
    agent,
    async update(sample, observed) {
      const { at, seq, digest } = sample;
      if (
        sample.device !== device ||
        sample.id !== id ||
        sample.revision !== grant.revision ||
        hash(sample.crop) !== hash(rect) ||
        digest !== observed.digest ||
        clock() < at ||
        clock() - at > 15000
      )
        throw Error("座位画面失效");
      const { facts, detail } = track(observed, at);
      if (facts.seated === false && !accepted) {
        facts.seated = null;
        facts.visible = false;
      }
      const { cells, background } = observed.features;
      const excluded = cells.flatMap((_, i) => {
        const c = i % 12,
          r = Math.floor(i / 12);
        return (c >= 5 && c <= 9 && r >= 1 && r <= 4) ||
          (c >= 4 && c <= 6 && r >= 8 && r <= 9)
          ? [i]
          : [];
      });
      const region = {
        tableKey: id,
        regionRev,
        rect,
        cells,
        excluded,
        stableSeat: facts.visible,
        privacySafe: true,
        occluded: !detail.good,
        sample: digest,
      };
      const frame = {
        device,
        boot: runId,
        live: true,
        closed: true,
        busy: false,
        regionRev,
        frameSeq: seq,
        capturedAt: at,
        regions: [region],
        background,
      };
      region.cropDigest = cropDigest(frame, region);
      pending = { digest, seq, at, facts, read: false };
      const state = await agent.tick({
        snapshot,
        frames: [frame],
        verifiedEmpty: facts.seated === false ? id : null,
      });
      const read = pending.read;
      pending = null;
      if (
        !state.authorized ||
        state.counters.failed ||
        state.errors.some(
          (e) => e.at === state.now && e.reason !== "obstructed",
        )
      )
        throw Error("座位证据未通过校验");
      this.at = at;
      const gate = state.regions[0];
      this.last = {
        at,
        seq,
        digest,
        source: "macOS Vision",
        binding: hash([
          device,
          grant.revision,
          rect,
          this.version,
          seq,
          at,
          digest,
        ]),
        facts,
        detail,
        read,
        round: gate?.round,
        ratio: gate?.ratio,
        armed: gate?.armed,
        detector: observed.response,
      };
    },
    view() {
      const { advice, reviews, changes } = agent.inspect();
      return { last: this.last, advice, reviews, changes: changes.slice(-10) };
    },
  };
}

export function createSeatService({ host, user, readCamera = readSeatCamera }) {
  const camera = calibratedCamera({ host, user, readCamera });
  return { connect: (snapshot) => seatStation({ camera, snapshot }) };
}
export function seatStation({
  camera,
  snapshot,
  clock = Date.now,
  detect = detectSeat,
}) {
  let closed = false,
    flight = null,
    next = 0;
  const sessions = new Map();
  function invalidate(id) {
    if (id) sessions.delete(id);
    else sessions.clear();
  }
  function current(id) {
    return snapshot().tables.find((r) => r.id === id);
  }
  function live(id, s, row) {
    const age = clock() - s.at;
    return (
      !closed &&
      sessions.get(id) === s &&
      row?.arrived &&
      !row.left &&
      s.version === stamp(row) &&
      s.revision === camera.status().revision &&
      age >= 0 &&
      age < 45000
    );
  }
  function check(id, s) {
    if (!live(id, s, current(id))) throw Error("座位授权、桌次或证据已变化");
  }
  async function capture(id, s) {
    const sample = await camera.capture(id, s.revision);
    try {
      check(id, s);
      const result = await detect({
        jpeg: sample.jpeg,
        crop: sample.crop,
        digest: sample.digest,
      });
      check(id, s);
      await s.update(sample, result);
      check(id, s);
      return { ok: true, seq: sample.seq };
    } finally {
      sample.jpeg.fill(0);
    }
  }
  async function refresh(id, revision) {
    if (closed || flight || camera.busy || clock() < next)
      throw Error("请稍后取帧");
    const grant = camera.requireRegion(id, revision);
    const row = current(id);
    if (!row?.arrived || row.left) throw Error("请先核对当前在席桌次");
    let s = sessions.get(id);
    if (!s || !live(id, s, row)) {
      s = sessionFor(row, grant, clock);
      sessions.set(id, s);
    }
    next = clock() + 5000;
    flight = capture(id, s);
    try {
      return await flight;
    } catch {
      if (sessions.get(id) === s) invalidate(id);
      throw Error("本地座位观察中断，核对机位后重新采集空座参照");
    } finally {
      flight = null;
    }
  }
  async function calibrate(event) {
    if (closed) throw Error("已停止");
    if (event.type !== "revoke" && event.scope !== "local-seat")
      throw Error("请明确授权本地座位观察");
    if (event.type === "revoke" || event.type === "baseline") invalidate();
    if (event.type !== "revoke" && flight) throw Error("请等待本轮完成");
    return camera.calibrate(event);
  }
  return {
    refresh,
    calibrate,
    invalidate,
    inspect(id, view) {
      const s = sessions.get(id);
      const row = view.tables.find((t) => t.id === id);
      if (s && live(id, s, row)) return s.view();
      return null;
    },
    state: () => ({
      source: "local-seat",
      calibration: camera.status(),
      hasKey: false,
      tables: {},
      next,
    }),
    frame: () => null,
    timer() {
      for (const [id, s] of sessions)
        if (!live(id, s, current(id))) invalidate(id);
    },
    async close() {
      closed = true;
      invalidate();
      camera.revoke();
      if (flight) await Promise.allSettled([flight]);
    },
  };
}
