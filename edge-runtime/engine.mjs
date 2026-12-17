import { DatabaseSync } from "node:sqlite";
import { initial, minute } from "../shift/core.mjs";
import { guard, roi, validate, hash } from "./device.mjs";

const terminal = ["closed", "cancelled", "clear"];
const validId = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(value);
function check(condition) {
  if (!condition) throw Error("conflict");
}
export class Manager {
  constructor(path, device, clock = Date.now) {
    this.device = device;
    this.clock = clock;
    this.busy = false;
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state(id PRIMARY KEY,body); CREATE TABLE IF NOT EXISTS receipts(event PRIMARY KEY,digest); CREATE TABLE IF NOT EXISTS feed(seq INTEGER PRIMARY KEY,body); CREATE TABLE IF NOT EXISTS regions(id PRIMARY KEY,body); CREATE TABLE IF NOT EXISTS source(mode PRIMARY KEY)",
    );
    const source = this.db.prepare("SELECT mode FROM source").get();
    if (source) check(source.mode === device.mode);
    else this.db.prepare("INSERT INTO source VALUES(?)").run(device.mode);
  }
  tx(work) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  get(id) {
    return JSON.parse(
      this.db.prepare("SELECT body FROM state WHERE id=?").get(id)?.body ||
        "null",
    );
  }
  save(job, reason) {
    if (job.due === null || job.failures === 0)
      job.deadline = job.due === null ? null : job.due + 600000;
    job.rev++;
    job.updated = this.clock();
    job.reason = reason;
    this.db
      .prepare("INSERT OR REPLACE INTO state VALUES(?,?)")
      .run(job.id, JSON.stringify(job));
    this.db
      .prepare("INSERT INTO feed(body) VALUES(?)")
      .run(JSON.stringify({ mode: this.device.mode, dispatch: false, ...job }));
  }
  event(input) {
    return this.tx(() => {
      const { eventId, id, type, taskId, at, rect, cycle } = input;
      check(
        validId(eventId) &&
          initial(false, this.clock()).tables.some((table) => table.id === id),
      );
      const digest = hash(JSON.stringify([type, id, taskId, at, rect, cycle]));
      const prior = this.db
        .prepare("SELECT digest FROM receipts WHERE event=?")
        .get(eventId);
      if (prior) {
        check(prior.digest === digest);
        return { duplicate: true };
      }
      const now = this.clock(),
        old = this.get(id);
      check(type === "leave" || type === "calibrate" || validId(cycle));
      check(Number.isSafeInteger(at) && at <= now + 2000 && at >= now - 30000);
      if (type === "calibrate") {
        check(!old || terminal.includes(old.phase));
        this.db
          .prepare("INSERT OR REPLACE INTO regions VALUES(?,?)")
          .run(id, JSON.stringify(validate(rect)));
      } else if (type === "leave") {
        check(!old || (terminal.includes(old.phase) && at > old.updated));
        const region = this.db
          .prepare("SELECT body FROM regions WHERE id=?")
          .get(id);
        this.save(
          {
            id,
            cycle: eventId,
            left: at,
            phase: "check",
            due: now,
            rect: region ? JSON.parse(region.body) : roi,
            rev: 0,
            attempt: 0,
            frame: 0,
            failures: 0,
            seen: [],
          },
          "leave",
        );
      } else {
        check(
          old &&
            old.cycle === cycle &&
            !terminal.includes(old.phase) &&
            at >= old.left,
        );
        if (type === "return") {
          old.phase = "cancelled";
          old.due = null;
        } else if (type === "clean") {
          check(
            old.phase === "open" && taskId === old.taskId && at >= old.updated,
          );
          old.phase = "verify";
          old.confirmed = now;
          old.due = now;
          old.failures = 0;
        } else if (type === "resume") {
          check(old.phase === "hold");
          old.phase = old.taskId
            ? old.confirmed
              ? "verify"
              : "open"
            : "check";
          old.due = old.phase === "open" ? null : now;
          old.failures = 0;
        } else throw Error("type");
        delete old.evidence;
        this.save(old, type);
      }
      this.db.prepare("INSERT INTO receipts VALUES(?,?)").run(eventId, digest);
      return { ok: true };
    });
  }
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const row of this.db.prepare("SELECT id FROM state").all()) {
        const job = this.get(row.id),
          start = this.clock();
        if (job.due === null || job.due > start) continue;
        if (start > job.deadline) {
          job.phase = "hold";
          job.due = null;
          delete job.evidence;
          this.save(job, "expired");
          continue;
        }
        let result, reason;
        try {
          result = await this.device.run(job, job.frame);
        } catch (error) {
          reason =
            /^(missing_frame|http_[0-9]+|duplicate_frame|invalid_response|invalid_facts|unapproved|sample_changed)$/.test(
              error.message,
            )
              ? error.message
              : "unavailable";
        }
        this.tx(() => {
          const current = this.get(job.id);
          if (current.cycle !== job.cycle || current.rev !== job.rev) return;
          const now = this.clock();
          job.attempt++;
          if (reason === "missing_frame") {
            delete job.evidence;
            job.due = null;
            job.phase = "hold";
            this.save(job, reason);
            return;
          }
          if (reason) {
            delete job.evidence;
            if (
              ["invalid_response", "invalid_facts", "duplicate_frame"].includes(
                reason,
              )
            )
              job.frame++;
          }
          if (!reason) {
            job.frame++;
            const { facts, action, digest } = result;
            const repeated = job.seen.includes(digest);
            if (!repeated) job.seen.push(digest);
            job.evidence = {
              at: start,
              decisionSource: result.decisionSource,
              facts,
              action:
                typeof action === "string" && /^[a-z]{1,12}$/.test(action)
                  ? action
                  : null,
              digest,
            };
            if (now > job.deadline || now - start > 45000 || now < start)
              reason = "stale";
            else if (repeated) reason = "duplicate_frame";
            else if (facts?.occupied === true && facts.clear === true) {
              job.phase = "hold";
              job.due = null;
              this.save(job, "occupied");
              return;
            } else if (guard(job.phase, facts) === "retry")
              reason = "uncertain";
            else if (guard(job.phase, facts) !== action)
              reason = "contradiction";
            else if (action === "open" && start - job.first < 3 * minute)
              reason = "early";
            else {
              job.failures = 0;
              job.due = null;
              if (action === "wait") {
                job.phase = "review";
                job.first = start;
                job.due = start + 3 * minute;
              }
              if (action === "open") {
                job.taskId = "clean-" + job.cycle;
                job.phase = "open";
              }

              if (action === "rework") {
                job.phase = "open";
                job.confirmed = null;
              }
              if (action === "close") {
                check(job.confirmed != null);
                job.phase = "closed";
              }
              if (action === "clear") job.phase = "clear";
              this.save(job, action);
              return;
            }
          }
          if (["early", "stale", "duplicate_frame"].includes(reason))
            delete job.evidence;
          job.failures++;
          job.due = Math.min(
            job.deadline + 1,
            now + Math.min(300000, 5000 * 2 ** Math.min(job.failures - 1, 6)),
          );
          if (
            /^http_4(?!29|08)/.test(reason) ||
            (!reason.startsWith("http_") &&
              reason !== "unavailable" &&
              job.failures >= 3)
          ) {
            job.phase = "hold";
            job.due = null;
          }
          this.save(job, reason);
        });
      }
    } finally {
      this.busy = false;
    }
  }
  feed(after) {
    check(Number.isSafeInteger(after) && after >= 0);
    return this.db
      .prepare("SELECT * FROM feed WHERE seq>? ORDER BY seq LIMIT 100")
      .all(after)
      .map((row) => ({ seq: row.seq, ...JSON.parse(row.body) }));
  }
  view() {
    const now = this.clock(),
      state = initial(false, now),
      tasks = [];
    for (const table of state.tables) {
      const job = this.get(table.id);
      if (!job) continue;
      table.edge = job;
      table.revision = job.rev;
      if (job.phase === "cancelled") continue;
      Object.assign(table, {
        arrived: job.left,
        left: job.left,
        dirty:
          job.phase === "open"
            ? true
            : ["clear", "closed"].includes(job.phase)
              ? false
              : null,
        recheck: job.phase === "hold",
        cleaned: ["clear", "closed"].includes(job.phase) ? job.updated : null,
      });
      if (job.taskId && !terminal.includes(job.phase))
        tasks.push({
          taskId: job.taskId,
          id: job.id,
          cycle: job.cycle,
          status: job.phase,
          title: "收台",
          dispatch: false,
        });
    }
    return {
      ...state,
      mode: this.device.mode,
      cloud: this.device.mode === "cloud",
      now,
      tasks,
      dispatch: false,
    };
  }
}
