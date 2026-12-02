using System;
using Autodesk.AutoCAD.ApplicationServices;
using Autodesk.AutoCAD.EditorInput;
using Autodesk.AutoCAD.Runtime;
using AcApp = Autodesk.AutoCAD.ApplicationServices.Core.Application;

[assembly: ExtensionApplication(typeof(CadMcp.Addin.Plugin))]
[assembly: CommandClass(typeof(CadMcp.Addin.Commands))]

namespace CadMcp.Addin
{
    /// <summary>
    /// Entry point. On load: captures the main-thread dispatcher, starts change tracking and the
    /// local named-pipe server the MCP server connects to. Nothing is exposed on the network.
    /// </summary>
    public sealed class Plugin : IExtensionApplication
    {
        public const string Version = "0.1.0";
        internal static PipeServer? Server { get; private set; }
        internal static ChangeTracker? Changes { get; private set; }

        public void Initialize()
        {
            try
            {
                Log.Info($"Initialize CadMcp {Version} in AutoCAD {AcApp.Version}");
                MainThread.Start();
                AcApp.BeginQuit += OnBeginQuit;
                Changes = new ChangeTracker();
                Changes.Attach();
                Server = new PipeServer(new RpcHandlers(Changes));
                Server.Start();
                Changes.Notify = (method, payload) => Server.Broadcast(method, payload);
                Write($"\nCadMcp {Version}: ready for Claude (pipe {Server.PipeName}). Commands: CADMCP_STATUS, CADMCP_RESTART.\n");
            }
            catch (System.Exception ex)
            {
                Log.Error("Initialize failed", ex);
                Write($"\nCadMcp failed to start: {ex.Message}\n");
            }
        }

        // Stop serving as soon as AutoCAD starts quitting — before documents are torn down — so no
        // queued request can touch a database that is being destroyed.
        private static void OnBeginQuit(object? sender, EventArgs e) => Shutdown("BeginQuit");

        public void Terminate() => Shutdown("Terminate");

        private static bool _shutdown;
        private static void Shutdown(string why)
        {
            if (_shutdown) return;
            _shutdown = true;
            Log.Info($"Shutdown ({why})");
            try { MainThread.Stop(); } catch { /* shutting down */ }
            try { Server?.Dispose(); } catch { /* shutting down */ }
            try { Changes?.Detach(); } catch { /* shutting down */ }
            try { AcApp.BeginQuit -= OnBeginQuit; } catch { /* shutting down */ }
        }

        internal static void Restart()
        {
            Server?.Dispose();
            Server = new PipeServer(new RpcHandlers(Changes!));
            Server.Start();
            Changes!.Notify = (method, payload) => Server.Broadcast(method, payload);
        }

        internal static void Write(string msg)
        {
            try { AcApp.DocumentManager.MdiActiveDocument?.Editor.WriteMessage(msg); } catch { /* no active doc */ }
        }
    }

    public sealed class Commands
    {
        [CommandMethod("CADMCP_STATUS", CommandFlags.Modal)]
        public void Status()
        {
            Editor ed = AcApp.DocumentManager.MdiActiveDocument.Editor;
            var s = Plugin.Server;
            ed.WriteMessage(s == null
                ? "\nCadMcp: not running.\n"
                : $"\nCadMcp {Plugin.Version}: pipe {s.PipeName}, {s.ClientCount} client(s) connected, writes are gated by the MCP server (CAD_MCP_ALLOW_WRITE).\nLog: {Log.FilePath}\n");
        }

        [CommandMethod("CADMCP_RESTART", CommandFlags.Modal)]
        public void Restart()
        {
            Plugin.Restart();
            AcApp.DocumentManager.MdiActiveDocument.Editor.WriteMessage($"\nCadMcp restarted (pipe {Plugin.Server!.PipeName}). A new session token was issued.\n");
        }
    }
}
