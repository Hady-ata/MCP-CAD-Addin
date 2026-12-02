/**
 * Configuration from environment variables (set in claude_desktop_config.json or the .mcpb
 * manifest's user_config). Everything security-relevant defaults to the safe option.
 */
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export interface Config {
  /** Directories cad_open_file may read from. Empty = file access disabled. */
  allowedRoots: string[];
  /** Allow cad_propose_edit / cad_apply_edit. Default false. */
  allowWrite: boolean;
  /** Layer globs whose entities are dropped before anything reaches the model. */
  excludeLayers: string[];
  /** Attribute-tag globs whose values are replaced by "[redacted]". */
  redactAttributes: string[];
  /** Upper bound on the text returned by any tool (bytes). */
  maxResultBytes: number;
  /** ODA File Converter executable for offline DWG → DXF. */
  odaConverter?: string;
  /** Connection file / pipe override for the AutoCAD add-in. */
  acadSessionFile: string;
  acadPipe?: string;
  acadToken?: string;
  /** Disable the live AutoCAD connection entirely. */
  acadDisabled: boolean;
  layerStandardFile?: string;
  blockDictionaryFile?: string;
  auditLog: string;
  workDir: string;
}

const list = (v: string | undefined, sep: string | RegExp = delimiter) => (v ?? "").split(sep).map((s) => s.trim()).filter(Boolean);
const bool = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v ?? "");

function appDataDir(): string {
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "CadMcp");
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "CadMcp");
  return join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "cad-mcp");
}

/**
 * CLI: `cad-mcp-server [--allowed-roots <dir> <dir> ...] [--allow-write]` — used by the .mcpb
 * manifest, where a multi-directory user_config expands into separate arguments.
 */
export function parseArgs(argv: string[]): { roots: string[]; allowWrite?: boolean } {
  const roots: string[] = [];
  let allowWrite: boolean | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--allowed-roots") { while (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) { const v = argv[++i].trim(); if (v) roots.push(v); } }
    else if (argv[i] === "--allow-write") { const v = argv[i + 1]; if (v === "true" || v === "false") { allowWrite = v === "true"; i++; } else allowWrite = true; }
  }
  return { roots, allowWrite };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: string[] = []): Config {
  const app = appDataDir();
  const cli = parseArgs(argv);
  return {
    allowedRoots: [...list(env.CAD_MCP_ALLOWED_ROOTS), ...cli.roots],
    allowWrite: cli.allowWrite ?? bool(env.CAD_MCP_ALLOW_WRITE),
    excludeLayers: list(env.CAD_MCP_EXCLUDE_LAYERS, /[,;]/),
    redactAttributes: list(env.CAD_MCP_REDACT_ATTRIBUTES, /[,;]/),
    maxResultBytes: Number(env.CAD_MCP_MAX_RESULT_BYTES ?? 60_000) || 60_000,
    odaConverter: env.CAD_MCP_ODA_CONVERTER || undefined,
    acadSessionFile: env.CAD_MCP_SESSION_FILE || join(app, "session.json"),
    acadPipe: env.CAD_MCP_PIPE || undefined,
    acadToken: env.CAD_MCP_TOKEN || undefined,
    acadDisabled: bool(env.CAD_MCP_DISABLE_AUTOCAD),
    layerStandardFile: env.CAD_MCP_LAYER_STANDARD || undefined,
    blockDictionaryFile: env.CAD_MCP_BLOCK_DICTIONARY || undefined,
    auditLog: env.CAD_MCP_AUDIT_LOG || join(app, "audit.jsonl"),
    workDir: env.CAD_MCP_WORK_DIR || join(tmpdir(), "cad-mcp"),
  };
}
