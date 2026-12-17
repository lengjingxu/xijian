import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { once } from "node:events";

const secret = () => randomBytes(32).toString("base64url");
const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/manager.css", ["manager.css", "text/css"]],
  ["/manager.js", ["manager.js", "text/javascript"]],
]);
const commands = new Set(["next", "step", "pause", "play", "fast", "restart"]);
const fields = [
  "runId",
  "adviceId",
  "version",
  "cycle",
  "occupancy",
  "bindingRev",
];
function validReceipt(body) {
  return (
    Object.keys(body).length === fields.length &&
    fields.every(
      (key) =>
        Object.hasOwn(body, key) &&
        (["version", "bindingRev"].includes(key)
          ? Number.isSafeInteger(body[key])
          : typeof body[key] === "string" && body[key].length > 0),
    )
  );
}
async function json(req) {
  let size = 0;
  const pieces = [];
  for await (const piece of req) {
    size += piece.length;
    if (size > 1024) throw Error("size");
    pieces.push(piece);
  }
  const input = JSON.parse(Buffer.concat(pieces));
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error("body");
  return input;
}
export async function serve(controller, { port = 0, clock = Date.now } = {}) {
  let invite = secret(),
    session,
    deadline = clock() + 300000;
  const files = new Map(
    Array.from(assets, ([path, [name, type]]) => [
      path,
      [readFileSync(new URL("../manager/" + name, import.meta.url)), type],
    ]),
  );
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(), geolocation=()",
    );
    const send = (code, body = {}) => {
      res.writeHead(code, {
        "Content-Type": "application/json; charset=utf-8",
      });
      res.end(JSON.stringify(body));
    };
    const host = "127.0.0.1:" + server.address().port;
    const origin = "http://" + host;
    if (
      req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== origin)
    )
      return send(403);
    if (req.method === "GET" && files.has(req.url)) {
      const [data, type] = files.get(req.url);
      res.writeHead(200, { "Content-Type": type + "; charset=utf-8" });
      return res.end(data);
    }
    const post = req.method === "POST";
    if (
      post &&
      (req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/json")
    )
      return send(403);
    if (clock() >= deadline) return send(401);
    const auth = req.headers.authorization;
    if (post && req.url === "/login" && invite && auth === "Bearer " + invite) {
      invite = null;
      session = secret();
      deadline = clock() + 3600000;
      return send(200, { session });
    }
    if (!session || auth !== "Bearer " + session) return send(401);
    try {
      if (req.method === "GET" && req.url === "/view")
        return send(200, controller.view());
      if (!post || !["/ack", "/clock", "/logout"].includes(req.url))
        return send(404);
      if (req.url === "/logout") {
        session = null;
        return send(200);
      }
      const body = await json(req).catch(() => null);
      if (!body) return send(400);
      if (!session || auth !== "Bearer " + session || clock() >= deadline)
        return send(401);
      if (req.url === "/clock") {
        if (Object.keys(body).length !== 1 || !commands.has(body.command))
          return send(400);
        await controller.command(body.command);
      } else {
        if (!validReceipt(body)) return send(400);
        const result = await controller.ack(body);
        if (!["accepted", "duplicate"].includes(result.status))
          return send(409);
      }
      return send(200, controller.view());
    } catch {
      return send(503);
    }
  });
  server.requestTimeout = 5000;
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  return {
    url: origin + "/#" + invite,
    async close() {
      session = null;
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
