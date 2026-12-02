using System;
using System.Collections.Concurrent;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace CadMcp.Addin
{
    /// <summary>
    /// Local JSON-RPC 2.0 server on a Windows named pipe.
    ///  - Pipe name includes the user SID; ACL grants only the current user; CurrentUserOnly set.
    ///  - Frames: 4-byte little-endian length + UTF-8 JSON.
    ///  - First request must be session.hello with the random token written to
    ///    %LOCALAPPDATA%\CadMcp\session.json (file ACL: current user only).
    /// </summary>
    internal sealed class PipeServer : IDisposable
    {
        private const int MaxFrame = 64 * 1024 * 1024;
        private const int MaxClients = 4;
        private readonly RpcHandlers _handlers;
        private readonly CancellationTokenSource _cts = new();
        private readonly ConcurrentDictionary<Guid, Connection> _clients = new();
        private readonly string _token;
        private readonly string _sessionFile;
        // Captured on the main thread in the constructor; the AutoCAD API must not be called from pipe threads.
        private readonly string _acadVersion;

        public string PipeName { get; }
        public int ClientCount => _clients.Count;

        public PipeServer(RpcHandlers handlers)
        {
            _handlers = handlers;
            var sid = WindowsIdentity.GetCurrent().User!.Value;
            PipeName = $"cad-mcp-{sid}";
            _token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32)).ToLowerInvariant();
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CadMcp");
            Directory.CreateDirectory(dir);
            _sessionFile = Path.Combine(dir, "session.json");
            _acadVersion = Autodesk.AutoCAD.ApplicationServices.Core.Application.Version.ToString();
        }

        public void Start()
        {
            WriteSessionFile();
            for (int i = 0; i < MaxClients; i++) _ = Task.Run(() => AcceptLoop(_cts.Token));
            Log.Info($@"listening on \\.\pipe\{PipeName} (session file {_sessionFile})");
        }

        private void WriteSessionFile()
        {
            var json = new JsonObject
            {
                ["pipe"] = $@"\\.\pipe\{PipeName}",
                ["token"] = _token,
                ["pid"] = Environment.ProcessId,
                ["acadVersion"] = _acadVersion,
                ["addinVersion"] = Plugin.Version,
            }.ToJsonString();
            var fi = new FileInfo(_sessionFile);
            using (var fs = fi.Open(FileMode.Create, FileAccess.Write, FileShare.None))
            {
                var bytes = Encoding.UTF8.GetBytes(json);
                fs.Write(bytes, 0, bytes.Length);
            }
            // Restrict to the current user only (no inherited ACEs).
            var sec = new FileSecurity();
            sec.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            sec.AddAccessRule(new FileSystemAccessRule(WindowsIdentity.GetCurrent().User!, FileSystemRights.FullControl, AccessControlType.Allow));
            fi.SetAccessControl(sec);
        }

        private NamedPipeServerStream CreatePipe()
        {
            // Explicit ACL instead of PipeOptions.CurrentUserOnly — .NET rejects the two together
            // ("'pipeSecurity' must be null when 'options' contains 'PipeOptions.CurrentUserOnly'").
            //  - only the current user may connect (protected DACL, no inherited ACEs)
            //  - network logons are denied, so the pipe is not reachable remotely over SMB
            var ps = new PipeSecurity();
            ps.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            ps.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null), PipeAccessRights.FullControl, AccessControlType.Deny));
            ps.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User!, PipeAccessRights.ReadWrite | PipeAccessRights.CreateNewInstance, AccessControlType.Allow));
            return NamedPipeServerStreamAcl.Create(PipeName, PipeDirection.InOut, MaxClients, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous, 1 << 16, 1 << 16, ps);
        }

        private async Task AcceptLoop(CancellationToken ct)
        {
            int failures = 0;
            string? lastError = null;
            while (!ct.IsCancellationRequested)
            {
                NamedPipeServerStream? pipe = null;
                try
                {
                    pipe = CreatePipe();
                    await pipe.WaitForConnectionAsync(ct).ConfigureAwait(false);
                    failures = 0; lastError = null;
                    var conn = new Connection(pipe);
                    _clients[conn.Id] = conn;
                    try { await Serve(conn, ct).ConfigureAwait(false); }
                    finally { _clients.TryRemove(conn.Id, out _); }
                }
                catch (OperationCanceledException) { break; }
                catch (Exception ex)
                {
                    // Back off (250 ms → 30 s) and log each distinct error once, so a persistent
                    // failure can't flood the log or burn CPU.
                    failures++;
                    var sig = ex.GetType().Name + ex.Message;
                    if (sig != lastError) { Log.Error($"pipe accept loop (will retry with backoff)", ex); lastError = sig; }
                    try { await Task.Delay(Math.Min(30_000, 250 * (1 << Math.Min(failures, 7))), ct).ConfigureAwait(false); }
                    catch (OperationCanceledException) { break; }
                    continue;
                }
                finally { try { pipe?.Dispose(); } catch { /* ignore */ } }
            }
        }

        private async Task Serve(Connection conn, CancellationToken ct)
        {
            bool authed = false;
            var inflight = new ConcurrentDictionary<string, CancellationTokenSource>();
            while (!ct.IsCancellationRequested && conn.Pipe.IsConnected)
            {
                var msg = await conn.ReadAsync(ct).ConfigureAwait(false);
                if (msg == null) break;
                var id = msg["id"];
                var method = msg["method"]?.GetValue<string>() ?? "";
                var prm = msg["params"] as JsonObject ?? new JsonObject();

                if (method == "$/cancel")
                {
                    var key = prm["id"]?.ToJsonString();
                    if (key != null && inflight.TryRemove(key, out var c)) c.Cancel();
                    continue;
                }
                if (id == null) continue; // ignore other notifications

                if (!authed)
                {
                    Log.Info($"connection: first message {method}");
                    var tok = method == "session.hello" ? prm["token"]?.GetValue<string>() : null;
                    if (tok != null && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(tok), Encoding.UTF8.GetBytes(_token)))
                    {
                        authed = true;
                        await conn.SendAsync(Result(id, new JsonObject
                        {
                            ["acadVersion"] = _acadVersion,
                            ["addinVersion"] = Plugin.Version,
                            ["protocol"] = 1,
                        })).ConfigureAwait(false);
                        continue;
                    }
                    await conn.SendAsync(Error(id, -32001, "Unauthorized: send session.hello with the session token first.")).ConfigureAwait(false);
                    break; // drop unauthenticated peers
                }

                var key2 = id.ToJsonString();
                var rcts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                inflight[key2] = rcts;
                _ = Task.Run(async () =>
                {
                    Log.Info($"rpc {key2} {method}");
                    try
                    {
                        var result = await _handlers.Dispatch(method, prm, rcts.Token).ConfigureAwait(false);
                        await conn.SendAsync(Result(id, result)).ConfigureAwait(false);
                    }
                    catch (RpcException ex) { await conn.SendAsync(Error(id, ex.Code, ex.Message)).ConfigureAwait(false); }
                    catch (OperationCanceledException) { await conn.SendAsync(Error(id, -32800, "cancelled")).ConfigureAwait(false); }
                    catch (Exception ex) { Log.Error($"rpc {key2} {method} failed", ex); await conn.SendAsync(Error(id, -32603, ex.Message)).ConfigureAwait(false); }
                    finally { inflight.TryRemove(key2, out _); rcts.Dispose(); }
                });
            }
        }

        public void Broadcast(string method, JsonObject payload)
        {
            var msg = new JsonObject { ["jsonrpc"] = "2.0", ["method"] = method, ["params"] = payload };
            foreach (var c in _clients.Values.ToArray()) _ = c.SendAsync(msg);
        }

        private static JsonObject Result(JsonNode id, JsonNode? result) =>
            new() { ["jsonrpc"] = "2.0", ["id"] = id.DeepClone(), ["result"] = result ?? new JsonObject() };
        private static JsonObject Error(JsonNode id, int code, string message) =>
            new() { ["jsonrpc"] = "2.0", ["id"] = id.DeepClone(), ["error"] = new JsonObject { ["code"] = code, ["message"] = message } };

        public void Dispose()
        {
            _cts.Cancel();
            foreach (var c in _clients.Values) c.Dispose();
            try { if (File.Exists(_sessionFile)) File.Delete(_sessionFile); } catch { /* best effort */ }
        }

        private sealed class Connection : IDisposable
        {
            public Guid Id { get; } = Guid.NewGuid();
            public NamedPipeServerStream Pipe { get; }
            private readonly SemaphoreSlim _write = new(1, 1);
            public Connection(NamedPipeServerStream pipe) { Pipe = pipe; }

            public async Task<JsonObject?> ReadAsync(CancellationToken ct)
            {
                var hdr = new byte[4];
                if (!await ReadExact(hdr, ct).ConfigureAwait(false)) return null;
                int len = BitConverter.ToInt32(hdr, 0);
                if (len <= 0 || len > MaxFrame) return null;
                var body = new byte[len];
                if (!await ReadExact(body, ct).ConfigureAwait(false)) return null;
                try { return JsonNode.Parse(body) as JsonObject; } catch (JsonException) { return new JsonObject(); }
            }

            private async Task<bool> ReadExact(byte[] buf, CancellationToken ct)
            {
                int off = 0;
                while (off < buf.Length)
                {
                    int n = await Pipe.ReadAsync(buf.AsMemory(off), ct).ConfigureAwait(false);
                    if (n == 0) return false;
                    off += n;
                }
                return true;
            }

            public async Task SendAsync(JsonObject msg)
            {
                var body = Encoding.UTF8.GetBytes(msg.ToJsonString());
                var hdr = BitConverter.GetBytes(body.Length);
                await _write.WaitAsync().ConfigureAwait(false);
                try
                {
                    if (!Pipe.IsConnected) return;
                    await Pipe.WriteAsync(hdr).ConfigureAwait(false);
                    await Pipe.WriteAsync(body).ConfigureAwait(false);
                    await Pipe.FlushAsync().ConfigureAwait(false);
                }
                catch (IOException) { /* peer went away */ }
                finally { _write.Release(); }
            }

            public void Dispose() { try { Pipe.Dispose(); } catch { /* ignore */ } }
        }
    }

    internal sealed class RpcException : Exception
    {
        public int Code { get; }
        public RpcException(int code, string message) : base(message) { Code = code; }
    }
}
