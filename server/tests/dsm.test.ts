import { describe, it, expect } from "vitest";
import { readDxf, plainMText } from "../src/backends/dxfReader.js";
import { polylineArea, polylineLength, tessBulge, entityArea } from "../src/dsm/geom.js";
import { runQuery, aggregate, QueryError } from "../src/dsm/query.js";
import { describeEntity } from "../src/semantic/describe.js";
import { overview } from "../src/semantic/overview.js";
import { LayerClassifier } from "../src/semantic/layerStandards.js";
import { loadFloorplan, TRUTH } from "./helpers.js";

describe("DXF reader", () => {
  const d = loadFloorplan();
  it("reads header units and layers", () => {
    expect(d.dsm.drawing.units).toBe("mm");
    expect(d.dsm.drawing.unitsToMeters).toBe(0.001);
    expect(d.layers.get("A-WALL")?.count).toBe(10);
  });
  it("reads block references with attributes", () => {
    const doors = d.dsm.entities.filter((e) => e.t === "INSERT" && e.block === "DOOR-SGL-900");
    expect(doors).toHaveLength(4);
    expect(doors.map((e) => e.t === "INSERT" && e.attrs.MARK).sort()).toEqual(["D-01", "D-02", "D-03", "D-04"]);
    expect(d.blocks.get("DOOR-SGL-900")?.attrTags).toEqual(["MARK", "FIRE_RATING"]);
  });
  it("strips MTEXT formatting", () => {
    expect(plainMText("{\\fArial|b1;MEETING} 1.02")).toBe("MEETING 1.02");
    expect(plainMText("OFFICE\\P1.01")).toBe("OFFICE\n1.01");
    expect(plainMText("\\H2.5x;%%c50 \\S1/2;")).toBe("Ø50 1/2");
  });
  it("reads hatch boundaries, dimensions and paper space", () => {
    const h = d.get("2C0");
    expect(h?.t).toBe("HATCH");
    expect(entityArea(h!)).toBeCloseTo(5750 * 4750, 0);
    const dim = d.get("3D0");
    expect(dim?.t === "DIMENSION" && dim.measurement).toBe(12000);
    expect(d.dsm.entities.filter((e) => e.space === "paper")).toHaveLength(1);
    expect(d.dsm.layouts[0].name).toBe("A-101 Ground Floor");
    expect(d.dsm.layouts[0].viewports[0].scale).toBeCloseTo(0.02);
  });
  it("rejects non-DXF input", () => {
    expect(() => readDxf(Buffer.from("hello\nworld\n"), { id: "x", name: "x" })).toThrow();
  });
});

describe("geometry", () => {
  it("bulged polyline: semicircle", () => {
    // 0,0 → 2,0 with bulge 1 (180° CCW) then back straight: half-disc radius 1
    expect(Math.abs(polylineArea([[0, 0], [2, 0]], [1, 0]))).toBeCloseTo(Math.PI / 2, 6);
    expect(polylineLength([[0, 0], [2, 0]], [1, 0], false)).toBeCloseTo(Math.PI, 6);
    const pts = tessBulge([0, 0], [2, 0], 1, 0.001);
    const mid = pts[Math.floor(pts.length / 2)];
    expect(mid[1]).toBeLessThan(-0.99); // CCW from (0,0) to (2,0) passes below the chord
  });
});

