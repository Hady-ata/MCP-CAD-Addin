/**
 * CAD canvas — an MCP App rendered by Claude Desktop in a sandboxed iframe.
 *
 * Receives a packed scene (see src/render/canvasScene.ts) as the tool result's
 * structuredContent, renders it with Canvas2D, and talks back through the host:
 *   - app.updateModelContext → tells Claude what the user selected
 *   - app.sendMessage        → "Ask Claude about selection"
 *   - app.callServerTool     → re-fetch detail, select in AutoCAD
 */
import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

type Vec2 = [number, number];
type BBox = [Vec2, Vec2];
interface Batch { layer: string; color: string; coords: string; starts: string; ents: string; fill: string }
interface Scene {
  kind: "cad-scene"; drawingId: string; drawingName: string; revision: number; units: string; unitsToMeters: number;
  view: BBox; extents: BBox | null; origin: Vec2; truncated: boolean;
  layers: { name: string; color: string; count: number; on: boolean; category?: string }[];
  batches: Batch[]; handles: string[];
  texts: { e: number; x: number; y: number; h: number; r: number; s: string; c: string; a: string; v: string; layer: string }[];
  entities: { h: string; t: string; layer: string; sem?: string; label: string }[];
  spaces: { id: string; name: string; number?: string; areaM2?: number; centroid: Vec2; boundary: string }[];
  highlight: string[]; focus?: BBox;
}
interface PathRec { batch: number; s: number; e: number; ent: number; bb: [number, number, number, number]; fill: boolean }
interface LayerState { name: string; color: string; count: number; visible: boolean }

// ------------------------------------------------------------------ state

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("cv");
const ctx = canvas.getContext("2d")!;
let scene: Scene | null = null;
let coords: Float32Array[] = [];
let batchPaths: { stroke: Path2D; fill: Path2D | null; layer: string; color: string }[] = [];
let paths: PathRec[] = [];
let entPaths = new Map<number, number[]>();
let grid: { x0: number; y0: number; cs: number; nx: number; ny: number; cells: Map<number, number[]> } | null = null;
let layers = new Map<string, LayerState>();
let selection = new Set<number>();
let highlight = new Set<number>();
let view = { cx: 0, cy: 0, scale: 1 }; // world (relative to origin) → px
let mode: "select" | "measure" = "select";
let measurePts: Vec2[] = [];
let showRooms = false;
let dark = false;
let cursorWorld: Vec2 | null = null;
let dragBox: { a: Vec2; b: Vec2 } | null = null;

// ------------------------------------------------------------------ decode

