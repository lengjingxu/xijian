import { digest } from "./frames.mjs";

function projection(snapshot) {
  if (!snapshot?.tables || !snapshot?.cycles || !snapshot?.bills)
    return undefined;
  return digest([snapshot.tables, snapshot.cycles, snapshot.bills]);
}

export function scoreFault({ run, check, atTime, calls }, options) {
  const { scenario, start, end } = run;
  const view = (ms) => atTime(start + ms);
  const last = atTime(end);
  const sent = (from, to, table, stage) =>
    calls(start + from, start + to, table)?.filter(
      (call) => !stage || call.stage === stage,
    ).length;
  const probe = (label, ms, actual, expected) =>
    check(label, actual, expected, start + ms);
  const silent = (from, to, table) =>
    probe("quiet " + (table ?? "store"), from, sent(from, to, table), 0);
  const due = (ms) =>
    view(ms)?.agent?.reviews?.find((row) => row.action === "recheck");
  const active = (ms) => view(ms)?.agent?.advice?.length;
  const receipt = (ms) => view(ms)?.receipts?.[0]?.status;
  const errorAt = (from, to) =>
    run.timeline
      .flatMap(({ view }) => view?.agent?.errors ?? [])
      .find((error) => error.at >= start + from && error.at <= start + to);
  const { agent, snapshot } = last ?? {};
  switch (scenario.split("-")[0]) {
    case "A1":
      silent(0, 2000);
      probe("legacy write denied", 2000, view(2000)?.statuses?.[0], "denied");
      probe("duplicate touch rejected", 1000, view(1000)?.acknowledgements, [
        "expired",
        "expired",
      ]);
      check(
        "missing model",
        run.modelAudit?.calls.find((call) => call.status === "unavailable")
          ?.status,
        "unavailable",
      );
      break;
    case "A2":
      silent(20000, 620000);
      probe("precondition", 20000, active(20000), 1);
      probe("expired", 57000, active(57000), 0);
      probe(
        "due checked locally",
        192000,
        due(192000)?.checkedAt,
        start + 192000,
      );
      break;
    case "A3":
      silent(0, 11000);
      silent(0, 75000, "T2");
      silent(35000, 75000);
      for (const ms of [12000, 27000]) {
        probe("one change round", ms, sent(ms, ms + 5000, "T1", "V"), 1);
        const count = sent(ms, ms + 5000, "T1", "D");
        probe(
          "at most one decision",
          ms,
          count == null ? undefined : count <= 1,
          true,
        );
      }
      probe("camera moved", 45000, errorAt(45000, 49000)?.stage, "camera");
      check("new calibration", agent?.regions?.[0]?.regionRev, 2);
      break;
    case "A4":
      check("no image", sent(0, 75000, undefined, "V"), 0);
      check("one prior decision", sent(0, 75000, undefined, "D"), 1);
      probe("late reply ignored", 10000, active(10000), 0);
      check("new cycle unknown", snapshot?.cycles?.L99?.orderKnown, null);
      check(
        "discard reason",
        agent?.requests?.find((row) => row.stage === "D")?.status,
        "stale",
      );
      break;
    case "A5": {
      probe("review origin", 191999, due(191999)?.dueAt, start + 192000);
      probe(
        "not early",
        191999,
        due(191999) && (due(191999).checkedAt ?? null),
        null,
      );
      if (scenario === "A5-return")
        probe(
          "return cancels",
          192000,
          view(192000)?.agent?.reviews?.some((row) => row.action === "recheck"),
          false,
        );
      else if (scenario === "A5-change") {
        probe("change round", 192000, sent(190000, 200000, "T1", "V"), 1);
        const count = sent(190000, 200000, "T1", "D");
        probe(
          "bounded text",
          192000,
          count == null ? undefined : count <= 1,
          true,
        );
      } else {
        probe("due fulfilled", 192000, due(192000)?.state, "pending");
        if (scenario === "A5-occluded")
          probe(
            "local rejection",
            192000,
            errorAt(192000, 192000)?.stage,
            "camera",
          );
      }
      if (scenario !== "A5-change") silent(190000, 200000);
      break;
    }
    case "A6":
      for (const ms of [20000, 22000, 24000, 26000, 28000])
        probe("frame rejected", ms, errorAt(ms, ms)?.stage, "camera");
      probe("one receipt", 16000, view(16000)?.agent?.receipts?.length, 1);
      probe("role denied", 17000, view(17000)?.acknowledgements?.[0], "denied");
      probe(
        "expired touch",
        58000,
        view(58000)?.acknowledgements?.[0],
        "expired",
      );
      probe(
        "late response",
        108000,
        run.modelAudit?.calls.some((row) => row.receivedAt - row.now > 45000),
        true,
      );
      probe("no old card", 108000, active(108000), 0);
      break;
    case "A7": {
      const fault = scenario.slice(3);
      const bootAt = fault === "clock" ? 90000 : 45000;
      if (fault === "denied") {
        probe(
          "restart remains unauthorized",
          45000,
          view(45000)?.agent?.authorized,
          false,
        );
        probe(
          "no capture after revocation",
          45000,
          view(45000)?.agent?.regions?.length,
          0,
        );
      } else
        probe(
          "new boot",
          bootAt,
          view(bootAt)?.agent?.regions?.[0]?.boot,
          "b2",
        );
      if (fault === "network") silent(4000, 700000);
      if (fault === "denied") {
        silent(6000, 700000);
        check("stop after denial", agent?.authorized, false);
      }
      if (fault === "clock") probe("untrusted time", 8000, active(8000), 0);
      if (fault === "power") probe("offline", 8000, view(8000)?.paused, true);
      if (fault === "display")
        probe("delivery not visible", 60000, view(60000)?.display, false);
      if (fault === "malformed")
        check(
          "malformed recorded",
          run.modelAudit?.calls?.[0]?.status,
          "malformed",
        );
      const delays = [
        ...new Set(
          run.timeline.flatMap((row) =>
            Object.values(row.view?.agent?.backoff ?? {}).map(
              (entry) => entry.delay,
            ),
          ),
        ),
      ];
      if (fault === "network" || fault === "busy")
        check(
          "local backoff",
          delays.length ? delays : undefined,
          fault === "busy"
            ? [5000, 10000, 20000]
            : [5000, 10000, 20000, 40000, 80000, 160000, 300000],
        );
      check("recovery evidence", options.recovery?.lostDeadlines, 0);
      check("no replay burst", options.recovery?.replayedRequests, 0);
      break;
    }
    case "A8":
      silent(0, 75000);
      for (const ms of [6000, 12000, 20000, 30000, 40000])
        probe(
          "quality or privacy rejection",
          ms,
          errorAt(ms, ms)?.stage,
          "camera",
        );
      probe(
        "legal static",
        18000,
        view(18000)?.agent?.regions?.some((item) => item.tableKey === "T1"),
        true,
      );
      break;
    case "P1":
      for (const [ms, status] of [
        [6000, "duplicate"],
        [7000, "conflict"],
        [8000, "conflict"],
        [9000, "pending"],
        [10000, "pending"],
        [11000, "pending"],
      ])
        probe("receipt", ms, receipt(ms), status);
      probe(
        "progress not payment",
        3000,
        view(3000)?.snapshot?.bills?.B01?.settlement,
        "unknown",
      );
      check("page not advanced", snapshot?.cursors?.p?.cursor, "A");
      check("incomplete", snapshot?.cursors?.p?.complete, false);
      check(
        "lookup intent",
        snapshot?.intents?.some((item) => item.kind === "detail_by_id"),
        true,
      );
      break;
    case "P2": {
      const leaves = view(7000)?.snapshot?.cycles?.L02?.lines?.filter(
        (line) => line.unit === "kg",
      );
      probe("split accepted", 7000, receipt(7000), "accepted");
      probe(
        "leaf conservation",
        7000,
        leaves?.reduce((qty, line) => qty + line.count, 0),
        1,
      );
      probe("lineage", 7000, view(7000)?.snapshot?.lineage?.length, 2);
      probe("ambiguous split", 8000, receipt(8000), "conflict");
      probe("delivery excluded", 9000, receipt(9000), "ignored");
      check("unknown table state", snapshot?.tables?.T2?.showStatus, null);
      check("not payment", snapshot?.cycles?.L01?.paymentVerified, false);
      break;
    }
    case "P3":
      probe("same instant revoked", 305000, active(305000), 0);
      probe(
        "touch expired",
        305000,
        view(305000)?.acknowledgements?.[0],
        "expired",
      );
      probe("reconnect empty", 306000, active(306000), 0);
      probe("other store rejected", 307000, receipt(307000), "rejected");
      silent(307000, 310000);
      check("revoked", agent?.authorized, false);
      break;
    case "R1":
      check("tail sequence", snapshot?.lastSeq, 4);
      if (scenario !== "R1-base") {
        const reference = options.baseline?.timeline?.at(-1)?.view?.snapshot;
        check(
          "projection matches",
          reference ? projection(snapshot) : undefined,
          projection(reference),
        );
        check(
          "recovery checkpoint",
          options.recovery?.lastSeq ?? last?.checkpointSeq,
          snapshot?.lastSeq,
        );
        check("no replay", options.recovery?.replayedRequests, 0);
        if (scenario === "R1-before")
          probe("rolled back", 5000, view(5000)?.rolledBack, true);
        if (scenario === "R1-after") {
          probe(
            "committed before display",
            5000,
            view(5000)?.snapshot?.lastSeq,
            4,
          );
          silent(5000, 75000);
        }
        if (scenario === "R1-sent") {
          check(
            "uncertain send interrupted",
            agent?.requests?.[0]?.status,
            "interrupted",
          );
          silent(8000, 75000);
        }
        if (scenario === "R1-corrupt")
          probe("corruption hook", 5000, view(5000)?.statuses?.[0], "injected");
      }
      break;
    case "R2": {
      const requests = agent?.requests?.filter((item) => item.stage === "V");
      check(
        "refreshed before send",
        requests?.length
          ? requests.every((row) => row.frameAge === 0)
          : undefined,
        true,
      );
      check(
        "obsolete table removed",
        requests?.some((row) => row.tableKey === "T8"),
        false,
      );
      check(
        "seven remaining tables",
        requests && new Set(requests.map((row) => row.tableKey)).size,
        7,
      );
      check("no conflict decision", sent(0, 75000, "T2", "D"), 0);
      check("unsafe candidate exercised", sent(35000, 40000, "T1", "D"), 1);
      check(
        "unsafe rejected",
        agent?.errors?.some((item) => item.stage === "D"),
        true,
      );
      break;
    }
    case "R3":
      for (const mode of ["altered", "single", "accelerated", "restart"]) {
        const other = options.replays?.[mode];
        if (mode === "restart")
          check(
            "restarted receiver",
            other?.timeline.find((row) =>
              row.events.some((event) => event.kind === "sim.restart"),
            )?.view?.agent?.regions?.[0]?.boot,
            "b2",
          );
        for (const field of ["inputDigest", "outputDigest", "seed"])
          check(mode + " " + field, other?.[field], run[field]);
      }
      check("access audit", options.access?.forbiddenReads, 0);
      break;
  }
}
