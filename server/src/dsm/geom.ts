import type { BBox, BlockDef, Entity, InsertEnt, Vec2 } from "./types.js";

const DEG = Math.PI / 180;

// ---------------------------------------------------------------- bbox helpers

export function emptyBox(): BBox {
  return [[Infinity, Infinity], [-Infinity, -Infinity]];
}
export function isEmpty(b: BBox | null | undefined): boolean {
  return !b || !(b[0][0] <= b[1][0] && b[0][1] <= b[1][1]);
}
export function extendPt(b: BBox, p: Vec2): BBox {
  if (p[0] < b[0][0]) b[0][0] = p[0];
  if (p[1] < b[0][1]) b[0][1] = p[1];
  if (p[0] > b[1][0]) b[1][0] = p[0];
  if (p[1] > b[1][1]) b[1][1] = p[1];
  return b;
}
export function extendBox(b: BBox, o: BBox | null | undefined): BBox {
  if (o && !isEmpty(o)) { extendPt(b, o[0]); extendPt(b, o[1]); }
  return b;
}
export function boxFromPts(pts: Vec2[]): BBox | null {
  const b = emptyBox();
  for (const p of pts) extendPt(b, p);
  return isEmpty(b) ? null : b;
}
export function boxIntersects(a: BBox, b: BBox): boolean {
  return a[0][0] <= b[1][0] && a[1][0] >= b[0][0] && a[0][1] <= b[1][1] && a[1][1] >= b[0][1];
}
export function boxContains(outer: BBox, inner: BBox): boolean {
  return outer[0][0] <= inner[0][0] && outer[0][1] <= inner[0][1] && outer[1][0] >= inner[1][0] && outer[1][1] >= inner[1][1];
}
export function boxCenter(b: BBox): Vec2 {
  return [(b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2];
}
export function boxSize(b: BBox): Vec2 {
  return [b[1][0] - b[0][0], b[1][1] - b[0][1]];
}
export function padBox(b: BBox, frac: number): BBox {
  const [w, h] = boxSize(b);
  const d = Math.max(w, h, 1e-9) * frac;
  return [[b[0][0] - d, b[0][1] - d], [b[1][0] + d, b[1][1] + d]];
}

// ---------------------------------------------------------------- vectors

export const dist = (a: Vec2, b: Vec2) => Math.hypot(b[0] - a[0], b[1] - a[1]);
export const sub = (a: Vec2, b: Vec2): Vec2 => [a[0] - b[0], a[1] - b[1]];
export const add = (a: Vec2, b: Vec2): Vec2 => [a[0] + b[0], a[1] + b[1]];
export const dot = (a: Vec2, b: Vec2) => a[0] * b[0] + a[1] * b[1];
export const cross = (a: Vec2, b: Vec2) => a[0] * b[1] - a[1] * b[0];

export function distPointSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  if (l2 === 0) return dist(p, a);
  const t = Math.max(0, Math.min(1, dot(sub(p, a), ab) / l2));
  return dist(p, [a[0] + ab[0] * t, a[1] + ab[1] * t]);
}

// ---------------------------------------------------------------- tessellation

/** Number of segments for an arc of the given sweep (radians), chord-error bounded. */
function arcSegs(r: number, sweep: number, tol: number): number {
  if (r <= 0) return 1;
  const t = Math.min(tol, r * 0.5);
  const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - t / r)));
  return Math.max(2, Math.min(256, Math.ceil(Math.abs(sweep) / (step || 0.1))));
}

export function tessArc(c: Vec2, r: number, a0: number, a1: number, tol: number): Vec2[] {
  // a0,a1 radians, CCW from a0 to a1
  let sweep = a1 - a0;
  while (sweep <= 0) sweep += 2 * Math.PI;
  const n = arcSegs(r, sweep, tol);
  const out: Vec2[] = [];
  for (let i = 0; i <= n; i++) {
    const a = a0 + (sweep * i) / n;
    out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
  }
  return out;
}

