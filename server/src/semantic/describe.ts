/**
 * Formatting for Claude: compact one-line summaries (token-cheap), full detail objects, and
 * deterministic natural-language descriptions that include relations.
 *
 * Drawing text is untrusted user content: it is always emitted JSON-quoted so it can't be
 * mistaken for instructions.
 */
import type { Drawing } from "../dsm/drawing.js";
import type { Entity, SpaceInfo, Vec2 } from "../dsm/types.js";
import { boxSize, entityArea, entityLength } from "../dsm/geom.js";

export function num(v: number | undefined, dp = 2): string {
  if (v === undefined || !Number.isFinite(v)) return "?";
  const a = Math.abs(v);
  if (a >= 1e5 || (a > 0 && a < 1e-3)) return v.toExponential(3);
  return String(Math.round(v * 10 ** dp) / 10 ** dp);
}
export const pt = (p: Vec2, dp = 2) => `(${num(p[0], dp)},${num(p[1], dp)})`;
export const q = (s: string, max = 120) => JSON.stringify(s.length > max ? s.slice(0, max) + "…" : s);

function measures(e: Entity, dwg: Drawing): string {
  const k = dwg.dsm.drawing.unitsToMeters;
  const L = entityLength(e), A = entityArea(e);
  const parts: string[] = [];
  if (L !== undefined) parts.push(`len=${num(L)}${k ? ` (${num(L * k, 3)}m)` : ""}`);
  if (A !== undefined) parts.push(`area=${num(A)}${k ? ` (${num(A * k * k, 2)}m²)` : ""}`);
  return parts.join(" ");
}

/** One line per entity, e.g. `3B10 INSERT[DOOR-SGL-900] A-DOOR door @(4500,400) MARK="D-014"` */
export function compactLine(e: Entity, dwg: Drawing): string {
  const sem = e.sem ? ` ${e.sem}` : "";
  const head = `${e.h} ${e.t === "OTHER" ? e.dxfType : e.t}`;
  const sp = e.space === "paper" ? " [paper]" : "";
  switch (e.t) {
    case "LINE": return `${head} ${e.layer}${sem}${sp} ${pt(e.a)}-${pt(e.b)} ${measures(e, dwg)}`;
    case "LWPOLYLINE":
    case "POLYLINE": return `${head} ${e.layer}${sem}${sp} ${e.closed ? "closed" : "open"} ${e.pts.length}v ${measures(e, dwg)} bbox=${e.bbox ? pt(e.bbox[0]) + "-" + pt(e.bbox[1]) : "?"}`;
    case "ARC": return `${head} ${e.layer}${sem}${sp} c=${pt(e.c)} r=${num(e.r)} ${num(e.a0, 1)}°→${num(e.a1, 1)}°`;
    case "CIRCLE": return `${head} ${e.layer}${sem}${sp} c=${pt(e.c)} r=${num(e.r)}`;
    case "TEXT":
    case "MTEXT": return `${head} ${e.layer}${sem}${sp} @${pt(e.pos)} h=${num(e.hgt)} text=${q(e.text)}`;
    case "INSERT": {
      const attrs = Object.entries(e.attrs).map(([k, v]) => `${k}=${q(v, 40)}`).join(" ");
      const xf = `${e.rot ? ` rot=${num(e.rot, 1)}°` : ""}${e.scale[0] !== 1 || e.scale[1] !== 1 ? ` scale=${num(e.scale[0], 3)},${num(e.scale[1], 3)}` : ""}`;
      return `${head}[${e.effectiveName ?? e.block}] ${e.layer}${sem}${sp} @${pt(e.ins)}${xf}${attrs ? " " + attrs : ""}`;
    }
    case "DIMENSION": return `${head} ${e.layer}${sp} ${e.dimType} value=${num(e.measurement, 3)}${e.text ? ` text=${q(e.text)}` : ""}`;
    case "HATCH": return `${head} ${e.layer}${sem}${sp} ${e.solid ? "solid" : e.pattern} loops=${e.loops.length} ${measures(e, dwg)}`;
    case "MLEADER":
    case "LEADER": return `${head} ${e.layer}${sem}${sp} ${e.pts.length}pts${"text" in e && e.text ? ` text=${q(e.text)}` : ""}`;
    default: return `${head} ${e.layer}${sem}${sp}${e.bbox ? ` bbox=${pt(e.bbox[0])}-${pt(e.bbox[1])}` : ""}`;
  }
}

/** Full detail (JSON-able). `detail: "geometry"` includes vertices etc. */
export function detailObject(e: Entity, dwg: Drawing, withGeometry: boolean): Record<string, unknown> {
  const base: Record<string, unknown> = {
    handle: e.h, type: e.t === "OTHER" ? e.dxfType : e.t, layer: e.layer, space: e.space,
    color: e.color ?? "BYLAYER", sem: e.sem, semConf: e.semConf, bbox: e.bbox,
    length: entityLength(e), area: entityArea(e),
  };
  const rels = dwg.dsm.relations.filter((r) => r.from === e.h || r.to === e.h);
  if (rels.length) base.relations = rels;
  if (e.xdata) base.xdata = e.xdata;
  const { h, t, layer, space, color, bbox, sem, semConf, xdata, ...rest } = e as Entity & Record<string, unknown>;
  void h; void t; void layer; void space; void color; void bbox; void sem; void semConf; void xdata;
  if (!withGeometry) {
    delete (rest as Record<string, unknown>).pts; delete (rest as Record<string, unknown>).loops;
    delete (rest as Record<string, unknown>).ctrl; delete (rest as Record<string, unknown>).knots; delete (rest as Record<string, unknown>).fit;
    if ("pts" in e) base.vertexCount = (e as { pts: unknown[] }).pts.length;
  }
  Object.assign(base, rest);
  if (e.t === "INSERT") {
    const b = dwg.blocks.get(e.block);
    if (b) base.blockInfo = { semanticType: b.semanticType, instances: b.count, defEntities: b.entities.length, size: b.bbox ? boxSize(b.bbox) : undefined };
  }
  for (const k of Object.keys(base)) if (base[k] === undefined) delete base[k];
  return base;
}

