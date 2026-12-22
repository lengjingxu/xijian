import { createFaceLibrary } from "./phase1/agent/face-library.mjs";
import { visitOf } from "./station.mjs";

export { createFaceLibrary };

export function faceRevisitPlugin({
  faces,
  clock = Date.now,
  onFace,
  onTableFace,
} = {}) {
  if (!faces) throw Error("需要人脸库实例");
  if (typeof clock !== "function") throw Error("invalid_clock");

  function identifyAt(id, embedding, { at } = {}) {
    const seenAt = at === undefined ? clock() : at;
    if (!Number.isFinite(seenAt)) throw Error("invalid_time");
    return faces.identify(embedding, { at: seenAt, tableKey: id });
  }

  function applyToJob(job, face) {
    if (!job || typeof job !== "object" || !job.result || typeof job.result !== "object") return job;
    if (!face || typeof face !== "object") return job;
    return { ...job, result: { ...job.result, face } };
  }

  function summaryOf(id, face) {
    return {
      personId: face.personId,
      score: face.score,
      isReturning: face.isReturning,
      visitCount: face.visitCount,
      label: face.label,
      visitIncremented: face.visitIncremented,
      isNew: face.isNew,
      tableKey: id,
      at: face.at,
    };
  }

  function identify(id, embedding, { at, job } = {}) {
    const face = identifyAt(id, embedding, { at });
    const summary = summaryOf(id, face);
    if (typeof onTableFace === "function") onTableFace(id, summary);
    if (typeof onFace === "function") onFace(summary, job);
    return job ? applyToJob(job, summary) : summary;
  }

  function attachStation(station, { db, snapshot } = {}) {
    if (!station || typeof station.capture !== "function" || typeof station.inspect !== "function")
      throw Error("需要 station 实例");
    if (db) db.exec("CREATE TABLE IF NOT EXISTS table_faces(id TEXT PRIMARY KEY, body TEXT)");
    const originalCapture = station.capture;
    const originalInspect = station.inspect;
    const originalPreview = station.preview;
    const byVisit = new Map();
    let peeking = false;
    const peekVisit = (id) => {
      if (peeking || typeof snapshot !== "function") return null;
      peeking = true;
      try {
        const view = snapshot();
        const row = view?.tables?.find?.((item) => item.id === id);
        return row ? visitOf(row) : null;
      } catch {
        return null;
      } finally {
        peeking = false;
      }
    };
    const currentVisit = (id) => {
      const job = originalInspect(id);
      if (job?.visit) return job.visit;
      return peekVisit(id);
    };
    function readStored(visit) {
      if (!db) return null;
      const row = db.prepare("SELECT body FROM table_faces WHERE id=?").get(visit);
      return row ? JSON.parse(row.body).current : null;
    }
    function remember(visit, summary) {
      if (!visit || !summary) return;
      byVisit.set(visit, summary);
      if (!db) return;
      const row = db.prepare("SELECT body FROM table_faces WHERE id=?").get(visit);
      const record = row ? JSON.parse(row.body) : { visit, current: null, history: [] };
      record.current = summary;
      record.history.push(summary);
      if (record.history.length > 64) record.history.splice(0, record.history.length - 64);
      db.prepare("INSERT OR REPLACE INTO table_faces VALUES(?,?)").run(visit, JSON.stringify(record));
    }
    function faceFor(id, visit) {
      const key = visit ?? (id ? peekVisit(id) : null);
      if (!key) return null;
      return byVisit.get(key) || readStored(key);
    }
    function inspect(id) {
      const job = originalInspect(id);
      if (!job) return job;
      return applyToJob(job, faceFor(id, job.visit));
    }
    function attachFace(id, summary, visit) {
      if (!summary || !visit) return;
      remember(visit, summary);
    }
    const preview = originalPreview
      ? async (...args) => {
          const job = await originalPreview(...args);
          if (!job) return job;
          return applyToJob(job, faceFor(job.id || args[0], job.visit));
        }
      : undefined;
    const api = {
      capture: (frame, observe, options) => originalCapture(frame, observe, options),
      identify: (id, embedding, { at } = {}) => {
        const visit = currentVisit(id);
        if (!visit) throw Error("无此桌位");
        const face = identifyAt(id, embedding, { at });
        const summary = summaryOf(id, face);
        summary.visit = visit;
        remember(visit, summary);
        if (typeof onTableFace === "function") onTableFace(id, summary);
        if (typeof onFace === "function") onFace(summary);
        return summary;
      },
      faceOf: (id) => {
        const visit = currentVisit(id);
        return visit ? byVisit.get(visit) || readStored(visit) : null;
      },
      summary: (id) => {
        const visit = currentVisit(id);
        const face = visit ? byVisit.get(visit) || readStored(visit) : null;
        return face ? summaryOf(id, face) : null;
      },
      install() {
        station.inspect = inspect;
        if (preview) station.preview = preview;
        station.attachFace = attachFace;
        station.faceRevisit = api;
        return api;
      },
    };
    return api;
  }

  const api = {
    faces,
    identifyAt,
    identify,
    applyToJob,
    faceOf: null,
    attachStation(station, options) {
      const helper = attachStation(station, options);
      api.identify = (id, embedding, opts) => helper.identify(id, embedding, opts);
      api.faceOf = (id) => helper.faceOf(id);
      return helper.install();
    },
  };
  return api;
}

export function createStationFaceRevisit({
  db,
  clock,
  snapshot,
  faces,
  threshold,
  visitWindowMs,
} = {}) {
  const library = faces || createFaceLibrary({ clock, threshold, visitWindowMs });
  if (db) db.exec("CREATE TABLE IF NOT EXISTS table_faces(id TEXT PRIMARY KEY, body TEXT)");
  const plugin = faceRevisitPlugin({ faces: library, clock });
  function identify(id, embedding, { at } = {}) {
    const face = plugin.identifyAt(id, embedding, { at });
    const row = snapshot?.().tables?.find?.((item) => item.id === id);
    const visit = row ? visitOf(row) : null;
    const summary = {
      personId: face.personId,
      score: face.score,
      isReturning: face.isReturning,
      visitCount: face.visitCount,
      label: face.label,
      visitIncremented: face.visitIncremented,
      isNew: face.isNew,
      tableKey: id,
      visit,
      at: face.at,
    };
    if (db) {
      const key = visit || id;
      const existing = db.prepare("SELECT body FROM table_faces WHERE id=?").get(key);
      const record = existing ? JSON.parse(existing.body) : { visit: key, current: null, history: [] };
      record.current = summary;
      record.history.push(summary);
      if (record.history.length > 64) record.history.splice(0, record.history.length - 64);
      db.prepare("INSERT OR REPLACE INTO table_faces VALUES(?,?)").run(key, JSON.stringify(record));
    }
    return summary;
  }
  function current(id) {
    if (!db) return null;
    const row = snapshot?.().tables?.find?.((item) => item.id === id);
    const key = row ? visitOf(row) : null;
    if (key) {
      const record = db.prepare("SELECT body FROM table_faces WHERE id=?").get(key);
      if (record) return JSON.parse(record.body).current;
    }
    return null;
  }
  return { faces: library, plugin, identify, current };
}