/** Points along a bulged segment p→q (bulge = tan(θ/4)). Excludes p, includes q. */
export function tessBulge(p: Vec2, q: Vec2, bulge: number, tol: number): Vec2[] {
  if (!bulge || Math.abs(bulge) < 1e-12) return [q];
  const chord = dist(p, q);
  if (chord === 0) return [q];
  const theta = 4 * Math.atan(bulge); // signed included angle
  const r = chord / (2 * Math.sin(Math.abs(theta) / 2));
  const mid: Vec2 = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
  const sagittaDir: Vec2 = [-(q[1] - p[1]) / chord, (q[0] - p[0]) / chord]; // left normal
  const h = r * Math.cos(Math.abs(theta) / 2); // center distance from chord midpoint
  const sign = bulge > 0 ? 1 : -1;
  const c: Vec2 = [mid[0] + sagittaDir[0] * h * sign, mid[1] + sagittaDir[1] * h * sign];
  const a0 = Math.atan2(p[1] - c[1], p[0] - c[0]);
  const n = arcSegs(r, Math.abs(theta), tol);
  const out: Vec2[] = [];
  for (let i = 1; i <= n; i++) {
    const a = a0 + (theta * i) / n;
    out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]);
  }
  out[out.length - 1] = q;
  return out;
}

export function tessPolyline(pts: Vec2[], bulges: number[] | undefined, closed: boolean, tol: number): Vec2[] {
  if (pts.length === 0) return [];
  const out: Vec2[] = [pts[0]];
  const n = pts.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    out.push(...tessBulge(p, q, bulges?.[i] ?? 0, tol));
  }
  return out;
}

function deBoor(degree: number, ctrl: Vec2[], knots: number[], t: number): Vec2 {
  const n = ctrl.length - 1;
  let k = degree;
  for (let i = degree; i <= n; i++) if (t >= knots[i] && t < knots[i + 1]) { k = i; break; }
  if (t >= knots[n + 1]) k = n;
  const d: Vec2[] = [];
  for (let j = 0; j <= degree; j++) d.push([...ctrl[j + k - degree]] as Vec2);
  for (let r = 1; r <= degree; r++) {
    for (let j = degree; j >= r; j--) {
      const i = j + k - degree;
      const den = knots[i + degree - r + 1] - knots[i];
      const a = den === 0 ? 0 : (t - knots[i]) / den;
      d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1]];
    }
  }
  return d[degree];
}

export function tessSpline(degree: number, ctrl: Vec2[], knots: number[], fit: Vec2[] | undefined): Vec2[] {
  if (ctrl.length < 2 || knots.length !== ctrl.length + degree + 1) return fit && fit.length ? fit : ctrl;
  const t0 = knots[degree], t1 = knots[ctrl.length];
  const n = Math.min(400, Math.max(16, ctrl.length * 8));
  const out: Vec2[] = [];
  for (let i = 0; i <= n; i++) out.push(deBoor(degree, ctrl, knots, t0 + ((t1 - t0) * i) / n));
  return out;
}

export function tessEllipse(c: Vec2, major: Vec2, ratio: number, p0: number, p1: number, tol: number): Vec2[] {
  const a = Math.hypot(major[0], major[1]);
  const b = a * ratio;
  const rot = Math.atan2(major[1], major[0]);
  let sweep = p1 - p0;
  while (sweep <= 0) sweep += 2 * Math.PI;
  const n = arcSegs(a, sweep, tol);
  const cr = Math.cos(rot), sr = Math.sin(rot);
  const out: Vec2[] = [];
  for (let i = 0; i <= n; i++) {
    const t = p0 + (sweep * i) / n;
    const x = a * Math.cos(t), y = b * Math.sin(t);
    out.push([c[0] + x * cr - y * sr, c[1] + x * sr + y * cr]);
  }
  return out;
}

// ---------------------------------------------------------------- block transforms

export interface Xform { m: [number, number, number, number, number, number] } // x' = a x + c y + e ; y' = b x + d y + f

export const IDENTITY: Xform = { m: [1, 0, 0, 1, 0, 0] };

