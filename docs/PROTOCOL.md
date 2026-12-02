# Add-in ↔ server pipe protocol (v1)

This is the protocol between `server/src/backends/acadClient.ts` (client) and `addin/CadMcp.Addin/PipeServer.cs` (server). `server/tests/mockAddin.ts` is a reference implementation used in tests.

## Transport

- **Pipe:** a Windows named pipe `\\.\pipe\cad-mcp-<user SID>`. It is created with a protected ACL that grants only the current user and denies network logons (so it can't be reached over SMB), and allows at most 4 concurrent clients.
- **Framing:** a 4-byte little-endian length, followed by that many bytes of UTF-8 JSON. Each frame is one JSON-RPC 2.0 message. The add-in caps frames at 64 MB and the server at 256 MB.
- **Discovery:** `%LOCALAPPDATA%\CadMcp\session.json` contains `{pipe, token, pid, acadVersion, addinVersion}`. The file ACL grants only the current user. A new 256-bit token is generated each time the add-in starts (or on `CADMCP_RESTART`), and the file is deleted when AutoCAD exits.
- **Auth:** the first request on a connection must be `session.hello {token, client, protocol}`. The token is compared in constant time. Any other first message gets error `-32001` and the connection is dropped.
- **Cancellation:** the client sends the notification `$/cancel {id}`. The add-in cancels the work if it has not reached AutoCAD's main thread yet.

All handlers run on AutoCAD's main thread from `Application.Idle`, and only while AutoCAD is quiescent (no active command). Requests made while a command is running wait until it ends.

## Methods

| Method | Params | Result |
|---|---|---|
| `session.hello` | `{token, client?, protocol?}` | `{acadVersion, addinVersion, protocol: 1}` |
| `drawing.list` | — | `{documents: [{docId, name, path, active, readOnly}]}` |
| `drawing.extract` | `{docId, part: "meta"}` | `{drawing, layers, blocks, layouts}`: DSM parts (see `server/src/dsm/types.ts`) |
| `drawing.extract` | `{docId, part: "entities", cursor?, pageSize≤20000}` | `{entities: Entity[], nextCursor?}`. The add-in pages through model space, then each paper layout |
| `entity.get` | `{docId, handles: string[]}` | `{entities, missing}` |
| `selection.get` | `{docId}` | `{handles}`: the PICKFIRST set of the active document |
| `selection.set` | `{docId, handles, zoom?}` | `{selected}` |
| `edit.apply` | `{docId, ops: EditOp[], label?}` | `{results: [{op, ok, handles?, error?}], revision}`. All-or-nothing, one transaction, one undo group |
| `ping` | — | `{pong: true}` |

`EditOp` is the discriminated union in `server/src/edits.ts`: `setAttribute`, `setText`, `setLayer`, `setColor`, `move`, `createLayer`, `addLine`, `addPolyline`, `addText` and `erase`. The server validates every op before anything is sent. The add-in still re-checks each op and refuses to run while a command is active (`-32010`) or when the document is read-only (`-32011`).

## Notifications (add-in → server)

| Method | Params | Meaning |
|---|---|---|
| `doc.changed` | `{docId, revision, modified: string[], erased: string[]}` | Top-level model/paper entities changed. Sent debounced (300 ms). The server re-fetches `modified` with `entity.get` and patches its index |
| `doc.closed` | `{docId}` | A document was closed |

## Errors

| Code | Meaning |
|---|---|
| `-32001` | Unauthorized |
| `-32004` | Unknown docId |
| `-32010` | AutoCAD busy |
| `-32011` | Read-only document |
| `-32601` | Unknown method |
| `-32602` | Bad params |
| `-32603` | Internal error |
| `-32800` | Cancelled |
