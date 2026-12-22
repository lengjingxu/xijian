import { reviewRoute } from "./review-route.mjs";
import { createServer } from "node:http";
import { floor } from "./floor.mjs";
import { createLiveService } from "./device/live-service.mjs";
import { createCloudAdapter } from "./device/cloud-adapter.mjs";
import { createIngest, loadDevices, loadDeviceFile } from "./cloud-ingest.mjs";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { execFileSync } from "node:child_process";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const port = Number(process.env.PORT || 5167),
  listenHost = process.env.SHIFT_HOST || "127.0.0.1",
  host = (process.env.SHIFT_PUBLIC_HOST || "127.0.0.1:" + port).replace(/\/$/, ""),
  https = (process.env.SHIFT_PUBLIC_URL || "http://" + host).startsWith("https://");
const expectedOrigin = (https ? "https://" : "http://") + host;
mkdirSync("data", { recursive: true, mode: 0o700 });
process.umask(0o077);
const mode = process.env.SHIFT_MODE || "replay";
if (!["replay", "cloud", "live", "ingest"].includes(mode)) {
  console.error("SHIFT_MODE 只能为 replay、cloud、live 或 ingest");
  process.exit(1);
}
const key = process.env.MODELBEST_API_KEY || "";
const live =
  mode === "live"
    ? createLiveService({
        host: process.env.SHIFT_CAMERA_HOST || "10.228.11.1",
        user: process.env.SHIFT_CAMERA_USER || "root",
        key,
        saveDir: "data/maixcam2",
      })
    : null;
const cloudAdapter = mode === "ingest" ? createCloudAdapter() : null;
const modeForFloor = mode === "ingest" ? "live" : mode;
const liveFrames = live ? (id) => live.frame(id) : null;
if (live) execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
const service = floor(
  process.env.STORE_DB || "data/verified-" + mode + ".sqlite",
  modeForFloor,
  mode === "replay" && process.env.SHIFT_TEST === "rework"
    ? ["dirty", "dirty", "dirty", "clean"]
    : mode === "replay" && process.env.SHIFT_TEST === "normal"
      ? ["dirty", "dirty", "clean"]
      : undefined,
  undefined,
  live
    ? {
        capture: live.capture,
        authorize: live.authorize,
        vision: live.vision,
        regions: live.regions,
        live,
        key,
      }
    : cloudAdapter
      ? {
          capture: null,
          authorize: cloudAdapter.authorize,
          ingest: cloudAdapter.ingest,
          vision: cloudAdapter.vision,
          key,
        }
      : {},
);
const devices = process.env.SHIFT_INGEST_DEVICES
  ? loadDevices(process.env.SHIFT_INGEST_DEVICES)
  : loadDeviceFile();
const ingest =
  mode === "ingest"
    ? createIngest({
        devices,
        service,
        saveDir: process.env.SHIFT_INGEST_DIR || "data/ingest",
        retentionMs: Number(process.env.SHIFT_INGEST_RETENTION_MS || 0),
      })
    : null;
