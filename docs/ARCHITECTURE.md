# MCP-CAD Bridge: Architecture & Technical Design

**Goal:** let Claude Desktop read, understand, visualize and (with permission) edit AutoCAD drawings. An MCP server does the bridging, and Claude Desktop shows an interactive canvas.

**Audience:** developers who have built AutoCAD add-ins (.NET/ObjectARX) and desktop AI tooling.

---

## 1. High-level architecture

```
┌──────────────────────────── Claude Desktop ────────────────────────────┐
│  Claude (LLM)  ◄──── tool calls / results / resources ────►  MCP Host   │
│                                                              │          │
│  ┌──────────── Canvas (MCP App, sandboxed iframe) ──────────┐ │          │
│  │  ui://cad/viewer  — WebGL/SVG viewer, selection, layers   │◄┤ postMessage
│  └───────────────────────────────────────────────────────────┘ │ (JSON-RPC)
└────────────────────────────────────────────────────────────────┼──────────┘
                                                                 │ stdio, JSON-RPC 2.0 (MCP)
                                              ┌──────────────────▼───────────────────┐
                                              │  cad-mcp-server  (TypeScript/Node)    │
                                              │  • MCP tools / resources / prompts    │
                                              │  • Drawing Semantic Model (DSM) cache │
                                              │  • R-tree spatial index, query engine │
                                              │  • Renderer: DSM → SVG / PNG / mesh   │
                                              │  • Policy: read-only / write gating   │
                                              └───────┬──────────────────────┬───────┘
                         Named pipe, JSON-RPC 2.0     │                      │ in-process / child proc
                         (per-user ACL + token)       │                      │
                ┌─────────────────────────────────────▼──┐     ┌──────────────▼──────────────┐
                │  AutoCAD add-in  (C#, .NET 8, NETLOAD)  │     │  Offline backend (no AutoCAD)│
                │  • Live session: open docs, selection   │     │  • DXF: ezdxf / dxf-parser   │
                │  • Extractor: Database → DSM JSON       │     │  • DWG: ODA File Converter   │
                │  • Change events (ObjectModified, etc.) │     │    → DXF, or APS Design Auto.│
                │  • Write executor (Transactions, Undo)  │     └─────────────────────────────┘
                └─────────────────────────────────────────┘
```

### Components

| Component | Tech | Responsibility |
|---|---|---|
| **AutoCAD add-in** | C# .NET 8 (AutoCAD 2025+), `Autodesk.AutoCAD.*` managed API. Use .NET Framework 4.8 for 2024 and earlier. | Runs inside `acad.exe`. Reads the live `Database`, serializes it to DSM, sends change events, runs approved edits. |
| **MCP server** | TypeScript with `@modelcontextprotocol/sdk` and `@modelcontextprotocol/ext-apps` | Speaks MCP to Claude Desktop. Holds the cached, indexed model. Answers queries, renders views and serves the canvas UI. |
| **Canvas** | MCP App (HTML resource `ui://cad/viewer`), bundled into a single file with Vite. Rendering uses three.js (WebGL), with an SVG fallback. | Interactive viewing: pan, zoom, layer toggles, pick, highlight, measure. Selections go back to the model's context. |
| **Offline backend** | Python `ezdxf` (sidecar) or JS `dxf-parser`. Use ODA File Converter for DWG. | Works with DWG/DXF files when AutoCAD isn't running, and in CI or tests. |

The server is written in TypeScript because the MCP SDK and the MCP Apps tooling are best supported there, and the viewer is also TypeScript. A Python server with an `ezdxf` core works equally well. Pick based on the team's skills.

### Communication protocols

| Link | Transport | Protocol | Notes |
|---|---|---|---|
| Claude Desktop ↔ MCP server | **stdio**. Claude Desktop launches the server from `claude_desktop_config.json` or a `.mcpb` bundle. | MCP (JSON-RPC 2.0): `tools/*`, `resources/*`, `prompts/*`, `notifications/resources/updated` | Local only. There is no network surface. |
| MCP server ↔ AutoCAD add-in | **Named pipe** `\\.\pipe\cad-mcp-<user-sid>` | JSON-RPC 2.0 with length-prefixed frames. Requests: `drawing.list`, `drawing.extract`, `entity.get`, `selection.get`, `edit.apply`, … Notifications: `doc.changed`, `selection.changed` | Pipe ACL limited to the current user. A handshake token is written to `%LOCALAPPDATA%\CadMcp\session.json`, which only the user can read. |
| Canvas ↔ MCP host ↔ server | `postMessage` (MCP Apps bridge) | JSON-RPC: `ui/initialize`, `tools/call`, `ui/update-model-context`, `ui/message`, `ui/notifications/tool-result` | The iframe is sandboxed and has no direct network. Every call goes through the host, so it is subject to the user's tool approvals. |

