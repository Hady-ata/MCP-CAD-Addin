/**
 * Semantic enrichment: turns raw geometry into concepts (rooms, walls, doors, labels…).
 * Every inference carries a confidence (`conf`) and short `evidence` so Claude can hedge.
 */
import RBush from "rbush";
import type { Drawing } from "../dsm/drawing.js";
import type { BBox, Entity, InsertEnt, Relation, SpaceInfo, TextEnt, Vec2 } from "../dsm/types.js";
import {
  anchorPoint, boxContains, boxFromPts, centroid, distPointSeg, entityPaths, entityRing, pointInRing, ringArea, sub, dot, dist,
} from "../dsm/geom.js";
import { LayerClassifier } from "./layerStandards.js";
import { BlockClassifier } from "./blocks.js";

export interface EnrichOptions { layers?: LayerClassifier; blocks?: BlockClassifier }

export interface WallInfo {
  id: string;
  a: Vec2; b: Vec2; // centerline
  thickness: number;
  length: number;
  handles: [string, string];
  layer: string;
}

const CATEGORY_SEM: Record<string, string> = {
  walls: "wall", doors: "door", windows: "window", grid: "gridline", columns: "column", furniture: "furniture",
  stairs: "stair", dimensions: "dimension", hatch: "hatch", "title-block": "title-block", areas: "area",
  annotation: "annotation", equipment: "equipment", "plumbing-fixtures": "plumbing-fixture", lighting: "lighting",
};

