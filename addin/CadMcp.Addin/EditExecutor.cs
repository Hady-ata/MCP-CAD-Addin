using System;
using System.Linq;
using System.Text.Json.Nodes;
using Autodesk.AutoCAD.ApplicationServices;
using Autodesk.AutoCAD.Colors;
using Autodesk.AutoCAD.DatabaseServices;
using Autodesk.AutoCAD.Geometry;

namespace CadMcp.Addin
{
    /// <summary>
    /// Applies the closed set of typed edit operations validated by the MCP server
    /// (server/src/edits.ts). All ops run in ONE transaction inside ONE document lock, so the
    /// batch is all-or-nothing and reverts with a single U. Never saves the drawing.
    /// There is deliberately no op that runs commands, LISP or scripts.
    /// </summary>
    internal static class EditExecutor
    {
        public static JsonObject Apply(Document doc, JsonArray ops, ChangeTracker changes)
        {
            if (!string.IsNullOrEmpty(doc.CommandInProgress))
                throw new RpcException(-32010, $"AutoCAD is busy (command {doc.CommandInProgress} is active). Finish or cancel it and retry.");
            if (doc.IsReadOnly) throw new RpcException(-32011, "Document is read-only.");

            var results = new JsonArray();
            var db = doc.Database;
            using (doc.LockDocument())
            using (var tr = db.TransactionManager.StartTransaction())
            {
                int i = 0;
                try
                {
                    for (; i < ops.Count; i++)
                    {
                        var op = (JsonObject)ops[i]!;
                        var created = ApplyOne(op, db, tr);
                        var r = new JsonObject { ["op"] = op["op"]!.GetValue<string>(), ["ok"] = true };
                        if (created != null) r["handles"] = created;
                        results.Add(r);
                    }
                    tr.Commit();
                }
                catch (Exception ex)
                {
                    tr.Abort();
                    results.Clear();
                    for (int k = 0; k < ops.Count; k++)
                        results.Add(new JsonObject
                        {
                            ["op"] = ops[k]?["op"]?.GetValue<string>() ?? "?",
                            ["ok"] = false,
                            ["error"] = k == i ? ex.Message : "not applied (batch rolled back)",
                        });
                }
            }
            return new JsonObject { ["results"] = results, ["revision"] = changes.RevisionOf(doc) + 1 };
        }

        private static T Open<T>(Database db, Transaction tr, string handle) where T : DBObject
        {
            if (!Extractor.TryId(db, handle, out var id) || id.IsErased) throw new InvalidOperationException($"Handle {handle} not found.");
            if (tr.GetObject(id, OpenMode.ForWrite) is T t) return t;
            throw new InvalidOperationException($"Handle {handle} is not a {typeof(T).Name}.");
        }