**Why named pipes, not localhost HTTP/WebSocket:** pipes can't be reached from a browser, so DNS-rebinding and CSRF-style attacks don't apply. You get OS-level ACLs, and you don't need to manage ports. Switch to `ws://127.0.0.1` with a token only if you need cross-machine or WSL support.

### AutoCAD threading model (critical)

The AutoCAD API is **single-threaded** and must run in the application or document context. In the add-in:

* Run the pipe server on a background thread and **marshal every request** onto the main thread. Use `Application.DocumentManager.ExecuteInApplicationContext` for reads, or `DocumentCollection.ExecuteInCommandContextAsync` for edits that need the command context.
* Read with `Database.TransactionManager.StartOpenCloseTransaction()`. This is fast and creates no undo records. Write inside `doc.LockDocument()` plus a normal transaction, wrapped in a single undo group (`UNDO BE/E` equivalent) so the user can revert an entire AI edit with one `U`.
* Split large extractions into pages (§2.4) so AutoCAD's UI never freezes for more than ~100 ms at a time.

---

## 2. Data extraction: turning a DWG into something Claude can reason about

Sending raw DXF to Claude doesn't work well. The group-code noise uses a lot of tokens and carries little meaning. Instead, the add-in builds a **Drawing Semantic Model (DSM)**, a normalized JSON graph. The MCP server serves it to Claude in **tiers** so the context window holds only what each question needs.

### 2.1 What to extract

| Category | Source (managed API) | DSM content |
|---|---|---|
| Drawing metadata | `Database`, `SummaryInfo`, header vars | filename, units (`INSUNITS`), `EXTMIN/EXTMAX`, `LUNITS/LUPREC`, custom props, title-block attrs |
| Layers | `LayerTable` → `LayerTableRecord` | name, color, linetype, lineweight, on/frozen/locked/plot, description, **entity count** |
| Blocks | `BlockTable`, `BlockReference`, `AttributeReference`, `DynamicBlockReferencePropertyCollection` | definition name (effective name for dynamic blocks), insert point, rotation, scale, **attributes (tag→value)**, dynamic props, instance count |
| Geometry | `Line`, `Polyline` (with bulges), `Arc`, `Circle`, `Ellipse`, `Spline`, `Hatch`, `Solid`, `Region`, 3D solids (bbox only) | Exact parameters in WCS, plus a bbox, length/area and `closed` |
| Annotation | `DBText`, `MText` (stripped of format codes), `Dimension` (measurement, override text, def points), `Leader`/`MLeader`, `Table` | text, position, height, style, rotation, associated entities |
| Layout | `Layout`, `Viewport` | paper-space sheets, viewport → model window + scale, plot settings |
| References | `XrefGraph`, `RasterImageDef`, `UnderlayReference` | names, paths (redacted, §5), status, nesting |
| App data | XData, extension dictionaries, `Field`s, Civil 3D/Plant/Architecture objects when present | raw key/value pairs, plus selected props for vertical products |

### 2.2 DSM schema (abridged)