function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const f32 = (s: string) => { const b = b64ToBytes(s); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const u32 = (s: string) => { const b = b64ToBytes(s); return new Uint32Array(b.buffer, b.byteOffset, b.byteLength / 4); };

function load(s: Scene) {
  scene = s;
  coords = []; batchPaths = []; paths = []; entPaths = new Map();
  const prevVis = new Map([...layers].map(([k, v]) => [k, v.visible]));
  layers = new Map(s.layers.map((l) => [l.name, { name: l.name, color: l.color, count: l.count, visible: prevVis.get(l.name) ?? l.on }]));
  s.batches.forEach((b, bi) => {
    const c = f32(b.coords), st = u32(b.starts), en = u32(b.ents), fl = b64ToBytes(b.fill);
    coords.push(c);
    const stroke = new Path2D();
    let fill: Path2D | null = null;
    for (let i = 0; i < st.length - 1; i++) {
      const s0 = st[i], s1 = st[i + 1];
      if (s1 <= s0) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const p = new Path2D();
      for (let k = s0; k < s1; k++) {
        const x = c[2 * k], y = c[2 * k + 1];
        if (k === s0) p.moveTo(x, y); else p.lineTo(x, y);
        if (x < minX) minX = x; if (y < minY) minY = y; if (x > maxX) maxX = x; if (y > maxY) maxY = y;
      }
      stroke.addPath(p);
      if (fl[i]) { fill ??= new Path2D(); fill.addPath(p); }
      const id = paths.length;
      paths.push({ batch: bi, s: s0, e: s1, ent: en[i], bb: [minX, minY, maxX, maxY], fill: !!fl[i] });
      (entPaths.get(en[i]) ?? entPaths.set(en[i], []).get(en[i])!).push(id);
    }
    batchPaths.push({ stroke, fill, layer: b.layer, color: b.color });
  });
  buildGrid();
  const hIdx = new Map(s.handles.map((h, i) => [h, i]));
  highlight = new Set(s.highlight.map((h) => hIdx.get(h)).filter((v): v is number => v !== undefined));
  selection = new Set();
  $("title").textContent = s.drawingName;
  $("meta").textContent = `${s.handles.length.toLocaleString()} entities · ${s.layers.length} layers · ${s.units}${s.truncated ? " · truncated" : ""}`;
  $("detail").hidden = !s.truncated;
  renderLayerPanel();
  fit(s.focus ?? s.view);
  updateSelectionPanel(false);
}

function buildGrid() {
  if (!scene || !paths.length) { grid = null; return; }
  const [[x0, y0], [x1, y1]] = scene.view.map(([x, y]) => [x - scene!.origin[0], y - scene!.origin[1]]) as BBox;
  const n = 192;
  const cs = Math.max((x1 - x0) / n, (y1 - y0) / n, 1e-9);
  const g = { x0, y0, cs, nx: Math.ceil((x1 - x0) / cs) + 1, ny: Math.ceil((y1 - y0) / cs) + 1, cells: new Map<number, number[]>() };
  paths.forEach((p, i) => {
    const ix0 = clampI(Math.floor((p.bb[0] - x0) / cs), g.nx), ix1 = clampI(Math.floor((p.bb[2] - x0) / cs), g.nx);
    const iy0 = clampI(Math.floor((p.bb[1] - y0) / cs), g.ny), iy1 = clampI(Math.floor((p.bb[3] - y0) / cs), g.ny);
    if ((ix1 - ix0 + 1) * (iy1 - iy0 + 1) > 4096) { (g.cells.get(-1) ?? g.cells.set(-1, []).get(-1)!).push(i); return; } // huge paths
    for (let ix = ix0; ix <= ix1; ix++) for (let iy = iy0; iy <= iy1; iy++) { const k = iy * g.nx + ix; (g.cells.get(k) ?? g.cells.set(k, []).get(k)!).push(i); }
  });
  grid = g;
}
const clampI = (v: number, n: number) => Math.max(0, Math.min(n - 1, v));

// ------------------------------------------------------------------ view

function resize() {
  const r = canvas.parentElement!.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(r.width * dpr));
  canvas.height = Math.max(1, Math.round(r.height * dpr));
  canvas.style.width = r.width + "px";
  canvas.style.height = r.height + "px";
  draw();
}
function fit(b: BBox) {
  if (!scene) return;
  const o = scene.origin;
  const w = canvas.clientWidth || 800, h = canvas.clientHeight || 500;
  const bw = Math.max(b[1][0] - b[0][0], 1e-9), bh = Math.max(b[1][1] - b[0][1], 1e-9);
  view = { cx: (b[0][0] + b[1][0]) / 2 - o[0], cy: (b[0][1] + b[1][1]) / 2 - o[1], scale: Math.min(w / bw, h / bh) * 0.95 };
  draw();
}
const toScreen = (x: number, y: number): Vec2 => [(x - view.cx) * view.scale + canvas.clientWidth / 2, -(y - view.cy) * view.scale + canvas.clientHeight / 2];
const toWorld = (sx: number, sy: number): Vec2 => [(sx - canvas.clientWidth / 2) / view.scale + view.cx, -(sy - canvas.clientHeight / 2) / view.scale + view.cy];

// ------------------------------------------------------------------ draw

let raf = 0;
function draw() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paint(); }); }

function fg(color: string): string {
  // ACI 7 (white) and very light colors → foreground on light theme; very dark → light on dark theme.
  const n = parseInt(color.slice(1), 16);
  const lum = 0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255);
  if (!dark && lum > 200) return getCss("--ink");
  if (dark && lum < 40) return getCss("--ink");
  return color;
}
const cssCache = new Map<string, string>();
function getCss(v: string) { if (!cssCache.has(v)) cssCache.set(v, getComputedStyle(document.documentElement).getPropertyValue(v).trim() || "#222"); return cssCache.get(v)!; }

