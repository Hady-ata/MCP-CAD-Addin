/**
 * Minimal, dependency-free ASCII DXF reader producing the DSM.
 *
 * Covers the entity set that matters for 2D drawing understanding: LINE, (LW)POLYLINE with
 * bulges, ARC, CIRCLE, ELLIPSE, SPLINE, TEXT, MTEXT, INSERT + ATTRIB, DIMENSION, HATCH
 * (polyline + edge boundaries), SOLID, 3DFACE, POINT, LEADER, VIEWPORT; plus HEADER units and
 * extents, the LAYER table, BLOCK definitions (with ATTDEF tags) and paper-space layouts.
 * Anything else becomes an `OTHER` entity carrying its type and a best-effort bbox.
 */
import type {
  BlockDef, DimensionEnt, Dsm, Entity, HatchEnt, InsertEnt, LayerInfo, LayoutInfo, Space, Vec2,
} from "../dsm/types.js";
import { tessArc, tessEllipse, tessPolyline, tessSpline } from "../dsm/geom.js";

type Pair = [number, string];

export class DxfError extends Error {}

const INSUNITS: Record<number, [string, number]> = {
  0: ["unitless", 0], 1: ["in", 0.0254], 2: ["ft", 0.3048], 3: ["mi", 1609.344], 4: ["mm", 0.001],
  5: ["cm", 0.01], 6: ["m", 1], 7: ["km", 1000], 8: ["µin", 2.54e-8], 9: ["mil", 2.54e-5],
  10: ["yd", 0.9144], 11: ["Å", 1e-10], 12: ["nm", 1e-9], 13: ["µm", 1e-6], 14: ["dm", 0.1],
  15: ["dam", 10], 16: ["hm", 100], 17: ["Gm", 1e9], 18: ["AU", 1.495978707e11], 19: ["ly", 9.4607e15], 20: ["pc", 3.0857e16],
};

export function unitsFromInsunits(code: number): { units: string; unitsToMeters: number } {
  const u = INSUNITS[code] ?? INSUNITS[0];
  return { units: u[0], unitsToMeters: u[1] };
}

// ------------------------------------------------------------------ tokenizer

function decode(buf: Buffer): string {
  if (buf.subarray(0, 22).toString("latin1").startsWith("AutoCAD Binary DXF")) {
    throw new DxfError("Binary DXF is not supported; save as ASCII DXF.");
  }
  const head = buf.subarray(0, 4096).toString("latin1");
  const ver = /\$ACADVER\s*\r?\n\s*1\s*\r?\n\s*(AC\d{4})/.exec(head)?.[1];
  // R2007 (AC1021)+ is UTF-8; earlier releases use the drawing code page (assume ANSI_1252).
  const utf8 = !ver || ver >= "AC1021";
  return utf8 ? buf.toString("utf8").replace(/^﻿/, "") : buf.toString("latin1");
}

function tokenize(text: string): Pair[] {
  const lines = text.split(/\r?\n/);
  const out: Pair[] = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const code = parseInt(lines[i].trim(), 10);
    if (Number.isNaN(code)) throw new DxfError(`Malformed DXF: expected group code at line ${i + 1}`);
    out.push([code, lines[i + 1]]);
  }
  return out;
}

