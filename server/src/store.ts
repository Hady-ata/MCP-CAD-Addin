/**
 * DrawingStore: owns loaded drawings from both sources (live AutoCAD via the add-in pipe,
 * and offline DXF/DWG files), applies the data policy, and keeps live drawings in sync.
 */
import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Config } from "./config.js";
import { Drawing } from "./dsm/drawing.js";
import type { BlockDef, Dsm, DrawingInfo, Entity, LayerInfo, LayoutInfo } from "./dsm/types.js";
import { readDxf } from "./backends/dxfReader.js";
import { convertDwgToDxf } from "./backends/dwg.js";
import { AcadClient, AcadUnavailable, readSessionFile } from "./backends/acadClient.js";
import { applyPolicy, resolveAllowedPath } from "./policy.js";
import { LayerClassifier } from "./semantic/layerStandards.js";
import { BlockClassifier } from "./semantic/blocks.js";

export interface AcadDocument { docId: string; name: string; path?: string; active: boolean; readOnly?: boolean }

interface FileEntry { path: string; mtimeMs: number; size: number }

export class NotFound extends Error {}

export class DrawingStore extends EventEmitter {
  private drawings = new Map<string, Drawing>();
  private files = new Map<string, FileEntry>(); // drawing id → file
  private lastUsed: string | null = null;
  readonly acad: AcadClient;
  private layerCls: LayerClassifier;
  private blockCls: BlockClassifier;
  private pendingChanges = new Map<string, { modified: Set<string>; erased: Set<string>; revision?: number; timer?: NodeJS.Timeout }>();

  constructor(public cfg: Config) {
    super();
    this.layerCls = new LayerClassifier(cfg.layerStandardFile);
    this.blockCls = new BlockClassifier(cfg.blockDictionaryFile);
    this.acad = new AcadClient(() => {
      if (cfg.acadDisabled) return null;
      if (cfg.acadPipe && cfg.acadToken) return { pipe: cfg.acadPipe, token: cfg.acadToken };
      return readSessionFile(cfg.acadSessionFile);
    });
    this.acad.on("notification", (m: string, p: unknown) => this.onAcadNotification(m, p as Record<string, unknown>));
    this.acad.on("disconnected", () => this.emit("log", "AutoCAD disconnected"));
  }

  private makeDrawing(dsm: Dsm): Drawing {
    const pol = applyPolicy(dsm, this.cfg);
    const d = new Drawing(dsm, { layers: this.layerCls, blocks: this.blockCls });
    (d as Drawing & { policy?: typeof pol }).policy = pol;
    return d;
  }

  list(): { id: string; name: string; source: string; revision: number; entities: number; active: boolean }[] {
    return [...this.drawings.values()].map((d) => ({ id: d.id, name: d.dsm.drawing.name, source: d.dsm.drawing.source, revision: d.revision, entities: d.dsm.entities.length, active: d.id === this.lastUsed }));
  }

  // ------------------------------------------------------------------ files