function paint() {
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = getCss("--canvas");
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (!scene) return;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  const tx = W / 2 - view.cx * view.scale, ty = H / 2 + view.cy * view.scale;
  ctx.setTransform(dpr * view.scale, 0, 0, -dpr * view.scale, dpr * tx, dpr * ty);
  const px = 1 / view.scale;
  ctx.lineJoin = "round"; ctx.lineCap = "round";

  // rooms
  if (showRooms) {
    const hIdx = new Map(scene.handles.map((h, i) => [h, i]));
    scene.spaces.forEach((s, i) => {
      const ids = entPaths.get(hIdx.get(s.boundary) ?? -1);
      if (!ids) return;
      ctx.fillStyle = ROOM_COLORS[i % ROOM_COLORS.length] + "33";
      for (const id of ids) ctx.fill(pathOf(id));
    });
  }

  for (const bp of batchPaths) {
    const L = layers.get(bp.layer);
    if (L && !L.visible) continue;
    const c = fg(bp.color);
    if (bp.fill) { ctx.fillStyle = c + "55"; ctx.fill(bp.fill); }
    ctx.strokeStyle = c;
    ctx.lineWidth = px * 1;
    ctx.stroke(bp.stroke);
  }

  const emph = (set: Set<number>, color: string, w: number) => {
    if (!set.size) return;
    ctx.strokeStyle = color; ctx.lineWidth = px * w; ctx.globalAlpha = 0.85;
    for (const ei of set) for (const id of entPaths.get(ei) ?? []) ctx.stroke(pathOf(id));
    ctx.globalAlpha = 1;
  };
  emph(highlight, getCss("--highlight"), 4);
  emph(selection, getCss("--select"), 3);

  // texts in screen space
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.textBaseline = "alphabetic";
  for (const t of scene.texts) {
    const L = layers.get(t.layer);
    if (L && !L.visible) continue;
    const size = t.h * view.scale;
    if (size < 4) continue;
    const [sx, sy] = toScreen(t.x, t.y);
    if (sx < -500 || sy < -200 || sx > W + 500 || sy > H + 200) continue;
    ctx.save();
    ctx.translate(sx, sy);
    if (t.r) ctx.rotate((-t.r * Math.PI) / 180);
    ctx.font = `${size}px Arial, Helvetica, sans-serif`;
    ctx.textAlign = t.a === "middle" ? "center" : t.a === "end" ? "right" : "left";
    ctx.textBaseline = t.v === "top" ? "top" : t.v === "middle" ? "middle" : "alphabetic";
    ctx.fillStyle = selection.has(t.e) ? getCss("--select") : highlight.has(t.e) ? getCss("--highlight") : fg(t.c);
    ctx.fillText(t.s, 0, 0);
    ctx.restore();
  }

  if (showRooms) {
    ctx.font = "600 12px system-ui, sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    for (const s of scene.spaces) {
      const [sx, sy] = toScreen(s.centroid[0] - scene.origin[0], s.centroid[1] - scene.origin[1]);
      const label = `${s.number ? s.number + " " : ""}${s.name}${s.areaM2 !== undefined ? ` · ${s.areaM2} m²` : ""}`;
      const w = ctx.measureText(label).width + 10;
      ctx.fillStyle = getCss("--chip"); ctx.fillRect(sx - w / 2, sy + 10, w, 18);
      ctx.fillStyle = getCss("--ink"); ctx.fillText(label, sx, sy + 19);
    }
  }

  // drag box
  if (dragBox) {
    const [ax, ay] = toScreen(...dragBox.a), [bx, by] = toScreen(...dragBox.b);
    ctx.strokeStyle = getCss("--select"); ctx.setLineDash([4, 3]); ctx.lineWidth = 1;
    ctx.fillStyle = getCss("--select") + "18";
    ctx.fillRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    ctx.strokeRect(Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay));
    ctx.setLineDash([]);
  }
  // measure
  if (mode === "measure" && measurePts.length) {
    const pts = [...measurePts, ...(measurePts.length === 1 && cursorWorld ? [cursorWorld] : [])].map((p) => toScreen(...p));
    ctx.strokeStyle = getCss("--highlight"); ctx.lineWidth = 2;
    ctx.beginPath(); pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.stroke();
    for (const [x, y] of pts) { ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fillStyle = getCss("--highlight"); ctx.fill(); }
  }
  drawScaleBar(W, H);
}

