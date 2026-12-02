/**
 * Block-name → semantic type dictionary. Extend via CAD_MCP_BLOCK_DICTIONARY (JSON:
 * { "entries": [{ "pattern": "^MY-DR-", "type": "door" }] }) — learned mappings are also stored there.
 */
import { readFileSync } from "node:fs";
import type { BlockDef } from "../dsm/types.js";

const BUILTIN: [RegExp, string][] = [
  [/door|\bdr[-_ ]?\d|^dr[-_]|porte|tuer/i, "door"],
  [/window|^win[-_]|\bwdw|glaz|fenetre/i, "window"],
  [/\b(wc|toilet|wc[-_]|lavatory|urinal)|^wc/i, "toilet"],
  [/sink|basin|lav[-_]/i, "sink"],
  [/shower|bath(tub)?/i, "bath"],
  [/chair|seat|stool/i, "chair"],
  [/desk|workstation|wkst/i, "desk"],
  [/table|tbl/i, "table"],
  [/sofa|couch|armchair/i, "sofa"],
  [/\bbed\b|^bed/i, "bed"],
  [/cabinet|shelf|locker|wardrobe|casework/i, "casework"],
  [/col(umn)?[-_ ]|^col|pillar/i, "column"],
  [/grid[-_ ]?(bubble|head|tag)|^grid|axis[-_]?tag/i, "grid-bubble"],
  [/north|n[-_]?arrow/i, "north-arrow"],
  [/title|ttlb|border|sheet[-_]?frame/i, "title-block"],
  [/stair|^st[-_]?\d/i, "stair"],
  [/lift|elevator/i, "elevator"],
  [/light|lum(inaire)?|fixture|lite/i, "light-fixture"],
  [/socket|recept|outlet|power[-_]?point/i, "power-outlet"],
  [/switch|sw[-_]/i, "switch"],
  [/sprinkler|spk/i, "sprinkler"],
  [/smoke|detector|det[-_]/i, "detector"],
  [/valve|vlv/i, "valve"],
  [/diffuser|grille|vav|ahu|fcu/i, "hvac-terminal"],
  [/section[-_]?(mark|tag)|sect[-_]?tag|elev(ation)?[-_]?(mark|tag)|callout/i, "callout"],
  [/room[-_]?(tag|label)|space[-_]?tag|rm[-_]?tag/i, "room-tag"],
  [/door[-_]?tag|dr[-_]?tag/i, "door-tag"],
  [/rev(ision)?[-_]?(tri|cloud|tag)/i, "revision-tag"],
  [/tree|plant|shrub/i, "planting"],
  [/car|vehicle|parking/i, "vehicle"],
  [/person|people|human/i, "person"],
];

const ATTR_HINTS: [RegExp, string][] = [
  [/^(DOOR|DR)[-_]?(NO|NUM|MARK|TAG)?$|FIRE_?RATING/i, "door"],
  [/^(WIN|WINDOW)[-_]?(NO|NUM|MARK|TAG)?$|GLAZING/i, "window"],
  [/^(ROOM|RM)[-_]?(NO|NUM|NAME|NUMBER)$|^ROOM$/i, "room-tag"],
  [/^(SHEET|DWG)[-_]?(NO|NUM|TITLE)|^DRAWN|^CHECKED|^PROJECT/i, "title-block"],
  [/^GRID/i, "grid-bubble"],
];

export class BlockClassifier {
  private custom: [RegExp, string][] = [];
  constructor(file?: string) {
    if (file) {
      const cfg = JSON.parse(readFileSync(file, "utf8")) as { entries?: { pattern: string; flags?: string; type: string }[] };
      for (const e of cfg.entries ?? []) this.custom.push([new RegExp(e.pattern, e.flags ?? "i"), e.type]);
    }
  }

  classify(b: BlockDef): { type?: string; conf: number; evidence?: string } {
    if (b.name.startsWith("*")) return { conf: 0 }; // anonymous (dims, hatches, dynamic variants)
    for (const [re, t] of this.custom) if (re.test(b.name)) return { type: t, conf: 0.95, evidence: `custom dictionary /${re.source}/` };
    // Tag-specific checks run first: "DOOR-TAG" is a tag, not a door.
    for (const t of ["room-tag", "door-tag", "callout", "revision-tag", "grid-bubble", "title-block"]) {
      const hit = BUILTIN.find(([re, ty]) => ty === t && re.test(b.name));
      if (hit) return { type: t, conf: 0.85, evidence: `block name matches /${hit[0].source}/` };
    }
    for (const [re, t] of BUILTIN) if (re.test(b.name)) return { type: t, conf: 0.8, evidence: `block name matches /${re.source}/` };
    for (const tag of b.attrTags) for (const [re, t] of ATTR_HINTS) if (re.test(tag)) return { type: t, conf: 0.6, evidence: `attribute tag ${tag}` };
    return { conf: 0 };
  }
}
