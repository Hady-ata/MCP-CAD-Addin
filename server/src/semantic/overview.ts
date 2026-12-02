import type { Drawing } from "../dsm/drawing.js";
import { boxSize } from "../dsm/geom.js";
import { num, pt, q } from "./describe.js";

/** T0 overview: compact, always-first summary of a drawing (≈1–3 KB). */
export function overview(dwg: Drawing, opts: { maxLayers?: number; maxBlocks?: number } = {}): { text: string; data: Record<string, unknown> } {
  const d = dwg.dsm;
  const di = d.drawing;
  const maxLayers = opts.maxLayers ?? 60, maxBlocks = opts.maxBlocks ?? 40;
  const k = di.unitsToMeters;

  const typeCounts = new Map<string, number>();
  let paper = 0;
  for (const e of d.entities) {
    if (e.space === "paper") { paper++; continue; }
    const t = e.t === "OTHER" ? e.dxfType : e.t;
    typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
  }
  const semCounts = new Map<string, number>();
  for (const e of d.entities) if (e.sem && e.space === "model") semCounts.set(e.sem, (semCounts.get(e.sem) ?? 0) + 1);

  const titleBlock = d.entities.find((e) => e.t === "INSERT" && e.sem === "title-block");
  const layers = [...d.layers].sort((a, b) => b.count - a.count);
  const blocks = d.blocks.filter((b) => b.count > 0 && !b.name.startsWith("*")).sort((a, b) => b.count - a.count);

  const lines: string[] = [];
  lines.push(`# Drawing ${q(di.name)}  (id=${di.id}, source=${di.source}, revision=${di.revision})`);
  const size = di.extents ? boxSize(di.extents) : null;
  lines.push(`Units: ${di.units}${k ? ` (1 unit = ${k} m)` : " (unknown scale — measurements are in drawing units)"}. Model extents: ${di.extents ? `${pt(di.extents[0])} to ${pt(di.extents[1])} = ${num(size![0])}×${num(size![1])} ${di.units}${k ? ` (${num(size![0] * k)}×${num(size![1] * k)} m)` : ""}` : "empty"}.`);
  lines.push(`Entities: ${d.entities.length - paper} model-space, ${paper} paper-space. By type: ${[...typeCounts].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(", ")}.`);
  if (titleBlock && titleBlock.t === "INSERT" && Object.keys(titleBlock.attrs).length) {
    lines.push(`Title block (${titleBlock.h}): ${Object.entries(titleBlock.attrs).filter(([, v]) => v).map(([a, v]) => `${a}=${q(v, 60)}`).join(", ")}`);
  }
  if (semCounts.size) lines.push(`Recognized objects: ${[...semCounts].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${s} ${n}`).join(", ")}.`);
  if (d.spaces.length) {
    const tot = d.spaces.reduce((s, x) => s + (x.areaM2 ?? 0), 0);
    lines.push(`Rooms/spaces detected: ${d.spaces.length}${tot ? ` totalling ${num(tot, 1)} m²` : ""}: ${d.spaces.slice(0, 20).map((s) => `${q(s.name, 40)}${s.number ? ` #${s.number}` : ""}${s.areaM2 !== undefined ? ` ${s.areaM2}m²` : ""}`).join("; ")}${d.spaces.length > 20 ? "; …" : ""}`);
  }
  if (dwg.walls.length) {
    const tot = dwg.walls.reduce((s, w) => s + w.length, 0);
    const th = new Map<string, number>();
    for (const w of dwg.walls) { const key = num(w.thickness, 0); th.set(key, (th.get(key) ?? 0) + 1); }
    lines.push(`Walls (parallel-line pairs): ${dwg.walls.length} segments, total centerline ${num(tot)} ${di.units}${k ? ` (${num(tot * k, 1)} m)` : ""}; thicknesses: ${[...th].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([t, n]) => `${t}${di.units}×${n}`).join(", ")}.`);
  }
  lines.push(`\n## Layers (${d.layers.length}) — name: count [discipline/category] flags`);
  for (const l of layers.slice(0, maxLayers)) {
    const flags = [!l.on && "off", l.frozen && "frozen", l.locked && "locked", l.plot === false && "no-plot"].filter(Boolean).join(",");
    const cls = [l.discipline, l.category].filter(Boolean).join("/");
    lines.push(`- ${l.name}: ${l.count}${cls ? ` [${cls}]` : ""}${flags ? ` (${flags})` : ""}`);
  }
  if (layers.length > maxLayers) lines.push(`- … ${layers.length - maxLayers} more (use cad_query groupBy="layer")`);
  if (blocks.length) {
    lines.push(`\n## Blocks in use (${blocks.length}) — name ×count [type] attrs`);
    for (const b of blocks.slice(0, maxBlocks)) lines.push(`- ${b.name} ×${b.count}${b.semanticType ? ` [${b.semanticType}]` : ""}${b.attrTags.length ? ` attrs: ${b.attrTags.join(",")}` : ""}${b.isXref ? " (xref)" : ""}`);
    if (blocks.length > maxBlocks) lines.push(`- … ${blocks.length - maxBlocks} more`);
  }
  if (d.layouts.length) {
    lines.push(`\n## Layouts / sheets (${d.layouts.length})`);
    for (const l of d.layouts) lines.push(`- ${q(l.name)}: ${l.viewports.length} viewport(s)${l.viewports.map((v) => v.scale ? ` 1:${num(1 / v.scale, 1)}` : "").join("")}`);
  }
  lines.push(`\nNext steps: cad_query (filter/aggregate), cad_search_text, cad_spaces, cad_render_view (image), cad_open_canvas (interactive).`);

  return {
    text: lines.join("\n"),
    data: {
      drawing: { ...di, path: undefined },
      typeCounts: Object.fromEntries(typeCounts), semanticCounts: Object.fromEntries(semCounts),
      layers: layers.map(({ name, count, discipline, category, on, frozen }) => ({ name, count, discipline, category, on, frozen })),
      blocks: blocks.map(({ name, count, semanticType, attrTags }) => ({ name, count, semanticType, attrTags })),
      spaces: d.spaces.map(({ id, name, number, areaM2, area }) => ({ id, name, number, areaM2, area })),
      walls: { count: dwg.walls.length, totalLength: dwg.walls.reduce((s, w) => s + w.length, 0) },
      layouts: d.layouts.map((l) => ({ name: l.name, viewports: l.viewports.length })),
    },
  };
}
