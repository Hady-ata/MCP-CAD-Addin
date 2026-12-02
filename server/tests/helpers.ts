import { readFileSync, mkdtempSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { readDxf } from "../src/backends/dxfReader.js";
import { Drawing } from "../src/dsm/drawing.js";
import { loadConfig, type Config } from "../src/config.js";
import { createServer } from "../src/server.js";
import { DrawingStore } from "../src/store.js";
import { EditManager } from "../src/edits.js";

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
export const FLOORPLAN = join(FIXTURES, "floorplan.dxf");
export const TRUTH = JSON.parse(readFileSync(join(FIXTURES, "floorplan.truth.json"), "utf8"));

export function loadFloorplan(): Drawing {
  return new Drawing(readDxf(readFileSync(FLOORPLAN), { id: "t1", name: "floorplan.dxf" }));
}

export function testConfig(over: Partial<Config> = {}): Config {
  const tmp = mkdtempSync(join(tmpdir(), "cadmcp-test-"));
  return { ...loadConfig({}), allowedRoots: [FIXTURES], acadDisabled: true, auditLog: join(tmp, "audit.jsonl"), workDir: tmp, ...over };
}

export async function connectClient(cfg: Config) {
  const store = new DrawingStore(cfg);
  const edits = new EditManager(cfg.auditLog);
  const server = createServer(cfg, store, edits);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "0" }, { capabilities: {} });
  await client.connect(ct);
  return { client, server, store, edits };
}

export function textOf(r: { content?: unknown }): string {
  return ((r.content as { type: string; text?: string }[]) ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
}
