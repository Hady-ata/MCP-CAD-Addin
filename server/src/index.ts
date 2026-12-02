#!/usr/bin/env node
/**
 * Entry point: MCP over stdio for Claude Desktop.
 * Logs go to stderr only — stdout is the protocol channel.
 */
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { DrawingStore } from "./store.js";
import { EditManager } from "./edits.js";
import { createServer } from "./server.js";

const cfg = loadConfig(process.env, process.argv.slice(2));
const store = new DrawingStore(cfg);
const edits = new EditManager(cfg.auditLog);
store.on("log", (m: string) => process.stderr.write(`[cad-mcp] ${m}\n`));

serveStdio(() => createServer(cfg, store, edits), {
  onerror: (e) => process.stderr.write(`[cad-mcp] ${e.stack ?? e.message}\n`),
});
process.stderr.write(`[cad-mcp] ready (allowedRoots=${cfg.allowedRoots.length}, write=${cfg.allowWrite ? "on" : "off"}, autocad=${cfg.acadDisabled ? "off" : "auto"})\n`);