const unicodeEsc = (s: string) => s.replace(/\\U\+([0-9A-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));

/** Strip MTEXT inline formatting codes, keep paragraph breaks as \n. */
export function plainMText(s: string): string {
  let t = unicodeEsc(s);
  t = t.replace(/\\P/g, "\n").replace(/\\~/g, " ");
  t = t.replace(/\\S([^;]*?)[\^#/]([^;]*?);/g, "$1/$2"); // stacked fractions
  t = t.replace(/\\[ACFHQTWfhpqtwac][^;\\]*;/g, ""); // \Fxxx; \H2.5x; \C1; etc.
  t = t.replace(/\\[LlOoKkNX]/g, "");
  t = t.replace(/[{}]/g, "");
  t = t.replace(/\\\\/g, "\\");
  t = t.replace(/%%[cC]/g, "Ø").replace(/%%[dD]/g, "°").replace(/%%[pP]/g, "±").replace(/%%%/g, "%");
  return t.trim();
}
const plainText = (s: string) => unicodeEsc(s).replace(/%%[cC]/g, "Ø").replace(/%%[dD]/g, "°").replace(/%%[pP]/g, "±").replace(/%%[uUoO]/g, "").trim();

// ------------------------------------------------------------------ group helpers

class Group {
  constructor(public type: string, public pairs: Pair[]) {}
  get(code: number): string | undefined { for (const p of this.pairs) if (p[0] === code) return p[1]; return undefined; }
  all(code: number): string[] { return this.pairs.filter((p) => p[0] === code).map((p) => p[1]); }
  num(code: number, d = 0): number { const v = this.get(code); const n = v === undefined ? NaN : parseFloat(v); return Number.isFinite(n) ? n : d; }
  int(code: number, d = 0): number { return Math.trunc(this.num(code, d)); }
  str(code: number, d = ""): string { return (this.get(code) ?? d).trim(); }
  pt(xc: number): Vec2 { return [this.num(xc), this.num(xc + 10)]; }
  /** All points for code pair (xc, xc+10) in order. */
  pts(xc: number): Vec2[] {
    const out: Vec2[] = [];
    let x: number | null = null;
    for (const [c, v] of this.pairs) {
      if (c === xc) x = parseFloat(v);
      else if (c === xc + 10 && x !== null) { out.push([x, parseFloat(v)]); x = null; }
    }
    return out;
  }
  /** Pairs before the first xdata (1001) — entity-own data. */
  own(): Pair[] { const i = this.pairs.findIndex((p) => p[0] === 1001); return i < 0 ? this.pairs : this.pairs.slice(0, i); }
}

/** Split a pair stream into groups starting at each code-0 record. */
function groups(pairs: Pair[], start: number, end: number): Group[] {
  const out: Group[] = [];
  let cur: Group | null = null;
  for (let i = start; i < end; i++) {
    const [c, v] = pairs[i];
    if (c === 0) { cur = new Group(v.trim(), []); out.push(cur); }
    else if (cur) cur.pairs.push([c, v]);
  }
  return out;
}

function sections(pairs: Pair[]): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i][0] === 0 && pairs[i][1].trim() === "SECTION" && pairs[i + 1]?.[0] === 2) {
      const name = pairs[i + 1][1].trim();
      let j = i + 2;
      while (j < pairs.length && !(pairs[j][0] === 0 && pairs[j][1].trim() === "ENDSEC")) j++;
      out.set(name, [i + 2, j]);
      i = j;
    }
  }
  return out;
}

// ------------------------------------------------------------------ entity mapping

let anonCounter = 0;

function xdataOf(g: Group): Record<string, unknown> | undefined {
  const i = g.pairs.findIndex((p) => p[0] === 1001);
  if (i < 0) return undefined;
  const out: Record<string, unknown[]> = {};
  let app = "";
  for (const [c, v] of g.pairs.slice(i)) {
    if (c === 1001) { app = v.trim(); out[app] = []; }
    else if (app && c !== 1002) out[app].push(c >= 1010 && c <= 1059 ? parseFloat(v) : v.trim());
  }
  return out;
}

