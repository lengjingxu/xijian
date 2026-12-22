import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { connect } from "./ipc.mjs";

const location = (name) => fileURLToPath(new URL(name, import.meta.url));
export function isolate(entry, files, methods = {}, writable = false, record) {
  if (parseInt(process.versions.node) < 26)
    throw Error("一期离线隔离要求 Node.js 26+，不允许降级启动");
  const folder = mkdtempSync(join(tmpdir(), "xijian-offline-"));
  const allowed = [entry, "ipc.mjs", ...files].map(location);
  const child = fork(location(entry), [], {
    cwd: folder,
    env: { TZ: "Asia/Shanghai" },
    execArgv: [
      "--permission",
      ...allowed.map((path) => "--allow-fs-read=" + path),
      ...(writable
        ? ["--allow-fs-read=" + folder, "--allow-fs-write=" + folder]
        : []),
    ],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const closed = once(child, "exit").finally(() =>
    rmSync(folder, { recursive: true, force: true }),
  );
  return {
    call: connect(child, methods, record),
    async close() {
      if (child.connected) child.disconnect();
      await closed;
    },
  };
}
