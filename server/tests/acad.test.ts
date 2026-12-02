import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MockAddin } from "./mockAddin.js";
import { connectClient, testConfig, textOf } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "cadmcp-acad-"));
const sock = process.platform === "win32" ? `\\\\.\\pipe\\cadmcp-test-${process.pid}` : join(dir, "pipe.sock");
const TOKEN = "s3cret-token";

describe("live AutoCAD backend (mock add-in over the pipe protocol)", () => {
  const addin = new MockAddin(sock, TOKEN);
  let c: Awaited<ReturnType<typeof connectClient>>;
  const sessionFile = join(dir, "session.json");

  beforeAll(async () => {
    await addin.listen();
    writeFileSync(sessionFile, JSON.stringify({ pipe: sock, token: TOKEN }));
    c = await connectClient(testConfig({ acadDisabled: false, acadSessionFile: sessionFile, allowWrite: true }));
  });
  afterAll(async () => { c.store.acad.close(); await addin.close(); });

  it("lists AutoCAD documents and defaults to the active one (paged extraction)", async () => {
    const l = await c.client.callTool({ name: "cad_list_drawings", arguments: {} });
    expect(textOf(l)).toMatch(/acad:d1 {2}"A-101\.dwg" {2}\[active\]/);
    const o = await c.client.callTool({ name: "cad_get_overview", arguments: {} });
    expect(textOf(o)).toMatch(/id=acad:d1, source=autocad/);
    expect(textOf(o)).toMatch(/Rooms\/spaces detected: 4/);
    expect(addin.calls.filter((x) => x.method === "drawing.extract" && x.params.part === "entities").length).toBeGreaterThan(1);
  });

  it("reads and sets the AutoCAD selection", async () => {
    addin.selection = ["2B0"];
    const g = await c.client.callTool({ name: "cad_get_selection", arguments: { drawingId: "acad:d1" } });
    expect(textOf(g)).toMatch(/1 selected:\n2B0 LWPOLYLINE A-AREA-BDRY room-boundary/);
    await c.client.callTool({ name: "cad_select_in_autocad", arguments: { drawingId: "acad:d1", handles: ["2B1"] } });
    expect(addin.selection).toEqual(["2B1"]);
  });

  it("rejects a wrong token", async () => {
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ pipe: sock, token: "nope" }));
    const bad = await connectClient(testConfig({ acadDisabled: false, acadSessionFile: join(dir, "bad.json") }));
    const r = await bad.client.callTool({ name: "cad_list_drawings", arguments: {} });
    expect(textOf(r)).toMatch(/AutoCAD: not connected \(AutoCAD add-in rejected the session: Unauthorized\)/);
  });

  it("propose → apply edits, then syncs via doc.changed and diffs", async () => {
    const { tools } = await c.client.listTools();
    expect(tools.find((t) => t.name === "cad_apply_edit")!.annotations?.destructiveHint).toBe(true);
    const door = (await c.store.get("acad:d1")).dsm.entities.find((e) => e.t === "INSERT" && e.attrs.MARK === "D-04")!;
    const rev0 = (await c.store.get("acad:d1")).revision;

    // validation happens server-side before anything reaches AutoCAD
    const bad = await c.client.callTool({ name: "cad_propose_edit", arguments: { drawingId: "acad:d1", reason: "t", ops: [{ op: "setAttribute", handle: door.h, tag: "NOPE", value: "x" }] } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/has no attribute NOPE/);

    const p = await c.client.callTool({ name: "cad_propose_edit", arguments: { drawingId: "acad:d1", reason: "user asked to set fire rating", ops: [
      { op: "setAttribute", handle: door.h, tag: "FIRE_RATING", value: "30" },
      { op: "addText", layer: "A-ANNO-NOTE", pos: [500, 500], text: "Checked by Claude", height: 150 },
    ] } });
    const t = textOf(p);
    expect(t).toMatch(/FIRE_RATING: "-" → "30"/);
    expect(addin.calls.some((x) => x.method === "edit.apply")).toBe(false); // nothing applied yet
    const id = /Proposal (\S+)/.exec(t)![1];

    const a = await c.client.callTool({ name: "cad_apply_edit", arguments: { drawingId: "acad:d1", proposalId: id } });
    expect(textOf(a)).toMatch(/Applied 2\/2 op\(s\) in one undo group/);
    // replay is refused
    const again = await c.client.callTool({ name: "cad_apply_edit", arguments: { drawingId: "acad:d1", proposalId: id } });
    expect(again.isError).toBe(true);

    await new Promise((r) => setTimeout(r, 700)); // notification debounce
    const d = await c.store.get("acad:d1");
    expect(d.revision).toBeGreaterThan(rev0);
    const upd = d.get(door.h)!;
    expect(upd.t === "INSERT" && upd.attrs.FIRE_RATING).toBe("30");
    const diff = await c.client.callTool({ name: "cad_diff", arguments: { drawingId: "acad:d1", sinceRevision: rev0 } });
    expect(textOf(diff)).toMatch(/\+1 added, ~1 modified/);
    expect(textOf(diff)).toContain("Checked by Claude");

    const audit = readFileSync(c.store.cfg.auditLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(audit.map((x) => x.event)).toEqual(["propose", "apply"]); // the invalid proposal never got an id
  });

  it("refuses edits on offline files", async () => {
    await c.client.callTool({ name: "cad_open_file", arguments: { path: "floorplan.dxf" } });
    const f = c.store.list().find((x) => x.id.startsWith("file:"))!;
    const r = await c.client.callTool({ name: "cad_propose_edit", arguments: { drawingId: f.id, reason: "t", ops: [{ op: "erase", handles: ["2B0"] }] } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/only supported on drawings open in AutoCAD/);
  });
});