const pathCache = new Map<number, Path2D>();
function pathOf(id: number): Path2D {
  let p = pathCache.get(id);
  if (p) return p;
  const r = paths[id], c = coords[r.batch];
  p = new Path2D();
  for (let k = r.s; k < r.e; k++) (k === r.s ? p.moveTo(c[2 * k], c[2 * k + 1]) : p.lineTo(c[2 * k], c[2 * k + 1]));
  pathCache.set(id, p);
  return p;
}

function drawScaleBar(W: number, H: number) {
  if (!scene) return;
  const target = 120 / view.scale;
  const pow = 10 ** Math.floor(Math.log10(target));
  const nice = [1, 2, 5, 10].map((m) => m * pow).reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a));
  const len = nice * view.scale;
  const x = 14, y = H - 14;
  ctx.strokeStyle = getCss("--ink"); ctx.fillStyle = getCss("--ink"); ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + len, y); ctx.moveTo(x, y - 4); ctx.lineTo(x, y + 4); ctx.moveTo(x + len, y - 4); ctx.lineTo(x + len, y + 4); ctx.stroke();
  ctx.font = "11px system-ui, sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "middle";
  ctx.fillText(`${fmt(nice)} ${scene.units}`, x + len + 6, y);
  void W;
}
const ROOM_COLORS = ["#4e79a7", "#f28e2b", "#59a14f", "#e15759", "#76b7b2", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#bab0ac"];
const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2).replace(/\.?0+$/, "") : v.toPrecision(3));

// ------------------------------------------------------------------ picking

function segDist(px: number, py: number, ax: number, ay: number, bx: number, by: number) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function candidates(x0: number, y0: number, x1: number, y1: number): Set<number> {
  const out = new Set<number>();
  if (!grid) return out;
  const g = grid;
  const ix0 = clampI(Math.floor((x0 - g.x0) / g.cs), g.nx), ix1 = clampI(Math.floor((x1 - g.x0) / g.cs), g.nx);
  const iy0 = clampI(Math.floor((y0 - g.y0) / g.cs), g.ny), iy1 = clampI(Math.floor((y1 - g.y0) / g.cs), g.ny);
  if ((ix1 - ix0 + 1) * (iy1 - iy0 + 1) > 40000) { paths.forEach((_, i) => out.add(i)); return out; }
  for (let ix = ix0; ix <= ix1; ix++) for (let iy = iy0; iy <= iy1; iy++) for (const i of g.cells.get(iy * g.nx + ix) ?? []) out.add(i);
  for (const i of g.cells.get(-1) ?? []) out.add(i);
  return out;
}
function visiblePath(i: number) { const L = layers.get(batchPaths[paths[i].batch].layer); return !L || L.visible; }

function pick(w: Vec2): number | null {
  const tol = 6 / view.scale;
  let best: number | null = null, bestD = tol;
  for (const i of candidates(w[0] - tol, w[1] - tol, w[0] + tol, w[1] + tol)) {
    if (!visiblePath(i)) continue;
    const r = paths[i], c = coords[r.batch];
    if (w[0] < r.bb[0] - tol || w[0] > r.bb[2] + tol || w[1] < r.bb[1] - tol || w[1] > r.bb[3] + tol) continue;
    for (let k = r.s + 1; k < r.e; k++) {
      const d = segDist(w[0], w[1], c[2 * k - 2], c[2 * k - 1], c[2 * k], c[2 * k + 1]);
      if (d < bestD) { bestD = d; best = r.ent; }
    }
    if (r.e - r.s === 1) { const d = Math.hypot(w[0] - c[2 * r.s], w[1] - c[2 * r.s + 1]); if (d < bestD) { bestD = d; best = r.ent; } }
  }
  if (best === null && scene) {
    // text hit (approximate box)
    for (const t of scene.texts) {
      const L = layers.get(t.layer); if (L && !L.visible) continue;
      const wdt = t.s.length * t.h * 0.6;
      const x0 = t.a === "middle" ? t.x - wdt / 2 : t.a === "end" ? t.x - wdt : t.x;
      const y0 = t.v === "top" ? t.y - t.h : t.v === "middle" ? t.y - t.h / 2 : t.y;
      if (!t.r && w[0] >= x0 && w[0] <= x0 + wdt && w[1] >= y0 && w[1] <= y0 + t.h) return t.e;
    }
  }
  return best;
}
function boxSelect(a: Vec2, b: Vec2, crossing: boolean): number[] {
  const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1]);
  const hits = new Map<number, boolean>(); // ent → all paths inside?
  for (const i of candidates(x0, y0, x1, y1)) {
    if (!visiblePath(i)) continue;
    const r = paths[i];
    const inside = r.bb[0] >= x0 && r.bb[2] <= x1 && r.bb[1] >= y0 && r.bb[3] <= y1;
    const touches = !(r.bb[2] < x0 || r.bb[0] > x1 || r.bb[3] < y0 || r.bb[1] > y1);
    if (!touches) continue;
    hits.set(r.ent, (hits.get(r.ent) ?? true) && inside);
  }
  if (scene) for (const t of scene.texts) if (t.x >= x0 && t.x <= x1 && t.y >= y0 && t.y <= y1) hits.set(t.e, hits.get(t.e) ?? true);
  // AutoCAD convention: left→right = window (fully inside), right→left = crossing
  return [...hits].filter(([, inside]) => crossing || inside).map(([e]) => e);
}

