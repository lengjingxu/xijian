import { liveApi, livePath } from "./device/live-api.mjs";
import { reviewRoute } from "./review-route.mjs";
import { createServer } from "node:http";
import { floor } from "./floor.mjs";
import { createLiveService } from "./device/live-service.mjs";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { execFileSync } from "node:child_process";
const root = fileURLToPath(new URL(".", import.meta.url));
// Offline-only server capability. Not an HTTP route, environment switch
// or camera provider. Its output never enters the live upload pipeline.
export { createStoreSurvey, storeSource } from "./device/store-geometry.mjs";
export function startServer({
  readCamera,
  screenProfile,
  tableScene,
  panorama,
} = {}) {
  if (import.meta.main) process.chdir(root);
  const port = Number(process.env.PORT || 5167);
  let host;
  process.umask(0o077);
  const mode = process.env.SHIFT_MODE || "replay";
  if (!["replay", "cloud", "live"].includes(mode)) {
    throw Error("SHIFT_MODE 只能为 replay、cloud 或 live");
  }
  if (process.env.SHIFT_SCENE !== undefined)
    throw Error("禁止通过配置切换机位来源");
  const vision = process.env.SHIFT_VISION;
  if (vision === "local-seat")
    throw Error(
      "local-seat 已停用。请移除旧配置，明确选择 SHIFT_MODE=live SHIFT_VISION=cloud 后重新标定、授权并手动启动。",
    );
  if (vision !== undefined && (mode !== "live" || vision !== "cloud"))
    throw Error("实机仅支持 SHIFT_MODE=live SHIFT_VISION=cloud");
  if (
    (tableScene !== undefined || panorama !== undefined) &&
    (mode !== "live" || process.env.STORE_DB !== ":memory:")
  )
    throw Error("专用桌心场景仅限隔离实机内存库");
  if (process.env.STORE_DB !== ":memory:")
    mkdirSync("data", { recursive: true, mode: 0o700 });
  const key = process.env.MODELBEST_API_KEY?.trim() || "";
  const options = {
    host: process.env.SHIFT_CAMERA_HOST || "10.228.11.1",
    user: process.env.SHIFT_CAMERA_USER || "root",
    readCamera,
    screenProfile,
    tableScene,
    panorama,
  };
  const live = mode !== "live" ? null : createLiveService({ ...options, key });

  execFileSync("ffmpeg", ["-version"], {
    stdio: "ignore",
    env: { PATH: process.env.PATH },
  });
  const service = floor(
    process.env.STORE_DB || "data/verified-" + mode + ".sqlite",
    mode,
    mode === "replay" && process.env.SHIFT_TEST === "rework"
      ? ["dirty", "dirty", "dirty", "clean"]
      : mode === "replay" && process.env.SHIFT_TEST === "normal"
        ? ["dirty", "dirty", "clean"]
        : undefined,
    undefined,
    { live },
  );
  const timer = setInterval(
    () =>
      service
        .tick()
        .catch((error) =>
          console.error(live ? "实机后台检查失败" : error.message),
        ),
    500,
  );
  const server = createServer((req, res) =>
    handle({ host, mode, service, live, key }, req, res),
  ).listen(port, "127.0.0.1", () => {
    host = "127.0.0.1:" + server.address().port;
    console.log("http://" + host, mode);
  });

  let stopping;
  function shutdown() {
    if (!stopping)
      stopping = new Promise((resolve, reject) => {
        clearInterval(timer);
        if (live) service.station.calibrate({ type: "revoke" }).catch(() => {});
        setTimeout(() => server.closeAllConnections(), 1000).unref();
        server.close(() => service.close().then(resolve, reject));
      });
    return stopping;
  }
  return { server, shutdown, ...(panorama ? { service } : {}) };
}
if (import.meta.main) {
  const { shutdown } = startServer();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, () =>
      shutdown().catch(() => {
        console.error("未能正常关闭运行模块");
        process.exitCode = 1;
      }),
    );
}
async function handle({ host, mode, service, live, key }, req, res) {
  const url = new URL("http://" + host + req.url);
  const send = (body, status = 200) => {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  try {
    if (
      req.headers.host !== host ||
      (req.headers.origin && req.headers.origin !== "http://" + host)
    )
      return send({ error: "仅限本机" }, 403);
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self';connect-src 'self' blob:;img-src 'self' data: blob:;style-src 'self' 'unsafe-inline';frame-ancestors 'none'",
    );
    if (live && url.pathname === "/facts") return send({}, 403);
    if (live && livePath(url.pathname)) {
      return await liveApi(
        service,
        url,
        req,
        send,
        (bytes) => {
          res.writeHead(200, {
            "Content-Type": "image/jpeg",
            "Cache-Control": "private, no-store",
            "Cross-Origin-Resource-Policy": "same-origin",
          });
          res.end(bytes);
        },
        "http://" + host,
      );
    }
    if (url.pathname === "/review" || url.pathname.startsWith("/review/"))
      return await reviewRoute(req, res, url.pathname, send);
    if (
      !live &&
      req.method === "POST" &&
      /^\/assess\/T0[1-8]$/.test(url.pathname)
    ) {
      if (
        !process.env.MODELBEST_API_KEY ||
        req.headers.origin !== "http://" + host ||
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
      if (url.pathname === "/health")
        return send({
          product: "shift-vision",
          mode,
          protocol: live ? "controlled-v1" : undefined,
        });
      if (url.pathname === "/api")
        return send({
          ...service.view(),
          agentOnline: !!key,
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
        !existsSync(root + "public/" + path)
      )
        return send({}, 404);
      res.writeHead(200, { "Content-Type": mime });
      return res.end(readFileSync(root + "public/" + path));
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
        : url.pathname !== "/api" || req.headers.origin !== "http://" + host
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
            : live &&
                url.pathname.startsWith("/live/") &&
                error instanceof SyntaxError
              ? "请求格式错误"
              : error.message,
      },
      409,
    );
  }
}