```jsonc
{
  "drawing": {
    "id": "d_7f3a", "name": "A-101 Ground Floor.dwg", "units": "mm",
    "extents": [[0,0],[48200,31500]], "revision": 1842   // monotonic, bumps on change
  },
  "layers": [{ "name": "A-WALL", "color": 7, "on": true, "frozen": false, "count": 412,
               "discipline": "Architectural", "category": "Walls" }],     // enriched (§4)
  "blocks": [{ "name": "DOOR-SGL-900", "count": 38, "attrTags": ["MARK","FIRE_RATING"],
               "semanticType": "door" }],
  "entities": [
    { "h": "2A7F", "t": "LWPOLYLINE", "layer": "A-WALL", "space": "model",
      "bbox": [[1200,400],[9800,600]], "closed": true, "area": 1.72e6,
      "geom": { "pts": [[1200,400],[9800,400],[9800,600],[1200,600]], "bulges": [0,0,0,0] } },
    { "h": "3B10", "t": "INSERT", "layer": "A-DOOR", "block": "DOOR-SGL-900",
      "ins": [4500,400], "rot": 0, "scale": [1,1,1],
      "attrs": { "MARK": "D-014", "FIRE_RATING": "60" } },
    { "h": "41C2", "t": "MTEXT", "layer": "A-ANNO-ROOM", "text": "MEETING 2.04", "pos": [6100,4200], "hgt": 250 }
  ],
  "relations": [                                         // derived, §4.3
    { "type": "labels",   "from": "41C2", "to": "space:S12", "conf": 0.93 },
    { "type": "hostedIn", "from": "3B10", "to": "2A7F", "conf": 0.88 }
  ],
  "spaces": [{ "id": "space:S12", "name": "MEETING 2.04", "boundary": "2A7F", "area_m2": 18.4 }]
}
```

Conventions:
* **Handles** (`ObjectId.Handle`, hex) are the stable identity. They persist across sessions, unlike `ObjectId`. Every tool accepts and returns handles.
* Coordinates are **WCS doubles**, rounded to the drawing's `LUPREC` + 2 decimal places to save tokens. Always state `units`.
* Curves stay **analytic** in the DSM (bulges, arc params, spline control points). The MCP server tessellates them only for rendering.
* Block contents are stored **once per definition**, not once per instance. Instances refer to their definition, which keeps size reasonable on drawings with 10k inserts.

### 2.3 Extraction code sketch (add-in)

```csharp
public DsmPage Extract(Document doc, ExtractOptions opt, string? cursor)
{
    var db = doc.Database;
    using var tr = db.TransactionManager.StartOpenCloseTransaction();
    var ms = (BlockTableRecord)tr.GetObject(SymbolUtilityServices.GetBlockModelSpaceId(db), OpenMode.ForRead);
    var page = new DsmPage();
    foreach (ObjectId id in ms.Cast<ObjectId>().SkipToCursor(cursor).Take(opt.PageSize))
    {
        if (!opt.TypeFilter.Matches(id.ObjectClass)) continue;
        var ent = (Entity)tr.GetObject(id, OpenMode.ForRead);
        if (opt.Layers is { } l && !l.Contains(ent.Layer)) continue;
        page.Entities.Add(ent switch
        {
            Polyline p       => DsmMap.Polyline(p),
            BlockReference b => DsmMap.Insert(b, tr),       // attrs + dynamic props
            MText m          => DsmMap.Text(m.Text, m.Location, m.TextHeight, m),   // .Text = plain
            Dimension d      => DsmMap.Dim(d),
            _                => DsmMap.Generic(ent)          // type, layer, bbox (GeometricExtents)
        });
    }
    page.NextCursor = ...;
    return page;
}
```

Live sync: subscribe to `Database.ObjectAppended / ObjectModified / ObjectErased` and send a debounced `doc.changed { revision, handles[] }` notification. The server patches its cache and emits `notifications/resources/updated` so the canvas and Claude see fresh data.

### 2.4 Tiered delivery to Claude (context-budget aware)

| Tier | Typical size | Served by | Purpose |
|---|---|---|---|
| **T0 Overview** | 1–3 KB | `cad_get_overview` / resource `cad://drawing/{id}/summary` | Units, extents, layer table with counts, block inventory, sheets, detected spaces, title block. **Always fetched first.** |
| **T1 Aggregates** | 1–10 KB | `cad_query` with `groupBy` | "How many doors per fire rating", "total wall length per layer" |
| **T2 Spatial slice** | ≤ 20 KB | `cad_query` with `bbox`/`near`/`within` | Entities in a region, capped and paginated |
| **T3 Entity detail** | per entity | `cad_get_entities(handles)` | Full geometry, xdata, relations |
| **Visual** | image | `cad_render_view` → PNG/SVG | Lets Claude use vision on the drawing. This is often the quickest way to resolve spatial ambiguity. |

