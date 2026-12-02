using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using Autodesk.AutoCAD.ApplicationServices;
using Autodesk.AutoCAD.DatabaseServices;
using Autodesk.AutoCAD.Geometry;
using AcApp = Autodesk.AutoCAD.ApplicationServices.Core.Application;

namespace CadMcp.Addin
{
    /// <summary>
    /// Database → Drawing Semantic Model (DSM) JSON. The shape mirrors server/src/dsm/types.ts
    /// exactly; the MCP server does bbox computation, semantics and rendering.
    /// Must run on the main thread (see MainThread).
    /// </summary>
    internal static class Extractor
    {
        private const double Rad2Deg = 180.0 / Math.PI;

        // ------------------------------------------------------------------ documents

        public static string DocId(Document d) => d.UnmanagedObject.ToInt64().ToString("x");

        public static Document FindDoc(string docId)
        {
            foreach (Document d in AcApp.DocumentManager)
                if (DocId(d) == docId) return d;
            throw new RpcException(-32004, $"Document {docId} is not open in AutoCAD.");
        }

        public static JsonObject ListDocuments()
        {
            var arr = new JsonArray();
            var active = AcApp.DocumentManager.MdiActiveDocument;
            foreach (Document d in AcApp.DocumentManager)
            {
                arr.Add(new JsonObject
                {
                    ["docId"] = DocId(d),
                    ["name"] = System.IO.Path.GetFileName(d.Name),
                    ["path"] = d.Name,
                    ["active"] = d == active,
                    ["readOnly"] = d.IsReadOnly,
                });
            }
            return new JsonObject { ["documents"] = arr };
        }

        // ------------------------------------------------------------------ meta

        public static JsonObject Meta(Document doc, long revision)
        {
            var db = doc.Database;
            using var tr = db.TransactionManager.StartOpenCloseTransaction();
            var (units, k) = Units(db.Insunits);
            var drawing = new JsonObject
            {
                ["id"] = "acad:" + DocId(doc),
                ["name"] = System.IO.Path.GetFileName(doc.Name),
                ["source"] = "autocad",
                ["path"] = doc.Name,
                ["units"] = units,
                ["unitsToMeters"] = k,
                ["extents"] = db.Extmax.X >= db.Extmin.X ? Box(db.Extmin, db.Extmax) : null,
                ["revision"] = revision,
                ["header"] = new JsonObject { ["$ACADVER"] = db.OriginalFileVersion.ToString(), ["$LUNITS"] = db.Lunits, ["$LUPREC"] = db.Luprec },
            };

            var layers = new JsonArray();
            var lt = (LayerTable)tr.GetObject(db.LayerTableId, OpenMode.ForRead);
            foreach (ObjectId id in lt)
            {
                var l = (LayerTableRecord)tr.GetObject(id, OpenMode.ForRead);
                string? ltName = null;
                try { ltName = ((LinetypeTableRecord)tr.GetObject(l.LinetypeObjectId, OpenMode.ForRead)).Name; } catch { /* missing */ }
                layers.Add(new JsonObject
                {
                    ["name"] = l.Name, ["color"] = (int)l.Color.ColorIndex, ["linetype"] = ltName,
                    ["on"] = !l.IsOff, ["frozen"] = l.IsFrozen, ["locked"] = l.IsLocked, ["plot"] = l.IsPlottable,
                    ["description"] = string.IsNullOrEmpty(l.Description) ? null : l.Description, ["count"] = 0,
                });
            }

            var blocks = new JsonArray();
            var bt = (BlockTable)tr.GetObject(db.BlockTableId, OpenMode.ForRead);
            foreach (ObjectId id in bt)
            {
                var btr = (BlockTableRecord)tr.GetObject(id, OpenMode.ForRead);
                if (btr.IsLayout) continue;
                var ents = new JsonArray();
                var tags = new JsonArray();
                foreach (ObjectId eid in btr)
                {
                    var dbo = tr.GetObject(eid, OpenMode.ForRead);
                    if (dbo is AttributeDefinition ad && !ad.Constant) { tags.Add(ad.Tag); continue; }
                    if (dbo is Entity e) { var j = Map(e, tr, "model"); if (j != null) ents.Add(j); }
                }
                blocks.Add(new JsonObject
                {
                    ["name"] = btr.Name, ["basePoint"] = P(btr.Origin), ["entities"] = ents, ["attrTags"] = tags, ["count"] = 0,
                    ["isXref"] = btr.IsFromExternalReference ? true : null,
                });
            }

            var layouts = new JsonArray();
            var dict = (DBDictionary)tr.GetObject(db.LayoutDictionaryId, OpenMode.ForRead);
            foreach (DBDictionaryEntry de in dict)
            {
                var lay = (Layout)tr.GetObject(de.Value, OpenMode.ForRead);
                if (lay.ModelType) continue;
                var vps = new JsonArray();
                var vpIds = lay.GetViewports();
                for (int i = 1; i < vpIds.Count; i++) // [0] is the paper-space viewport itself
                {
                    if (tr.GetObject(vpIds[i], OpenMode.ForRead) is not Viewport vp) continue;
                    vps.Add(new JsonObject
                    {
                        ["h"] = vp.Handle.ToString(), ["center"] = P(vp.CenterPoint), ["width"] = vp.Width, ["height"] = vp.Height,
                        ["viewCenter"] = new JsonArray(vp.ViewCenter.X, vp.ViewCenter.Y), ["viewHeight"] = vp.ViewHeight, ["scale"] = vp.CustomScale,
                    });
                }
                layouts.Add(new JsonObject { ["name"] = lay.LayoutName, ["tabOrder"] = lay.TabOrder, ["blockRecord"] = lay.BlockTableRecordId.Handle.ToString(), ["viewports"] = vps });
            }
            tr.Commit();
            return new JsonObject { ["drawing"] = drawing, ["layers"] = layers, ["blocks"] = blocks, ["layouts"] = layouts };
        }

