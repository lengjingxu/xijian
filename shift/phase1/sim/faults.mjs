import { at, schedule, dish } from "./events.mjs";
import { digest } from "./frames.mjs";

export const faultScenarios = Object.freeze([
  "A1",
  "A2",
  "A3",
  "A4",
  "A5-static",
  "A5-change",
  "A5-occluded",
  "A5-return",
  "A6",
  "A7-network",
  "A7-malformed",
  "A7-denied",
  "A7-busy",
  "A7-display",
  "A7-power",
  "A7-clock",
  "A8",
  "P1",
  "P2",
  "P3",
  "R1-base",
  "R1-before",
  "R1-after",
  "R1-sent",
  "R1-corrupt",
  "R2",
  "R3",
]);

export function faultPlan(name) {
  if (!faultScenarios.includes(name))
    throw new RangeError("Unknown offline scenario");
  const start = at("11:00:00");
  const { events, add, seat, bind, ack, order } = schedule();
  const plan = {
    storeKey: "lunch",
    events,
    start,
    end: start + 75000,
    tables: 2,
    changes: [],
    extra: [],
  };
  const change = (ms, table, level) =>
    plan.changes.push([start + ms, table, level]);
  const control = (ms, kind, data) => add(start + ms, "sim." + kind, data);
  const line = dish("I1", "11:00:01");
  const open = () => {
    seat(start, "T1", "L01");
    order(start + 1000, "T1", "B01", 1, [line]);
    bind(start + 2000, "T1", "L01", "B01");
  };
  const swap = (ms, tableKey, cycle) => {
    add(start + ms, "manager_ended_cycle", { tableKey, cycle });
    seat(start + ms, tableKey, "L99");
  };
  const mark = () =>
    order(start + 5000, "T1", "B01", 2, [{ ...line, marked: true }]);
  const departed = () => {
    open();
    add(start + 4000, "order_status", {
      bill: "B01",
      sourceVersion: 2,
      status: "checked_out",
    });
    add(start + 5000, "manager_confirmed_payment", {
      cycle: "L01",
      bill: "B01",
    });
    add(start + 6000, "manager_confirmed_departure", { cycle: "L01" });
    change(10000, 1, 2);
  };
  switch (name.split("-")[0]) {
    case "A1":
      control(0, "preview");
      ack(start + 1000, "L01");
      ack(start + 1000, "L01");
      control(2000, "denied_probe", { operation: "legacy_write" });
      control(3000, "disconnect_model");
      change(5000, 1, 1);
      break;
    case "A2":
      departed();
      plan.end = start + 620000;
      plan.disturb = (frame, ms) => {
        if (ms === 60000) frame.grid = frame.grid.map((cell) => cell + 3);
        frame.cropDigest = digest(frame.grid);
      };
      break;
    case "A3":
      change(10000, 1, 1);
      change(25000, 1, 0);
      plan.disturb = (frame, ms) => {
        if (ms === 3000) frame.aisleMotion = true;
        if (ms >= 35000 && ms < 39000) {
          frame.grid = frame.grid.map((cell) => cell + 60);
          frame.cropDigest = digest(frame.grid);
          frame.quality = "global_light";
        }
        if (ms >= 45000 && ms < 50000) frame.quality = "moved";
        if (ms >= 50000) frame.regionRev = 2;
      };
      break;
    case "A4":
      open();
      mark();
      add(start + 6000, "manager_confirmed_delivery", {
        cycle: "L01",
        bill: "B01",
        lineId: "I1",
        qty: 1,
      });
      swap(7000, "T1", "L01");
      plan.model = { decisionDelay: 5000 };
      break;
    case "A5":
      departed();
      plan.end = start + 200000;
      plan.extra.push(start + 191999);
      if (name === "A5-change") change(190000, 1, 0);
      if (name === "A5-return")
        add(start + 192000, "manager_confirmed_return", { cycle: "L01" });
      if (name === "A5-occluded")
        plan.disturb = (frame, ms, table) => {
          if (table === 1 && ms >= 192000) frame.quality = "occluded";
        };
      break;
    case "A6":
      departed();
      ack(start + 16000, "L01");
      ack(start + 16000, "L01");
      add(start + 17000, "manager_ack", {
        cycle: "L01",
        managerRef: "guest",
        role: "guest",
      });
      ack(start + 58000, "L01");
      change(60000, 1, 1);
      swap(65000, "T1", "L01");
      plan.end = start + 115000;
      plan.model = { delayAfter: start + 60000, visionDelay: 46000 };
      plan.disturb = (frame, ms, table) => {
        if (table !== 1) return;
        if (ms === 20000) frame.frameSeq -= 2;
        if (ms === 22000) frame.capturedAt -= 1000;
        if (ms === 24000) frame.cropDigest = "0".repeat(64);
        if (ms === 26000) frame.regionRev = 0;
        if (ms === 28000) frame.capturedAt -= 15001;
      };
      break;
    case "A7":
      seat(start, "T1", "L01");
      seat(start, "T2", "L02");
      change(5000, 1, 1);
      change(5000, 2, 1);
      plan.end = start + 700000;
      if (name === "A7-network") {
        control(4000, "network", { online: false });
        control(640000, "network", { online: true });
      }
      if (name === "A7-malformed") plan.model = { malformed: true };
      if (name === "A7-denied")
        control(6000, "authorization", { allowed: false });
      if (name === "A7-busy")
        plan.disturb = (frame, ms) => {
          if (ms >= 5000 && ms < 40000) frame.quality = "busy";
        };
      if (name === "A7-display") {
        control(4000, "display", { available: false });
        control(95000, "display", { available: true });
      }
      if (name === "A7-power") control(8000, "power_loss");
      if (name === "A7-clock") {
        control(8000, "clock", { trusted: false, offsetMs: -60000 });
        control(90000, "clock", { trusted: true, offsetMs: 0 });
      }
      control(45000, "restart");
      break;
    case "A8": {
      let cached;
      plan.disturb = (frame, ms, table) => {
        if (table !== 1) return;
        if (ms === 5000) cached = structuredClone(frame);
        if (ms > 5000 && ms < 10000) frame.frameSeq = cached.frameSeq;
        if (ms === 12000) Object.assign(frame, cached);
        if (ms >= 20000 && ms < 30000) frame.quality = "occluded";
        if (ms >= 30000 && ms < 40000) frame.quality = "out_of_bounds";
        if (ms >= 40000 && ms < 50000) frame.quality = "privacy";
      };
      change(20000, 1, 1);
      change(30000, 1, 2);
      change(40000, 1, 0);
      break;
    }
    case "P1": {
      open();
      add(start + 3000, "sync_watermark", { syncedCheckoutTime: start + 2000 });
      const version = mark();
      events.push({
        ...version,
        receivedAt: start + 6000,
        eventId: "dup-body",
      });
      events.push({
        ...version,
        receivedAt: start + 7000,
        status: "checked_out",
      });
      order(start + 8000, "T1", "B01", 2, [{ ...line, count: 2 }]);
      order(start + 9000, "T1", "B01", 5, [line]);
      add(start + 10000, "detail_snapshot", {
        tableKey: "T1",
        bill: "B01",
        sourceVersion: 5,
        coverage: "partial",
        lines: [],
      });
      add(start + 10500, "sync_page", {
        partition: "p",
        cursor: "A",
        success: true,
      });
      add(start + 11000, "sync_page", {
        partition: "p",
        cursor: "B",
        success: false,
      });
      break;
    }
    case "P2": {
      seat(start, "T1", "L01");
      add(start + 1000, "manager_confirmed_join", { cycle: "L01", to: "T2" });
      add(start + 2000, "manager_confirmed_unlink", {
        cycle: "L01",
        tableKey: "T2",
      });
      seat(start + 2500, "T2", "L02");
      order(start + 2500, "T1", "B01", 1, [line]).unionType = "child";
      bind(start + 2600, "T1", "L01", "B01");
      const weight = {
        ...line,
        count: 1.5,
        unit: "kg",
        retiredQty: 0.5,
        batch: "1",
      };
      order(start + 3000, "T2", "B02", 1, [
        weight,
        { ...line, lineId: "I2", batch: "2" },
      ]).unionType = "child";
      bind(start + 4000, "T2", "L02", "B02");
      add(start + 5000, "order_snapshot", {
        bill: "B03",
        sourceVersion: 1,
        status: "ordered",
        unionType: "mother",
        children: ["B01", "B02"],
        lines: [line],
      });
      order(start + 6000, "T2", "B04", 1, [
        { ...weight, count: 0.4, retiredQty: 0 },
      ]);
      order(start + 6000, "T2", "B05", 1, [
        { ...weight, count: 0.6, retiredQty: 0 },
      ]);
      add(start + 7000, "manager_confirmed_split", {
        cycle: "L02",
        bill: "B02",
        lineId: "I1",
        allocations: [
          { bill: "B04", lineId: "I1", qty: 0.4 },
          { bill: "B05", lineId: "I1", qty: 0.6 },
        ],
        unit: "kg",
      });
      add(start + 8000, "manager_confirmed_split", {
        cycle: "L02",
        bill: "B02",
        lineId: "I2",
        allocations: [],
      });
      add(start + 9000, "order_snapshot", {
        bill: "B06",
        tableKey: "T1",
        type: "delivery",
        sourceVersion: 1,
        status: "ordered",
        lines: [line],
      });
      add(start + 10000, "table_status", { tableKey: "T1", showStatus: 6 });
      add(start + 11000, "table_status", { tableKey: "T2", showStatus: 99 });
      break;
    }
    case "P3":
      open();
      mark();
      plan.end = start + 310000;
      control(300000, "phone", { online: false });
      add(start + 305000, "manager_confirmed_delivery", {
        cycle: "L01",
        bill: "B01",
        lineId: "I1",
        qty: 1,
      });
      ack(start + 305000, "L01");
      control(306000, "phone", { online: true });
      control(307000, "authorization", { allowed: false });
      add(start + 307000, "host_confirmed_seating", {
        tableKey: "T1",
        storeKey: "sim-store",
        cycle: "C2",
      });
      break;
    case "R1":
      open();
      mark();
      if (name !== "R1-base") {
        control(name === "R1-sent" ? 6000 : 5000, "interrupt", {
          point: name.slice(3),
        });
        control(8000, "restart");
        if (name === "R1-before")
          events.push({
            ...events.find((event) => event.sourceVersion === 2),
            receivedAt: start + 8000,
          });
      }
      break;
    case "R2":
      plan.tables = 8;
      for (let table = 1; table <= 8; table++) {
        seat(start, "T" + table, "L0" + table);
        change(5000, table, 1);
      }
      swap(9000, "T8", "L08");
      order(start + 30000, "T1", "B01", 1, [line]);
      bind(start + 31000, "T1", "L01", "B01");
      order(start + 35000, "T1", "B01", 2, [{ ...line, marked: true }]);
      plan.model = { conflictTable: "T2", unsafe: true };
      break;
    case "R3":
      departed();
      control(30000, "restart");
      break;
  }
  return plan;
}
