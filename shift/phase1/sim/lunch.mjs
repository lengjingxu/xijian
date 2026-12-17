import { at, schedule, dish } from "./events.mjs";

export function lunch() {
  const { events, add, seat, bind, order, ack } = schedule();
  const welcome = (time, cycle) =>
    add(time, "manager_confirmed_reception", { cycle });
  const status = (time, bill, sourceVersion, status = "checked_out") =>
    add(time, "order_status", { bill, sourceVersion, status });
  const delivery = (time, cycle, bill, lineId, id) =>
    add(
      time,
      "manager_confirmed_delivery",
      { cycle, bill, lineId, count: 1 },
      id,
    );
  const end = (time, cycle, tableKey) =>
    add(time, "manager_ended_cycle", { cycle, tableKey });
  add("11:05:00", "sim.preview");
  seat("11:30:00", "T1", "L01");
  ack("11:31:10", "L01");
  ack("11:31:10", "L01");
  welcome("11:31:20", "L01");
  const first = order(
    "11:32:00",
    "T1",
    "B01",
    1,
    [dish("I1", "11:32:00")],
    "E32",
  );
  bind("11:32:05", "T1", "L01", "B01");
  events.push({ ...first, receivedAt: at("11:32:06") });
  seat("11:34:00", "T2", "L02");
  welcome("11:34:01", "L02");
  add("11:34:02", "manager_confirmed_no_order", { cycle: "L02" });
  add("11:36:00", "manager_confirmed_away", { cycle: "L02" });
  add("11:37:30", "manager_confirmed_return", { cycle: "L02" });
  add("11:43:50", "kitchen_done", { bill: "B01", lineId: "I1" });
  order("11:44:05", "T1", "B01", 2, [dish("I1", "11:32:00", true)], "E44");
  ack("11:44:10", "L01", "E46");
  delivery("11:44:25", "L01", "B01", "I1", "E47");
  const second = order("11:46:00", "T2", "B02", 1, [dish("I2", "11:46:00")]);
  bind("11:46:05", "T2", "L02", "B02");
  order("11:48:00", "T3", "B02", 2, second.lines);
  add("11:48:20", "manager_confirmed_move", {
    cycle: "L02",
    bill: "B02",
    from: "T2",
    to: "T3",
  });
  seat("11:49:00", "T2", "L03");
  welcome("11:49:15", "L03");
  events.push({ ...second, eventId: "late-2", receivedAt: at("11:50:00") });
  add("11:52:00", "manager_confirmed_away", { cycle: "L02" });
  add("11:55:00", "manager_confirmed_departure", { cycle: "L02" });
  status("11:57:00", "B02", 3);
  end("11:58:00", "L02", "T3");
  status("11:59:00", "B01", 3);
  status("12:00:00", "B01", 4, "checkout_reversed");
  status("12:01:00", "B01", 5);
  add("12:01:05", "manager_confirmed_payment", { cycle: "L01", bill: "B01" });
  add("12:02:00", "manager_confirmed_departure", { cycle: "L01" });
  ack("12:02:10", "L01");
  add("12:04:00", "sim.restart");
  add("12:05:20", "manager_confirmed_cleanup", { cycle: "L01" });
  end("12:06:00", "L01", "T1");
  seat("12:10:00", "T1", "L04");
  welcome("12:10:15", "L04");
  add("12:15:00", "sim.network", { online: false });
  add("12:20:00", "sim.network", { online: true });
  for (const [tableKey, cycle, bill, lineId, time, finish] of [
    ["T2", "L03", "B03", "I3", "12:11:00", "12:40:00"],
    ["T1", "L04", "B04", "I4", "12:12:00", "13:15:00"],
  ]) {
    order(time, tableKey, bill, 1, [dish(lineId, time)]);
    bind(at(time) + 5000, tableKey, cycle, bill);
    add("12:20:00", "kitchen_done", {
      bill,
      lineId,
      occurredAt: at("12:17:30"),
    });
    delivery("12:30:00", cycle, bill, lineId);
    status(finish, bill, 2);
    add(at(finish) + 10000, "manager_confirmed_payment", { cycle, bill });
    add(at(finish) + 20000, "manager_confirmed_departure", { cycle });
    add(at(finish) + 90000, "manager_confirmed_cleanup", { cycle });
    end(at(finish) + 120000, cycle, tableKey);
  }
  return events;
}

export const changes = [
  ["11:30:01", 1, 1],
  ["11:34:01", 2, 1],
  ["11:36:01", 2, 2],
  ["11:37:31", 2, 1],
  ["11:48:21", 2, 0],
  ["11:48:21", 3, 1],
  ["11:49:01", 2, 1],
  ["11:52:01", 3, 2],
  ["12:02:01", 1, 2],
  ["12:05:21", 1, 0],
  ["12:10:01", 1, 1],
  ["12:40:21", 2, 2],
  ["12:41:31", 2, 0],
  ["13:15:21", 1, 2],
  ["13:16:31", 1, 0],
].map(([time, table, level]) => [at(time), table, level]);
