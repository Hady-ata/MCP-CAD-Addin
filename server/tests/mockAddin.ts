/**
 * A stand-in for the C# add-in that speaks the same pipe protocol (length-prefixed JSON-RPC,
 * session.hello token auth, drawing.* / entity.get / selection.* / edit.apply, doc.changed
 * notifications). Serves the fixture drawing as if it were open in AutoCAD.
 */
import { createServer, type Server, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { readDxf } from "../src/backends/dxfReader.js";
import type { Dsm, Entity } from "../src/dsm/types.js";
import { FLOORPLAN } from "./helpers.js";

export class MockAddin {
  server: Server;
  dsm: Dsm;
  revision = 1;
  selection: string[] = [];
  calls: { method: string; params: Record<string, unknown> }[] = [];
  private socks = new Set<Socket>();
  constructor(public path: string, public token: string) {
    this.dsm = readDxf(readFileSync(FLOORPLAN), { id: "x", name: "A-101.dwg" });
    this.server = createServer((s) => this.serve(s));
  }
  listen() { return new Promise<void>((r) => this.server.listen(this.path, () => r())); }
  close() { for (const s of this.socks) s.destroy(); return new Promise<void>((r) => this.server.close(() => r())); }

  private serve(s: Socket) {
    this.socks.add(s);
    let buf = Buffer.alloc(0);
    let authed = false;
    const send = (o: unknown) => { const b = Buffer.from(JSON.stringify(o)); const h = Buffer.alloc(4); h.writeUInt32LE(b.length); s.write(Buffer.concat([h, b])); };
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
        const len = buf.readUInt32LE(0);
        const msg = JSON.parse(buf.subarray(4, 4 + len).toString());
        buf = buf.subarray(4 + len);
        if (msg.id === undefined) continue;
        const reply = (result: unknown) => send({ jsonrpc: "2.0", id: msg.id, result });
        const error = (code: number, message: string) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
        if (!authed) {
          if (msg.method === "session.hello" && msg.params?.token === this.token) { authed = true; reply({ acadVersion: "25.0 (mock)", addinVersion: "0.1.0", protocol: 1 }); }
          else { error(-32001, "Unauthorized"); s.destroy(); }
          continue;
        }
        this.calls.push({ method: msg.method, params: msg.params });
        try { reply(this.handle(msg.method, msg.params ?? {}, send)); }
        catch (e) { error(-32603, (e as Error).message); }
      }
    });
    s.on("close", () => this.socks.delete(s));
  }

  broadcast(method: string, params: unknown) {
    for (const s of this.socks) { const b = Buffer.from(JSON.stringify({ jsonrpc: "2.0", method, params })); const h = Buffer.alloc(4); h.writeUInt32LE(b.length); s.write(Buffer.concat([h, b])); }
  }

  private find(h: string) { return this.dsm.entities.find((e) => e.h === h); }

  private handle(method: string, p: Record<string, unknown>, _send: (o: unknown) => void): unknown {
    switch (method) {
      case "drawing.list": return { documents: [{ docId: "d1", name: "A-101.dwg", path: "C:/proj/A-101.dwg", active: true }] };
      case "drawing.extract":
        if (p.part === "meta") {
          const { drawing, layers, blocks, layouts } = this.dsm;
          return { drawing: { ...drawing, revision: this.revision }, layers, blocks, layouts };
        } else {
          const size = Number(p.pageSize ?? 5000);
          const off = p.cursor ? Number(p.cursor) : 0;
          // tiny pages to exercise paging
          const ps = Math.min(size, 20);
          const items = this.dsm.entities.slice(off, off + ps);
          return { entities: items, nextCursor: off + ps < this.dsm.entities.length ? String(off + ps) : undefined };
        }
      case "entity.get": return { entities: (p.handles as string[]).map((h) => this.find(h)).filter(Boolean), missing: [] };
      case "selection.get": return { handles: this.selection };
      case "selection.set": this.selection = p.handles as string[]; return { selected: this.selection.length };
      case "edit.apply": {
        const results = [];
        const modified: string[] = [], erased: string[] = [];
        for (const op of p.ops as Record<string, unknown>[]) {
          if (op.op === "setAttribute") {
            const e = this.find(op.handle as string) as Entity & { attrs: Record<string, string> };
            e.attrs[op.tag as string] = op.value as string; modified.push(e.h);
            results.push({ op: op.op, ok: true });
          } else if (op.op === "addText") {
            const h = "FFF" + (this.dsm.entities.length);
            this.dsm.entities.push({ h, t: "MTEXT", layer: op.layer as string, space: "model", text: op.text as string, pos: op.pos as [number, number], hgt: op.height as number, rot: 0, attach: 1 });
            modified.push(h); results.push({ op: op.op, ok: true, handles: [h] });
          } else if (op.op === "erase") {
            for (const h of op.handles as string[]) { this.dsm.entities = this.dsm.entities.filter((e) => e.h !== h); erased.push(h); }
            results.push({ op: op.op, ok: true });
          } else results.push({ op: op.op, ok: false, error: "unsupported in mock" });
        }
        this.revision++;
        setTimeout(() => this.broadcast("doc.changed", { docId: "d1", revision: this.revision, modified, erased }), 20);
        return { results, revision: this.revision };
      }
      default: throw new Error(`Unknown method ${method}`);
    }
  }
}