export function insertXform(ins: InsertEnt, def: BlockDef | undefined): Xform {
  const base = def?.basePoint ?? [0, 0];
  const r = ins.rot * DEG;
  const cs = Math.cos(r), sn = Math.sin(r);
  const sx = ins.scale[0], sy = ins.scale[1];
  // T(ins) * R * S * T(-base)
  const a = cs * sx, b = sn * sx, c = -sn * sy, d = cs * sy;
  const e = ins.ins[0] - (a * base[0] + c * base[1]);
  const f = ins.ins[1] - (b * base[0] + d * base[1]);
  return { m: [a, b, c, d, e, f] };
}
export function compose(outer: Xform, inner: Xform): Xform {
  const [a1, b1, c1, d1, e1, f1] = outer.m;
  const [a2, b2, c2, d2, e2, f2] = inner.m;
  return { m: [a1 * a2 + c1 * b2, b1 * a2 + d1 * b2, a1 * c2 + c1 * d2, b1 * c2 + d1 * d2, a1 * e2 + c1 * f2 + e1, b1 * e2 + d1 * f2 + f1] };
}
export function apply(x: Xform, p: Vec2): Vec2 {
  const [a, b, c, d, e, f] = x.m;
  return [a * p[0] + c * p[1] + e, b * p[0] + d * p[1] + f];
}
export function xformScale(x: Xform): number {
  const [a, b, c, d] = x.m;
  return Math.sqrt(Math.abs(a * d - b * c));
}

// ---------------------------------------------------------------- per-entity geometry

export interface GeomCtx {
  blocks: Map<string, BlockDef>;
  tol: number;
  depth?: number;
}

/**
 * Tessellate an entity into polylines (arrays of points) in its own coordinate space,
 * expanding block references recursively. Used by bbox computation and rendering.
 */
export function entityPaths(e: Entity, ctx: GeomCtx, xf: Xform = IDENTITY, out: Vec2[][] = []): Vec2[][] {
  const T = (pts: Vec2[]) => (xf === IDENTITY ? pts : pts.map((p) => apply(xf, p)));
  const tol = ctx.tol / Math.max(xformScale(xf), 1e-9);
  switch (e.t) {
    case "LINE": out.push(T([e.a, e.b])); break;
    case "LWPOLYLINE":
    case "POLYLINE": out.push(T(tessPolyline(e.pts, e.bulges, e.closed, tol))); break;
    case "ARC": out.push(T(tessArc(e.c, e.r, e.a0 * DEG, e.a1 * DEG, tol))); break;
    case "CIRCLE": out.push(T(tessArc(e.c, e.r, 0, 2 * Math.PI, tol))); break;
    case "ELLIPSE": out.push(T(tessEllipse(e.c, e.major, e.ratio, e.p0, e.p1, tol))); break;
    case "SPLINE": out.push(T(tessSpline(e.degree, e.ctrl, e.knots, e.fit))); break;
    case "SOLID":
    case "3DFACE": if (e.pts.length) out.push(T([...e.pts, e.pts[0]])); break;
    case "HATCH": for (const l of e.loops) if (l.length) out.push(T([...l, l[0]])); break;
    case "LEADER":
    case "MLEADER": out.push(T(e.pts)); break;
    case "POINT": out.push(T([e.p, e.p])); break;
    case "TEXT":
    case "MTEXT": out.push(T(textBoxPts(e))); break;
    case "DIMENSION": {
      const def = e.block ? ctx.blocks.get(e.block) : undefined;
      if (def && def.entities.length && (ctx.depth ?? 0) < 8) {
        for (const se of def.entities) entityPaths(se, { ...ctx, depth: (ctx.depth ?? 0) + 1 }, xf, out);
      } else {
        for (const p of dimensionFallback(e)) out.push(T(p));
      }
      break;
    }
    case "INSERT": {
      const def = ctx.blocks.get(e.block);
      if (!def || (ctx.depth ?? 0) > 8) { out.push(T([e.ins, e.ins])); break; }
      const ix = compose(xf, insertXform(e, def));
      for (const se of def.entities) entityPaths(se, { ...ctx, depth: (ctx.depth ?? 0) + 1 }, ix, out);
      break;
    }
    default: break;
  }
  return out;
}

