// Local live endpoints never read the replay sample store.
export async function liveApi(
  service,
  { pathname, searchParams },
  req,
  send,
  image,
  origin,
) {
  if (
    pathname.startsWith("/assess/") ||
    pathname === "/review" ||
    pathname.startsWith("/review/") ||
    pathname.startsWith("/picture/")
  )
    return send({}, 404);
  if (req.method === "GET" && /^\/live\/frame\/T0[1-8]$/.test(pathname)) {
    const bytes = service.station.frame(
      pathname.slice(-3),
      searchParams.get("v"),
    );
    return bytes ? image(bytes) : send({}, 404);
  }
  if (
    req.method !== "POST" ||
    req.headers.origin !== origin ||
    req.headers["content-type"] !== "application/json"
  )
    return send({ error: "仅限本机界面" }, 403);
  if (/^\/live\/refresh\/T0[1-8]$/.test(pathname)) {
    const id = pathname.slice(-3);
    if (
      !req.headers["x-visit"] ||
      req.headers["x-visit"] !==
        service.view().tables.find((row) => row.id === id).version
    )
      return send({ error: "桌次已变化，请重新核对" }, 409);
    const action = req.headers["x-observe"];
    if (!["once", "start", "next", "stop"].includes(action))
      return send({ error: "请在新版值班台明确选择观察方式" }, 409);
    return send(
      await service.refresh(id, req.headers["x-region-version"], {
        action,
        ticket: req.headers["x-watch"],
      }),
    );
  }
  if (pathname !== "/live/calibration") return send({}, 404);
  let raw = "";
  for await (const part of req) {
    raw += part;
    if (raw.length > 4096) return send({}, 413);
  }
  return send(await service.station.calibrate(JSON.parse(raw)));
}
export function livePath(path) {
  return /^\/(live|review|assess|picture)(\/|$)/.test(path);
}