        // ------------------------------------------------------------------ entity pages

        /// <summary>Cursor format: "&lt;layoutIndex&gt;:&lt;offset&gt;" over [model space, paper layouts...].</summary>
        public static JsonObject EntityPage(Document doc, string? cursor, int pageSize)
        {
            var db = doc.Database;
            using var tr = db.TransactionManager.StartOpenCloseTransaction();
            var spaces = LayoutBlocks(db, tr);
            int si = 0, off = 0;
            if (!string.IsNullOrEmpty(cursor))
            {
                var parts = cursor!.Split(':');
                si = int.Parse(parts[0]); off = int.Parse(parts[1]);
            }
            var outArr = new JsonArray();
            string? next = null;
            while (si < spaces.Count)
            {
                var (btrId, space) = spaces[si];
                var btr = (BlockTableRecord)tr.GetObject(btrId, OpenMode.ForRead);
                int i = 0;
                foreach (ObjectId id in btr)
                {
                    if (i++ < off) continue;
                    if (outArr.Count >= pageSize) { next = $"{si}:{i - 1}"; break; }
                    if (tr.GetObject(id, OpenMode.ForRead) is Entity e) { var j = Map(e, tr, space); if (j != null) outArr.Add(j); }
                }
                if (next != null) break;
                si++; off = 0;
            }
            tr.Commit();
            return new JsonObject { ["entities"] = outArr, ["nextCursor"] = next };
        }

        public static JsonObject GetEntities(Document doc, IEnumerable<string> handles)
        {
            var db = doc.Database;
            using var tr = db.TransactionManager.StartOpenCloseTransaction();
            var spaceOf = LayoutBlocks(db, tr).ToDictionary(x => x.id, x => x.space);
            var arr = new JsonArray();
            var missing = new JsonArray();
            foreach (var h in handles)
            {
                if (!TryId(db, h, out var id) || id.IsErased) { missing.Add(h); continue; }
                if (tr.GetObject(id, OpenMode.ForRead, false) is Entity e && spaceOf.TryGetValue(e.BlockId, out var sp))
                {
                    var j = Map(e, tr, sp);
                    if (j != null) arr.Add(j);
                }
                else missing.Add(h);
            }
            tr.Commit();
            return new JsonObject { ["entities"] = arr, ["missing"] = missing };
        }

