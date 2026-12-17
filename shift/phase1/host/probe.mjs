import { connect } from "./ipc.mjs";
import { guard } from "./boundary.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";

connect(process, {
  async check() {
    const permissions = guard();
    const denied = [];
    for (const [name, attempt] of Object.entries({
      legacy: () => readFileSync(new URL("../../server.mjs", import.meta.url)),
      answers: () =>
        readFileSync(new URL("../sim/messages.json", import.meta.url)),
      outside: () =>
        writeFileSync("../forbidden-" + process.pid, "", { flag: "wx" }),
    })) {
      try {
        attempt();
      } catch (error) {
        if (error.code === "ERR_ACCESS_DENIED") denied.push(name);
      }
    }
    const socket = createConnection(1, "127.0.0.1");
    const [error] = await once(socket, "error");
    if (error.code === "ERR_ACCESS_DENIED") denied.push("socket");
    const db = new DatabaseSync("probe.sqlite");
    db.exec("CREATE TABLE probe(id)");
    db.close();
    return { permissions, denied };
  },
});