        private static JsonArray? ApplyOne(JsonObject op, Database db, Transaction tr)
        {
            string S(string k) => op[k]?.GetValue<string>() ?? throw new InvalidOperationException($"{k} required");
            double D(string k) => op[k]?.GetValue<double>() ?? throw new InvalidOperationException($"{k} required");
            Point3d Pt(JsonNode? n) => new(n![0]!.GetValue<double>(), n[1]!.GetValue<double>(), 0);
            string[] Hs() => (op["handles"] as JsonArray ?? new JsonArray()).Select(x => x!.GetValue<string>()).ToArray();

            switch (S("op"))
            {
                case "setAttribute":
                {
                    var br = Open<BlockReference>(db, tr, S("handle"));
                    var tag = S("tag");
                    foreach (ObjectId aid in br.AttributeCollection)
                    {
                        var ar = (AttributeReference)tr.GetObject(aid, OpenMode.ForWrite);
                        if (!string.Equals(ar.Tag, tag, StringComparison.OrdinalIgnoreCase)) continue;
                        if (ar.IsMTextAttribute) { using var mt = ar.MTextAttribute; mt.Contents = S("value"); ar.MTextAttribute = mt; ar.UpdateMTextAttribute(); }
                        else ar.TextString = S("value");
                        return null;
                    }
                    throw new InvalidOperationException($"Attribute {tag} not found.");
                }
                case "setText":
                {
                    if (!Extractor.TryId(db, S("handle"), out var id)) throw new InvalidOperationException("Handle not found.");
                    switch (tr.GetObject(id, OpenMode.ForWrite))
                    {
                        case DBText t: t.TextString = S("text"); break;
                        case MText m: m.Contents = S("text"); break;
                        default: throw new InvalidOperationException("Not a text entity.");
                    }
                    return null;
                }
                case "setLayer":
                {
                    var layer = S("layer");
                    var lt = (LayerTable)tr.GetObject(db.LayerTableId, OpenMode.ForRead);
                    if (!lt.Has(layer)) throw new InvalidOperationException($"Layer {layer} does not exist.");
                    foreach (var h in Hs()) Open<Entity>(db, tr, h).Layer = layer;
                    return null;
                }
                case "setColor":
                {
                    var c = (short)D("color");
                    foreach (var h in Hs()) Open<Entity>(db, tr, h).ColorIndex = c;
                    return null;
                }
                case "move":
                {
                    var m = Matrix3d.Displacement(new Vector3d(D("dx"), D("dy"), 0));
                    foreach (var h in Hs()) Open<Entity>(db, tr, h).TransformBy(m);
                    return null;
                }
                case "erase":
                    foreach (var h in Hs()) Open<Entity>(db, tr, h).Erase();
                    return null;
                case "createLayer":
                {
                    var lt = (LayerTable)tr.GetObject(db.LayerTableId, OpenMode.ForWrite);
                    var name = S("name");
                    SymbolUtilityServices.ValidateSymbolName(name, false);
                    if (lt.Has(name)) throw new InvalidOperationException($"Layer {name} already exists.");
                    var rec = new LayerTableRecord { Name = name, Color = Color.FromColorIndex(ColorMethod.ByAci, (short)(op["color"]?.GetValue<double>() ?? 7)) };
                    try { lt.Add(rec); } catch { rec.Dispose(); throw; }
                    tr.AddNewlyCreatedDBObject(rec, true);
                    return new JsonArray(rec.Handle.ToString());
                }
                case "addLine":
                    return Append(db, tr, new Line(Pt(op["a"]), Pt(op["b"])), S("layer"));
                case "addPolyline":
                {
                    var pl = new Polyline();
                    var pts = (JsonArray)op["pts"]!;
                    for (int k = 0; k < pts.Count; k++) pl.AddVertexAt(k, new Point2d(pts[k]![0]!.GetValue<double>(), pts[k]![1]!.GetValue<double>()), 0, 0, 0);
                    pl.Closed = op["closed"]?.GetValue<bool>() ?? false;
                    return Append(db, tr, pl, S("layer"));
                }
                case "addText":
                {
                    var t = new MText { Location = Pt(op["pos"]), TextHeight = D("height"), Contents = S("text"), Rotation = (op["rotation"]?.GetValue<double>() ?? 0) * Math.PI / 180 };
                    return Append(db, tr, t, S("layer"));
                }
                default:
                    throw new InvalidOperationException($"Unsupported op {S("op")}.");
            }
        }

        private static JsonArray Append(Database db, Transaction tr, Entity e, string layer)
        {
            try
            {
                var lt = (LayerTable)tr.GetObject(db.LayerTableId, OpenMode.ForRead);
                if (!lt.Has(layer)) throw new InvalidOperationException($"Layer {layer} does not exist.");
                e.SetDatabaseDefaults(db);
                e.Layer = layer;
                var ms = (BlockTableRecord)tr.GetObject(SymbolUtilityServices.GetBlockModelSpaceId(db), OpenMode.ForWrite);
                ms.AppendEntity(e);
                tr.AddNewlyCreatedDBObject(e, true);
                return new JsonArray(e.Handle.ToString());
            }
            catch
            {
                // Not yet database-resident: dispose now rather than on the GC finalizer thread.
                if (e.ObjectId.IsNull) e.Dispose();
                throw;
            }
        }
    }
}