/**
 * Synthesized graphics for a dimension that has no (or an empty) *D block: dimension line
 * through the definition point plus two extension lines. Linear/aligned only; others → points.
 */
export function dimensionFallback(e: { dimType: string; defPts: Vec2[] }): Vec2[][] {
  const [p10, p13, p14] = e.defPts;
  if (!p10 || !p13 || !p14 || !(e.dimType === "linear" || e.dimType === "aligned")) return e.defPts.length ? [[e.defPts[0], e.defPts[0]]] : [];
  const L = dist(p13, p14);
  if (L === 0) return [];
  const dir: Vec2 = [(p14[0] - p13[0]) / L, (p14[1] - p13[1]) / L];
  const n: Vec2 = [-dir[1], dir[0]];
  const off = dot(sub(p10, p14), n);
  const a: Vec2 = [p13[0] + n[0] * off, p13[1] + n[1] * off], b: Vec2 = [p14[0] + n[0] * off, p14[1] + n[1] * off];
  return [[a, b], [p13, a], [p14, b]];
}

/** Approximate text footprint (no font metrics available): 0.6·h per char. */
export function textBoxPts(e: { text: string; pos: Vec2; hgt: number; rot: number; width?: number; attach?: number; t: string }): Vec2[] {
  const lines = e.text.split("\n");
  const maxLen = Math.max(1, ...lines.map((l) => l.length));
  let w = maxLen * e.hgt * 0.6;
  if (e.width && e.width > 0) w = Math.min(w, e.width);
  const h = e.hgt * (lines.length * 1.4 - 0.4);
  // MTEXT attachment: 1=TL 2=TC 3=TR 4=ML 5=MC 6=MR 7=BL 8=BC 9=BR ; TEXT = baseline-left
  let dx = 0, dy = 0;
  if (e.t === "MTEXT") {
    const at = e.attach ?? 1;
    const col = (at - 1) % 3, row = Math.floor((at - 1) / 3);
    dx = -w * (col / 2);
    dy = row === 0 ? -h : row === 1 ? -h / 2 : 0;
  }
  const r = e.rot * DEG, cs = Math.cos(r), sn = Math.sin(r);
  const loc = (x: number, y: number): Vec2 => [e.pos[0] + (x + dx) * cs - (y + dy) * sn, e.pos[1] + (x + dx) * sn + (y + dy) * cs];
  return [loc(0, 0), loc(w, 0), loc(w, h), loc(0, h), loc(0, 0)];
}

export function computeBBox(e: Entity, ctx: GeomCtx): BBox | null {
  const b = emptyBox();
  for (const path of entityPaths(e, ctx)) for (const p of path) extendPt(b, p);
  return isEmpty(b) ? null : b;
}

// ---------------------------------------------------------------- measures

export function polylineLength(pts: Vec2[], bulges: number[] | undefined, closed: boolean): number {
  let L = 0;
  const n = pts.length;
  const segs = closed ? n : n - 1;
  for (let i = 0; i < segs; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    const chord = dist(p, q);
    const bg = bulges?.[i] ?? 0;
    if (!bg) L += chord;
    else {
      const theta = 4 * Math.atan(Math.abs(bg));
      const r = chord / (2 * Math.sin(theta / 2));
      L += r * theta;
    }
  }
  return L;
}

/** Signed area of a closed bulged polyline (positive = CCW). */
export function polylineArea(pts: Vec2[], bulges?: number[]): number {
  const n = pts.length;
  if (n < 3 && !(bulges && bulges.some((b) => b))) return 0;
  let A = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i], q = pts[(i + 1) % n];
    A += cross(p, q) / 2;
    const bg = bulges?.[i] ?? 0;
    if (bg) {
      const chord = dist(p, q);
      const theta = 4 * Math.atan(bg);
      const r = chord / (2 * Math.sin(Math.abs(theta) / 2));
      const seg = (r * r * (Math.abs(theta) - Math.sin(Math.abs(theta)))) / 2;
      A += Math.sign(bg) * seg;
    }
  }
  return A;
}