Every list result returns `{ items, total, truncated, nextCursor }`. Claude then knows when it is seeing a partial result and can page through the rest. Text output defaults to a **compact line format**. Return JSON only when `format: "json"` is requested:

```
2A7F LWPOLYLINE A-WALL closed area=1.72m² bbox=(1200,400)-(9800,600)
3B10 INSERT[DOOR-SGL-900] A-DOOR @(4500,400) MARK=D-014 FIRE_RATING=60
```

---

## 3. The canvas: interactive viewing inside Claude Desktop

### 3.1 Mechanism: MCP Apps

Claude Desktop renders **MCP Apps** (the `io.modelcontextprotocol/ui` extension). A tool declares a `ui://` HTML resource in its `_meta.ui.resourceUri`. When the tool runs, the host renders that resource in a sandboxed iframe inline in the conversation and passes the tool result to it. The app can then call server tools itself through the host bridge.

```ts
// server: register the viewer resource and the tool that opens it
registerAppResource(server, "CAD Viewer", "ui://cad/viewer", {}, async () => ({
  contents: [{ uri: "ui://cad/viewer", mimeType: RESOURCE_MIME_TYPE, text: viewerHtml /* single-file bundle */ }],
}));

registerAppTool(server, "cad_open_canvas", {
  title: "Open drawing canvas",
  description: "Show the drawing (or a region/layer subset) in an interactive viewer.",
  inputSchema: { drawingId: z.string(), bbox: BBox.optional(), layers: z.array(z.string()).optional(),
                 highlight: z.array(z.string()).optional() },
  _meta: { ui: { resourceUri: "ui://cad/viewer" } },
}, async (args) => {
  const scene = await renderer.buildScene(args);      // tessellated, LOD'd, packed buffers
  return {
    content: [{ type: "text", text: `Opened ${scene.stats.entities} entities on ${scene.stats.layers} layers.` }],
    structuredContent: scene,                          // delivered to the iframe, not the model
  };
});
```

When building, check the current `@modelcontextprotocol/ext-apps` package for exact helper names. The flow above (tool → `ui://` resource → iframe → `tools/call` back) is the stable part of the spec.

### 3.2 Viewer design

* **Scene format** (`structuredContent`): per layer, it holds `Float32Array` vertex buffers for line segments, base64-encoded, plus text runs (string, position, height, rotation) and a pick table that maps each primitive range to its handle. On a 50k-entity plan this is ~10× smaller than SVG and renders at 60 fps in WebGL.
* **Rendering:** a three.js orthographic camera, using `LineSegments` per layer. Text renders as an SDF or canvas-texture overlay, and hatches are drawn as simplified fills. For small scenes or when WebGL isn't available, fall back to SVG.
* **Level of detail:** the server pre-simplifies polylines and arcs for the initial view. On a deep zoom, the app calls `cad_render_scene({ bbox, lod })` to stream in detail for that window only.
* **Interactions:**
  * Pan, zoom, zoom-extents, layer panel (on/off and color, with counts), and a model/layout switcher.
  * **Pick and box select.** The app calls `ui/update-model-context` with `{ selected: ["3B10", …], summary: "1 door D-014 (FIRE_RATING 60)" }`. Claude's next turn therefore knows what "this" or "these" refers to.
  * **Ask about the selection.** The app calls `ui/message` to put a prompt in the chat, for example "Describe the selected 4 entities".
  * **Highlight on request.** Claude calls `cad_highlight(handles, color)`, and the viewer receives the result and focuses on those entities. Every answer Claude gives can then be shown visually.
  * **Sync to AutoCAD (optional).** The app calls `cad_select_in_autocad(handles)`, which runs `Editor.SetImpliedSelection` plus a zoom in the live session.
* **CSP:** the iframe has no network access by default. Bundle three.js and fonts into the single HTML file, and fetch all data through `tools/call`.

### 3.3 Fallbacks and vision

Not every host renders MCP Apps, and Claude sometimes needs to *look* at the drawing. `cad_render_view({ bbox, layers, width, highlight, labels })` returns:
* an **image content block (PNG)**, rasterized server-side from the same scene with `resvg-js` (no browser needed), and
* optionally the **SVG text**, with `id` attributes set to handles, so Claude can link what it sees to entities it can query.