/** Deterministic English description of an entity including its relations. */
export function describeEntity(e: Entity, dwg: Drawing): string {
  const k = dwg.dsm.drawing.unitsToMeters;
  const u = dwg.dsm.drawing.units;
  const rels = dwg.dsm.relations;
  const spaceName = (id: string) => { const s = dwg.dsm.spaces.find((x) => x.id === id); return s ? `${s.name}${s.number && !s.name.includes(s.number) ? ` (${s.number})` : ""}` : id; };
  const parts: string[] = [];
  const what = e.sem ? e.sem.replace(/-/g, " ") : e.t.toLowerCase();
  parts.push(`${e.h}: ${what}`);
  if (e.t === "INSERT") {
    const b = dwg.blocks.get(e.effectiveName ?? e.block) ?? dwg.blocks.get(e.block);
    parts.push(`(block "${e.effectiveName ?? e.block}"${b ? `, ${b.count} instance${b.count === 1 ? "" : "s"} in drawing` : ""})`);
    if (b?.bbox) { const [w, h] = boxSize(b.bbox); parts.push(`approx. ${num(w * Math.abs(e.scale[0]), 0)}×${num(h * Math.abs(e.scale[1]), 0)} ${u}`); }
    const attrs = Object.entries(e.attrs);
    if (attrs.length) parts.push(`with attributes ${attrs.map(([a, v]) => `${a}=${q(v, 60)}`).join(", ")}`);
    if (e.rot) parts.push(`rotated ${num(e.rot, 1)}°`);
  } else if (e.t === "TEXT" || e.t === "MTEXT") {
    parts.push(`reading ${q(e.text, 200)}`);
  } else if (e.t === "DIMENSION") {
    parts.push(`${e.dimType} dimension measuring ${num(e.measurement, 3)} ${e.dimType.startsWith("angular") ? "°" : u}${e.text ? ` (displayed as ${q(e.text)})` : ""}`);
  } else {
    const L = entityLength(e), A = entityArea(e);
    if (L !== undefined) parts.push(`length ${num(L)} ${u}${k ? ` (${num(L * k, 3)} m)` : ""}`);
    if (A !== undefined) parts.push(`area ${num(A)} ${u}²${k ? ` (${num(A * k * k, 2)} m²)` : ""}`);
  }
  parts.push(`on layer ${e.layer}${dwg.layers.get(e.layer)?.category ? ` [${dwg.layers.get(e.layer)!.category}]` : ""}`);
  if (e.space === "paper") parts.push("in paper space");

  const out: string[] = [];
  for (const r of rels) {
    if (r.from === e.h) {
      if (r.type === "hostedIn") out.push(`hosted in wall ${r.to}`);
      else if (r.type === "adjacent") out.push(`opens onto ${spaceName(r.to)}`);
      else if (r.type === "labels") out.push(`labels room ${spaceName(r.to)}`);
      else if (r.type === "dimensions") out.push(`dimensions ${r.to}`);
    } else if (r.to === e.h) {
      if (r.type === "hostedIn") out.push(`hosts ${dwg.get(r.from)?.sem ?? "insert"} ${r.from}`);
      else if (r.type === "dimensions") out.push(`dimensioned by ${r.from}`);
      else if (r.type === "contains") out.push(`located in ${spaceName(r.from)}`);
    }
  }
  const sp = dwg.dsm.spaces.find((s) => s.boundary === e.h);
  if (sp) out.push(`is the boundary of room ${spaceName(sp.id)}`);
  return parts.join(" ") + (out.length ? "; " + out.join("; ") : "") + ".";
}

export function describeSpace(s: SpaceInfo, dwg: Drawing): string {
  const rels = dwg.dsm.relations;
  const doors = rels.filter((r) => r.type === "adjacent" && r.to === s.id).map((r) => r.from);
  const contents = rels.filter((r) => r.type === "contains" && r.from === s.id).map((r) => dwg.get(r.to)).filter(Boolean) as Entity[];
  const counts = new Map<string, number>();
  for (const c of contents) counts.set(c.sem ?? "item", (counts.get(c.sem ?? "item") ?? 0) + 1);
  const neighbours = new Set<string>();
  for (const d of doors) for (const r of rels) if (r.type === "adjacent" && r.from === d && r.to !== s.id) neighbours.add(r.to);
  const nm = (id: string) => dwg.dsm.spaces.find((x) => x.id === id)?.name ?? id;
  const u = dwg.dsm.drawing.units;
  return [
    `${s.id} ${q(s.name)}${s.number ? ` #${s.number}` : ""}: area ${s.areaM2 !== undefined ? `${s.areaM2} m²` : `${num(s.area)} ${u}²`}, perimeter ${num(s.perimeter)} ${u}`,
    `boundary ${s.boundary}, label(s) ${s.labels.join(",")}, confidence ${s.conf}`,
    doors.length ? `doors: ${doors.join(", ")}` : "no doors detected",
    neighbours.size ? `connects to: ${[...neighbours].map(nm).join(", ")}` : "",
    counts.size ? `contains: ${[...counts].map(([k2, v]) => `${v}× ${k2}`).join(", ")}` : "",
  ].filter(Boolean).join("; ");
}