export function ringArea(pts: Vec2[]): number {
  let A = 0;
  for (let i = 0; i < pts.length; i++) A += cross(pts[i], pts[(i + 1) % pts.length]) / 2;
  return A;
}

export function centroid(ring: Vec2[]): Vec2 {
  let A = 0, cx = 0, cy = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    const c = cross(p, q);
    A += c; cx += (p[0] + q[0]) * c; cy += (p[1] + q[1]) * c;
  }
  if (Math.abs(A) < 1e-12) {
    const b = boxFromPts(ring);
    return b ? boxCenter(b) : [0, 0];
  }
  return [cx / (3 * A), cy / (3 * A)];
}

export function pointInRing(p: Vec2, ring: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function entityLength(e: Entity): number | undefined {
  switch (e.t) {
    case "LINE": return dist(e.a, e.b);
    case "LWPOLYLINE":
    case "POLYLINE": return polylineLength(e.pts, e.bulges, e.closed);
    case "ARC": { let s = e.a1 - e.a0; while (s <= 0) s += 360; return e.r * s * DEG; }
    case "CIRCLE": return 2 * Math.PI * e.r;
    case "ELLIPSE":
    case "SPLINE": {
      const pts = e.t === "SPLINE" ? tessSpline(e.degree, e.ctrl, e.knots, e.fit) : tessEllipse(e.c, e.major, e.ratio, e.p0, e.p1, 1e-3 * Math.hypot(...e.major));
      let L = 0; for (let i = 1; i < pts.length; i++) L += dist(pts[i - 1], pts[i]); return L;
    }
    default: return undefined;
  }
}

export function entityArea(e: Entity): number | undefined {
  switch (e.t) {
    case "LWPOLYLINE":
    case "POLYLINE": return e.closed ? Math.abs(polylineArea(e.pts, e.bulges)) : undefined;
    case "CIRCLE": return Math.PI * e.r * e.r;
    case "ELLIPSE": { const a = Math.hypot(...e.major); return Math.abs(e.p1 - e.p0 - 2 * Math.PI) < 1e-6 || Math.abs(e.p1 - e.p0) < 1e-9 ? Math.PI * a * a * e.ratio : undefined; }
    case "HATCH": {
      if (!e.loops.length) return undefined;
      const areas = e.loops.map((l) => Math.abs(ringArea(l))).sort((a, b) => b - a);
      return areas[0] - areas.slice(1).reduce((s, v) => s + v, 0); // outer minus islands (approx.)
    }
    case "SOLID":
    case "3DFACE": return Math.abs(ringArea(e.pts));
    default: return undefined;
  }
}

/** Closed ring (tessellated) for area-like entities, or null. */
export function entityRing(e: Entity, tol: number): Vec2[] | null {
  if ((e.t === "LWPOLYLINE" || e.t === "POLYLINE") && e.closed && e.pts.length >= 3) {
    const r = tessPolyline(e.pts, e.bulges, true, tol);
    r.pop();
    return r;
  }
  if (e.t === "HATCH" && e.loops.length) {
    return [...e.loops].sort((a, b) => Math.abs(ringArea(b)) - Math.abs(ringArea(a)))[0];
  }
  if (e.t === "CIRCLE") { const r = tessArc(e.c, e.r, 0, 2 * Math.PI, tol); r.pop(); return r; }
  return null;
}

export function anchorPoint(e: Entity): Vec2 | null {
  switch (e.t) {
    case "TEXT":
    case "MTEXT": { const b = boxFromPts(textBoxPts(e)); return b ? boxCenter(b) : e.pos; }
    case "INSERT": return e.ins;
    case "CIRCLE":
    case "ARC": return e.c;
    case "POINT": return e.p;
    default: return e.bbox ? boxCenter(e.bbox) : null;
  }
}
