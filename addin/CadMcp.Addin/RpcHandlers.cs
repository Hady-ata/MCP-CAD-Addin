using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using Autodesk.AutoCAD.ApplicationServices;
using Autodesk.AutoCAD.DatabaseServices;
using Autodesk.AutoCAD.EditorInput;
using Autodesk.AutoCAD.Geometry;
using AcApp = Autodesk.AutoCAD.ApplicationServices.Core.Application;

namespace CadMcp.Addin
{
    /// <summary>JSON-RPC method table. Every handler body runs on AutoCAD's main thread.</summary>
    internal sealed class RpcHandlers
    {
        private readonly ChangeTracker _changes;
        public RpcHandlers(ChangeTracker changes) { _changes = changes; }

        public Task<JsonNode?> Dispatch(string method, JsonObject p, CancellationToken ct) => method switch
        {
            "drawing.list" => On(() => Extractor.ListDocuments(), ct),
            "drawing.extract" => On(() => Extract(p), ct),
            "entity.get" => On(() => Extractor.GetEntities(Doc(p), Strings(p, "handles")), ct),
            "selection.get" => On(() => SelectionGet(p), ct),
            "selection.set" => On(() => SelectionSet(p), ct),
            "edit.apply" => On(() => EditExecutor.Apply(Doc(p), p["ops"] as JsonArray ?? new JsonArray(), _changes), ct),
            "ping" => Task.FromResult<JsonNode?>(new JsonObject { ["pong"] = true }),
            _ => throw new RpcException(-32601, $"Unknown method {method}"),
        };

        private static async Task<JsonNode?> On(Func<JsonNode> f, CancellationToken ct) => await MainThread.Run(f, ct).ConfigureAwait(false);

        private static Document Doc(JsonObject p) =>
            Extractor.FindDoc(p["docId"]?.GetValue<string>() ?? throw new RpcException(-32602, "docId required"));

        private static IEnumerable<string> Strings(JsonObject p, string key) =>
            (p[key] as JsonArray ?? new JsonArray()).Select(n => n!.GetValue<string>());

        private JsonNode Extract(JsonObject p)
        {
            var doc = Doc(p);
            var part = p["part"]?.GetValue<string>() ?? "meta";
            if (part == "meta") return Extractor.Meta(doc, _changes.RevisionOf(doc));
            var size = Math.Clamp(p["pageSize"]?.GetValue<int>() ?? 5000, 100, 20000);
            return Extractor.EntityPage(doc, p["cursor"]?.GetValue<string>(), size);
        }

        private static JsonNode SelectionGet(JsonObject p)
        {
            var doc = Doc(p);
            var handles = new JsonArray();
            if (doc != AcApp.DocumentManager.MdiActiveDocument) return new JsonObject { ["handles"] = handles, ["note"] = "document is not active" };
            var res = doc.Editor.SelectImplied();
            if (res.Status == PromptStatus.OK)
                foreach (var id in res.Value.GetObjectIds()) handles.Add(id.Handle.ToString());
            return new JsonObject { ["handles"] = handles };
        }

        private static JsonNode SelectionSet(JsonObject p)
        {
            var doc = Doc(p);
            var db = doc.Database;
            var ids = new List<ObjectId>();
            foreach (var h in Strings(p, "handles")) if (Extractor.TryId(db, h, out var id) && !id.IsErased) ids.Add(id);
            if (doc != AcApp.DocumentManager.MdiActiveDocument) AcApp.DocumentManager.MdiActiveDocument = doc;
            var ed = doc.Editor;
            ed.SetImpliedSelection(ids.ToArray());
            if ((p["zoom"]?.GetValue<bool>() ?? false) && ids.Count > 0) ZoomTo(doc, ids);
            return new JsonObject { ["selected"] = ids.Count };
        }

        private static void ZoomTo(Document doc, List<ObjectId> ids)
        {
            var ext = new Extents3d();
            bool any = false;
            using (var tr = doc.Database.TransactionManager.StartOpenCloseTransaction())
            {
                foreach (var id in ids)
                {
                    try { if (tr.GetObject(id, OpenMode.ForRead) is Entity e) { ext.AddExtents(e.GeometricExtents); any = true; } }
                    catch { /* no extents */ }
                }
                tr.Commit();
            }
            if (!any) return;
            using var view = doc.Editor.GetCurrentView();
            var w = Math.Max(ext.MaxPoint.X - ext.MinPoint.X, 1e-6) * 1.4;
            var h = Math.Max(ext.MaxPoint.Y - ext.MinPoint.Y, 1e-6) * 1.4;
            var ratio = view.Width / view.Height;
            if (w / h > ratio) h = w / ratio; else w = h * ratio;
            // Plan views only (WCS == DCS); good enough for 2D drawings.
            view.CenterPoint = new Point2d((ext.MinPoint.X + ext.MaxPoint.X) / 2, (ext.MinPoint.Y + ext.MaxPoint.Y) / 2);
            view.Width = w; view.Height = h;
            doc.Editor.SetCurrentView(view);
        }
    }
}
