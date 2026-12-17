import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openLedger, digest } from "./ledger.mjs";

const input = {
  eventId: "one",
  kind: "order_snapshot",
  sourceId: "s1",
  digest: digest({ bill: "B" }),
};
const project = (events) => ({
  ids: events.map((event) => event.eventId),
  lastStatus: "accepted",
});
function setup(context) {
  const dir = mkdtempSync(join(tmpdir(), "xijian-memory-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    path: join(dir, "test.sqlite"),
    storeKey: "lunch",
    runId: "one",
    project,
  };
}

test("R1 failed projection rolls back event, receipt and checkpoint", (context) => {
  const options = setup(context);
  const ledger = openLedger({
    ...options,
    project(events) {
      if (events.length) throw Error("interrupted");
      return project(events);
    },
  });
  assert.throws(() => ledger.append(input), /interrupted/);
  ledger.close();
  const recovered = openLedger(options);
  assert.equal(recovered.snapshot(0).lastSeq, 0);
  assert.deepEqual(recovered.append(input), {
    status: "accepted",
    seq: 1,
    eventId: "one",
  });
  assert.equal(recovered.append(input).status, "duplicate");
  recovered.close();
});

test("R1 immutable ledger rebuilds corrupt projection without replaying agent requests", (context) => {
  const options = setup(context);
  const ledger = openLedger(options);
  ledger.append(input);
  ledger.append(input);
  const before = ledger.snapshot(2000);
  const saved = {
    requests: [{ roundId: "r1", state: "sent" }],
    reviews: [{ dueAt: 3000 }],
    receipts: ["A"],
  };
  assert.equal(ledger.saveAgent(saved, 1), true);
  assert.equal(ledger.saveAgent({}, 0), false);
  assert.throws(() => ledger.saveAgent({ jpeg: "unsafe" }, 1), /unsafe/);
  ledger.close();
  const db = new DatabaseSync(options.path);
  assert.throws(() => db.exec("DELETE FROM event"), /immutable/);
  db.exec("UPDATE checkpoint SET body='bad' WHERE name='projection'");
  db.close();
  assert.throws(
    () => openLedger({ ...options, runId: "two" }),
    /scope mismatch/,
  );
  const recovered = openLedger(options);
  assert.equal(recovered.snapshot(1999).clockTrusted, false);
  assert.deepEqual(recovered.snapshot(2000), before);
  assert.deepEqual(recovered.loadAgent(), saved);
  recovered.close();
});
