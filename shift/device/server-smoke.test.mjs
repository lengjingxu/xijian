import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createFaceLibrary } from "../phase1/agent/face-library.mjs";

const root = new URL("..", import.meta.url);

async function startServer(env) {
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL(".", root),
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
    if (match) return { child, port: Number(match[1]), origin: match[0], output: () => out, error: () => err };
    if (child.exitCode != null) throw Error("server exited: " + err);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  child.kill("SIGTERM");
  throw Error("server timeout: " + err);
}

test("主服务临时端口 smoke：人脸库开启时导出/删除/清空可用，/api 不带原始 embedding", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xj-face-smoke-"));
  const db = join(dir, "faces.json");
  const seed = createFaceLibrary({ persist: db, threshold: 0.8 });
  const first = seed.identify([1, 0, 0], { at: 1, tableKey: "T03" });
  seed.identify([0.98, 0.1, 0], { at: 31 * 60 * 1000, tableKey: "T01" });
  let spawned;
  try {
    spawned = await startServer({
      PORT: "5199",
      SHIFT_MODE: "replay",
      SHIFT_FACE: "1",
      SHIFT_FACE_DB: db,
      STORE_DB: join(dir, "db.sqlite"),
    });
    const { origin } = spawned;
    const health = await (await fetch(origin + "/health")).json();
    assert.equal(health.product, "shift-vision");
    const api = await (await fetch(origin + "/api")).json();
    assert.equal(api.face.enabled, true);
    assert.equal(api.face.visitors, 1);
    assert.ok(!JSON.stringify(api).includes("prototypes"));
    assert.ok(!JSON.stringify(api).includes("embedding"));

    const exportedRes = await fetch(origin + "/face/export");
    assert.equal(exportedRes.status, 200);
    const exported = await exportedRes.json();
    assert.equal(exported.visitors[first.personId].visitCount, 2);

    const badOrigin = await fetch(origin + "/face/remove", {
      method: "POST",
      headers: { Origin: "http://evil", "Content-Type": "application/json" },
      body: JSON.stringify({ personId: first.personId }),
    });
    assert.equal(badOrigin.status, 403);

    const removed = await (await fetch(origin + "/face/remove", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ personId: first.personId }),
    })).json();
    assert.equal(removed.ok, true);
    assert.equal(removed.visitors, 0);
    assert.equal((await (await fetch(origin + "/api")).json()).face.visitors, 0);
  } finally {
    spawned?.child.kill("SIGTERM");
    if (spawned) await Promise.race([once(spawned.child, "exit"), new Promise((r) => setTimeout(r, 3000))]);
    rmSync(dir, { recursive: true, force: true });
  }
});
