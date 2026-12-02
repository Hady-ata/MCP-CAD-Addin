/**
 * Gated editing: a closed set of typed operations, validated server-side, proposed first
 * (with a preview), and only applied by an explicit second call. The add-in applies each
 * batch inside ONE undo group, so the user can revert it with a single `U`.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Drawing } from "./dsm/drawing.js";
import type { BBox, Vec2 } from "./dsm/types.js";
import { padBox } from "./dsm/geom.js";

const Handle = z.string().regex(/^[0-9A-Fa-f]{1,16}$/, "handle must be hex");
const Pt = z.tuple([z.number().finite(), z.number().finite()]);
const LayerName = z.string().min(1).max(255).regex(/^[^<>/\\":;?*|=`,]+$/, "invalid layer name characters");
const Text = z.string().max(2000);

export const EditOp = z.discriminatedUnion("op", [
  z.object({ op: z.literal("setAttribute"), handle: Handle, tag: z.string().min(1).max(255), value: Text }),
  z.object({ op: z.literal("setText"), handle: Handle, text: Text }),
  z.object({ op: z.literal("setLayer"), handles: z.array(Handle).min(1).max(5000), layer: LayerName }),
  z.object({ op: z.literal("setColor"), handles: z.array(Handle).min(1).max(5000), color: z.number().int().min(0).max(256) }),
  z.object({ op: z.literal("move"), handles: z.array(Handle).min(1).max(5000), dx: z.number().finite(), dy: z.number().finite() }),
  z.object({ op: z.literal("createLayer"), name: LayerName, color: z.number().int().min(1).max(255).default(7) }),
  z.object({ op: z.literal("addLine"), layer: LayerName, a: Pt, b: Pt }),
  z.object({ op: z.literal("addPolyline"), layer: LayerName, pts: z.array(Pt).min(2).max(10000), closed: z.boolean().default(false) }),
  z.object({ op: z.literal("addText"), layer: LayerName, pos: Pt, text: Text.min(1), height: z.number().positive().finite(), rotation: z.number().finite().default(0) }),
  z.object({ op: z.literal("erase"), handles: z.array(Handle).min(1).max(5000) }),
]);
export type EditOp = z.infer<typeof EditOp>;

export interface Proposal { id: string; drawingId: string; revision: number; ops: EditOp[]; createdAt: number; summary: string[]; handles: string[] }

const TTL_MS = 15 * 60_000;

export class EditManager {
  private proposals = new Map<string, Proposal>();
  constructor(private auditLog: string) {}

  propose(dwg: Drawing, ops: EditOp[]): Proposal {
    if (!ops.length) throw new Error("No operations.");
    if (ops.length > 500) throw new Error("At most 500 operations per proposal.");
    const ext = dwg.dsm.drawing.extents;
    const bounds: BBox | null = ext ? padBox(ext, 10) : null;
    const inBounds = (p: Vec2) => !bounds || (p[0] >= bounds[0][0] && p[0] <= bounds[1][0] && p[1] >= bounds[0][1] && p[1] <= bounds[1][1]);
    const layers = new Set(dwg.dsm.layers.map((l) => l.name.toLowerCase()));
    const summary: string[] = [];
    const touched = new Set<string>();
    const need = (h: string) => {
      const e = dwg.get(h);
      if (!e) throw new Error(`Handle ${h} not found in ${dwg.id}.`);
      if (dwg.layers.get(e.layer)?.locked) throw new Error(`Entity ${h} is on locked layer ${e.layer}.`);
      touched.add(e.h);
      return e;
    };
    for (const op of ops) {
      switch (op.op) {
        case "setAttribute": {
          const e = need(op.handle);
          if (e.t !== "INSERT") throw new Error(`${op.handle} is not a block reference.`);
          const cur = Object.keys(e.attrs).find((k) => k.toLowerCase() === op.tag.toLowerCase());
          if (!cur) throw new Error(`${op.handle} has no attribute ${op.tag} (has: ${Object.keys(e.attrs).join(", ") || "none"}).`);
          summary.push(`${op.handle} [${e.block}] ${cur}: ${JSON.stringify(e.attrs[cur])} → ${JSON.stringify(op.value)}`);
          break;
        }
        case "setText": {
          const e = need(op.handle);
          if (e.t !== "TEXT" && e.t !== "MTEXT") throw new Error(`${op.handle} is not TEXT/MTEXT.`);
          summary.push(`${op.handle} text: ${JSON.stringify(e.text)} → ${JSON.stringify(op.text)}`);
          break;
        }
        case "setLayer":
          op.handles.forEach(need);
          if (!layers.has(op.layer.toLowerCase()) && !ops.some((o) => o.op === "createLayer" && o.name.toLowerCase() === op.layer.toLowerCase())) throw new Error(`Layer ${op.layer} does not exist (add a createLayer op).`);
          summary.push(`move ${op.handles.length} entit${op.handles.length === 1 ? "y" : "ies"} to layer ${op.layer}`);
          break;
        case "setColor": op.handles.forEach(need); summary.push(`set color ${op.color} on ${op.handles.length} entities`); break;
        case "move": op.handles.forEach(need); summary.push(`move ${op.handles.length} entities by (${op.dx}, ${op.dy})`); break;
        case "erase": op.handles.forEach(need); summary.push(`ERASE ${op.handles.length} entities: ${op.handles.slice(0, 20).join(", ")}${op.handles.length > 20 ? "…" : ""}`); break;
        case "createLayer":
          if (layers.has(op.name.toLowerCase())) throw new Error(`Layer ${op.name} already exists.`);
          summary.push(`create layer ${op.name} (color ${op.color})`);
          break;
        case "addLine": if (![op.a, op.b].every(inBounds)) throw new Error("addLine is far outside the drawing extents."); summary.push(`add line on ${op.layer} ${JSON.stringify(op.a)}→${JSON.stringify(op.b)}`); break;
        case "addPolyline": if (!op.pts.every(inBounds)) throw new Error("addPolyline is far outside the drawing extents."); summary.push(`add ${op.closed ? "closed " : ""}polyline (${op.pts.length} vertices) on ${op.layer}`); break;
        case "addText": if (!inBounds(op.pos)) throw new Error("addText is far outside the drawing extents."); summary.push(`add text ${JSON.stringify(op.text)} on ${op.layer} at ${JSON.stringify(op.pos)}`); break;
      }
      if (op.op === "addLine" || op.op === "addPolyline" || op.op === "addText") {
        if (!layers.has(op.layer.toLowerCase()) && !ops.some((o) => o.op === "createLayer" && o.name.toLowerCase() === op.layer.toLowerCase())) throw new Error(`Layer ${op.layer} does not exist (add a createLayer op).`);
      }
    }
    this.gc();
    const p: Proposal = { id: randomUUID(), drawingId: dwg.id, revision: dwg.revision, ops, createdAt: Date.now(), summary, handles: [...touched] };
    this.proposals.set(p.id, p);
    this.audit({ event: "propose", proposal: p.id, drawing: dwg.id, revision: dwg.revision, ops });
    return p;
  }

  take(id: string, dwg: Drawing): Proposal {
    this.gc();
    const p = this.proposals.get(id);
    if (!p) throw new Error("Unknown or expired proposal. Create a new one with cad_propose_edit.");
    if (p.drawingId !== dwg.id) throw new Error("Proposal belongs to a different drawing.");
    if (p.revision !== dwg.revision) throw new Error(`Drawing changed since the proposal (revision ${p.revision} → ${dwg.revision}). Re-propose.`);
    this.proposals.delete(id);
    return p;
  }

  audit(rec: Record<string, unknown>) {
    try {
      mkdirSync(dirname(this.auditLog), { recursive: true });
      appendFileSync(this.auditLog, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + "\n");
    } catch { /* audit is best-effort; never block on it */ }
  }

  private gc() { const now = Date.now(); for (const [k, p] of this.proposals) if (now - p.createdAt > TTL_MS) this.proposals.delete(k); }
}
