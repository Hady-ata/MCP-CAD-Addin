/**
 * Data-protection policy applied to every DSM before it is indexed — so excluded content can
 * never reach the model, the canvas, or a render.
 */
import { realpathSync, existsSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Config } from "./config.js";
import type { Dsm, Entity } from "./dsm/types.js";
import { globRe } from "./dsm/query.js";

export class PolicyError extends Error {}

export function applyPolicy(dsm: Dsm, cfg: Pick<Config, "excludeLayers" | "redactAttributes" | "allowedRoots">): { excludedEntities: number; redactedValues: number } {
  const ex = cfg.excludeLayers.map(globRe);
  const red = cfg.redactAttributes.map(globRe);
  let excludedEntities = 0, redactedValues = 0;
  const excluded = (layer: string) => ex.some((r) => r.test(layer));
  const scrub = (e: Entity) => {
    if (e.t === "INSERT" && red.length) {
      for (const k of Object.keys(e.attrs)) if (red.some((r) => r.test(k)) && e.attrs[k]) { e.attrs[k] = "[redacted]"; redactedValues++; }
    }
  };
  if (ex.length) {
    const before = dsm.entities.length;
    dsm.entities = dsm.entities.filter((e) => !excluded(e.layer));
    excludedEntities = before - dsm.entities.length;
    for (const b of dsm.blocks) b.entities = b.entities.filter((e) => !excluded(e.layer));
    dsm.layers = dsm.layers.filter((l) => !excluded(l.name));
  }
  dsm.entities.forEach(scrub);
  // Never surface absolute paths: show them relative to an allowed root, or just the file name.
  if (dsm.drawing.path) dsm.drawing.path = displayPath(dsm.drawing.path, cfg.allowedRoots);
  return { excludedEntities, redactedValues };
}

export function displayPath(p: string, roots: string[]): string {
  for (const r of roots) {
    const rel = relative(resolve(r), resolve(p));
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.split(sep).join("/");
  }
  return p.split(/[\\/]/).pop() ?? p;
}

/**
 * Resolve a user/model supplied path and require it to be inside an allowed root (after
 * symlink resolution). Relative paths resolve against the first root.
 */
export function resolveAllowedPath(input: string, roots: string[]): string {
  if (!roots.length) throw new PolicyError("File access is disabled. Set CAD_MCP_ALLOWED_ROOTS to the folders Claude may open drawings from.");
  if (/^\\\\|^\/\//.test(input)) throw new PolicyError("UNC/network paths are not allowed.");
  const candidates = isAbsolute(input) ? [resolve(input)] : roots.map((r) => resolve(r, input));
  for (const c of candidates) {
    if (!existsSync(c)) continue;
    const real = realpathSync(c);
    for (const r of roots) {
      if (!existsSync(r)) continue;
      const rr = realpathSync(r);
      const rel = relative(rr, real);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return real;
    }
    throw new PolicyError(`"${input}" is outside the allowed folders.`);
  }
  throw new PolicyError(`File not found: "${input}" (searched in allowed folders).`);
}
