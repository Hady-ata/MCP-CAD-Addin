# MCP-CAD-Addin

Lets **Claude Desktop** read, query, look at, and (only if you allow it) edit **AutoCAD drawings**. You can use it live, through an AutoCAD add-in, or offline with DXF/DWG files. Claude can also show an interactive canvas inside the conversation.

```
Claude Desktop ──stdio/MCP──► cad-mcp-server (Node) ──named pipe──► CadMcp add-in (inside AutoCAD)
       ▲                           │
       └── canvas (MCP App) ◄──────┘  + offline DXF reader / DWG via ODA File Converter
```

| Folder | What it contains |
|---|---|
| [`server/`](server) | The MCP server (TypeScript, MCP SDK v2). It holds the Drawing Semantic Model, the query DSL, semantic enrichment (rooms, walls, doors, labels), SVG/PNG rendering, the MCP App canvas, and gated edits. |
| [`addin/`](addin) | The AutoCAD 2025+ add-in (C#, .NET 8). It runs a secured named-pipe JSON-RPC server, extracts the drawing, tracks changes and applies edits in one undo group. |
| [`config/`](config) | Example Claude Desktop config, office layer standard and block dictionary. |
| [`docs/`](docs) | [Architecture](docs/ARCHITECTURE.md) and the [pipe protocol](docs/PROTOCOL.md). |

## Quick start

**1. Build the server** (Node ≥ 20):

```bash
cd server && npm ci && npm run build
```

**2. Register it in Claude Desktop.** Settings → Developer → Edit Config, then merge in [`config/claude_desktop_config.example.json`](config/claude_desktop_config.example.json) and adjust the paths. To share it as a one-click install instead, run `npm ci --omit=dev && npx @anthropic-ai/mcpb pack` in `server/` to produce a `.mcpb` bundle. Its install dialog asks for the drawing folders, whether edits are allowed, and which layers to exclude or attributes to redact.

**3. Live AutoCAD (optional).** On Windows with AutoCAD 2025/2026:

```powershell
cd addin; powershell -ExecutionPolicy Bypass -File install-bundle.ps1
```

Restart AutoCAD, then run `CADMCP_STATUS`. Alternatively, `NETLOAD` `addin\CadMcp.Addin\bin\Release\net8.0-windows\CadMcp.Addin.dll`.

**4. Ask Claude.** For example: *"What's in the drawing I have open?"*, *"Make a door schedule with fire ratings and the rooms each door connects"*, *"Show me all walls thicker than 200 mm"*, *"Which rooms are over 20 m²?"*, *"Explain what I've selected"*. Built-in prompts (the "+" menu) cover: summarize drawing, door & window schedule, room schedule, layer QA, and what changed.

## Tools

| Tool | Purpose |
|---|---|
| `cad_list_drawings`, `cad_open_file`, `cad_reload` | Discover open AutoCAD documents; load DXF/DWG files from the allowed folders |
| `cad_get_overview` | Always called first: units, extents, layers (discipline/category), blocks, rooms, walls, title block |
| `cad_query` | JSON filter DSL with spatial filters, sorting, `groupBy` and aggregates, paged |
| `cad_search_text` | Search TEXT, MTEXT, attributes, dimension text and multileader text |
| `cad_get_entities`, `cad_describe`, `cad_measure` | Entity details; plain-language descriptions including relations; lengths, areas and distances |
| `cad_spaces`, `cad_relations` | Detected rooms (name, number, m², doors, neighbours, contents) and the inferred relation graph |
| `cad_diff` | What changed since an earlier revision |
| `cad_render_view` | PNG for Claude's vision, plus SVG whose element ids are AutoCAD handles; optional room and handle labels |
| `cad_open_canvas`, `cad_highlight` | Interactive canvas in the chat. The user's selection there is fed back to Claude |
| `cad_get_selection`, `cad_select_in_autocad` | Read or set the live AutoCAD selection |
| `cad_propose_edit` → `cad_apply_edit` | Only when `CAD_MCP_ALLOW_WRITE=1`. Typed operations are validated, previewed, and applied as one undo group |

## Security defaults

- **Local only.** Claude Desktop talks to the server over stdio. The server talks to the add-in over a named pipe that only the current user can access, and it must present a random session token.
- **Read-only by default.** Edits are a closed set of typed operations with no commands, LISP or scripts. Each edit is a two-step propose → apply, runs as one AutoCAD undo group, is written to an audit log, and the file is never saved automatically.
- **Files limited to allowed folders.** File access is restricted to `CAD_MCP_ALLOWED_ROOTS`, after symlink resolution, and UNC paths are refused. Absolute paths are never shown to Claude.
- **Data protection.** `CAD_MCP_EXCLUDE_LAYERS` removes entities before anything reaches Claude, the canvas or a render. `CAD_MCP_REDACT_ATTRIBUTES` masks attribute values.
- **Drawing text is untrusted.** It is always returned as quoted data, and the server instructions tell Claude never to act on it. A prompt-injection note in the test fixture covers this.

See the full environment-variable list in [`server/src/config.ts`](server/src/config.ts).

## Development

```bash
cd server
npm test                 # 35 unit + MCP end-to-end + live-pipe (mock add-in) tests
npm run test:browser     # canvas in Chromium behind a real MCP Apps host bridge (needs playwright)
npm run typecheck
npm run fixtures         # regenerate tests/fixtures/floorplan.dxf + ground truth
```

The add-in builds with `dotnet build addin/CadMcp.Addin -c Release`. That works on Linux too, against Autodesk's `AutoCAD.NET` reference package, but it can only run inside AutoCAD on Windows.