        internal static List<(ObjectId id, string space)> LayoutBlocks(Database db, Transaction tr)
        {
            var list = new List<(ObjectId, string)> { (SymbolUtilityServices.GetBlockModelSpaceId(db), "model") };
            var dict = (DBDictionary)tr.GetObject(db.LayoutDictionaryId, OpenMode.ForRead);
            foreach (DBDictionaryEntry de in dict)
            {
                var lay = (Layout)tr.GetObject(de.Value, OpenMode.ForRead);
                if (!lay.ModelType) list.Add((lay.BlockTableRecordId, "paper"));
            }
            return list;
        }

        public static bool TryId(Database db, string hex, out ObjectId id)
        {
            id = ObjectId.Null;
            try { return db.TryGetObjectId(new Handle(Convert.ToInt64(hex, 16)), out id) && !id.IsNull; }
            catch (FormatException) { return false; }
        }

        // ------------------------------------------------------------------ mapping

        public static JsonObject? Map(Entity e, Transaction tr, string space)
        {
            var o = new JsonObject
            {
                ["h"] = e.Handle.ToString(),
                ["layer"] = e.Layer,
                ["space"] = space,
            };
            var ci = e.Color.IsByLayer ? 256 : e.Color.IsByBlock ? 0 : e.Color.IsByAci ? e.Color.ColorIndex : 256;
            if (ci != 256) o["color"] = (int)ci;
            var xd = XData(e);
            if (xd != null) o["xdata"] = xd;

            switch (e)
            {
                case Line l:
                    o["t"] = "LINE"; o["a"] = P(l.StartPoint); o["b"] = P(l.EndPoint); return o;

                case Polyline pl:
                {
                    o["t"] = "LWPOLYLINE";
                    var pts = new JsonArray(); var bulges = new JsonArray(); bool anyBulge = false;
                    bool flipped = pl.Normal.Z < 0;
                    for (int i = 0; i < pl.NumberOfVertices; i++)
                    {
                        pts.Add(P(pl.GetPoint3dAt(i)));
                        var b = pl.GetBulgeAt(i) * (flipped ? -1 : 1);
                        bulges.Add(b); if (b != 0) anyBulge = true;
                    }
                    o["pts"] = pts; if (anyBulge) o["bulges"] = bulges; o["closed"] = pl.Closed;
                    if (pl.ConstantWidth > 0) o["width"] = pl.ConstantWidth;
                    return o;
                }

                case Polyline2d p2:
                {
                    o["t"] = "POLYLINE";
                    var pts = new JsonArray(); var bulges = new JsonArray(); bool anyBulge = false;
                    foreach (ObjectId vid in p2)
                    {
                        var v = (Vertex2d)tr.GetObject(vid, OpenMode.ForRead);
                        if (v.VertexType == Vertex2dType.SplineControlVertex) continue;
                        pts.Add(P(p2.VertexPosition(v))); bulges.Add(v.Bulge); if (v.Bulge != 0) anyBulge = true;
                    }
                    o["pts"] = pts; if (anyBulge) o["bulges"] = bulges; o["closed"] = p2.Closed;
                    return o;
                }

                case Arc a when a.Normal.IsParallelTo(Vector3d.ZAxis) && a.Normal.Z > 0:
                    o["t"] = "ARC"; o["c"] = P(a.Center); o["r"] = a.Radius; o["a0"] = a.StartAngle * Rad2Deg; o["a1"] = a.EndAngle * Rad2Deg; return o;

                case Circle c:
                    o["t"] = "CIRCLE"; o["c"] = P(c.Center); o["r"] = c.Radius; return o;

                case Ellipse el when el.Normal.Z > 0:
                    o["t"] = "ELLIPSE"; o["c"] = P(el.Center); o["major"] = new JsonArray(el.MajorAxis.X, el.MajorAxis.Y);
                    o["ratio"] = el.RadiusRatio; o["p0"] = el.StartParam; o["p1"] = el.EndParam; return o;

                case Spline sp:
                {
                    var nd = sp.NurbsData;
                    o["t"] = "SPLINE"; o["degree"] = nd.Degree; o["closed"] = sp.Closed;
                    var ctrl = new JsonArray(); foreach (Point3d p in nd.GetControlPoints()) ctrl.Add(P(p));
                    var knots = new JsonArray(); foreach (double k in nd.GetKnots()) knots.Add(k);
                    o["ctrl"] = ctrl; o["knots"] = knots;
                    if (sp.NumFitPoints > 0) { var fit = new JsonArray(); for (int i = 0; i < sp.NumFitPoints; i++) fit.Add(P(sp.GetFitPointAt(i))); o["fit"] = fit; }
                    return o;
                }

                case AttributeDefinition:
                    return null; // definitions live in blocks; their values come from AttributeReferences

                case DBText t:
                {
                    o["t"] = "TEXT"; o["text"] = t.TextString;
                    o["pos"] = P(t.Justify == AttachmentPoint.BaseLeft ? t.Position : t.AlignmentPoint);
                    o["hgt"] = t.Height; o["rot"] = t.Rotation * Rad2Deg; o["style"] = t.TextStyleName;
                    return o;
                }

                case MText m:
                    o["t"] = "MTEXT"; o["text"] = m.Text; o["pos"] = P(m.Location); o["hgt"] = m.TextHeight;
                    o["rot"] = m.Rotation * Rad2Deg; o["width"] = m.Width > 0 ? m.Width : null; o["attach"] = (int)m.Attachment; o["style"] = m.TextStyleName;
                    return o;

                case BlockReference br:
                {
                    o["t"] = "INSERT";
                    var btr = (BlockTableRecord)tr.GetObject(br.BlockTableRecord, OpenMode.ForRead);
                    o["block"] = btr.Name;
                    if (br.IsDynamicBlock)
                    {
                        var dyn = (BlockTableRecord)tr.GetObject(br.DynamicBlockTableRecord, OpenMode.ForRead);
                        if (dyn.Name != btr.Name) o["effectiveName"] = dyn.Name;
                        var props = new JsonObject();
                        foreach (DynamicBlockReferenceProperty p in br.DynamicBlockReferencePropertyCollection)
                        {
                            if (p.PropertyName == "Origin") continue;
                            props[p.PropertyName] = p.Value switch { double d => d, short s => s, int i => i, string s => s, _ => p.Value?.ToString() };
                        }
                        if (props.Count > 0) o["dyn"] = props;
                    }
                    o["ins"] = P(br.Position); o["rot"] = br.Rotation * Rad2Deg;
                    o["scale"] = new JsonArray(br.ScaleFactors.X, br.ScaleFactors.Y, br.ScaleFactors.Z);
                    var attrs = new JsonObject();
                    foreach (ObjectId aid in br.AttributeCollection)
                    {
                        if (tr.GetObject(aid, OpenMode.ForRead) is AttributeReference ar && !attrs.ContainsKey(ar.Tag))
                        {
                            if (ar.IsMTextAttribute)
                            {
                                // MTextAttribute returns a NEW, non-database MText: dispose it here, never leave it
                                // to the GC finalizer thread (that crashes AutoCAD with R6025).
                                using var mt = ar.MTextAttribute;
                                attrs[ar.Tag] = mt.Text;
                            }
                            else attrs[ar.Tag] = ar.TextString;
                        }
                    }
                    o["attrs"] = attrs;
                    return o;
                }

                case Dimension d:
                {
                    o["t"] = "DIMENSION";
                    var pts = new JsonArray();
                    switch (d)
                    {
                        case RotatedDimension rd: o["dimType"] = "linear"; pts.Add(P(rd.DimLinePoint)); pts.Add(P(rd.XLine1Point)); pts.Add(P(rd.XLine2Point)); break;
                        case AlignedDimension ad: o["dimType"] = "aligned"; pts.Add(P(ad.DimLinePoint)); pts.Add(P(ad.XLine1Point)); pts.Add(P(ad.XLine2Point)); break;
                        case RadialDimension r: o["dimType"] = "radial"; pts.Add(P(r.Center)); pts.Add(P(r.ChordPoint)); break;
                        case DiametricDimension dd: o["dimType"] = "diameter"; pts.Add(P(dd.ChordPoint)); pts.Add(P(dd.FarChordPoint)); break;
                        case LineAngularDimension2 la: o["dimType"] = "angular"; pts.Add(P(la.ArcPoint)); pts.Add(P(la.XLine1Start)); pts.Add(P(la.XLine1End)); pts.Add(P(la.XLine2Start)); pts.Add(P(la.XLine2End)); break;
                        case Point3AngularDimension p3: o["dimType"] = "angular3p"; pts.Add(P(p3.ArcPoint)); pts.Add(P(p3.XLine1Point)); pts.Add(P(p3.XLine2Point)); pts.Add(P(p3.CenterPoint)); break;
                        case OrdinateDimension od: o["dimType"] = "ordinate"; pts.Add(P(od.DefiningPoint)); pts.Add(P(od.LeaderEndPoint)); break;
                        default: o["dimType"] = "linear"; break;
                    }
                    o["defPts"] = pts;
                    try { o["measurement"] = d.Measurement; } catch { /* some dims throw */ }
                    if (!string.IsNullOrEmpty(d.DimensionText) && d.DimensionText != "<>") o["text"] = d.DimensionText;
                    o["textPos"] = P(d.TextPosition);
                    if (!d.DimBlockId.IsNull) o["block"] = ((BlockTableRecord)tr.GetObject(d.DimBlockId, OpenMode.ForRead)).Name;
                    return o;
                }

                case Hatch h:
                {
                    o["t"] = "HATCH"; o["pattern"] = h.PatternName; o["solid"] = h.IsSolidFill;
                    var loops = new JsonArray();
                    for (int i = 0; i < h.NumberOfLoops; i++)
                    {
                        var ring = new JsonArray();
                        var loop = h.GetLoopAt(i);
                        if (loop.IsPolyline)
                        {
                            var bv = loop.Polyline;
                            for (int k = 0; k < bv.Count; k++)
                            {
                                var a = bv[k].Vertex; var b = bv[(k + 1) % bv.Count].Vertex;
                                ring.Add(new JsonArray(a.X, a.Y));
                                if (bv[k].Bulge != 0 && a != b)
                                    foreach (var p in BulgePoints(a, b, bv[k].Bulge)) ring.Add(new JsonArray(p.X, p.Y));
                            }
                        }
                        else
                        {
                            foreach (Curve2d c in loop.Curves)
                            {
                                using (c)
                                    foreach (var p in c.GetSamplePoints(c is LineSegment2d ? 2 : 24)) ring.Add(new JsonArray(p.X, p.Y));
                            }
                        }
                        if (ring.Count >= 3) loops.Add(ring);
                    }
                    o["loops"] = loops;
                    try { o["area"] = h.Area; } catch { /* invalid boundary */ }
                    return o;
                }

                case Solid so:
                {
                    o["t"] = "SOLID";
                    var arr = new JsonArray();
                    foreach (short i in new short[] { 0, 1, 3, 2 }) arr.Add(P(so.GetPointAt(i)));
                    o["pts"] = arr; return o;
                }

                case DBPoint dp: o["t"] = "POINT"; o["p"] = P(dp.Position); return o;

                case Leader ld:
                {
                    o["t"] = "LEADER"; var arr = new JsonArray();
                    for (int i = 0; i < ld.NumVertices; i++) arr.Add(P(ld.VertexAt(i)));
                    o["pts"] = arr; return o;
                }

                case MLeader ml:
                {
                    o["t"] = "MLEADER"; var arr = new JsonArray();
                    try
                    {
                        foreach (int leader in ml.GetLeaderIndexes())
                            foreach (int li in ml.GetLeaderLineIndexes(leader)) { arr.Add(P(ml.GetFirstVertex(li))); arr.Add(P(ml.GetLastVertex(li))); }
                    }
                    catch { /* no leader lines */ }
                    o["pts"] = arr;
                    if (ml.ContentType == ContentType.MTextContent)
                    {
                        using var mt = ml.MText; // a copy — must be disposed on this thread
                        if (mt != null) o["text"] = mt.Text;
                    }
                    return o;
                }

                case Curve cv:
                {
                    // Any other curve (3D polylines, arcs/ellipses with flipped normals, rays clipped…): sample to a polyline.
                    try
                    {
                        double len = cv.GetDistanceAtParameter(cv.EndParam);
                        if (double.IsInfinity(len) || double.IsNaN(len) || len <= 0) break;
                        int n = Math.Clamp((int)(len / Math.Max(len / 64, 1e-9)), 2, 256);
                        var arr = new JsonArray();
                        for (int i = 0; i <= n; i++) arr.Add(P(cv.GetPointAtDist(len * i / n)));
                        o["t"] = "LWPOLYLINE"; o["pts"] = arr; o["closed"] = cv.Closed;
                        return o;
                    }
                    catch { break; }
                }

                case Viewport:
                    return null;
            }

            // Generic: keep type + extents so it is still countable/queryable/visible.
            o["t"] = "OTHER";
            o["dxfType"] = e.GetRXClass().DxfName ?? e.GetType().Name;
            try { var ext = e.GeometricExtents; o["bbox"] = Box(ext.MinPoint, ext.MaxPoint); } catch { /* no extents */ }
            return o;
        }

