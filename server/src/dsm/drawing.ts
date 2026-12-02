import RBush from "rbush";
import type { BBox, BlockDef, Dsm, Entity, LayerInfo, Vec2 } from "./types.js";
import { boxCenter, computeBBox, emptyBox, extendBox, isEmpty, type GeomCtx } from "./geom.js";
import { enrich, type EnrichOptions, type WallInfo } from "../semantic/enrich.js";

interface Item { minX: number; minY: number; maxX: number; maxY: number; h: string }

/** A loaded drawing: the DSM plus indexes. Immutable between `rebuild()` calls. */
export class Drawing {
  readonly byHandle = new Map<string, Entity>();
  readonly blocks = new Map<string, BlockDef>();
  readonly layers = new Map<string, LayerInfo>();
  /** Derived wall centerlines (semantic/enrich). */
  walls: WallInfo[] = [];
  private tree = new RBush<Item>();
  /** Snapshots of entity fingerprints per revision, for diffing. */
  private history: { revision: number; prints: Map<string, string> }[] = [];

  constructor(public dsm: Dsm, private enrichOpts: EnrichOptions = {}) {
    this.rebuild();
  }

  get id() { return this.dsm.drawing.id; }
  get revision() { return this.dsm.drawing.revision; }

  geomCtx(tol?: number): GeomCtx {
    const ext = this.dsm.drawing.extents;
    const diag = ext ? Math.hypot(ext[1][0] - ext[0][0], ext[1][1] - ext[0][1]) : 1000;
    return { blocks: this.blocks, tol: tol ?? Math.max(diag / 5000, 1e-6) };
  }

  /** Recompute bboxes, counts, extents, semantics and the spatial index. */
  rebuild() {
    const d = this.dsm;
    this.blocks.clear();
    for (const b of d.blocks) { b.count = 0; this.blocks.set(b.name, b); }
    this.layers.clear();
    for (const l of d.layers) { l.count = 0; this.layers.set(l.name, l); }

    // Block bboxes first (in block coordinates) so INSERT bboxes are cheap to reason about.
    const ctx = this.geomCtx();
    for (const b of d.blocks) {
      const bb = emptyBox();
      for (const e of b.entities) extendBox(bb, computeBBox(e, ctx));
      b.bbox = isEmpty(bb) ? null : bb;
      const tags = new Set(b.attrTags);
      b.attrTags = [...tags];
    }

    this.byHandle.clear();
    this.tree.clear();
    const items: Item[] = [];
    const ext = emptyBox();
    for (const e of d.entities) {
      this.byHandle.set(e.h, e);
      // Keep a bbox supplied by the backend (e.g. 3D solids, proxies) when we cannot tessellate.
      e.bbox = computeBBox(e, ctx) ?? e.bbox ?? null;
      let layer = this.layers.get(e.layer);
      if (!layer) {
        layer = { name: e.layer, color: 7, on: true, frozen: false, locked: false, count: 0 };
        this.layers.set(e.layer, layer);
        d.layers.push(layer);
      }
      layer.count++;
      if (e.t === "INSERT") {
        const b = this.blocks.get(e.effectiveName ?? e.block) ?? this.blocks.get(e.block);
        if (b) { b.count++; for (const t of Object.keys(e.attrs)) if (!b.attrTags.includes(t)) b.attrTags.push(t); }
      }
      if (e.bbox && e.space === "model") {
        extendBox(ext, e.bbox);
        items.push({ minX: e.bbox[0][0], minY: e.bbox[0][1], maxX: e.bbox[1][0], maxY: e.bbox[1][1], h: e.h });
      }
    }
    this.tree.load(items);
    // Prefer computed extents (header EXTMIN/EXTMAX is often stale).
    if (!isEmpty(ext)) d.drawing.extents = ext;

    enrich(this, this.enrichOpts);
    this.snapshot();
  }

  private fingerprint(e: Entity): string {
    const { bbox, sem, semConf, ...rest } = e as Entity & { bbox?: unknown };
    void bbox; void sem; void semConf;
    return JSON.stringify(rest);
  }

  private snapshot() {
    const prints = new Map<string, string>();
    for (const e of this.dsm.entities) prints.set(e.h, this.fingerprint(e));
    this.history.push({ revision: this.revision, prints });
    if (this.history.length > 20) this.history.shift();
  }

  /** Replace / add / remove entities and bump the revision. */
  patch(changes: { upsert?: Entity[]; erase?: string[] }, newRevision?: number) {
    const erase = new Set(changes.erase ?? []);
    const up = new Map((changes.upsert ?? []).map((e) => [e.h, e]));
    const next: Entity[] = [];
    for (const e of this.dsm.entities) {
      if (erase.has(e.h)) continue;
      if (up.has(e.h)) { next.push(up.get(e.h)!); up.delete(e.h); } else next.push(e);
    }
    next.push(...up.values());
    this.dsm.entities = next;
    this.dsm.drawing.revision = newRevision ?? this.revision + 1;
    this.rebuild();
  }

  diff(sinceRevision: number) {
    const base = [...this.history].reverse().find((s) => s.revision <= sinceRevision) ?? this.history[0];
    const cur = this.history[this.history.length - 1];
    const added: string[] = [], removed: string[] = [], modified: string[] = [];
    for (const [h, p] of cur.prints) {
      const old = base.prints.get(h);
      if (old === undefined) added.push(h); else if (old !== p) modified.push(h);
    }
    for (const h of base.prints.keys()) if (!cur.prints.has(h)) removed.push(h);
    return { fromRevision: base.revision, toRevision: cur.revision, added, removed, modified, exact: base.revision === sinceRevision };
  }

  get(h: string): Entity | undefined { return this.byHandle.get(h.toUpperCase()) ?? this.byHandle.get(h); }

  /** Model-space entities whose bbox intersects `b`. */
  search(b: BBox): Entity[] {
    return this.tree.search({ minX: b[0][0], minY: b[0][1], maxX: b[1][0], maxY: b[1][1] })
      .map((i) => this.byHandle.get(i.h)!).filter(Boolean);
  }

  /** Model-space entities whose bbox is within `r` of point p, sorted by bbox-center distance. */
  near(p: Vec2, r: number): Entity[] {
    return this.search([[p[0] - r, p[1] - r], [p[0] + r, p[1] + r]])
      .map((e) => ({ e, d: e.bbox ? Math.hypot(...(boxCenter(e.bbox).map((v, i) => v - p[i]) as Vec2)) : Infinity }))
      .sort((a, b) => a.d - b.d).map((x) => x.e);
  }

  /** Convert a length in drawing units to meters, when units are known. */
  toMeters(v: number): number | undefined {
    const k = this.dsm.drawing.unitsToMeters;
    return k ? v * k : undefined;
  }
}