if (ingest?.prune) setInterval(() => ingest.prune(), 60_000).unref();
const timer = setInterval(
  () => service.tick().catch((error) => console.error(error.message)),
  500,
);
const server = createServer(async (req, res) => {
  const url = new URL("http://" + host + req.url);
  const send = (body, status = 200) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  try {
    const reqOrigin = req.headers.origin || "";
    if (ingest && url.pathname.startsWith("/ingest")) {
      if (reqOrigin && reqOrigin !== expectedOrigin)
        return send({ error: "来源不允许" }, 403);
      return await ingest.handleHttp(req, res, url, send);
    }
    if (req.headers.host !== host || (reqOrigin && reqOrigin !== expectedOrigin))
      return send({ error: "仅限本机" }, 403);
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self';connect-src 'self' blob:;img-src 'self' data: blob:;style-src 'self' 'unsafe-inline';frame-ancestors 'none'",
    );
    if (url.pathname === "/review" || url.pathname.startsWith("/review/"))
      return await reviewRoute(req, res, url.pathname, send);
    if (
      req.method === "POST" &&
      live &&
      /^\/live\/refresh\/T0[1-8]$/.test(url.pathname)
    ) {
      if (
        req.headers.origin !== expectedOrigin ||
        req.headers["content-type"] !== "application/json"
      )
        return send({ error: "仅限本机界面" }, 403);
      return send(await service.refresh(url.pathname.slice(-3)));
    }
    if (req.method === "POST" && /^\/assess\/T0[1-8]$/.test(url.pathname)) {
      if (
        !process.env.MODELBEST_API_KEY ||
        req.headers.origin !== expectedOrigin ||
        !req.headers["x-visit"]
      )
        return send({}, 403);
      return send(
        await service.station.preview(
          url.pathname.slice(-3),
          req.headers["x-visit"],
        ),
      );
    }
    if (req.method === "GET") {
      if (mode === "replay" && /^\/calibration\/T0[1-8]$/.test(url.pathname)) {
        const file = "frames/" + url.pathname.slice(-3) + "-left.jpg";
        if (!existsSync(file)) return send({}, 404);
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Cache-Control": "no-store",
        });
        return res.end(readFileSync(file));
      }
      if (url.pathname.startsWith("/picture/")) {
        let data;
        try {
          data = service.image(url.pathname);
        } catch {
          return send({}, 404);
        }
        if (!data) return send({}, 404);
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Cache-Control": "private, no-store",
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        return res.end(data);
      }
      if ((live || cloudAdapter) && /^\/live\/frame\/T0[1-8]$/.test(url.pathname)) {
        const frame = live ? liveFrames(url.pathname.slice(-3)) : cloudAdapter.frame(url.pathname.slice(-3));
        if (!frame) return send({}, 404);
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Cache-Control": "private, no-store",
          "Cross-Origin-Resource-Policy": "same-origin",
        });
        return res.end(frame.jpeg);
      }
      if (url.pathname === "/health")
        return send({ product: "shift-vision", mode });
      if (url.pathname === "/api")
        return send({
          ...service.view(),
          agentOnline: !!key,
          camera: live ? live.state() : cloudAdapter ? cloudAdapter.state() : null,
        });
      if (
        url.pathname === "/changes" &&
        process.env.STORE_TOKEN &&
        req.headers.authorization === "Bearer " + process.env.STORE_TOKEN
      )
        return send(
          service.changes({
            after: Number(url.searchParams.get("after") || 0),
          }),
        );
      const path = url.pathname === "/" ? "index.html" : url.pathname.slice(1),
        mime = {
          html: "text/html",
          js: "text/javascript",
          css: "text/css",
          jpg: "image/jpeg",
          mp3: "audio/mpeg",
        }[path.split(".").pop()];
      if (
        !mime ||
        !/^[-a-zA-Z0-9_.]+$/.test(path) ||
        !existsSync("public/" + path)
      )
        return send({}, 404);
      res.writeHead(200, { "Content-Type": mime });
      return res.end(readFileSync("public/" + path));
    }
    if (
      req.method !== "POST" ||
      !req.headers["content-type"]?.startsWith("application/json")
    )
      return send({}, 405);
    const external = ["/pos", "/facts"].includes(url.pathname);
    if (
      external
        ? !process.env.STORE_TOKEN ||
          req.headers.authorization !== "Bearer " + process.env.STORE_TOKEN
        : url.pathname !== "/api" || req.headers.origin !== expectedOrigin
    )
      return send({}, 403);
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 16000) return send({}, 413);
    }
    const event = JSON.parse(body);
    if ((url.pathname === "/facts") !== (event.type === "observe"))
      return send({}, 400);
    if (
      Object.keys(event).some(
        (key) =>
          ![
            "type",
            "id",
            "cycle",
            "rev",
            "revision",
            "rect",
            "taskId",
            "config",
            "bill",
            "index",
            "eventId",
            "items",
            "at",
            "occupied",
            "dirty",
          ].includes(key),
      )
    )
      return send({ error: "不支持此输入" }, 400);
    send(service.act(event, external));
  } catch (error) {
    send(
      {
        error:
          error.message === "conflict"
            ? "任务已变化，请刷新后重试"
            : error.message,
      },
      409,
    );
  }
}).listen(port, listenHost, () => console.log(expectedOrigin, mode));

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  setTimeout(() => server.closeAllConnections(), 1000).unref();
  server.close(() =>
    service.close().catch(() => {
      console.error("未能正常关闭运行模块");
      process.exitCode = 1;
    }),
  );
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, shutdown);