function parseHatch(g: Group, base: Omit<HatchEnt, "t" | "pattern" | "solid" | "loops">): HatchEnt {
  const P = g.own();
  const pattern = g.str(2, "SOLID");
  const solid = g.int(70) === 1;
  const loops: Vec2[][] = [];
  let i = P.findIndex((p) => p[0] === 91);
  const nLoops = i >= 0 ? parseInt(P[i][1], 10) : 0;
  i++;
  const num = () => parseFloat(P[i++]?.[1] ?? "0");
  const expect = (code: number) => { while (i < P.length && P[i][0] !== code) i++; };
  const tol = 1e-3;
  for (let L = 0; L < nLoops && i < P.length; L++) {
    expect(92);
    const flags = parseInt(P[i++][1], 10);
    const ring: Vec2[] = [];
    if (flags & 2) {
      // polyline boundary
      expect(72); const hasBulge = parseInt(P[i++][1], 10) === 1;
      expect(73); i++; // closed flag
      expect(93); const nv = parseInt(P[i++][1], 10);
      const pts: Vec2[] = [], bulges: number[] = [];
      for (let k = 0; k < nv; k++) {
        expect(10); const x = num(); const y = num();
        pts.push([x, y]);
        bulges.push(hasBulge && P[i]?.[0] === 42 ? num() : 0);
      }
      const t = tessPolyline(pts, bulges, true, tol * 100);
      t.pop();
      ring.push(...t);
    } else {
      expect(93); const ne = parseInt(P[i++][1], 10);
      for (let k = 0; k < ne; k++) {
        expect(72); const et = parseInt(P[i++][1], 10);
        if (et === 1) { expect(10); const a: Vec2 = [num(), num()]; expect(11); const b: Vec2 = [num(), num()]; ring.push(a, b); }
        else if (et === 2) {
          expect(10); const c: Vec2 = [num(), num()]; expect(40); const r = num(); const a0 = num(); const a1 = num(); expect(73); const ccw = num() === 1;
          // Clockwise edges store angles negated: actual sweep is CW from -a0 to -a1.
          const s = ccw ? a0 : -a1, e = ccw ? a1 : -a0;
          const pts = tessArc(c, r, (s * Math.PI) / 180, (e * Math.PI) / 180, r * 0.01);
          ring.push(...(ccw ? pts : pts.reverse()));
        } else if (et === 3) {
          expect(10); const c: Vec2 = [num(), num()]; expect(11); const m: Vec2 = [num(), num()]; expect(40); const ratio = num(); const a0 = num(); const a1 = num();
          ring.push(...tessEllipse(c, m, ratio, (a0 * Math.PI) / 180, (a1 * Math.PI) / 180, Math.hypot(...m) * 0.01));
        } else if (et === 4) {
          expect(94); const deg = num(); expect(95); const nk = num(); const nc = num();
          const knots: number[] = []; for (let q = 0; q < nk; q++) { expect(40); knots.push(num()); }
          const ctrl: Vec2[] = []; for (let q = 0; q < nc; q++) { expect(10); ctrl.push([num(), num()]); }
          ring.push(...tessSpline(deg, ctrl, knots, undefined));
        }
      }
    }
    // skip source boundary handles
    if (P[i]?.[0] === 97) { const ns = parseInt(P[i++][1], 10); i += ns; }
    // de-duplicate consecutive points
    const clean = ring.filter((p, k) => k === 0 || Math.abs(p[0] - ring[k - 1][0]) > 1e-9 || Math.abs(p[1] - ring[k - 1][1]) > 1e-9);
    if (clean.length >= 3) loops.push(clean);
  }
  return { ...base, t: "HATCH", pattern, solid, loops };
}

const DIM_TYPES = ["linear", "aligned", "angular", "diameter", "radial", "angular3p", "ordinate"];

