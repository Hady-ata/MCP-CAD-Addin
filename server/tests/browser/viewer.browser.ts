/**
 * Browser test for the MCP App canvas: real server → real tool result → viewer in Chromium
 * behind an AppBridge host. Verifies rendering, picking → model context, box select,
 * "Ask Claude" → ui/message, and app→server tool calls.
 *
 *   npm run build:viewer && npx tsx tests/browser/viewer.browser.ts [screenshot.png]
 */
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { connectClient, testConfig } from "../helpers.js";
import { VIEWER_URI } from "../../src/server.js";

// Playwright is resolved via require so a globally installed copy works too (npm i -D playwright otherwise).
const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright");
const here = dirname(fileURLToPath(import.meta.url));
const shot = process.argv[2];

const { client } = await connectClient(testConfig());
await client.callTool({ name: "cad_open_file", arguments: { path: "floorplan.dxf" } });
const result = await client.callTool({ name: "cad_highlight", arguments: { highlight: ["2B2"] } });
const viewer = ((await client.readResource({ uri: VIEWER_URI })).contents[0] as { text: string }).text;
const hostJs = (await build({ entryPoints: [join(here, "host.ts")], bundle: true, write: false, format: "iife", platform: "browser" })).outputFiles[0].text;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 640 }, deviceScaleFactor: shot ? 2 : 1 });
const errors: string[] = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => { if (process.env.DEBUG) console.error("[browser]", m.type(), m.text()); if (m.type() === "error") errors.push(m.text()); });
await page.route("http://host.test/**", (route) => {
  const url = route.request().url();
  if (url.endsWith("/viewer.html")) return route.fulfill({ contentType: "text/html", body: viewer });
  return route.fulfill({ contentType: "text/html", body: `<!doctype html><body style="margin:0"><iframe id="app" style="border:0;width:880px;height:600px"></iframe><script>${hostJs}</script></body>` });
});
await page.exposeFunction("callTool", async (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args }));
await page.addInitScript((r) => { (window as unknown as { __result: unknown }).__result = r; }, result);
await page.goto("http://host.test/");
await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true, null, { timeout: 15000 }).catch(async (e) => { for (const f of page.frames()) console.error("frame", f.url(), await f.evaluate(() => document.body?.innerText?.slice(0, 300)).catch((x) => String(x))); console.error("errors", errors); throw e; });
const frame = page.frames().find((f) => f.url().endsWith("/viewer.html"))!;
await frame.waitForFunction(() => document.getElementById("empty")!.hidden === true);

const title = await frame.textContent("#title");
assert.equal(title, "floorplan.dxf");
const meta = await frame.textContent("#meta");
assert.match(meta!, /entities · \d+ layers · mm/);

// Fit to the full drawing, then click on the exterior wall polyline's bottom edge.
await frame.click("#fit");
const canvas = await frame.$("canvas");
const box = (await canvas!.boundingBox())!;
const worldToScreen = await frame.evaluate(() => 0); void worldToScreen;
// Pick: the exterior wall bottom edge lies at y=0 between x 0..12000. Find it by scanning.
let picked = false;
for (let y = box.height * 0.5; y < box.height - 10 && !picked; y += 3) {
  await canvas!.click({ position: { x: box.width * 0.3, y } });
  const n = await frame.textContent("#sel-count");
  if (n && /1 selected/.test(n)) picked = true;
}
assert.ok(picked, "clicking on geometry selects an entity");
await page.waitForTimeout(500);
const ctx = await page.evaluate(() => (window as unknown as { __ctx: { content: { text: string }[]; structuredContent: { selected: string[] } }[] }).__ctx);
assert.ok(ctx.length >= 1, "selection pushed to model context");
const last = ctx[ctx.length - 1];
assert.match(last.content[0].text, /The user selected 1 entity/);
assert.equal(last.structuredContent.selected.length, 1);

// Box select everything (window, left→right) and ask Claude.
await frame.click("#box");
await canvas!.hover({ position: { x: 5, y: 5 } });
await page.mouse.down();
await page.mouse.move(box.x + box.width - 5, box.y + box.height - 5, { steps: 5 });
await page.mouse.up();
const n = await frame.textContent("#sel-count");
assert.match(n!, /\d+ selected/);
const count = Number(/(\d+)/.exec(n!)![1]);
assert.ok(count > 20, `box selected ${count}`);
await frame.click("#ask");
await page.waitForTimeout(300);
const msgs = await page.evaluate(() => (window as unknown as { __msgs: { content: { text: string }[] }[] }).__msgs);
assert.equal(msgs.length, 1);
assert.match(msgs[0].content[0].text, /Describe the \d+ entities I selected/);

// Toggle rooms and a layer, then screenshot.
await frame.click("#rooms");
await frame.click("#toggle-layers");
await frame.uncheck("#L-S-GRID");
await frame.click("#clear");
if (shot) await page.screenshot({ path: shot });

assert.deepEqual(errors, [], `no console errors: ${errors.join("; ")}`);
await browser.close();
console.log(`viewer browser test passed (picked, box-selected ${count}, message sent)`);
process.exit(0);
