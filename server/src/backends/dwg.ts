/**
 * Offline DWG support via the (free) ODA File Converter: DWG → ASCII DXF in a temp dir.
 *   ODAFileConverter <inDir> <outDir> <outVer> <outType> <recurse> <audit> [filter]
 */
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, mkdirSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";

export class DwgUnsupported extends Error {}

export async function convertDwgToDxf(converter: string | undefined, dwgPath: string, workDir: string): Promise<Buffer> {
  if (!converter) {
    throw new DwgUnsupported("Reading DWG files offline needs the ODA File Converter (set CAD_MCP_ODA_CONVERTER), or open the drawing in AutoCAD with the add-in loaded, or save it as DXF.");
  }
  mkdirSync(workDir, { recursive: true });
  const tmp = mkdtempSync(join(workDir, "dwg-"));
  const inDir = join(tmp, "in"), outDir = join(tmp, "out");
  mkdirSync(inDir); mkdirSync(outDir);
  try {
    copyFileSync(dwgPath, join(inDir, basename(dwgPath)));
    await new Promise<void>((resolve, reject) => {
      execFile(converter, [inDir, outDir, "ACAD2018", "DXF", "0", "1", "*.DWG"], { timeout: 120_000, windowsHide: true }, (err) => (err ? reject(new Error(`ODA File Converter failed: ${err.message}`)) : resolve()));
    });
    const out = readdirSync(outDir).find((f) => f.toLowerCase().endsWith(".dxf"));
    if (!out) throw new Error("ODA File Converter produced no DXF output.");
    return readFileSync(join(outDir, out));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
