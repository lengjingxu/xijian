import { test } from "node:test";
import assert from "node:assert/strict";
import { createMemory, mapMeituan } from "./index.mjs";

const now = Date.parse("2026-12-16T11:30:00+08:00");
const scope = { orgId: "ORG", poiId: "SHOP", tableKeys: { desk: "T1" } };
const header = {
  env: "offline",
  orgId: "ORG",
  poiId: "SHOP",
  msgId: "x1",
  receivedAt: now,
};
const base = {
  id: "A",
  localId: "a",
  type: 100,
  tableId: "desk",
  orderVersion: 1,
  status: 200,
  orderTime: now - 5000,
  modifyTime: now - 1000,
  businessTime: "2026-12-16",
  payed: true,
  payList: [{ status: 1 }],
  remark: "excluded",
};
const row = {
  itemNo: 7,
  skuId: "sku",
  count: 1,
  unit: "份",
  status: 2,
  batchNo: 2,
  serving: 1,
  performanceStatus: 1,
  servedAt: now,
  name: "excluded",
};
const record = { orderBase: base, itemList: [row] };
const mapped = (payload) => mapMeituan({ ...header, ...payload }, scope);

test("M03 header, M04 progress and A08 detail keep independent axes, with no private payload", () => {
  const memory = createMemory({ clock: () => now });
  const [progress] = mapped({ msgType: 18208, syncedCheckoutTime: now });
  memory.ingest(progress);
  const [message] = mapped({
    msgType: 18207,
    orderDetailRmsVO: record,
    bigOrderTag: 1,
  });
  assert.equal(memory.ingest(message).status, "pending");
  const [detail] = mapped({ msgType: "A08", orderList: [record] });
  assert.equal(memory.ingest(detail).status, "accepted");
  const { bills, watermarks, cycles } = memory.snapshot();
  assert.equal(watermarks.ORG, now);
  assert.deepEqual(cycles, {});
  assert.equal(bills.A.settlement, "unknown");
  assert.equal(bills.A.binding, "pending");
  assert.equal(bills.A.lines[0].confirmedServed, 0);
  assert.equal(bills.A.lines[0].orderedAt, now - 5000);
  assert.equal(bills.A.lines[0].serving, "immediate");
  assert.equal(bills.A.lines[0].marked, true);
  assert.doesNotMatch(
    JSON.stringify(memory.history()),
    /excluded|payList|servedAt/,
  );
  const [refund] = mapped({
    msgType: "A11",
    refundOrderBase: {
      orderId: "A",
      refundId: "R",
      refundStatus: "confirmed",
      originalBusinessTime: "2026-12-16",
      businessTime: "2026-12-17",
    },
  });
  assert.equal(memory.ingest(refund).status, "accepted");
  assert.equal(memory.snapshot().refunds.R.refundBusinessDay, "2026-12-17");
  memory.close();
});

test("L03 unknown codes and empty results remain unknown, precheckout expires at 30s", () => {
  let time = now;
  const memory = createMemory({ clock: () => time });
  for (const code of [99, null, 6]) {
    const [event] = mapped({
      msgType: "L03",
      msgId: String(code),
      tableId: "desk",
      tableOrders: code ? [{ showStatus: code }] : [],
    });
    memory.ingest(event);
    assert.equal(memory.snapshot().tables.T1.showStatus, code === 6 ? 6 : null);
    assert.deepEqual(memory.snapshot().bills, {});
  }
  time += 30000;
  assert.equal(memory.snapshot().tables.T1.showStatus, null);
  memory.close();
});

test("exclude non-dine-in orders, uncertain returns, cross-scope and writes", () => {
  for (const type of [200, 300, 400])
    assert.deepEqual(
      mapped({
        msgType: "A08",
        orderList: [{ ...record, orderBase: { ...base, type } }],
      }),
      [],
    );
  assert.equal(
    mapped({
      msgType: "A08",
      orderList: [{ ...record, itemList: [{ ...row, retreat: 1 }] }],
    })[0].coverage,
    "partial",
  );
  assert.throws(() => mapped({ msgType: "L04" }), /unsupported_read/);
  assert.throws(() => mapped({ env: "live" }), /scope_mismatch/);
  assert.throws(
    () =>
      mapped({
        msgType: 18207,
        orderDetailRmsVO: { orderBase: { ...base, poiId: "other" } },
      }),
    /scope_mismatch/,
  );
  assert.throws(
    () => mapped({ msgType: "A08", orderList: Array(51).fill(record) }),
    /invalid_batch/,
  );
});