function mapEntity(g: Group, tail: Group[], space: Space): Entity | null {
  const h = g.str(5) || `anon${++anonCounter}`;
  const layer = g.str(8, "0");
  const sp: Space = g.int(67) === 1 ? "paper" : space;
  const color = g.get(62) !== undefined ? g.int(62) : undefined;
  const base = { h, layer, space: sp, ...(color !== undefined ? { color } : {}), ...(xdataOf(g) ? { xdata: xdataOf(g) } : {}) };
  const own = new Group(g.type, g.own());
  switch (g.type) {
    case "LINE": return { ...base, t: "LINE", a: own.pt(10), b: own.pt(11) };
    case "LWPOLYLINE": {
      const pts: Vec2[] = [], bulges: number[] = [];
      let x: number | null = null;
      for (const [c, v] of own.pairs) {
        if (c === 10) x = parseFloat(v);
        else if (c === 20 && x !== null) { pts.push([x, parseFloat(v)]); bulges.push(0); x = null; }
        else if (c === 42 && pts.length) bulges[pts.length - 1] = parseFloat(v);
      }
      const width = own.num(43, 0);
      return { ...base, t: "LWPOLYLINE", pts, bulges: bulges.some((b) => b) ? bulges : undefined, closed: (own.int(70) & 1) === 1, ...(width ? { width } : {}) };
    }
    case "POLYLINE": {
      const verts = tail.filter((t) => t.type === "VERTEX" && !(t.int(70) & 16));
      const pts = verts.map((v) => v.pt(10));
      const bulges = verts.map((v) => v.num(42, 0));
      return { ...base, t: "POLYLINE", pts, bulges: bulges.some((b) => b) ? bulges : undefined, closed: (own.int(70) & 1) === 1 };
    }
    case "ARC": return { ...base, t: "ARC", c: own.pt(10), r: own.num(40), a0: own.num(50), a1: own.num(51) };
    case "CIRCLE": return { ...base, t: "CIRCLE", c: own.pt(10), r: own.num(40) };
    case "ELLIPSE": return { ...base, t: "ELLIPSE", c: own.pt(10), major: own.pt(11), ratio: own.num(40, 1), p0: own.num(41, 0), p1: own.num(42, 2 * Math.PI) };
    case "SPLINE": return {
      ...base, t: "SPLINE", degree: own.int(71, 3), ctrl: own.pts(10), knots: own.all(40).map(parseFloat),
      fit: own.pts(11).length ? own.pts(11) : undefined, closed: (own.int(70) & 1) === 1,
    };
    case "TEXT": {
      const just = own.int(72) !== 0 || own.int(73) !== 0;
      return { ...base, t: "TEXT", text: plainText(own.str(1)), pos: just && own.get(11) !== undefined ? own.pt(11) : own.pt(10), hgt: own.num(40, 1), rot: own.num(50), style: own.str(7) || undefined };
    }
    case "MTEXT": {
      const raw = own.all(3).join("") + (own.get(1) ?? "");
      let rot = own.num(50, NaN);
      if (!Number.isFinite(rot)) { const d = own.get(11) !== undefined ? own.pt(11) : ([1, 0] as Vec2); rot = (Math.atan2(d[1], d[0]) * 180) / Math.PI; }
      return { ...base, t: "MTEXT", text: plainMText(raw), pos: own.pt(10), hgt: own.num(40, 1), rot, width: own.num(41) || undefined, attach: own.int(71, 1), style: own.str(7) || undefined };
    }
    case "INSERT": {
      const attrs: Record<string, string> = {};
      for (const a of tail) if (a.type === "ATTRIB") attrs[a.str(2)] = plainText(a.str(1));
      const ins: InsertEnt = {
        ...base, t: "INSERT", block: own.str(2), ins: own.pt(10), rot: own.num(50),
        scale: [own.num(41, 1), own.num(42, 1), own.num(43, 1)], attrs,
      };
      return ins;
    }
    case "DIMENSION": {
      const tcode = own.int(70) & 7;
      const txt = own.get(1);
      const d: DimensionEnt = {
        ...base, t: "DIMENSION", dimType: DIM_TYPES[tcode] ?? "linear",
        measurement: own.get(42) !== undefined ? own.num(42) : undefined,
        text: txt && txt.trim() !== "<>" ? plainMText(txt) : undefined,
        defPts: [10, 13, 14, 15, 16].filter((c) => own.get(c) !== undefined).map((c) => own.pt(c)),
        textPos: own.get(11) !== undefined ? own.pt(11) : undefined,
        block: own.str(2) || undefined,
      };
      return d;
    }
    case "HATCH": return parseHatch(g, base);
    case "SOLID": { const p = [own.pt(10), own.pt(11), own.pt(13), own.pt(12)]; return { ...base, t: "SOLID", pts: p }; }
    case "3DFACE": return { ...base, t: "3DFACE", pts: [own.pt(10), own.pt(11), own.pt(12), own.pt(13)] };
    case "POINT": return { ...base, t: "POINT", p: own.pt(10) };
    case "LEADER": return { ...base, t: "LEADER", pts: own.pts(10) };
    case "MLEADER":
    case "MULTILEADER": {
      const text = own.get(304);
      return { ...base, t: "MLEADER", pts: own.pts(10), text: text ? plainMText(text) : undefined };
    }
    case "ATTRIB":
    case "VERTEX":
    case "SEQEND":
    case "ATTDEF":
    case "VIEWPORT":
      return null;
    default:
      return { ...base, t: "OTHER", dxfType: g.type };
  }
}

