/** Bundles viewer.js (with three.js) and brand.json, which names the plugin it is for, into
 *  ui/viewer.min.js: npm install && npm run build */
import { build } from "esbuild";

await build({
  entryPoints: [new URL("viewer.js", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")],
  outfile: new URL("../../ui/viewer.min.js", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"),
  bundle: true,
  minify: true,
  format: "iife",
  target: ["chrome110"],
  legalComments: "eof",
  logLevel: "info",
});
