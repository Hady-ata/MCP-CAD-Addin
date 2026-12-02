/**
 * Scene builder: flattens a drawing (or a window of it) into colored polylines + text runs,
 * shared by the SVG/PNG renderer (for Claude's vision) and the interactive canvas.
 */
import type { Drawing } from "../dsm/drawing.js";
import type { BBox, Entity, Vec2 } from "../dsm/types.js";
import {
  apply, boxIntersects, compose, entityPaths, IDENTITY, insertXform, isEmpty, padBox, xformScale, type Xform,
} from "../dsm/geom.js";
import { aciHex } from "./aci.js";

export interface ScenePath { h: string; layer: string; color: string; pts: Vec2[]; closed?: boolean; fill?: boolean }
export interface SceneText { h: string; layer: string; color: string; pos: Vec2; hgt: number; rot: number; text: string; anchor: "start" | "middle" | "end"; vAlign: "baseline" | "middle" | "top" }

export interface SceneOptions {
  bbox?: BBox;
  layers?: string[]; // only these layers (names, case-insensitive)
  space?: "model" | "paper";
  /** chord tolerance in drawing units; defaults to view diagonal / 3000 */
  tol?: number;
  maxPoints?: number;
  includeOff?: boolean;
}

export interface Scene {
  view: BBox;
  paths: ScenePath[];
  texts: SceneText[];
  truncated: boolean;
  entityCount: number;
  layers: { name: string; color: string; count: number; on: boolean; category?: string }[];
}

const DEG = Math.PI / 180;

export function buildScene(dwg: Drawing, opt: SceneOptions = {}): Scene {
  const space = opt.space ?? "model";
  const ext = dwg.dsm.drawing.extents;
  const view: BBox = opt.bbox ?? (ext ? padBox(ext, 0.02) : [[0, 0], [100, 100]]);
  const diag = Math.hypot(view[1][0] - view[0][0], view[1][1] - view[0][1]) || 1;
  const tol = opt.tol ?? diag / 3000;
  const maxPoints = opt.maxPoints ?? 1_500_000;
  const layerSet = opt.layers?.length ? new Set(opt.layers.map((l) => l.toLowerCase())) : null;
  const ctx = { blocks: dwg.blocks, tol };

  const paths: ScenePath[] = [];
  const texts: SceneText[] = [];
  let points = 0, truncated = false, entityCount = 0;

  const layerColor = (name: string) => aciHex(dwg.layers.get(name)?.color ?? 7);
  const visible = (name: string) => {
    const l = dwg.layers.get(name);
    if (!opt.includeOff && l && (!l.on || l.frozen)) return false;
    if (/^defpoints$/i.test(name)) return false;
    return true;
  };

  const pool: Entity[] = space === "model" && opt.bbox ? dwg.search(view) : dwg.dsm.entities.filter((e) => e.space === space);

  const emit = (e: Entity, top: string, xf: Xform, inhLayer: string, inhColor: number | undefined, depth: number) => {
    if (truncated) return;
    // Layer "0" and BYBLOCK inside blocks inherit from the insert.
    const layer = depth > 0 && e.layer === "0" ? inhLayer : e.layer;
    if (depth > 0 && !visible(layer)) return;
    const c = e.color === undefined || e.color === 256 ? (depth > 0 && e.layer === "0" && inhColor !== undefined ? inhColor : undefined) : e.color === 0 ? inhColor : e.color;
    const color = c === undefined || c === 256 ? layerColor(layer) : aciHex(c);

    if (e.t === "INSERT") {
      const def = dwg.blocks.get(e.block);
      if (!def || depth > 8) return;
      const ix = compose(xf, insertXform(e, def));
      for (const se of def.entities) emit(se, top, ix, layer, c, depth + 1);
      return;
    }
    if (e.t === "TEXT" || e.t === "MTEXT") {
      const s = xformScale(xf);
      const rotX = xf === IDENTITY ? 0 : Math.atan2(xf.m[1], xf.m[0]) / DEG;
      const at = e.t === "MTEXT" ? (e.attach ?? 1) : 7;
      const col = (at - 1) % 3, row = Math.floor((at - 1) / 3);
      const lines = e.text.split("\n");
      lines.forEach((ln, i) => {
        const dy = e.t === "MTEXT" ? -(i * e.hgt * 1.4) + (row === 1 ? ((lines.length - 1) * e.hgt * 1.4) / 2 : row === 2 ? (lines.length - 1) * e.hgt * 1.4 : 0) : 0;
        const r = e.rot * DEG;
        const local: Vec2 = [e.pos[0] - dy * Math.sin(r), e.pos[1] + dy * Math.cos(r)];
        texts.push({
          h: top, layer, color, pos: apply(xf, local), hgt: e.hgt * s, rot: e.rot + rotX, text: ln,
          anchor: col === 0 ? "start" : col === 1 ? "middle" : "end", vAlign: e.t === "TEXT" ? "baseline" : row === 0 ? "top" : row === 1 ? "middle" : "baseline",
        });
      });
      points += 4;
      return;
    }
    if (e.t === "DIMENSION" && !(e.block && dwg.blocks.get(e.block)?.entities.length) && e.textPos) {
      // No graphics block: also synthesize the dimension text.
      const ext = dwg.dsm.drawing.extents;
      const hgt = ext ? Math.max(ext[1][0] - ext[0][0], ext[1][1] - ext[0][1]) / 80 : 2.5;
      const label = e.text ?? (e.measurement !== undefined ? String(Math.round(e.measurement * 100) / 100) : "");
      if (label) texts.push({ h: top, layer, color, pos: apply(xf, [e.textPos[0], e.textPos[1] + hgt * 0.3]), hgt, rot: 0, text: label, anchor: "middle", vAlign: "baseline" });
    }
    for (const p of entityPaths(e, { ...ctx, depth }, xf)) {
      points += p.length;
      if (points > maxPoints) { truncated = true; return; }
      const closed = p.length > 2 && p[0][0] === p[p.length - 1][0] && p[0][1] === p[p.length - 1][1];
      paths.push({ h: top, layer, color, pts: p, closed, fill: e.t === "HATCH" && e.solid || e.t === "SOLID" });
    }
  };

  for (const e of pool) {
    if (e.space !== space) continue;
    if (!visible(e.layer)) continue;
    if (layerSet && !layerSet.has(e.layer.toLowerCase())) continue;
    if (opt.bbox && (!e.bbox || isEmpty(e.bbox) || !boxIntersects(e.bbox, view))) continue;
    entityCount++;
    emit(e, e.h, IDENTITY, e.layer, e.color, 0);
    if (truncated) break;
  }

  const counts = new Map<string, number>();
  for (const e of pool) if (e.space === space) counts.set(e.layer, (counts.get(e.layer) ?? 0) + 1);
  const layers = [...dwg.layers.values()]
    .filter((l) => counts.has(l.name))
    .map((l) => ({ name: l.name, color: aciHex(l.color), count: counts.get(l.name) ?? 0, on: l.on && !l.frozen, category: l.category }));

  return { view, paths, texts, truncated, entityCount, layers };
}
