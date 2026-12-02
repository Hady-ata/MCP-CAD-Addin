/**
 * Packs a Scene into compact buffers for the MCP App canvas (delivered via structuredContent,
 * which goes to the iframe and not into the model's context).
 * Coordinates are stored relative to `origin` so Float32 keeps sub-unit precision on large
 * (e.g. survey-coordinate) drawings.
 */
import type { Drawing } from "../dsm/drawing.js";
import type { BBox, Vec2 } from "../dsm/types.js";
import { buildScene, type SceneOptions } from "./scene.js";
import { compactLine } from "../semantic/describe.js";

export interface CanvasBatch { layer: string; color: string; coords: string; starts: string; ents: string; fill: string }
export interface CanvasScene {
  kind: "cad-scene";
  drawingId: string;
  drawingName: string;
  revision: number;
  units: string;
  unitsToMeters: number;
  view: BBox;
  extents: BBox | null;
  origin: Vec2;
  truncated: boolean;
  layers: { name: string; color: string; count: number; on: boolean; category?: string }[];
  batches: CanvasBatch[];
  handles: string[];
  texts: { e: number; x: number; y: number; h: number; r: number; s: string; c: string; a: string; v: string; layer: string }[];
  /** Compact one-line labels, index-aligned with `handles` (first maxEntities only). */
  entities: { h: string; t: string; layer: string; sem?: string; label: string }[];
  spaces: { id: string; name: string; number?: string; areaM2?: number; centroid: Vec2; boundary: string }[];
  highlight: string[];
  focus?: BBox;
}

const b64 = (a: ArrayBufferView) => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("base64");

export function buildCanvasScene(dwg: Drawing, opt: SceneOptions & { highlight?: string[]; focus?: BBox; maxEntities?: number } = {}): CanvasScene {
  const scene = buildScene(dwg, { ...opt, maxPoints: opt.maxPoints ?? 2_000_000 });
  const origin: Vec2 = [scene.view[0][0], scene.view[0][1]];
  const handleIdx = new Map<string, number>();
  const handles: string[] = [];
  const idx = (h: string) => { let i = handleIdx.get(h); if (i === undefined) { i = handles.length; handles.push(h); handleIdx.set(h, i); } return i; };

  const groups = new Map<string, { layer: string; color: string; coords: number[]; starts: number[]; ents: number[]; fill: number[] }>();
  for (const p of scene.paths) {
    const key = p.layer + "|" + p.color;
    let g = groups.get(key);
    if (!g) { g = { layer: p.layer, color: p.color, coords: [], starts: [], ents: [], fill: [] }; groups.set(key, g); }
    g.starts.push(g.coords.length / 2);
    g.ents.push(idx(p.h));
    g.fill.push(p.fill ? 1 : 0);
    for (const v of p.pts) g.coords.push(v[0] - origin[0], v[1] - origin[1]);
  }
  const batches: CanvasBatch[] = [...groups.values()].map((g) => ({
    layer: g.layer, color: g.color,
    coords: b64(new Float32Array(g.coords)), starts: b64(new Uint32Array([...g.starts, g.coords.length / 2])),
    ents: b64(new Uint32Array(g.ents)), fill: b64(new Uint8Array(g.fill)),
  }));
  const texts = scene.texts.map((t) => ({ e: idx(t.h), x: t.pos[0] - origin[0], y: t.pos[1] - origin[1], h: t.hgt, r: t.rot, s: t.text, c: t.color, a: t.anchor, v: t.vAlign, layer: t.layer }));

  const maxE = opt.maxEntities ?? 20000;
  const entities = handles.slice(0, maxE).map((h) => {
    const e = dwg.get(h)!;
    return { h, t: e.t === "OTHER" ? e.dxfType : e.t, layer: e.layer, sem: e.sem, label: compactLine(e, dwg).slice(0, 160) };
  });

  return {
    kind: "cad-scene",
    drawingId: dwg.id, drawingName: dwg.dsm.drawing.name, revision: dwg.revision,
    units: dwg.dsm.drawing.units, unitsToMeters: dwg.dsm.drawing.unitsToMeters,
    view: scene.view, extents: dwg.dsm.drawing.extents, origin, truncated: scene.truncated,
    layers: scene.layers, batches, handles, texts, entities,
    spaces: dwg.dsm.spaces.map((s) => ({ id: s.id, name: s.name, number: s.number, areaM2: s.areaM2, centroid: s.centroid, boundary: s.boundary })),
    highlight: opt.highlight ?? [], focus: opt.focus,
  };
}
