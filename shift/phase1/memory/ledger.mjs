import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export function digest(value) {
  const text = JSON.stringify(value, (_, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.keys(entry)
            .sort()
            .map((key) => [key, entry[key]]),
        )
      : entry,
  );
  return createHash("sha256").update(text).digest("hex");
}

function verify(condition, reason) {
  if (!condition) throw new Error(reason);
}

function agentJSON(data) {
  const body = JSON.stringify(data, (key, value) => {
    verify(
      !/^(jpeg|image|frame|frames|pixels|base64|raw|rawResponse|prompt|authorization|password|token|secret|apiKey|expect|invariants)$/i.test(
        key,
      ),
      "unsafe checkpoint",
    );
    verify(
      !ArrayBuffer.isView(value) &&
        !(value instanceof ArrayBuffer) &&
        !(value?.type === "Buffer" && Array.isArray(value.data)),
      "binary checkpoint",
    );
    return value;
  });
  verify(body && body.length <= 2_000_000, "invalid checkpoint");
  return body;
}

export function openLedger({ path, storeKey, runId, project }) {
  const db = new DatabaseSync(path);
  function transaction(work) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const tail = () =>
    db.prepare("SELECT coalesce(max(seq),0) AS seq FROM event").get().seq;
  const history = () =>
    db
      .prepare("SELECT * FROM event ORDER BY seq")
      .all()
      .map((row) => {
        verify(row.hash === digest([row.seq, row.body]), "damaged event");
        return { ...JSON.parse(row.body), seq: row.seq };
      });
  function save(key, body, seq) {
    db.prepare("INSERT OR REPLACE INTO checkpoint VALUES(?,?,?,?)").run(
      key,
      seq,
      body,
      digest([key, seq, body]),
    );
  }
  function read(key) {
    const row = db.prepare("SELECT * FROM checkpoint WHERE name=?").get(key);
    if (!row) return null;
    if (row.hash !== digest([key, row.seq, row.body]) || row.seq > tail()) {
      if (key === "projection") return null;
      throw Error("damaged agent checkpoint");
    }
    return row;
  }
  function rebuild() {
    const events = history();
    verify(events.length === tail(), "event sequence gap");
    const state = project(events);
    state.lastSeq = events.length;
    state.schemaVersion = 1;
    save("projection", JSON.stringify(state), events.length);
    return state;
  }
  function current() {
    const row = read("projection");
    const state = row && JSON.parse(row.body);
    if (
      state?.schemaVersion === 1 &&
      state.lastSeq === row.seq &&
      row.seq === tail()
    )
      return state;
    return rebuild();
  }
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL");
    transaction(() => {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      if (!tables.length) {
        db.exec(`CREATE TABLE memory_scope (storeKey TEXT,runId TEXT,version INTEGER,watermark INTEGER);
          CREATE TABLE event (seq INTEGER PRIMARY KEY,eventId TEXT UNIQUE,body TEXT NOT NULL,hash TEXT NOT NULL);
          CREATE TABLE receipt (key TEXT PRIMARY KEY,seq INTEGER,hash TEXT,duplicates INTEGER);
          CREATE TABLE checkpoint (name TEXT PRIMARY KEY,seq INTEGER,body TEXT,hash TEXT);
          CREATE TRIGGER immutable_update BEFORE UPDATE ON event BEGIN SELECT RAISE(ABORT,'immutable'); END;
          CREATE TRIGGER immutable_delete BEFORE DELETE ON event BEGIN SELECT RAISE(ABORT,'immutable'); END;`);
        db.prepare("INSERT INTO memory_scope VALUES(?,?,1,0)").run(
          storeKey,
          runId,
        );
      }
      verify(
        !tables.length || tables.some((row) => row.name === "memory_scope"),
        "foreign database",
      );
      const scope = db.prepare("SELECT * FROM memory_scope").get();
      verify(
        scope?.storeKey === storeKey &&
          scope.runId === runId &&
          scope.version === 1,
        "scope mismatch",
      );
      current();
    });
  } catch (error) {
    db.close();
    throw error;
  }
  function append(input) {
    return transaction(() => {
      const key = JSON.stringify([
        input.sourceScope,
        input.source,
        input.kind,
        input.sourceId,
      ]);
      const receipt = db.prepare("SELECT * FROM receipt WHERE key=?").get(key);
      const existing = db
        .prepare("SELECT seq FROM event WHERE eventId=?")
        .get(input.eventId);
      const ref = receipt ?? existing;
      let event = input;
      if (ref) {
        const original = JSON.parse(
          db.prepare("SELECT body FROM event WHERE seq=?").get(ref.seq).body,
        );
        if (
          receipt?.hash === input.digest &&
          (!existing || existing.seq === receipt.seq)
        ) {
          db.prepare(
            "UPDATE receipt SET duplicates=duplicates+1 WHERE key=?",
          ).run(key);
          return {
            status: "duplicate",
            eventId: original.eventId,
            seq: ref.seq,
          };
        }
        const collision = "collision:" + digest([key, input.digest, ref.seq]);
        const prior = db
          .prepare("SELECT seq FROM event WHERE eventId=?")
          .get(collision);
        if (prior)
          return { status: "conflict", eventId: collision, seq: prior.seq };
        event = {
          ...original,
          kind: "receipt_conflict",
          eventId: collision,
          causeId: original.eventId,
          supersedesId: null,
          receivedAt: input.receivedAt,
          disputedDigest: input.digest,
        };
      }
      const seq = tail() + 1;
      const body = JSON.stringify(event);
      db.prepare("INSERT INTO event VALUES(?,?,?,?)").run(
        seq,
        event.eventId,
        body,
        digest([seq, body]),
      );
      if (!ref)
        db.prepare("INSERT INTO receipt VALUES(?,?,?,0)").run(
          key,
          seq,
          event.digest,
        );
      const state = rebuild();
      return { status: state.lastStatus, eventId: event.eventId, seq };
    });
  }
  return {
    append,
    history,
    rebuild: () => transaction(rebuild),
    snapshot(now) {
      return transaction(() => {
        const state = current();
        const { watermark } = db
          .prepare("SELECT watermark FROM memory_scope")
          .get();
        if (now > watermark)
          db.prepare("UPDATE memory_scope SET watermark=?").run(now);
        state.clockTrusted =
          now >= watermark && now >= (state.lastReceivedAt ?? 0);
        state.duplicates = db
          .prepare("SELECT coalesce(sum(duplicates),0) AS total FROM receipt")
          .get().total;
        return state;
      });
    },
    saveAgent(data, expectedSeq) {
      const body = agentJSON(data);
      return transaction(() => {
        if (tail() !== expectedSeq) return false;
        save("agent", body, expectedSeq);
        return true;
      });
    },
    loadAgent: () => JSON.parse(read("agent")?.body ?? "null"),
    close: () => db.close(),
  };
}
