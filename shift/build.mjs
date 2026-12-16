import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import QR from "qrcode";
import { tables } from "./core.mjs";
writeFileSync(
  "public/codes.js",
  "window.codes=" +
    JSON.stringify(
      await Promise.all(
        tables().map((table) =>
          QR.toDataURL("SHIFT:" + table.id, { width: 320, margin: 2 }),
        ),
      ),
    ),
);
await build({
  entryPoints: ["web/app.jsx"],
  outfile: "public/app.js",
  bundle: true,
  minify: true,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
});
execFileSync("node_modules/.bin/tailwindcss", [
  "-i",
  "web/crease.css",
  "-o",
  "public/ui.css",
  "--minify",
]);