/** Walk a list of groups, attaching VERTEX/ATTRIB … SEQEND tails to their owners. */
function mapEntities(gs: Group[], space: Space, sink: Entity[], viewports?: Group[], attdefs?: string[]) {
  for (let i = 0; i < gs.length; i++) {
    const g = gs[i];
    const tail: Group[] = [];
    if ((g.type === "POLYLINE") || (g.type === "INSERT" && g.int(66) === 1)) {
      let j = i + 1;
      while (j < gs.length && gs[j].type !== "SEQEND" && (gs[j].type === "VERTEX" || gs[j].type === "ATTRIB")) tail.push(gs[j++]);
      if (gs[j]?.type === "SEQEND") j++;
      i = j - 1;
    }
    if (g.type === "VIEWPORT" && viewports) viewports.push(g);
    if (g.type === "ATTDEF" && attdefs) attdefs.push(g.str(2));
    const e = mapEntity(g, tail, space);
    if (e) sink.push(e);
  }
}

// ------------------------------------------------------------------ main

export interface ReadOptions { id: string; name: string; path?: string; source?: "dxf" | "dwg" }

export function readDxf(buf: Buffer, opt: ReadOptions): Dsm {
  anonCounter = 0;
  const pairs = tokenize(decode(buf));
  const secs = sections(pairs);
  if (!secs.has("ENTITIES")) throw new DxfError("Not a DXF file (no ENTITIES section).");

  // HEADER
  const header: Record<string, string | number> = {};
  let insunits = 0;
  let extents: Dsm["drawing"]["extents"] = null;
  if (secs.has("HEADER")) {
    const [s, e] = secs.get("HEADER")!;
    let cur = "";
    const vals: Record<string, Pair[]> = {};
    for (let i = s; i < e; i++) {
      const [c, v] = pairs[i];
      if (c === 9) { cur = v.trim(); vals[cur] = []; } else if (cur) vals[cur].push([c, v]);
    }
    const one = (k: string) => vals[k]?.[0]?.[1]?.trim();
    insunits = parseInt(one("$INSUNITS") ?? "0", 10) || 0;
    for (const k of ["$ACADVER", "$LUNITS", "$LUPREC", "$MEASUREMENT", "$DWGCODEPAGE", "$PROJECTNAME"]) if (one(k) !== undefined) header[k] = one(k)!;
    const g = (k: string) => new Group(k, vals[k] ?? []);
    if (vals["$EXTMIN"] && vals["$EXTMAX"]) {
      const a = g("$EXTMIN").pt(10), b = g("$EXTMAX").pt(10);
      if (a[0] <= b[0] && a[1] <= b[1] && Math.abs(a[0]) < 1e19) extents = [a, b];
    }
  }
  const { units, unitsToMeters } = unitsFromInsunits(insunits);

  // TABLES → LAYER
  const layers: LayerInfo[] = [];
  if (secs.has("TABLES")) {
    const [s, e] = secs.get("TABLES")!;
    for (const g of groups(pairs, s, e)) {
      if (g.type !== "LAYER") continue;
      const color = g.int(62, 7);
      const flags = g.int(70);
      layers.push({
        name: g.str(2), color: Math.abs(color), linetype: g.str(6) || undefined, on: color >= 0,
        frozen: (flags & 1) === 1, locked: (flags & 4) === 4, plot: g.get(290) === undefined ? true : g.int(290) !== 0, count: 0,
      });
    }
  }

  // BLOCKS
  const blocks: BlockDef[] = [];
  const layoutBlocks = new Map<string, Entity[]>(); // *Paper_Space* blocks
  const layoutViewports = new Map<string, Group[]>();
  if (secs.has("BLOCKS")) {
    const [s, e] = secs.get("BLOCKS")!;
    const gs = groups(pairs, s, e);
    for (let i = 0; i < gs.length; i++) {
      if (gs[i].type !== "BLOCK") continue;
      const bg = gs[i];
      let j = i + 1;
      while (j < gs.length && gs[j].type !== "ENDBLK") j++;
      const name = bg.str(2);
      const flags = bg.int(70);
      const ents: Entity[] = [];
      const vps: Group[] = [];
      const attdefs: string[] = [];
      const isLayout = /^\*(Model|Paper)_Space/i.test(name);
      mapEntities(gs.slice(i + 1, j), isLayout ? "paper" : "model", ents, vps, attdefs);
      if (isLayout) {
        if (/^\*Paper_Space/i.test(name)) { layoutBlocks.set(name, ents); layoutViewports.set(name, vps); }
      } else {
        blocks.push({ name, basePoint: bg.pt(10), entities: ents, attrTags: attdefs, count: 0, isXref: (flags & 4) === 4 || undefined });
      }
      i = j;
    }
  }

  // ENTITIES
  const entities: Entity[] = [];
  const activeVps: Group[] = [];
  {
    const [s, e] = secs.get("ENTITIES")!;
    mapEntities(groups(pairs, s, e), "model", entities, activeVps);
  }

  // OBJECTS → LAYOUT
  const layouts: LayoutInfo[] = [];
  if (secs.has("OBJECTS")) {
    const [s, e] = secs.get("OBJECTS")!;
    for (const g of groups(pairs, s, e)) {
      if (g.type !== "LAYOUT") continue;
      const name = g.all(1).pop()?.trim() ?? "";
      if (/^model$/i.test(name)) continue;
      layouts.push({ name, tabOrder: g.int(71), blockRecord: g.str(330) || undefined, viewports: [] });
    }
    layouts.sort((a, b) => a.tabOrder - b.tabOrder);
  }
  // Viewports: active layout's in ENTITIES (67=1); others in *Paper_SpaceN blocks.
  const vpInfo = (vs: Group[]) => vs.filter((v) => v.int(69) > 1).map((v) => {
    const width = v.num(40), height = v.num(41), viewHeight = v.num(45, 1);
    return { h: v.str(5), center: v.pt(10), width, height, viewCenter: v.pt(12), viewHeight, scale: viewHeight ? height / viewHeight : undefined };
  });
  if (layouts.length) {
    layouts[0].viewports = vpInfo(activeVps);
    const others = [...layoutViewports.entries()].filter(([n]) => n.toLowerCase() !== "*paper_space");
    others.forEach(([, vs], k) => { if (layouts[k + 1]) layouts[k + 1].viewports = vpInfo(vs); });
  }
  for (const [n, ents] of layoutBlocks) if (n.toLowerCase() !== "*paper_space") entities.push(...ents.map((x) => ({ ...x, space: "paper" as const })));

  return {
    drawing: {
      id: opt.id, name: opt.name, source: opt.source ?? "dxf", path: opt.path, units, unitsToMeters, extents, revision: 1,
      header,
    },
    layers, blocks, entities, layouts, relations: [], spaces: [],
  };
}