// ------------------------------------------------------------------ selection → Claude

let ctxTimer = 0;
function updateSelectionPanel(sync = true) {
  const list = $("sel-list");
  list.innerHTML = "";
  const n = selection.size;
  $("sel-count").textContent = n ? `${n} selected` : "Nothing selected";
  $("ask").toggleAttribute("disabled", !n);
  $("clear").toggleAttribute("disabled", !n);
  $("acad").hidden = !scene?.drawingId.startsWith("acad:") || !n;
  for (const ei of [...selection].slice(0, 200)) {
    const e = scene!.entities[ei];
    const li = document.createElement("li");
    li.textContent = e ? e.label : scene!.handles[ei];
    li.title = "Zoom to";
    li.onclick = () => zoomToEnts([ei]);
    list.appendChild(li);
  }
  draw();
  if (sync) { clearTimeout(ctxTimer); ctxTimer = window.setTimeout(pushContext, 350); }
}
async function pushContext() {
  if (!scene) return;
  const sel = [...selection].map((i) => scene!.entities[i]?.label ?? scene!.handles[i]);
  const textBody = sel.length
    ? `The user selected ${sel.length} entit${sel.length === 1 ? "y" : "ies"} in the CAD canvas (drawing ${scene.drawingId}). "this/these" in their next message likely refers to them:\n${sel.slice(0, 150).join("\n")}${sel.length > 150 ? `\n… and ${sel.length - 150} more` : ""}`
    : `The user cleared their selection in the CAD canvas (drawing ${scene.drawingId}).`;
  try {
    await app.updateModelContext({
      content: [{ type: "text", text: textBody }],
      structuredContent: { drawingId: scene.drawingId, selected: [...selection].map((i) => scene!.handles[i]) },
    });
  } catch { /* host may not support model context */ }
}
function zoomToEnts(ids: number[]) {
  if (!scene) return;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const ei of ids) for (const id of entPaths.get(ei) ?? []) { const b = paths[id].bb; x0 = Math.min(x0, b[0]); y0 = Math.min(y0, b[1]); x1 = Math.max(x1, b[2]); y1 = Math.max(y1, b[3]); }
  if (!Number.isFinite(x0)) return;
  const o = scene.origin, pad = Math.max(x1 - x0, y1 - y0, 1) * 0.6;
  fit([[x0 + o[0] - pad, y0 + o[1] - pad], [x1 + o[0] + pad, y1 + o[1] + pad]]);
}

// ------------------------------------------------------------------ layers panel

function renderLayerPanel() {
  const ul = $("layers");
  ul.innerHTML = "";
  const sorted = [...layers.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const L of sorted) {
    const li = document.createElement("li");
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = L.visible; cb.id = "L-" + L.name;
    cb.onchange = () => { L.visible = cb.checked; draw(); };
    const sw = document.createElement("span"); sw.className = "sw"; sw.style.background = fg(L.color);
    const lab = document.createElement("label"); lab.htmlFor = cb.id; lab.textContent = L.name;
    const cnt = document.createElement("span"); cnt.className = "cnt"; cnt.textContent = String(L.count);
    li.append(cb, sw, lab, cnt);
    ul.appendChild(li);
  }
}