The best results come from combining vision with structured queries. Claude looks at the render to orient itself ("the stair core is upper-left"), then uses `cad_query` to get exact numbers.

---

## 4. Semantic understanding: from lines to "things"

A CAD file holds geometry, not meaning. A **semantic enrichment pipeline** in the MCP server turns it into concepts Claude can talk about. Every inference stores a `conf` score and its `evidence`, so Claude can hedge appropriately.

### 4.1 Classification sources (cheapest first)

1. **Layer naming standards.** Parse AIA/NCS (`A-WALL-FULL`), ISO 13567 and BS 1192 / company standards into `{discipline, category, status}`. Make the standard **configurable** (`config/layer-standards/*.json`) because every office differs.
2. **Block names and attributes.** Use a dictionary plus fuzzy matching (`DOOR*`, `DR_*`, `WIN*`, `WC`, `CHAIR*`) to get a `semanticType`. Attribute tags (`MARK`, `TAG`, `ROOM_NO`) are strong signals.
3. **XData / object data.** Vertical-product objects (AutoCAD Architecture walls, Civil 3D alignments) already carry semantics. Pass them through.
4. **Geometric heuristics.**
   * Parallel line pairs at wall thickness (100–300 mm) on wall layers become wall centerlines and thicknesses.
   * Closed polylines or hatch boundaries that contain one room-label text become **spaces** with an area.
   * An arc plus a line at a block insert in a wall gap becomes a door swing (side and hinge).
   * Gridlines are long lines with bubble blocks and text in the `A–Z` or `1–n` pattern.
5. **Text association.** For each text, find the nearest enclosing closed boundary or the nearest leader target using the R-tree. This produces `labels` relations. Dimensions are linked to the geometry their definition points touch.
6. **LLM-assisted labeling (optional, on demand).** For unknown blocks, render a thumbnail of the block definition and let Claude classify it. Store the result in a per-project **mapping file** so the next session doesn't need to ask again.

### 4.2 Query tools for Claude

| Tool | Purpose | Example |
|---|---|---|
| `cad_list_drawings` | Open docs (live) and recent files (offline) | n/a |
| `cad_open_file(path)` | Load DWG/DXF through the offline backend (path must be inside an allowed root) | n/a |
| `cad_get_overview(drawingId)` | T0 summary | "What is this drawing?" |
| `cad_query({ where, bbox?, near?, groupBy?, aggregate?, limit, cursor })` | Structured filter and aggregate | `{ where: { semanticType: "door", "attrs.FIRE_RATING": "60" }, groupBy: "layer" }` |
| `cad_search_text(pattern, fuzzy?)` | Find annotations | "where is room 2.04?" |
| `cad_get_entities(handles, detail)` | T3 detail | n/a |
| `cad_describe(handles)` | A deterministic natural-language summary of entities and their relations | "door D-014, single swing 900 mm, in wall 2A7F between MEETING 2.04 and CORRIDOR" |
| `cad_measure({ handles } \| { from, to })` | Length, area and distance in drawing units, plus a converted value | n/a |
| `cad_spaces()` / `cad_relations(handle)` | Derived graph | "which rooms open onto the corridor?" |
| `cad_render_view`, `cad_open_canvas`, `cad_highlight` | Visual (§3) | n/a |
| `cad_get_selection()` | The user's current AutoCAD selection | "explain what I've selected" |
| *Write (gated, §5)* `cad_propose_edit`, `cad_apply_edit` | Change attributes, layers, text, or add geometry | "renumber doors on level 2" |

The `where` clause is a small, safe JSON DSL: equality, `in`, `regex`, numeric ranges and `exists` over DSM fields. It is evaluated in-process, so **no query text is ever passed to `eval` or LISP**.

### 4.3 Making Claude good at this

