// Bundles viewer/viewer.ts (+ the MCP Apps client) into ONE self-contained HTML file:
// the canvas runs in a sandboxed iframe with no network access, so nothing may be fetched.
import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const res = await build({
  entryPoints: [join(root, "viewer", "viewer.ts")],
  bundle: true, write: false, format: "iife", target: "es2020", minify: true, legalComments: "none",
  platform: "browser",
});
const js = res.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = readFileSync(join(root, "viewer", "index.html"), "utf8").replace("<!--SCRIPT-->", () => `<script>${js}</script>`); // function form: JS may contain $' / $&
mkdirSync(join(root, "viewer-dist"), { recursive: true });
writeFileSync(join(root, "viewer-dist", "viewer.html"), html);
console.log(`viewer-dist/viewer.html ${(html.length / 1024).toFixed(1)} KB`);
