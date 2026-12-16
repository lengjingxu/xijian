import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { device } from "./device.mjs";
import { Manager } from "./engine.mjs";
import { localCheck, register } from "./harness.mjs";

export function api(manager, token) {
  if (!token || token.length < 16)
    throw Error("EDGE_TOKEN: minimum 16 characters");
  const tools = new Map();
  let timer;
  register(
    {
      tool: (name, run) => tools.set(name, run),
      skill: (_, skill) => (timer = skill.onTimer),
    },
    manager,
  );
  const server = createServer(async (req, res) => {
    const send = (status, data) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(data));
    };
    try {
      if (req.headers.origin || req.headers.authorization !== "Bearer " + token)
        return send(403, { error: "forbidden" });
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/api")
        return send(200, tools.get("store.inspect")());
      if (req.method === "GET" && url.pathname === "/v1/changes")
        return send(
          200,
          tools.get("store.changes")({
            after: Number(url.searchParams.get("after")),
          }),
        );
      if (
        req.method !== "POST" ||
        !["/api", "/v1/events"].includes(url.pathname)
      )
        return send(404, { error: "path" });
      if (!req.headers["content-type"]?.startsWith("application/json"))
        return send(415, { error: "json" });
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) return send(413, { error: "size" });
      }
      const input = JSON.parse(body);
      if (
        Object.keys(input).some(
          (key) =>
            ![
              "id",
              "type",
              "eventId",
              "cycle",
              "taskId",
              "at",
              "rect",
            ].includes(key),
        )
      )
        return send(400, { error: "fields" });
      const name = input.type === "clean" ? "confirm" : input.type;
      if (!["confirm", "leave", "calibrate", "return", "resume"].includes(name))
        return send(400, { error: "operation" });
      send(200, tools.get("store." + name)(input));
    } catch {
      send(409, { error: "invalid_or_stale_event" });
    }
  });
  server.on("listening", () => {
    const interval = setInterval(
      () => timer().catch(() => console.error("timer failure")),
      500,
    );
    server.once("close", () => clearInterval(interval));
  });
  return server;
}
export async function demo() {
  let now = Date.now();
  const manager = new Manager(":memory:", device("replay"), () => now);
  const show = () =>
    console.log(
      "replay",
      now,
      manager.get("T01").phase,
      manager.view().tasks.length,
    );
  manager.event({ id: "T01", eventId: "visit1", type: "leave", at: now });
  await manager.tick();
  show();
  now += 180000;
  await manager.tick();
  show();
  manager.event({
    id: "T01",
    eventId: "done1",
    cycle: "visit1",
    type: "clean",
    taskId: "clean-visit1",
    at: now,
  });
  show();
  await manager.tick();
  show();
  manager.db.close();
}
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command = "demo", arg, rect] = process.argv;
  if (command === "demo") await demo();
  else if (command === "capture")
    console.log(localCheck(arg, rect && JSON.parse(rect)));
  else if (command === "serve") {
    process.umask(0o077);
    mkdirSync("data", { recursive: true });
    const source = device(arg || "replay", process.env.MODELBEST_API_KEY);
    const manager = new Manager("data/" + source.mode + ".sqlite", source);
    api(manager, process.env.EDGE_TOKEN).listen(
      Number(process.env.EDGE_PORT || 5178),
      "127.0.0.1",
      function () {
        console.log(this.address(), source.mode, "synthetic only");
      },
    );
  } else throw Error("demo | capture | serve replay | serve cloud");
}