        private static IEnumerable<Point2d> BulgePoints(Point2d a, Point2d b, double bulge)
        {
            using var arc = new CircularArc2d(a, b, bulge, false);
            var pts = arc.GetSamplePoints(16);
            return pts.Skip(1).Take(pts.Length - 2);
        }

        private static JsonObject? XData(Entity e)
        {
            using var rb = e.XData;
            if (rb == null) return null;
            var o = new JsonObject();
            JsonArray? cur = null;
            foreach (TypedValue tv in rb)
            {
                if (tv.TypeCode == (int)DxfCode.ExtendedDataRegAppName) { cur = new JsonArray(); o[tv.Value?.ToString() ?? "?"] = cur; continue; }
                if (cur == null) continue;
                cur.Add(tv.Value switch { double d => d, int i => i, short s => s, string s => s, Point3d p => P(p), _ => tv.Value?.ToString() });
            }
            return o.Count > 0 ? o : null;
        }

        public static (string, double) Units(UnitsValue u) => u switch
        {
            UnitsValue.Millimeters => ("mm", 0.001), UnitsValue.Centimeters => ("cm", 0.01), UnitsValue.Meters => ("m", 1),
            UnitsValue.Kilometers => ("km", 1000), UnitsValue.Inches => ("in", 0.0254), UnitsValue.Feet => ("ft", 0.3048),
            UnitsValue.Yards => ("yd", 0.9144), UnitsValue.Miles => ("mi", 1609.344), UnitsValue.Decimeters => ("dm", 0.1),
            UnitsValue.Microns => ("µm", 1e-6), UnitsValue.MicroInches => ("µin", 2.54e-8), UnitsValue.Mils => ("mil", 2.54e-5),
            _ => ("unitless", 0),
        };

        public static JsonArray P(Point3d p) => new(Math.Round(p.X, 6), Math.Round(p.Y, 6));
        public static JsonArray P(Point2d p) => new(Math.Round(p.X, 6), Math.Round(p.Y, 6));
        public static JsonArray Box(Point3d a, Point3d b) => new(P(a), P(b));
    }
}