// ------------------------------------------------------------------ input

let drag: { sx: number; sy: number; cx: number; cy: number; moved: boolean; box: boolean } | null = null;
const pointers = new Map<number, Vec2>();
let pinch: { d: number; scale: number } | null = null;

canvas.addEventListener("pointerdown", (ev) => {
  canvas.setPointerCapture(ev.pointerId);
  pointers.set(ev.pointerId, [ev.offsetX, ev.offsetY]);
  if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]), scale: view.scale }; drag = null; return; }
  drag = { sx: ev.offsetX, sy: ev.offsetY, cx: view.cx, cy: view.cy, moved: false, box: ev.shiftKey || ev.button === 2 || boxMode };
});
canvas.addEventListener("pointermove", (ev) => {
  pointers.set(ev.pointerId, [ev.offsetX, ev.offsetY]);
  cursorWorld = toWorld(ev.offsetX, ev.offsetY);
  if (scene) {
    const o = scene.origin;
    $("coords").textContent = `X ${fmt(cursorWorld[0] + o[0])}  Y ${fmt(cursorWorld[1] + o[1])}`;
  }
  if (pinch && pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    view.scale = pinch.scale * (Math.hypot(a[0] - b[0], a[1] - b[1]) / pinch.d);
    draw(); return;
  }
  if (drag) {
    const dx = ev.offsetX - drag.sx, dy = ev.offsetY - drag.sy;
    if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
    if (drag.box && drag.moved && mode === "select") dragBox = { a: toWorld(drag.sx, drag.sy), b: cursorWorld };
    else if (drag.moved) { view.cx = drag.cx - dx / view.scale; view.cy = drag.cy + dy / view.scale; }
    draw();
  } else if (mode === "measure") draw();
});
canvas.addEventListener("pointerup", (ev) => {
  pointers.delete(ev.pointerId);
  if (pointers.size < 2) pinch = null;
  if (!drag) return;
  const d = drag; drag = null;
  const w = toWorld(ev.offsetX, ev.offsetY);
  if (dragBox) {
    const crossing = dragBox.b[0] < dragBox.a[0];
    const ids = boxSelect(dragBox.a, dragBox.b, crossing);
    if (!ev.ctrlKey && !ev.metaKey && !ev.shiftKey) selection.clear();
    ids.forEach((i) => selection.add(i));
    dragBox = null;
    updateSelectionPanel();
    return;
  }
  if (d.moved) return;
  if (mode === "measure") {
    measurePts.push(w);
    if (measurePts.length > 2) measurePts = [w];
    if (measurePts.length === 2 && scene) {
      const [a, b] = measurePts;
      const dd = Math.hypot(b[0] - a[0], b[1] - a[1]);
      $("measure-out").textContent = `${fmt(dd)} ${scene.units}${scene.unitsToMeters ? ` (${fmt(dd * scene.unitsToMeters)} m)` : ""}  Δx ${fmt(b[0] - a[0])} Δy ${fmt(b[1] - a[1])}`;
    }
    draw(); return;
  }
  const hit = pick(w);
  if (!(ev.ctrlKey || ev.metaKey || ev.shiftKey)) selection.clear();
  if (hit !== null) { if (selection.has(hit) && (ev.ctrlKey || ev.metaKey || ev.shiftKey)) selection.delete(hit); else selection.add(hit); }
  updateSelectionPanel();
});
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener("wheel", (ev) => {
  ev.preventDefault();
  const before = toWorld(ev.offsetX, ev.offsetY);
  view.scale *= Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015));
  const after = toWorld(ev.offsetX, ev.offsetY);
  view.cx += before[0] - after[0]; view.cy += before[1] - after[1];
  draw();
}, { passive: false });
canvas.addEventListener("dblclick", () => scene && fit(scene.view));
window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { selection.clear(); measurePts = []; updateSelectionPanel(); }
  if (e.key === "f" || e.key === "F") scene && fit(scene.view);
});

