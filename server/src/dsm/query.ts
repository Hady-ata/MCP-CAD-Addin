/**
 * A small, safe JSON query DSL over DSM entities. Evaluated in-process — no query string is
 * ever passed to eval, LISP or SQL.
 *
 *   where: { "sem": "door", "attrs.FIRE_RATING": { "$in": ["60","90"] }, "area": { "$gt": 1e6 } }
 *   where: { "$or": [ { "layer": { "$regex": "^A-WALL" } }, { "t": "LINE" } ] }
 *
 * Fields: h, t (type), layer, space, color, sem, block, text, closed, length, area,
 *         lengthM, areaM2, attrs.<TAG>, dyn.<PROP>, xdata.<APP>,
 *         layer.discipline, layer.category, block.semanticType
 * Operators: literal (equality, case-insensitive for strings), $eq $ne $in $nin $gt $gte $lt $lte
 *            $regex (+$flags) $exists $contains ; logical $and $or $not
 */
import type { Drawing } from "./drawing.js";
import type { BBox, Entity, Vec2 } from "./types.js";
import { boxCenter, boxContains, boxIntersects, entityArea, entityLength } from "./geom.js";

export type Where = Record<string, unknown>;

export class QueryError extends Error {}

const MAX_REGEX = 200;

export function fieldValue(e: Entity, field: string, dwg: Drawing): unknown {
  switch (field) {
    case "h": case "handle": return e.h;
    case "t": case "type": return e.t === "OTHER" ? (e as { dxfType: string }).dxfType : e.t;
    case "layer": return e.layer;
    case "space": return e.space;
    case "color": return e.color ?? 256;
    case "sem": return e.sem;
    case "block": return e.t === "INSERT" ? e.effectiveName ?? e.block : undefined;
    case "text": return e.t === "TEXT" || e.t === "MTEXT" ? e.text : e.t === "DIMENSION" ? e.text ?? fmtNum(e.measurement) : e.t === "MLEADER" ? e.text : e.t === "INSERT" ? Object.values(e.attrs).join(" ") : undefined;
    case "closed": return "closed" in e ? e.closed : undefined;
    case "length": return entityLength(e);
    case "area": return entityArea(e);
    case "lengthM": { const v = entityLength(e); return v === undefined ? undefined : dwg.toMeters(v); }
    case "areaM2": { const v = entityArea(e); const k = dwg.dsm.drawing.unitsToMeters; return v === undefined || !k ? undefined : v * k * k; }
    case "measurement": return e.t === "DIMENSION" ? e.measurement : undefined;
    case "rotation": return "rot" in e ? e.rot : undefined;
    case "layer.discipline": return dwg.layers.get(e.layer)?.discipline;
    case "layer.category": return dwg.layers.get(e.layer)?.category;
    case "block.semanticType": return e.t === "INSERT" ? dwg.blocks.get(e.effectiveName ?? e.block)?.semanticType : undefined;
  }
  const dot = field.indexOf(".");
  if (dot > 0) {
    const root = field.slice(0, dot), key = field.slice(dot + 1);
    const bag = root === "attrs" && e.t === "INSERT" ? e.attrs : root === "dyn" && e.t === "INSERT" ? e.dyn : root === "xdata" ? e.xdata : undefined;
    if (!bag) return undefined;
    if (key in bag) return (bag as Record<string, unknown>)[key];
    const ci = Object.keys(bag).find((k) => k.toLowerCase() === key.toLowerCase());
    return ci ? (bag as Record<string, unknown>)[ci] : undefined;
  }
  throw new QueryError(`Unknown field "${field}"`);
}

const fmtNum = (n?: number) => (n === undefined ? undefined : String(Math.round(n * 1000) / 1000));

function eqLoose(a: unknown, b: unknown): boolean {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === "number" && typeof b === "string") return a === Number(b);
  if (typeof a === "string" && typeof b === "number") return Number(a) === b;
  return a === b;
}

function regex(pattern: unknown, flags: unknown): RegExp {
  if (typeof pattern !== "string" || pattern.length > MAX_REGEX) throw new QueryError(`$regex must be a string ≤ ${MAX_REGEX} chars`);
  // Reject obviously catastrophic nested quantifiers like (a+)+
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) throw new QueryError("$regex with nested quantifiers is not allowed");
  const f = typeof flags === "string" ? flags.replace(/[^imsu]/g, "") : "i";
  try { return new RegExp(pattern, f); } catch (err) { throw new QueryError(`Invalid $regex: ${(err as Error).message}`); }
}

function matchCond(v: unknown, cond: unknown): boolean {
  if (cond === null || typeof cond !== "object" || Array.isArray(cond)) {
    if (Array.isArray(cond)) return cond.some((c) => eqLoose(v, c));
    return eqLoose(v, cond);
  }
  const c = cond as Record<string, unknown>;
  for (const [op, arg] of Object.entries(c)) {
    switch (op) {
      case "$eq": if (!eqLoose(v, arg)) return false; break;
      case "$ne": if (eqLoose(v, arg)) return false; break;
      case "$in": if (!Array.isArray(arg) || !arg.some((a) => eqLoose(v, a))) return false; break;
      case "$nin": if (Array.isArray(arg) && arg.some((a) => eqLoose(v, a))) return false; break;
      case "$gt": if (!(typeof v === "number" && v > Number(arg))) return false; break;
      case "$gte": if (!(typeof v === "number" && v >= Number(arg))) return false; break;
      case "$lt": if (!(typeof v === "number" && v < Number(arg))) return false; break;
      case "$lte": if (!(typeof v === "number" && v <= Number(arg))) return false; break;
      case "$exists": if ((v !== undefined && v !== null && v !== "") !== Boolean(arg)) return false; break;
      case "$contains": if (!(typeof v === "string" && typeof arg === "string" && v.toLowerCase().includes(arg.toLowerCase()))) return false; break;
      case "$regex": if (!(typeof v === "string" && regex(arg, c.$flags).test(v.slice(0, 2000)))) return false; break;
      case "$flags": break;
      default: throw new QueryError(`Unknown operator ${op}`);
    }
  }
  return true;
}