  async openFile(input: string): Promise<Drawing> {
    const path = resolveAllowedPath(input, this.cfg.allowedRoots);
    const ext = extname(path).toLowerCase();
    if (ext !== ".dxf" && ext !== ".dwg") throw new Error("Only .dxf and .dwg files are supported.");
    const st = statSync(path);
    if (st.size > 500 * 1024 * 1024) throw new Error("File is larger than 500 MB.");
    const id = "file:" + createHash("sha1").update(path).digest("hex").slice(0, 10);
    const prev = this.files.get(id);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && this.drawings.has(id)) {
      this.lastUsed = id;
      return this.drawings.get(id)!;
    }
    const buf = ext === ".dwg" ? await convertDwgToDxf(this.cfg.odaConverter, path, this.cfg.workDir) : readFileSync(path);
    const dsm = readDxf(buf, { id, name: basename(path), path, source: ext === ".dwg" ? "dwg" : "dxf" });
    const old = this.drawings.get(id);
    let d: Drawing;
    if (old) {
      // Reload in place so revision history / diff keeps working.
      applyPolicy(dsm, this.cfg);
      old.dsm.layers = dsm.layers; old.dsm.blocks = dsm.blocks; old.dsm.layouts = dsm.layouts;
      old.patch({ upsert: dsm.entities, erase: old.dsm.entities.filter((e) => !dsm.entities.some((n) => n.h === e.h)).map((e) => e.h) });
      d = old;
    } else {
      d = this.makeDrawing(dsm);
      this.drawings.set(id, d);
    }
    this.files.set(id, { path, mtimeMs: st.mtimeMs, size: st.size });
    this.lastUsed = id;
    return d;
  }

  /** Load a DSM directly (tests, other backends). */
  addDsm(dsm: Dsm): Drawing {
    const d = this.makeDrawing(dsm);
    this.drawings.set(d.id, d);
    this.lastUsed = d.id;
    return d;
  }

  async reload(id: string): Promise<Drawing> {
    const f = this.files.get(id);
    if (f) return this.openFile(f.path);
    if (id.startsWith("acad:")) { this.drawings.delete(id); return this.loadAcad(id.slice(5)); }
    throw new NotFound(`Unknown drawing ${id}`);
  }

  // ------------------------------------------------------------------ AutoCAD

  async acadDocuments(): Promise<AcadDocument[]> {
    const r = await this.acad.call<{ documents: AcadDocument[] }>("drawing.list");
    return r.documents;
  }

  async loadAcad(docId: string, signal?: AbortSignal): Promise<Drawing> {
    const id = `acad:${docId}`;
    const meta = await this.acad.call<{ drawing: DrawingInfo; layers: LayerInfo[]; blocks: BlockDef[]; layouts: LayoutInfo[] }>("drawing.extract", { docId, part: "meta" }, { signal, timeoutMs: 120_000 });
    const entities: Entity[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.acad.call<{ entities: Entity[]; nextCursor?: string }>("drawing.extract", { docId, part: "entities", cursor, pageSize: 5000 }, { signal, timeoutMs: 120_000 });
      entities.push(...page.entities);
      cursor = page.nextCursor;
    } while (cursor);
    const dsm: Dsm = { drawing: { ...meta.drawing, id, source: "autocad" }, layers: meta.layers, blocks: meta.blocks, layouts: meta.layouts ?? [], entities, relations: [], spaces: [] };
    const d = this.makeDrawing(dsm);
    this.drawings.set(id, d);
    this.lastUsed = id;
    return d;
  }

  private onAcadNotification(method: string, p: Record<string, unknown>) {
    if (method === "doc.changed") {
      const id = `acad:${p.docId}`;
      if (!this.drawings.has(id)) return;
      const pc = this.pendingChanges.get(id) ?? { modified: new Set<string>(), erased: new Set<string>() };
      for (const h of (p.modified as string[]) ?? []) pc.modified.add(h);
      for (const h of (p.erased as string[]) ?? []) { pc.erased.add(h); pc.modified.delete(h); }
      pc.revision = p.revision as number | undefined;
      clearTimeout(pc.timer);
      pc.timer = setTimeout(() => void this.flushChanges(id), 400);
      this.pendingChanges.set(id, pc);
    } else if (method === "doc.closed") {
      this.drawings.delete(`acad:${p.docId}`);
      this.emit("changed", `acad:${p.docId}`);
    } else if (method === "selection.changed") {
      this.emit("selection", `acad:${p.docId}`, p.handles);
    }
  }

  private async flushChanges(id: string) {
    const pc = this.pendingChanges.get(id);
    const d = this.drawings.get(id);
    this.pendingChanges.delete(id);
    if (!pc || !d) return;
    try {
      const handles = [...pc.modified];
      const upsert: Entity[] = [];
      for (let i = 0; i < handles.length; i += 2000) {
        const r = await this.acad.call<{ entities: Entity[] }>("entity.get", { docId: id.slice(5), handles: handles.slice(i, i + 2000) });
        upsert.push(...r.entities);
      }
      const tmp: Dsm = { ...d.dsm, entities: upsert };
      applyPolicy(tmp, this.cfg);
      d.patch({ upsert: tmp.entities, erase: [...pc.erased] }, pc.revision);
      this.emit("changed", id);
    } catch (e) {
      this.emit("log", `sync failed for ${id}: ${(e as Error).message}`);
    }
  }

  // ------------------------------------------------------------------ resolve

  /**
   * Resolve a drawing id. Omitted → the active AutoCAD document if the add-in is reachable,
   * else the most recently used drawing.
   */
  async get(id?: string, signal?: AbortSignal): Promise<Drawing> {
    if (id) {
      const d = this.drawings.get(id);
      if (d) { this.lastUsed = id; return d; }
      if (id.startsWith("acad:")) return this.loadAcad(id.slice(5), signal);
      throw new NotFound(`Unknown drawingId "${id}". Call cad_list_drawings.`);
    }
    if (!this.cfg.acadDisabled) {
      try {
        const docs = await this.acadDocuments();
        const act = docs.find((x) => x.active) ?? docs[0];
        if (act) return this.drawings.get(`acad:${act.docId}`) ?? (await this.loadAcad(act.docId, signal));
      } catch (e) {
        if (!(e instanceof AcadUnavailable)) throw e;
      }
    }
    if (this.lastUsed && this.drawings.has(this.lastUsed)) return this.drawings.get(this.lastUsed)!;
    throw new NotFound("No drawing is open. Open a drawing in AutoCAD (with the CadMcp add-in loaded) or call cad_open_file with a .dxf/.dwg path.");
  }

  peek(id: string) { return this.drawings.get(id); }
}