let boxMode = false;
$("fit").onclick = () => scene && fit(scene.view);
$("box").onclick = () => { boxMode = !boxMode; $("box").classList.toggle("on", boxMode); };
$("measure").onclick = () => { mode = mode === "measure" ? "select" : "measure"; measurePts = []; $("measure").classList.toggle("on", mode === "measure"); $("measure-out").textContent = mode === "measure" ? "Click two points" : ""; draw(); };
$("rooms").onclick = () => { showRooms = !showRooms; $("rooms").classList.toggle("on", showRooms); draw(); };
$("toggle-layers").onclick = () => document.body.classList.toggle("panel-open");
$("all-on").onclick = () => { layers.forEach((l) => (l.visible = true)); renderLayerPanel(); draw(); };
$("all-off").onclick = () => { layers.forEach((l) => (l.visible = false)); renderLayerPanel(); draw(); };
$("clear").onclick = () => { selection.clear(); updateSelectionPanel(); };
$("ask").onclick = async () => {
  if (!scene || !selection.size) return;
  await pushContext();
  const hs = [...selection].slice(0, 50).map((i) => scene!.handles[i]);
  try {
    await app.sendMessage({ role: "user", content: [{ type: "text", text: `Describe the ${selection.size} entit${selection.size === 1 ? "y" : "ies"} I selected in the canvas (${scene.drawingId}): ${hs.join(", ")}${selection.size > 50 ? " …" : ""}` }] });
  } catch (e) { flash(`Could not send message: ${(e as Error).message}`); }
};
$("acad").onclick = async () => {
  if (!scene) return;
  try { await app.callServerTool({ name: "cad_select_in_autocad", arguments: { drawingId: scene.drawingId, handles: [...selection].map((i) => scene!.handles[i]), zoom: true } }); flash("Selected in AutoCAD"); }
  catch (e) { flash((e as Error).message); }
};
$("detail").onclick = async () => {
  if (!scene) return;
  const o = scene.origin;
  const a = toWorld(0, canvas.clientHeight), b = toWorld(canvas.clientWidth, 0);
  const bbox = [[a[0] + o[0], a[1] + o[1]], [b[0] + o[0], b[1] + o[1]]];
  flash("Loading detail…");
  try {
    const r = await app.callServerTool({ name: "cad_canvas_scene", arguments: { drawingId: scene.drawingId, bbox, highlight: scene.highlight } });
    const sc = r.structuredContent as unknown as Scene | undefined;
    if (sc?.kind === "cad-scene") { pathCache.clear(); load({ ...sc, focus: bbox as BBox }); flash("Detail loaded"); }
  } catch (e) { flash((e as Error).message); }
};
$("full").onclick = async () => {
  try {
    const cur = app.getHostContext()?.displayMode;
    await app.requestDisplayMode({ mode: cur === "fullscreen" ? "inline" : "fullscreen" });
  } catch { flash("Fullscreen not available in this host"); }
};

function flash(msg: string) { const el = $("flash"); el.textContent = msg; el.classList.add("show"); setTimeout(() => el.classList.remove("show"), 2200); }

// ------------------------------------------------------------------ host wiring

const app = new App({ name: "CAD Viewer", version: "0.1.0" });

function applyContext() {
  const hc = app.getHostContext();
  if (hc?.theme) { applyDocumentTheme(hc.theme); dark = hc.theme === "dark"; }
  else dark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  if (hc?.styles?.variables) applyHostStyleVariables(hc.styles.variables);
  if (hc?.displayMode) document.body.classList.toggle("fullscreen", hc.displayMode === "fullscreen");
  $("full").hidden = !(hc?.availableDisplayModes ?? []).includes("fullscreen");
  cssCache.clear();
  renderLayerPanel();
  resize();
}

app.ontoolresult = (params) => {
  const sc = (params as { structuredContent?: unknown }).structuredContent as Scene | undefined;
  if (sc && sc.kind === "cad-scene") { pathCache.clear(); load(sc); }
  else {
    const txt = (params as { content?: { type: string; text?: string }[] }).content?.find((c) => c.type === "text")?.text;
    $("empty").textContent = txt ?? "No drawing data.";
  }
  $("empty").hidden = !!scene;
};
app.ontoolinput = () => { $("empty").textContent = "Loading drawing…"; };
app.onhostcontextchanged = () => applyContext();

new ResizeObserver(() => resize()).observe(canvas.parentElement!);
app.connect().then(applyContext).catch((e) => { $("empty").textContent = `Viewer could not connect to host: ${e.message}`; });
