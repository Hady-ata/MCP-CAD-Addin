/**
 * Layer-name classification. Ships with AIA/NCS (US National CAD Standard) parsing,
 * ISO 13567-style prefixes, and keyword fallbacks for office-specific names. Offices can add
 * their own rules via a JSON file (CAD_MCP_LAYER_STANDARD) — see config/layer-standard.example.json.
 */
import { readFileSync } from "node:fs";

export interface LayerClass { discipline?: string; category?: string; status?: string; standard?: string }

export interface LayerRule { pattern: string; flags?: string; discipline?: string; category?: string }

const NCS_DISCIPLINE: Record<string, string> = {
  A: "Architectural", B: "Geotechnical", C: "Civil", D: "Process", E: "Electrical", F: "Fire Protection",
  G: "General", H: "Hazardous Materials", I: "Interiors", L: "Landscape", M: "Mechanical", O: "Operations",
  P: "Plumbing", Q: "Equipment", R: "Resource", S: "Structural", T: "Telecommunications", V: "Survey/Mapping",
  W: "Distributed Energy", X: "Other Disciplines", Z: "Contractor/Shop Drawings",
};

/** NCS major group → normalized category. */
const NCS_MAJOR: Record<string, string> = {
  WALL: "walls", DOOR: "doors", GLAZ: "windows", WIND: "windows", FURN: "furniture", FLOR: "floor", CLNG: "ceiling",
  ROOF: "roof", COLS: "columns", GRID: "grid", ANNO: "annotation", DIMS: "dimensions", AREA: "areas", EQPM: "equipment",
  STRS: "stairs", ELEV: "elevators", CASE: "casework", FIXT: "fixtures", PFIX: "plumbing-fixtures", SITE: "site",
  BEAM: "beams", FNDN: "foundations", SLAB: "slabs", LITE: "lighting", POWR: "power", DUCT: "ductwork", HVAC: "hvac",
  PIPE: "piping", SPKL: "sprinklers", DETL: "details", SYMB: "symbols", IDEN: "identification", TTLB: "title-block",
  PATT: "hatch", HTCH: "hatch", TEXT: "annotation", NOTE: "annotation", REVS: "revisions", SECT: "sections", ELEV_: "elevations",
};

const KEYWORDS: [RegExp, string][] = [
  [/wall|mur|جدار/i, "walls"], [/door|porte|tuer|باب/i, "doors"], [/window|glaz|fenetre|نافذ/i, "windows"],
  [/furn|mobil|اثاث/i, "furniture"], [/dim/i, "dimensions"], [/grid|axis|axes/i, "grid"], [/col(umn)?s?\b|colonne/i, "columns"],
  [/stair|escal/i, "stairs"], [/text|txt|anno|note|label|tag/i, "annotation"], [/hatch|patt|fill/i, "hatch"],
  [/room|space|\barea|zone|(^|[-_ ])iden([-_ ]|$)/i, "areas"], [/title|ttlb|border|frame|sheet/i, "title-block"], [/viewport|vport|defpoints/i, "non-plot"],
  [/light|lite|lum/i, "lighting"], [/power|socket|recept/i, "power"], [/duct|hvac/i, "hvac"], [/pipe|plumb|sanit|drain/i, "piping"],
  [/sprink|spkl|fire/i, "fire-protection"], [/beam/i, "beams"], [/slab/i, "slabs"], [/found|footing/i, "foundations"],
  [/equip|eqpm/i, "equipment"], [/ceil|clng/i, "ceiling"], [/roof/i, "roof"], [/site|landsc/i, "site"],
];

export class LayerClassifier {
  private rules: { re: RegExp; discipline?: string; category?: string }[] = [];

  constructor(customFile?: string) {
    if (customFile) {
      const cfg = JSON.parse(readFileSync(customFile, "utf8")) as { rules?: LayerRule[] };
      for (const r of cfg.rules ?? []) this.rules.push({ re: new RegExp(r.pattern, r.flags ?? "i"), discipline: r.discipline, category: r.category });
    }
  }

  classify(name: string): LayerClass {
    for (const r of this.rules) if (r.re.test(name)) return { discipline: r.discipline, category: r.category, standard: "custom" };
    if (name === "0") return { category: "default" };
    if (/^defpoints$/i.test(name)) return { category: "non-plot" };

    // NCS: D-MMMM[-mmmm[-mmmm]][-S]   (discipline may be 1 or 2 chars, e.g. "AD-WALL")
    const ncs = /^([A-Z])([A-Z])?[-_]([A-Z0-9]{4})(?:[-_]([A-Z0-9]{4}))?(?:[-_]([A-Z0-9]{4}))?(?:[-_]([NEDFTMX]))?$/i.exec(name);
    if (ncs && NCS_DISCIPLINE[ncs[1].toUpperCase()]) {
      const major = ncs[3].toUpperCase();
      const minor = ncs[4]?.toUpperCase();
      let category: string | undefined = NCS_MAJOR[major];
      // For generic majors (ANNO, DETL, SYMB) the minor group is the more specific signal.
      if ((major === "ANNO" || major === "DETL" || major === "SYMB") && minor && NCS_MAJOR[minor]) category = NCS_MAJOR[minor];
      if (major === "AREA" || minor === "IDEN" || minor === "ROOM" || minor === "AREA") category = "areas";
      category ??= this.keyword(name);
      const status = ncs[6] ? ({ N: "new", E: "existing", D: "demolish", F: "future", T: "temporary", M: "move", X: "not-in-contract" } as Record<string, string>)[ncs[6].toUpperCase()] : undefined;
      return { discipline: NCS_DISCIPLINE[ncs[1].toUpperCase()], category, status, standard: "NCS" };
    }

    // ISO 13567 style: agent(2) + element(6) ...  e.g. "A-210---" ; rarely used, do discipline only
    const iso = /^([A-Z])[A-Z0-9-]?[-_ ]?(\d{2,3})/.exec(name);
    const discipline = iso && NCS_DISCIPLINE[iso[1]] ? NCS_DISCIPLINE[iso[1]] : undefined;
    return { discipline, category: this.keyword(name), standard: discipline ? "ISO13567?" : undefined };
  }

  private keyword(name: string): string | undefined {
    for (const [re, cat] of KEYWORDS) if (re.test(name)) return cat;
    return undefined;
  }
}