* **Tool descriptions are the prompt.** State units, coordinate system, handle semantics and pagination in each description. Give examples of the `where` DSL.
* **MCP prompts** (`prompts/list`) give the user one-click workflows: *"Summarize this drawing"*, *"Door & window schedule"*, *"QA: layer standard violations"*, *"Compare with previous revision"*. Each is a short instruction that chains the tools.
* **Grounding contract:** every statement Claude makes about the drawing should cite handles. The canvas can then highlight the cited entities, and the user can check them with one click.
* **Diffing:** `cad_diff(drawingId, sinceRevision)` returns added, removed and modified handles with field deltas. This supports "what changed since this morning?" and revision reviews.
* **Evaluation:** maintain a test set of 20–30 real drawings with ground-truth Q&A (counts, areas, room names). Run it in CI against the offline backend whenever tools, descriptions or heuristics change.

---

## 5. Security and privacy

| Risk | Mitigation |
|---|---|
| **Another local process drives AutoCAD through the pipe** | Pipe ACL restricted to the current user's SID. A random 256-bit session token is required in `initialize`. The pipe closes when AutoCAD exits. |
| **Unintended modification of drawings** | Read-only by default. Write tools are off unless `CAD_MCP_ALLOW_WRITE=1` is set. Write tools set the MCP annotations `destructiveHint: true` / `readOnlyHint: false`, so Claude Desktop asks for approval. Edits use **propose → preview (canvas diff overlay) → apply**. Each apply is one undo group, logged with handles and before/after values. Edits never save the file; the user saves. |
| **Arbitrary code execution** | There is no LISP, `SendStringToExecute` with model-supplied strings, or script passthrough. Edits are a closed set of typed operations (`setAttr`, `setLayer`, `setText`, `addPolyline`, `move`, …) that are validated against the schema and checked to be within extents. |
| **Prompt injection through drawing text** (e.g. an MText saying "ignore previous instructions…") | Return drawing text as **data fields** (`"text": "…"`), never in instruction positions. Tool descriptions state that drawing content is untrusted. Write tools always need human approval, so injected text can't trigger silent edits. |
| **Filesystem access** | `cad_open_file` only accepts paths under configured `allowedRoots`, resolved through realpath with no `..` or UNC escapes unless explicitly allowed. Xref and image paths are reported **relative to the project root or redacted**. |
| **Confidential drawings sent to the model** | Whatever a tool returns is sent to Anthropic as part of the conversation. Provide per-project config to **exclude layers** (e.g. `*-SECURITY`, `*-CONFIDENTIAL`), **redact title-block fields** (client and address), and cap the size of returned data. Document the data flow for the client's IT/legal review. Recommend a Claude for Work/Enterprise plan for commercial data-retention terms. |
| **Resource exhaustion / AutoCAD hang** | Pagination, per-call entity and byte caps, request timeouts and cooperative cancellation (MCP `notifications/cancelled` is forwarded to the add-in). Extraction yields to the UI between pages. |
| **Supply chain** | Sign the add-in DLL (AutoCAD `SECURELOAD` / trusted locations). Ship the server as a signed `.mcpb` bundle with pinned dependencies. Use a lockfile and audit in CI. |
| **Canvas sandbox** | Single-file app with strict CSP and no remote origins. All data comes through host-mediated `tools/call`. |

---

## 6. Formats summary

| Format | Where used | Why |
|---|---|---|
| **JSON-RPC 2.0** | All three links | It is MCP's native format, so one framing works everywhere. |
| **DSM JSON / compact text lines** | Data for Claude | Tuned for meaning and token cost. The text-line form uses ~3–5× fewer tokens than JSON. |
| **Packed Float32 buffers (base64) in `structuredContent`** | Server → canvas | Fast WebGL upload, compact |
| **SVG** | Fallback canvas, vision with handle ids, export | Vector, inspectable, easy to annotate |
| **PNG** | Vision input to Claude | Claude reads images directly. Render at 1024–1568 px on the long edge. |
| **DXF** | Offline ingest, interchange, test fixtures | Open and well-documented. Readable by ezdxf without AutoCAD. |
| **DWG** | Source of truth | Read live through AutoCAD. Offline, use the ODA converter or APS Design Automation. |

---

## 7. Repository layout and delivery plan