export function compileWhere(where: Where | undefined, dwg: Drawing): (e: Entity) => boolean {
  if (!where || !Object.keys(where).length) return () => true;
  // validate fields eagerly so errors surface even with zero entities
  const probe: Entity = { t: "LINE", h: "0", layer: "0", space: "model", a: [0, 0], b: [0, 0] };
  const walk = (w: Where): ((e: Entity) => boolean) => {
    const preds: ((e: Entity) => boolean)[] = [];
    for (const [k, cond] of Object.entries(w)) {
      if (k === "$and" || k === "$or") {
        if (!Array.isArray(cond)) throw new QueryError(`${k} expects an array`);
        const subs = cond.map((c) => walk(c as Where));
        preds.push(k === "$and" ? (e) => subs.every((s) => s(e)) : (e) => subs.some((s) => s(e)));
      } else if (k === "$not") {
        const s = walk(cond as Where);
        preds.push((e) => !s(e));
      } else {
        fieldValue(probe, k, dwg);
        if (cond && typeof cond === "object" && "$regex" in (cond as object)) regex((cond as Record<string, unknown>).$regex, (cond as Record<string, unknown>).$flags);
        preds.push((e) => matchCond(fieldValue(e, k, dwg), cond));
      }
    }
    return (e) => preds.every((p) => p(e));
  };
  return walk(where);
}

export interface QueryArgs {
  where?: Where;
  types?: string[];
  layers?: string[];
  space?: "model" | "paper" | "any";
  bbox?: BBox;
  bboxMode?: "intersects" | "within";
  near?: { point: Vec2; radius: number };
  sortBy?: string;
  sortDir?: "asc" | "desc";
}

export function runQuery(dwg: Drawing, q: QueryArgs): Entity[] {
  const pred = compileWhere(q.where, dwg);
  const types = q.types?.map((t) => t.toUpperCase());
  const layers = q.layers?.length ? q.layers.map((l) => globRe(l)) : undefined;
  const space = q.space ?? "model";
  let pool: Entity[];
  if (q.near) pool = dwg.near(q.near.point, q.near.radius);
  else if (q.bbox) pool = dwg.search(q.bbox);
  else pool = dwg.dsm.entities;
  let out = pool.filter((e) => {
    if (space !== "any" && e.space !== space) return false;
    if (types && !types.includes(e.t)) {
      const otherOk = e.t === "OTHER" && types.includes((e as { dxfType: string }).dxfType);
      const polyOk = e.t === "LWPOLYLINE" && types.includes("POLYLINE");
      if (!otherOk && !polyOk) return false;
    }
    if (layers && !layers.some((re) => re.test(e.layer))) return false;
    if (q.bbox && q.bboxMode === "within" && !(e.bbox && boxContains(q.bbox, e.bbox))) return false;
    if (q.bbox && q.bboxMode !== "within" && !(e.bbox && boxIntersects(q.bbox, e.bbox))) return false;
    if (q.near && e.bbox) { const c = boxCenter(e.bbox); if (Math.hypot(c[0] - q.near.point[0], c[1] - q.near.point[1]) > q.near.radius) return false; }
    return pred(e);
  });
  if (q.sortBy) {
    const dir = q.sortDir === "desc" ? -1 : 1;
    const key = q.sortBy;
    out = out.map((e) => ({ e, v: fieldValue(e, key, dwg) })).sort((a, b) => cmp(a.v, b.v) * dir).map((x) => x.e);
  }
  return out;
}

function cmp(a: unknown, b: unknown): number {
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true });
}

/** Layer glob: "*" and "?" wildcards, case-insensitive. */
export function globRe(glob: string): RegExp {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${esc}$`, "i");
}

export interface AggregateSpec { op: "count" | "sum" | "avg" | "min" | "max"; field?: string }

export function aggregate(dwg: Drawing, ents: Entity[], groupBy: string | undefined, aggs: AggregateSpec[]) {
  const groups = new Map<string, Entity[]>();
  for (const e of ents) {
    const k = groupBy ? String(fieldValue(e, groupBy, dwg) ?? "(none)") : "(all)";
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(e);
  }
  const specs = aggs.length ? aggs : [{ op: "count" as const }];
  const rows = [...groups.entries()].map(([key, es]) => {
    const row: Record<string, unknown> = { [groupBy ?? "group"]: key };
    for (const s of specs) {
      const label = s.op === "count" ? "count" : `${s.op}(${s.field})`;
      if (s.op === "count") { row[label] = es.length; continue; }
      if (!s.field) throw new QueryError(`${s.op} needs a field`);
      const vals = es.map((e) => fieldValue(e, s.field!, dwg)).filter((v): v is number => typeof v === "number" || (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)))).map(Number);
      if (!vals.length) { row[label] = null; continue; }
      const sum = vals.reduce((a, b) => a + b, 0);
      row[label] = round(s.op === "sum" ? sum : s.op === "avg" ? sum / vals.length : s.op === "min" ? Math.min(...vals) : Math.max(...vals));
    }
    return row;
  });
  rows.sort((a, b) => Number(b.count ?? 0) - Number(a.count ?? 0) || String(a[groupBy ?? "group"]).localeCompare(String(b[groupBy ?? "group"]), undefined, { numeric: true }));
  return rows;
}

const round = (v: number) => (Math.abs(v) >= 1000 ? Math.round(v * 100) / 100 : Math.round(v * 1e4) / 1e4);
