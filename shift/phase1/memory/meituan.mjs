import { check, id, instant } from "./events.mjs";

const statuses = {
  100: "created",
  200: "ordered",
  300: "checked_out",
  400: "checkout_reversed",
  500: "refunded",
  600: "cancelled",
};
function key(value) {
  check(
    typeof value === "string" || Number.isSafeInteger(value),
    "invalid_provider_id",
  );
  return id(String(value));
}
function optional(value) {
  return value == null ? undefined : key(value);
}
function dateLabel(value) {
  if (value == null || /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return new Date(instant(value) + 8 * 3600000).toISOString().slice(0, 10);
}
function item(row, detail) {
  const serving =
    detail && !row.parentItemNo
      ? { 1: "immediate", 2: "later" }[row.serving]
      : undefined;
  return {
    lineId: key(row.itemNo),
    sku: optional(row.skuId),
    batch: optional(row.batchNo),
    unit: row.unit,
    parentItemNo: optional(row.parentItemNo),
    count: row.count,
    modifiedAt: row.modifyTime,
    status: { 1: "draft", 2: "ordered" }[row.status] ?? "unknown",
    serving: serving ?? "unknown",
    marked: { 0: false, 1: true }[row.performanceStatus],
    retired: row.retreat === true,
  };
}
export function mapMeituan(
  input,
  { orgId, poiId, tableKeys = {}, storeKey = "lunch" } = {},
) {
  check(
    input.env === "offline" &&
      key(input.orgId ?? input.opBizCode) === key(orgId),
    "scope_mismatch",
  );
  function verifyLocation(data) {
    if (data.orgId != null)
      check(key(data.orgId) === key(orgId), "scope_mismatch");
    if (data.poiId != null || poiId != null)
      check(key(data.poiId ?? input.poiId) === key(poiId), "scope_mismatch");
  }
  function table(value) {
    if (value == null) return undefined;
    const external = key(value);
    check(Object.hasOwn(tableKeys, external), "unknown_table");
    return id(tableKeys[external]);
  }
  const type = key(input.msgType);
  const messageId = key(input.msgId);
  const common = {
    env: "offline",
    source: "sim.meituan",
    storeKey: id(storeKey),
    sourceScope: key(orgId),
    eventId: type + ":" + messageId,
    sourceId: messageId,
    receivedAt: instant(input.receivedAt),
    pushedAt: input.pushTime == null ? null : instant(input.pushTime * 1000),
  };
  if (type === "18208")
    return [
      {
        ...common,
        kind: "sync_watermark",
        syncedCheckoutTime: instant(input.syncedCheckoutTime),
      },
    ];
  if (type === "L03") {
    verifyLocation(input);
    const rows = input.tableOrders ?? [];
    const code = rows.length === 1 ? rows[0].showStatus : null;
    return [
      {
        ...common,
        kind: "table_status",
        tableKey: table(input.tableId),
        showStatus: [1, 2, 3, 4, 6].includes(code) ? code : null,
      },
    ];
  }
  if (type === "A11") {
    const base = input.refundOrderBase;
    verifyLocation(base);
    return [
      {
        ...common,
        kind: "refund_status",
        bill: key(base.orderId),
        refundKey: key(base.refundId),
        status: key(base.refundStatus),
        sourceVersion: input.sourceVersion,
        originalBusinessDay: dateLabel(base.originalBusinessTime),
        refundBusinessDay: dateLabel(base.businessTime),
      },
    ];
  }
  if (type === "1810017")
    return [{ ...common, kind: "kitchen_done", bill: key(input.mtOrderId) }];
  const detail = type === "A08";
  check(detail || type === "18207", "unsupported_read");
  const orders = detail ? input.orderList : [input.orderDetailRmsVO];
  check(Array.isArray(orders) && orders.length <= 50, "invalid_batch");
  return orders.flatMap((record) => {
    const base = record.orderBase ?? record;
    verifyLocation(base);
    if (Number(base.type) !== 100) return [];
    const bill = key(base.id);
    const large = [true, 1, "1"].includes(
      input.bigOrderTag ?? record.bigOrderTag ?? base.bigOrderTag,
    );
    const items = record.itemList;
    const header = large || items == null;
    const partial = items?.some(
      (row) =>
        row.itemNo == null ||
        row.count == null ||
        ![null, undefined, false, true, 0].includes(row.retreat),
    );
    const sourceId = detail ? messageId + ":" + bill : messageId;
    return [
      {
        ...common,
        eventId: type + ":" + sourceId,
        sourceId,
        kind: header
          ? "order_header_only"
          : detail
            ? "detail_snapshot"
            : "order_snapshot",
        bill,
        type: "dine_in",
        sourceVersion: base.orderVersion,
        localId: optional(base.localId),
        tableKey: table(base.tableId),
        unionType: { 0: "normal", 1: "mother", 2: "child" }[base.unionType],
        children: record.subOrderList?.map((child) =>
          key(child.orderBase?.id ?? child.id),
        ),
        status: statuses[base.status ?? base.orderStatus],
        businessDay: dateLabel(base.businessTime),
        orderedAt: base.orderTime,
        modifiedAt: base.modifyTime,
        large,
        coverage: header ? "header" : partial ? "partial" : "full",
        lines:
          header || partial ? undefined : items.map((row) => item(row, detail)),
      },
    ];
  });
}