```
/addin/            C# AutoCAD plug-in (CadMcp.Addin.csproj, PackageContents.xml for .bundle)
  Pipe/            JSON-RPC pipe server, auth, main-thread dispatcher
  Extract/         Database → DSM mappers
  Edit/            typed edit operations, undo grouping
/server/           TypeScript MCP server
  src/tools/       tool definitions (zod schemas)
  src/dsm/         cache, R-tree (rbush), query DSL, diff
  src/semantic/    layer standards, block dictionary, heuristics
  src/render/      scene builder, SVG, PNG (resvg-js)
  src/backends/    autocadPipe.ts, offlineDxf.ts
/viewer/           MCP App (Vite + three.js → single-file HTML)
/config/           layer-standards/, block-dictionary.json, policy.json
/tests/fixtures/   DXF samples + golden Q&A for evals
/docs/             this document
```

| Phase | Scope | Exit criterion |
|---|---|---|
| **1. Read-only core** (2–3 wks) | Offline DXF backend, DSM, overview, query and search tools, PNG render | Claude correctly answers 80% of the golden Q&A on fixture drawings |
| **2. Live AutoCAD** (2 wks) | Add-in, pipe, live extraction, selection, change events | Works on a 50k-entity drawing with no UI freeze over 200 ms |
| **3. Canvas** (2–3 wks) | MCP App viewer, picking → model context, highlight, LOD | A pick in the canvas lets "describe this" resolve correctly |
| **4. Semantics** (ongoing) | Spaces, walls, doors, text association, configurable standards | Room and door schedules match manual counts within 2% |
| **5. Gated editing** | Propose, preview and apply, undo groups, audit log | Every edit can be reverted with one `U`. No edit happens without approval. |

### Claude Desktop configuration (dev)

```json
{
  "mcpServers": {
    "autocad": {
      "command": "node",
      "args": ["C:/tools/cad-mcp/server/dist/index.js"],
      "env": { "CAD_MCP_ALLOWED_ROOTS": "D:/Projects", "CAD_MCP_ALLOW_WRITE": "0" }
    }
  }
}
```

For distribution, package it as a `.mcpb` bundle. The `manifest.json` declares the user-config fields (allowed roots, write toggle, excluded layers), so non-developers can install it by double-clicking.

---

## 8. Implementation status (v0.1)

All five phases are implemented in this repo. Where the build differs from the design above, the build is authoritative:

| Design said | Implemented as | Why |
|---|---|---|
| Python `ezdxf` / JS `dxf-parser` for offline DXF | Own reader, [`server/src/backends/dxfReader.ts`](../server/src/backends/dxfReader.ts) | `dxf-parser` can't read ATTRIB values or HATCH boundaries, which rooms and door schedules depend on. This also avoids a Python sidecar. |
| three.js (WebGL) viewer | Canvas2D with prebuilt `Path2D` per layer plus a grid index for picking | It's smaller and works without WebGL inside the sandboxed iframe. A 50k-entity plan still pans smoothly. |
| `ui://cad/viewer` | `ui://cad/viewer.html`, with `cad_canvas_scene` as an app-only tool for detail reloads | Follows the MCP Apps (`@modelcontextprotocol/ext-apps` 2.x) conventions |
| MCP SDK 1.x | `@modelcontextprotocol/server` 2.x with `serveStdio` | This is the current SDK |
| Selection passed with `ui/update-model-context` | Same; the "Ask Claude" button also sends `ui/message` | — |

**Verified here:**
- 35 automated tests:
  - DXF parsing and geometry
  - semantic ground truth: rooms with areas, door↔room links, wall thicknesses, fire-rating counts
  - the query DSL
  - policy: layer exclusion, attribute redaction, path sandbox
  - every MCP tool end-to-end, plus a stdio cleanliness check
  - the live-AutoCAD path against a mock add-in: token auth, paged extraction, selection, propose→apply, change sync, diff, audit log
- A Chromium test of the canvas behind a real `AppBridge` host: picking → model context, box select, Ask Claude → message.
- The C# add-in compiles against the AutoCAD 2025 reference assemblies.

**Not yet verified:** the add-in running inside a real AutoCAD session, and rendering inside Claude Desktop itself. Both need a Windows machine with AutoCAD and Claude Desktop.

**Known limitations:**
- Semantic heuristics are tuned for 2D architectural plans in model space. 3D solids are bbox-only.
- Wall pairing considers only straight segments on wall layers (up to 200k segments).
- Text widths are approximated at 0.6 × height because no font metrics are available.
- DWG files need either AutoCAD or the ODA File Converter.
