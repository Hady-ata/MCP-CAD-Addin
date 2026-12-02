import type { Drawing } from "../dsm/drawing.js";
import type { BBox, Vec2 } from "../dsm/types.js";
import { anchorPoint, boxCenter, boxSize, entityRing } from "../dsm/geom.js";
import { buildScene, type SceneOptions } from "./scene.js";
import { forLightBg } from "./aci.js";

export interface RenderOptions extends SceneOptions {
  width?: number; // px
  highlight?: string[];
  highlightColor?: string;
  /** "handles": tag highlighted (or all inserts/texts when nothing highlighted) with their handle;
   *  "rooms": shade detected spaces and print their names. Can be combined. */
  labels?: ("handles" | "rooms")[];
  background?: string;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const f = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(1) : v.toFixed(3)).replace(/\.?0+$/, "");

const ROOM_FILLS = ["#4e79a7", "#f28e2b", "#59a14f", "#e15759", "#76b7b2", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#bab0ac"];

/**
 * Render to SVG. World coords are kept (y flipped by a root transform), so element ids map
 * 1:1 to AutoCAD handles: `<path id="e-3B10">`. Returns the SVG and the view used.
 */
export function renderSvg(dwg: Drawing, opt: RenderOptions = {}): { svg: string; view: BBox; truncated: boolean; entityCount: number; height: number; width: number } {
  const width = Math.max(64, Math.min(opt.width ?? 1400, 4096));
  const scene = buildScene(dwg, opt);
  const [vw, vh] = boxSize(scene.view);
  const height = Math.max(64, Math.round((width * vh) / (vw || 1)));
  const px = vw / width; // world units per pixel
  const bg = opt.background ?? "#ffffff";
  const light = parseInt(bg.slice(1, 3), 16) > 128;
  const col = (c: string) => (light ? forLightBg(c) : c);
  const hl = new Set(opt.highlight ?? []);
  const hlColor = opt.highlightColor ?? "#e3007d";

  const out: string[] = [];
  out.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  out.push(`<rect width="100%" height="100%" fill="${bg}"/>`);
  // world → px: x' = (x - minX)/px ; y' = (maxY - y)/px
  out.push(`<g transform="matrix(${f(1 / px)},0,0,${f(-1 / px)},${f(-scene.view[0][0] / px)},${f(scene.view[1][1] / px)})" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke-width="${f(px * 1.1)}">`);

  if (opt.labels?.includes("rooms")) {
    dwg.dsm.spaces.forEach((s, i) => {
      const e = dwg.get(s.boundary);
      const ring = e ? entityRing(e, px) : null;
      if (ring) out.push(`<path id="space-${esc(s.id.replace(":", "-"))}" d="${ringD(ring)}Z" fill="${ROOM_FILLS[i % ROOM_FILLS.length]}" fill-opacity="0.18" stroke="none"/>`);
    });
  }

  // group paths by entity for stable ids
  const byEnt = new Map<string, { layer: string; color: string; d: string[]; fill: boolean }>();
  for (const p of scene.paths) {
    let g = byEnt.get(p.h + "|" + p.color);
    if (!g) { g = { layer: p.layer, color: p.color, d: [], fill: false }; byEnt.set(p.h + "|" + p.color, g); }
    g.d.push(ringD(p.pts) + (p.fill ? "Z" : ""));
    if (p.fill) g.fill = true;
  }
  const byLayer = new Map<string, string[]>();
  for (const [key, g] of byEnt) {
    const h = key.split("|")[0];
    const arr = byLayer.get(g.layer) ?? byLayer.set(g.layer, []).get(g.layer)!;
    const c = col(g.color);
    arr.push(`<path id="e-${esc(h)}" d="${g.d.join("")}" stroke="${c}"${g.fill ? ` fill="${c}" fill-opacity="0.35"` : ""}/>`);
  }
  for (const [layer, items] of byLayer) out.push(`<g data-layer="${esc(layer)}">${items.join("")}</g>`);

  // highlighted entities on top
  if (hl.size) {
    const items: string[] = [];
    for (const p of scene.paths) if (hl.has(p.h)) items.push(ringD(p.pts));
    out.push(`<path d="${items.join("")}" stroke="${hlColor}" stroke-width="${f(px * 4)}" stroke-opacity="0.85"/>`);
  }
  out.push(`</g>`);

  // text (screen space, so it is upright)
  const toPx = (p: Vec2): Vec2 => [(p[0] - scene.view[0][0]) / px, (scene.view[1][1] - p[1]) / px];
  const tx: string[] = [];
  for (const t of scene.texts) {
    const size = t.hgt / px;
    if (size < 1.2) continue; // unreadable at this scale
    const [x, y] = toPx(t.pos);
    const baseline = t.vAlign === "top" ? "hanging" : t.vAlign === "middle" ? "central" : "alphabetic";
    const c = hl.has(t.h) ? hlColor : col(t.color);
    tx.push(`<text id="t-${esc(t.h)}" x="${f(x)}" y="${f(y)}" font-size="${f(size)}" fill="${c}" text-anchor="${t.anchor}" dominant-baseline="${baseline}"${t.rot ? ` transform="rotate(${f(-t.rot)} ${f(x)} ${f(y)})"` : ""}>${esc(t.text)}</text>`);
  }
  out.push(`<g font-family="Arial, Helvetica, DejaVu Sans, sans-serif">${tx.join("")}</g>`);

  // overlays: room names, handle tags
  const ov: string[] = [];
  if (opt.labels?.includes("rooms")) {
    for (const s of dwg.dsm.spaces) {
      const [x, y] = toPx(s.centroid);
      const label = `${s.number ? s.number + " " : ""}${s.name}${s.areaM2 !== undefined ? ` · ${s.areaM2} m²` : ""}`;
      ov.push(tag(x, y + 18, label, "#1f3b57", 13));
    }
  }
  if (opt.labels?.includes("handles")) {
    const targets = hl.size ? [...hl] : dwg.search(scene.view).filter((e) => e.t === "INSERT" || e.sem === "room-boundary").map((e) => e.h).slice(0, 200);
    for (const h of targets) {
      const e = dwg.get(h);
      const a = e ? anchorPoint(e) ?? (e.bbox ? boxCenter(e.bbox) : null) : null;
      if (!a) continue;
      const [x, y] = toPx(a);
      if (x < 0 || y < 0 || x > width || y > height) continue;
      ov.push(tag(x, y - 10, h, hl.has(h) ? hlColor : "#333333", 11));
    }
  }
  if (ov.length) out.push(`<g font-family="Arial, Helvetica, DejaVu Sans, sans-serif">${ov.join("")}</g>`);
  // scale bar
  out.push(scaleBar(width, height, px, dwg.dsm.drawing.units));
  out.push(`</svg>`);
  return { svg: out.join(""), view: scene.view, truncated: scene.truncated, entityCount: scene.entityCount, width, height };
}

function ringD(pts: Vec2[]): string {
  if (!pts.length) return "";
  let d = `M${f(pts[0][0])} ${f(pts[0][1])}`;
  for (let i = 1; i < pts.length; i++) d += `L${f(pts[i][0])} ${f(pts[i][1])}`;
  if (pts.length === 2 && pts[0][0] === pts[1][0] && pts[0][1] === pts[1][1]) d += "h0.001";
  return d;
}

function tag(x: number, y: number, text: string, color: string, size: number): string {
  const w = text.length * size * 0.58 + 8;
  return `<g><rect x="${f(x - w / 2)}" y="${f(y - size)}" width="${f(w)}" height="${f(size * 1.45)}" rx="3" fill="#ffffff" fill-opacity="0.85" stroke="${color}" stroke-width="0.8"/><text x="${f(x)}" y="${f(y)}" font-size="${size}" fill="${color}" text-anchor="middle">${esc(text)}</text></g>`;
}

function scaleBar(width: number, height: number, px: number, units: string): string {
  const target = 120 * px;
  const pow = 10 ** Math.floor(Math.log10(target));
  const nice = [1, 2, 5, 10].map((m) => m * pow).reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a));
  const len = nice / px;
  const x = 16, y = height - 16;
  return `<g font-family="Arial, sans-serif" font-size="11" fill="#333"><path d="M${x} ${y}h${f(len)}M${x} ${y - 4}v8M${f(x + len)} ${y - 4}v8" stroke="#333" stroke-width="1.5"/><text x="${f(x + len + 6)}" y="${y + 4}">${nice} ${esc(units)}</text></g>`;
}