describe("semantics (ground truth)", () => {
  const d = loadFloorplan();
  it("detects rooms with correct numbers and areas", () => {
    expect(d.dsm.spaces).toHaveLength(TRUTH.rooms.length);
    for (const r of TRUTH.rooms) {
      const s = d.dsm.spaces.find((x) => x.number === r.number);
      expect(s, r.number).toBeDefined();
      expect(s!.name).toContain(r.name);
      expect(s!.areaM2).toBeCloseTo(r.areaM2, 1);
    }
  });
  it("classifies blocks", () => {
    const count = (sem: string) => d.dsm.entities.filter((e) => e.sem === sem).length;
    expect(count("door")).toBe(TRUTH.doors.total);
    expect(count("window")).toBe(TRUTH.windows);
    expect(count("desk")).toBe(TRUTH.desks);
    expect(count("chair")).toBe(TRUTH.chairs);
  });
  it("connects doors to the rooms they open onto", () => {
    for (const [mark, rooms] of Object.entries(TRUTH.doorConnections as Record<string, string[]>)) {
      const door = d.dsm.entities.find((e) => e.t === "INSERT" && e.attrs.MARK === mark)!;
      const adj = d.dsm.relations.filter((r) => r.type === "adjacent" && r.from === door.h).map((r) => d.dsm.spaces.find((s) => s.id === r.to)!.number).sort();
      expect(adj, mark).toEqual([...rooms].sort());
    }
  });
  it("detects wall pairs with thickness", () => {
    const th = new Set(d.walls.map((w) => Math.round(w.thickness)));
    expect(th).toEqual(new Set([100, 200]));
  });
  it("hosts doors in walls and describes them", () => {
    const door = d.dsm.entities.find((e) => e.t === "INSERT" && e.attrs.MARK === "D-01")!;
    const txt = describeEntity(door, d);
    expect(txt).toContain("hosted in wall");
    expect(txt).toMatch(/opens onto OFFICE/);
    expect(txt).toMatch(/opens onto OPEN PLAN/);
  });
  it("overview mentions title block and rooms", () => {
    const o = overview(d).text;
    expect(o).toContain('SHEET_NO="A-101"');
    expect(o).toMatch(/Rooms\/spaces detected: 4/);
  });
  it("NCS layer parsing", () => {
    const lc = new LayerClassifier();
    expect(lc.classify("A-WALL-FULL")).toMatchObject({ discipline: "Architectural", category: "walls" });
    expect(lc.classify("G-ANNO-TTLB")).toMatchObject({ category: "title-block" });
    expect(lc.classify("E-LITE-CLNG-N")).toMatchObject({ discipline: "Electrical", category: "lighting", status: "new" });
    expect(lc.classify("CONFIDENTIAL-CLIENT").category).not.toBe("areas");
  });
});

describe("query DSL", () => {
  const d = loadFloorplan();
  it("filters by attribute and aggregates", () => {
    const r = runQuery(d, { where: { sem: "door", "attrs.FIRE_RATING": "60" } });
    expect(r).toHaveLength(2);
    const rows = aggregate(d, runQuery(d, { where: { sem: "door" } }), "attrs.FIRE_RATING", [{ op: "count" }]);
    expect(Object.fromEntries(rows.map((x) => [x["attrs.FIRE_RATING"], x.count]))).toEqual(TRUTH.doors.byFireRating);
  });
  it("supports $or, $regex, numeric ops, spatial", () => {
    expect(runQuery(d, { where: { $or: [{ t: "TEXT" }, { t: "MTEXT" }], text: { $regex: "^open" } } })).toHaveLength(1);
    const walls = runQuery(d, { where: { layer: "A-WALL", lengthM: { $gt: 7 } } });
    expect(walls.every((e) => e.layer === "A-WALL")).toBe(true);
    const inOffice = runQuery(d, { bbox: [[200, 200], [5950, 2950]], bboxMode: "within", where: { sem: "desk" } });
    expect(inOffice).toHaveLength(1);
    const sum = aggregate(d, runQuery(d, { where: { sem: "room-boundary" } }), undefined, [{ op: "sum", field: "areaM2" }]);
    expect(sum[0]["sum(areaM2)"]).toBeCloseTo(86.5, 0);
  });
  it("rejects unknown fields and dangerous regex", () => {
    expect(() => runQuery(d, { where: { nope: 1 } })).toThrow(QueryError);
    expect(() => runQuery(d, { where: { text: { $regex: "(a+)+$" } } })).toThrow(QueryError);
  });
});

describe("config", () => {
  it("parses CLI roots (mcpb multi-directory expansion) and write flag", async () => {
    const { loadConfig, parseArgs } = await import("../src/config.js");
    expect(parseArgs(["--allow-write", "false", "--allowed-roots", "C:/a", "D:/b"])).toEqual({ roots: ["C:/a", "D:/b"], allowWrite: false });
    const cfg = loadConfig({ CAD_MCP_ALLOWED_ROOTS: "/x", CAD_MCP_ALLOW_WRITE: "1", CAD_MCP_EXCLUDE_LAYERS: "A*, B" }, ["--allowed-roots", "/y"]);
    expect(cfg.allowedRoots).toEqual(["/x", "/y"]);
    expect(cfg.allowWrite).toBe(true);
    expect(cfg.excludeLayers).toEqual(["A*", "B"]);
  });
  it("loads office layer and block dictionaries", async () => {
    const { join } = await import("node:path");
    const { BlockClassifier } = await import("../src/semantic/blocks.js");
    const root = join(__dirname, "..", "..", "config");
    expect(new LayerClassifier(join(root, "layer-standard.example.json")).classify("ATA_ARC_WALL_EXT")).toMatchObject({ category: "walls", standard: "custom" });
    expect(new BlockClassifier(join(root, "block-dictionary.example.json")).classify({ name: "ATA_DR_SGL", basePoint: [0, 0], entities: [], attrTags: [], count: 0 }).type).toBe("door");
  });
});
