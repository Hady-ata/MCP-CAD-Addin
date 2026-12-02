# CadMcp AutoCAD add-in

A .NET 8 add-in for **AutoCAD 2025 and 2026**. It exposes the open drawings to `cad-mcp-server` over a local, per-user named pipe. See [docs/PROTOCOL.md](../docs/PROTOCOL.md) for the pipe protocol.

| File | Role |
|---|---|
| `Plugin.cs` | `IExtensionApplication` entry point and the `CADMCP_STATUS` / `CADMCP_RESTART` commands |
| `PipeServer.cs` | Named-pipe JSON-RPC server: user-only ACL, session token, length-prefixed frames, cancellation |
| `MainThread.cs` | Moves every request onto AutoCAD's main thread through its WPF dispatcher |
| `Extractor.cs` | Converts the `Database` into DSM JSON: layers, blocks (with attribute tags and dynamic-block names), entities, layouts and viewports, xdata |
| `ChangeTracker.cs` | Database events → debounced `doc.changed` notifications (handles plus a revision number) |
| `RpcHandlers.cs` | Method table, selection get/set, zoom-to |
| `EditExecutor.cs` | Typed edit operations in one transaction under one document lock, so the whole batch is undone with a single `U` |

## Build and install

**Build** (Windows, or Linux with the .NET 8 SDK):

```bash
dotnet build CadMcp.Addin/CadMcp.Addin.csproj -c Release
```

**Install as an autoload bundle** (Windows), then restart AutoCAD:

```powershell
powershell -ExecutionPolicy Bypass -File install-bundle.ps1
```

To load it just once instead, run `NETLOAD` in AutoCAD and select `CadMcp.Addin.dll`.

If AutoCAD shows a security warning (`SECURELOAD`), either add the bundle folder to *Trusted Locations* or sign the DLL.

## Older AutoCAD versions (2021–2024)

Those versions run .NET Framework 4.8. To support them:

1. Set `<TargetFramework>net48</TargetFramework>`.
2. Reference `AutoCAD.NET` 24.x.
3. Replace `NamedPipeServerStreamAcl.Create(...)` with `new NamedPipeServerStream(..., pipeSecurity)`.
4. Replace `Convert.ToHexString` with `BitConverter.ToString(...).Replace("-", "")`.
5. Set `SeriesMin` in `PackageContents.xml` to the oldest version you need.

## Verification status

- The add-in **compiles cleanly** (0 warnings) against Autodesk's `AutoCAD.NET` 25.0.1 reference assemblies.
- The server's side of the protocol is covered by `server/tests/acad.test.ts`, which runs against a mock add-in.
- The add-in itself **has not been run inside AutoCAD yet**. Before relying on it, check these in a real session:
  - extraction of large drawings
  - `doc.changed` notifications during edits
  - `edit.apply` undo grouping
  - selection and zoom on multi-document setups