const ROOM_NO = /^[A-Z]{0,2}[-.]?\d{1,4}(?:[.\-]\d{1,3})?[A-Z]?$/i;
const ROOM_NO_IN = /\b([A-Z]{0,2}[-.]?\d{1,4}(?:[.\-]\d{1,3})?[A-Z]?)\b/i;
const DIMLIKE = /^[\d.,'"\s\-+±Ø°x×/]+(mm|cm|m)?$/i;

const defaultLayers = new LayerClassifier();
const defaultBlocks = new BlockClassifier();

export function enrich(dwg: Drawing, opt: EnrichOptions = {}) {
  const lc = opt.layers ?? defaultLayers;
  const bc = opt.blocks ?? defaultBlocks;
  const d = dwg.dsm;
  const k = d.drawing.unitsToMeters;
  const ext = d.drawing.extents;
  const diag = ext ? dist(ext[0], ext[1]) : 1000;
  const tol = Math.max(diag / 5000, 1e-6);

  // 1. Layers
  for (const l of d.layers) { const c = lc.classify(l.name); l.discipline = c.discipline; l.category = c.category; }
  // 2. Blocks
  for (const b of d.blocks) { const c = bc.classify(b); b.semanticType = c.type; }

  // 3. Entity-level semantics
  for (const e of d.entities) {
    e.sem = undefined; e.semConf = undefined;
    const cat = dwg.layers.get(e.layer)?.category;
    if (e.t === "INSERT") {
      const b = (e.effectiveName && dwg.blocks.get(e.effectiveName)) || dwg.blocks.get(e.block);
      if (b?.semanticType) { e.sem = b.semanticType; e.semConf = 0.8; continue; }
    }
    if (e.t === "DIMENSION") { e.sem = "dimension"; e.semConf = 1; continue; }
    if (cat && CATEGORY_SEM[cat] && e.t !== "TEXT" && e.t !== "MTEXT") { e.sem = CATEGORY_SEM[cat]; e.semConf = 0.6; }
    if (e.t === "TEXT" || e.t === "MTEXT") {
      e.sem = cat === "dimensions" ? "dimension-text" : cat === "title-block" ? "title-text" : "note";
      e.semConf = 0.5;
    }
  }

  // 4. Spaces (rooms)
  const relations: Relation[] = [];
  const spaces = detectSpaces(dwg, lc, k, tol, relations);
  d.spaces = spaces;

  // 5. Walls (parallel line pairs on wall layers)
  dwg.walls = detectWalls(dwg, k, diag);

  // 6. Doors/windows → host wall + adjacent spaces
  const wallEnts = new Set(dwg.walls.flatMap((w) => w.handles));
  const ringCache = new Map<string, Vec2[] | null>();
  const ringFor = (s: SpaceInfo) => { if (!ringCache.has(s.id)) ringCache.set(s.id, ringOf(dwg, s.boundary, tol)); return ringCache.get(s.id)!; };
  const spaceTree = new RBush<{ minX: number; minY: number; maxX: number; maxY: number; s: SpaceInfo }>();
  spaceTree.load(spaces.map((s) => ({ minX: s.bbox[0][0], minY: s.bbox[0][1], maxX: s.bbox[1][0], maxY: s.bbox[1][1], s })));
  for (const e of d.entities) {
    if (e.t !== "INSERT" || (e.sem !== "door" && e.sem !== "window") || e.space !== "model" || !e.bbox) continue;
    const size = Math.max(e.bbox[1][0] - e.bbox[0][0], e.bbox[1][1] - e.bbox[0][1]);
    const cands = dwg.near(e.ins, size * 0.6).filter((c) => c.h !== e.h && (wallEnts.has(c.h) || dwg.layers.get(c.layer)?.category === "walls"));
    let best: { h: string; d: number } | null = null;
    for (const c of cands) {
      const dd = minDistToEntity(e.ins, c, dwg);
      if (dd <= size * 0.6 && (!best || dd < best.d)) best = { h: c.h, d: dd };
    }
    if (best) relations.push({ type: "hostedIn", from: e.h, to: best.h, conf: 0.75, evidence: `insert point ${fmt(best.d)} units from wall geometry` });
    if (e.sem === "door") {
      const r = size * 0.75;
      for (const { s } of spaceTree.search({ minX: e.ins[0] - r, minY: e.ins[1] - r, maxX: e.ins[0] + r, maxY: e.ins[1] + r })) {
        const ring = ringFor(s);
        if (!ring) continue;
        const inside = pointInRing(e.ins, ring);
        const de = ringDist(e.ins, ring);
        if (inside || de <= size * 0.75) relations.push({ type: "adjacent", from: e.h, to: s.id, conf: inside ? 0.8 : 0.65, evidence: inside ? "door inside room boundary" : `door ${fmt(de)} units from room boundary` });
      }
    }
  }

  // 7. Space contents (fixtures, furniture …)
  for (const s of spaces) {
    const ring = ringFor(s);
    if (!ring) continue;
    for (const e of dwg.search(s.bbox)) {
      if (e.t !== "INSERT" || !e.sem || e.sem === "door" || e.sem === "window" || e.sem === "room-tag") continue;
      if (pointInRing(e.ins, ring)) relations.push({ type: "contains", from: s.id, to: e.h, conf: 0.85, evidence: "insert point inside room boundary" });
    }
  }

  // 8. Dimensions → measured geometry (via extension-line origins)
  let nd = 0;
  for (const e of d.entities) {
    if (e.t !== "DIMENSION" || e.defPts.length < 3 || ++nd > 3000) continue;
    const origins = e.defPts.slice(1, 3);
    const hits = new Set<string>();
    for (const p of origins) {
      for (const c of dwg.near(p, tol * 5)) {
        if (c.h === e.h || c.t === "DIMENSION" || c.t === "TEXT" || c.t === "MTEXT") continue;
        if (minDistToEntity(p, c, dwg) <= tol * 5) hits.add(c.h);
      }
    }
    for (const h of hits) relations.push({ type: "dimensions", from: e.h, to: h, conf: 0.7, evidence: "extension-line origin lies on geometry" });
  }

  d.relations = relations;
}

// ------------------------------------------------------------------ spaces

interface Label { h: string; text: string; anchor: Vec2; fromBlock?: boolean }

function detectSpaces(dwg: Drawing, lc: LayerClassifier, k: number, tol: number, relations: Relation[]): SpaceInfo[] {
  const d = dwg.dsm;
  const k2 = k * k;
  const minArea = k ? 0.8 / k2 : 0; // 0.8 m²
  const maxArea = k ? 50000 / k2 : Infinity;

  // Candidate rings
  type Ring = { e: Entity; ring: Vec2[]; area: number; bbox: BBox; areaLayer: boolean };
  const rings: Ring[] = [];
  const dedupe = new Map<string, Ring>();
  for (const e of d.entities) {
    if (e.space !== "model") continue;
    if (!((e.t === "LWPOLYLINE" || e.t === "POLYLINE") && e.closed) && e.t !== "HATCH") continue;
    const cat = dwg.layers.get(e.layer)?.category;
    if (cat === "walls" || cat === "title-block" || cat === "furniture" || cat === "columns") continue;
    const ring = entityRing(e, tol);
    if (!ring || ring.length < 3) continue;
    const area = Math.abs(ringArea(ring));
    if (area < minArea || area > maxArea) continue;
    const bbox = boxFromPts(ring)!;
    // de-duplicate (e.g. hatch sharing a polyline boundary): keep polyline
    const key = `${Math.round(bbox[0][0] / (tol * 4))},${Math.round(bbox[0][1] / (tol * 4))},${Math.round(bbox[1][0] / (tol * 4))},${Math.round(bbox[1][1] / (tol * 4))}`;
    const dup = dedupe.get(key);
    if (dup) { if (dup.e.t === "HATCH" && e.t !== "HATCH") { dup.e = e; dup.ring = ring; } continue; }
    const rec = { e, ring, area, bbox, areaLayer: cat === "areas" };
    rings.push(rec);
    dedupe.set(key, rec);
  }
  if (!rings.length) return [];

  // Labels: texts + room-tag inserts
  const labels: Label[] = [];
  for (const e of d.entities) {
    if (e.space !== "model") continue;
    const cat = dwg.layers.get(e.layer)?.category;
    if ((e.t === "TEXT" || e.t === "MTEXT") && cat !== "dimensions" && cat !== "title-block") {
      const t = (e as TextEnt).text.trim();
      if (t.length < 1 || t.length > 80 || DIMLIKE.test(t) && !ROOM_NO.test(t)) continue;
      labels.push({ h: e.h, text: t, anchor: anchorPoint(e)! });
    } else if (e.t === "INSERT" && e.sem === "room-tag") {
      const vals = Object.entries((e as InsertEnt).attrs).sort(([a], [b]) => (/name/i.test(a) ? -1 : /name/i.test(b) ? 1 : 0)).map(([, v]) => v).filter(Boolean);
      if (vals.length) labels.push({ h: e.h, text: vals.join(" "), anchor: (e as InsertEnt).ins, fromBlock: true });
    }
  }

  // Assign each label to the smallest enclosing ring
  const byRing = new Map<Ring, Label[]>();
  const ringTree = new RBush<{ minX: number; minY: number; maxX: number; maxY: number; r: Ring }>();
  ringTree.load(rings.map((r) => ({ minX: r.bbox[0][0], minY: r.bbox[0][1], maxX: r.bbox[1][0], maxY: r.bbox[1][1], r })));
  for (const L of labels) {
    let best: Ring | null = null;
    for (const { r } of ringTree.search({ minX: L.anchor[0], minY: L.anchor[1], maxX: L.anchor[0], maxY: L.anchor[1] })) {
      if (!pointInRing(L.anchor, r.ring)) continue;
      if (!best || r.area < best.area) best = r;
    }
    if (best) { const arr = byRing.get(best) ?? []; arr.push(L); byRing.set(best, arr); }
  }

  const out: SpaceInfo[] = [];
  let n = 0;
  for (const [r, labelsInRing] of byRing) {
    let ls = labelsInRing;
    // A ring that strictly contains other labelled rings is likely an outline (building/zone), not a room.
    const containsOthers = ringTree.search({ minX: r.bbox[0][0], minY: r.bbox[0][1], maxX: r.bbox[1][0], maxY: r.bbox[1][1] })
      .some(({ r: o }) => o !== r && byRing.has(o) && boxContains(r.bbox, o.bbox) && o.area < r.area * 0.9);
    if (containsOthers && !r.areaLayer) continue;
    // Prefer labels on room/area layers (or room-tag blocks) over stray notes that happen to sit inside.
    const preferred = ls.filter((l) => l.fromBlock || dwg.layers.get(dwg.get(l.h)?.layer ?? "")?.category === "areas");
    if (preferred.length) ls = preferred;
    const texts = ls.map((l) => l.text.replace(/\s+/g, " "));
    let number: string | undefined;
    const nameParts: string[] = [];
    for (const t of texts) {
      if (ROOM_NO.test(t)) { number ??= t; continue; }
      const m = ROOM_NO_IN.exec(t);
      if (m && !number && /\d/.test(m[1])) { number = m[1]; const rest = t.replace(m[0], "").trim(); if (rest) nameParts.push(rest); }
      else nameParts.push(t);
    }
    // Area annotations like "18.4 m²" are not names
    const name = nameParts.filter((p) => !/^\d+([.,]\d+)?\s*(m2|m²|sq\.?\s*m|sf|sq\.?\s*ft)$/i.test(p)).join(" / ") || (number ? `Room ${number}` : "Unnamed");
    const id = `space:${++n}`;
    const conf = Math.min(0.95, (r.areaLayer ? 0.7 : 0.5) + (number ? 0.15 : 0) + (nameParts.length ? 0.1 : 0));
    const perim = r.ring.reduce((s, p, i) => s + dist(p, r.ring[(i + 1) % r.ring.length]), 0);
    const cen = centroid(r.ring);
    out.push({
      id, name, number, boundary: r.e.h, labels: ls.map((l) => l.h), area: r.area, areaM2: k ? round(r.area * k2, 2) : undefined,
      perimeter: perim, centroid: cen, bbox: r.bbox, conf: round(conf, 2),
    });
    for (const l of ls) relations.push({ type: "labels", from: l.h, to: id, conf: round(conf, 2), evidence: "label anchor inside smallest enclosing closed boundary" });
    for (const l of ls) { const e = dwg.get(l.h); if (e && !l.fromBlock) { e.sem = "room-label"; e.semConf = conf; } }
    const be = dwg.get(r.e.h); if (be) { be.sem = "room-boundary"; be.semConf = conf; }
  }
  // sort spaces by number/name for stable output
  out.sort((a, b) => (a.number ?? a.name).localeCompare(b.number ?? b.name, undefined, { numeric: true }));
  const renum = new Map<string, string>();
  out.forEach((s, i) => { renum.set(s.id, `space:${i + 1}`); s.id = `space:${i + 1}`; });
  for (const rel of relations) if (renum.has(rel.to)) rel.to = renum.get(rel.to)!;
  return out;
}

// ------------------------------------------------------------------ walls

function detectWalls(dwg: Drawing, k: number, diag: number): WallInfo[] {
  type Seg = { a: Vec2; b: Vec2; h: string; layer: string; len: number; dir: Vec2 };
  const segs: Seg[] = [];
  for (const e of dwg.dsm.entities) {
    if (e.space !== "model" || dwg.layers.get(e.layer)?.category !== "walls") continue;
    const push = (a: Vec2, b: Vec2) => {
      const len = dist(a, b);
      if (len > 0) segs.push({ a, b, h: e.h, layer: e.layer, len, dir: [(b[0] - a[0]) / len, (b[1] - a[1]) / len] });
    };
    if (e.t === "LINE") push(e.a, e.b);
    else if ((e.t === "LWPOLYLINE" || e.t === "POLYLINE")) {
      const n = e.pts.length;
      for (let i = 0; i < (e.closed ? n : n - 1); i++) if (!e.bulges?.[i]) push(e.pts[i], e.pts[(i + 1) % n]);
    }
    if (segs.length > 200000) break;
  }
  const minT = k ? 0.05 / k : diag * 0.0003;
  const maxT = k ? 0.6 / k : diag * 0.02;
  // Spatial index over segment bboxes so candidate pairs are local (O(n log n) overall).
  const tree = new RBush<{ minX: number; minY: number; maxX: number; maxY: number; i: number }>();
  tree.load(segs.map((s, i) => ({ minX: Math.min(s.a[0], s.b[0]), minY: Math.min(s.a[1], s.b[1]), maxX: Math.max(s.a[0], s.b[0]), maxY: Math.max(s.a[1], s.b[1]), i })));
  const walls: WallInfo[] = [];
  const used = new Set<number>();
  for (let i = 0; i < segs.length; i++) {
    if (used.has(i)) continue;
    const s = segs[i];
    let best: { j: number; t: number; a: Vec2; b: Vec2; ov: number } | null = null;
    const cands = tree.search({ minX: Math.min(s.a[0], s.b[0]) - maxT, minY: Math.min(s.a[1], s.b[1]) - maxT, maxX: Math.max(s.a[0], s.b[0]) + maxT, maxY: Math.max(s.a[1], s.b[1]) + maxT });
    for (const c of cands) {
      const j = c.i;
      if (j <= i || used.has(j)) continue;
      const o = segs[j];
      if (Math.abs(Math.abs(dot(s.dir, o.dir)) - 1) > 1e-3) continue; // ~2.5°
      const nrm: Vec2 = [-s.dir[1], s.dir[0]];
      const side = dot(sub(o.a, s.a), nrm);
      const t = Math.abs(side);
      if (t < minT || t > maxT) continue;
      // overlap along s
      const p0 = dot(sub(o.a, s.a), s.dir), p1 = dot(sub(o.b, s.a), s.dir);
      const lo = Math.max(0, Math.min(p0, p1)), hi = Math.min(s.len, Math.max(p0, p1));
      const ov = hi - lo;
      if (ov < Math.min(s.len, o.len) * 0.5 || ov < t * 1.5) continue;
      if (!best || t < best.t) {
        const sg = Math.sign(side) || 1;
        const off: Vec2 = [nrm[0] * (t / 2) * sg, nrm[1] * (t / 2) * sg];
        best = { j, t, ov, a: [s.a[0] + s.dir[0] * lo + off[0], s.a[1] + s.dir[1] * lo + off[1]], b: [s.a[0] + s.dir[0] * hi + off[0], s.a[1] + s.dir[1] * hi + off[1]] };
      }
    }
    if (best) {
      used.add(best.j); used.add(i);
      walls.push({ id: `wall:${walls.length + 1}`, a: best.a, b: best.b, thickness: best.t, length: best.ov, handles: [s.h, segs[best.j].h], layer: s.layer });
    }
  }
  return walls;
}

// ------------------------------------------------------------------ helpers

function ringOf(dwg: Drawing, h: string, tol: number): Vec2[] | null {
  const e = dwg.get(h);
  return e ? entityRing(e, tol) : null;
}
function ringDist(p: Vec2, ring: Vec2[]): number {
  let m = Infinity;
  for (let i = 0; i < ring.length; i++) m = Math.min(m, distPointSeg(p, ring[i], ring[(i + 1) % ring.length]));
  return m;
}
export function minDistToEntity(p: Vec2, e: Entity, dwg: Drawing): number {
  let m = Infinity;
  for (const path of entityPaths(e, dwg.geomCtx())) {
    if (path.length === 1) m = Math.min(m, dist(p, path[0]));
    for (let i = 1; i < path.length; i++) m = Math.min(m, distPointSeg(p, path[i - 1], path[i]));
  }
  return m;
}
const round = (v: number, n: number) => Math.round(v * 10 ** n) / 10 ** n;
const fmt = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toPrecision(3));
