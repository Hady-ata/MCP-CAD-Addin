using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;
using System.Threading;
using Autodesk.AutoCAD.ApplicationServices;
using Autodesk.AutoCAD.DatabaseServices;
using AcApp = Autodesk.AutoCAD.ApplicationServices.Core.Application;

namespace CadMcp.Addin
{
    /// <summary>
    /// Watches every open document's database for entity changes and pushes a debounced
    /// <c>doc.changed {docId, revision, modified[], erased[]}</c> notification. The MCP server
    /// then fetches just those handles with entity.get.
    /// </summary>
    internal sealed class ChangeTracker
    {
        private sealed class DocState
        {
            public long Revision = 1;
            public readonly HashSet<string> Modified = new();
            public readonly HashSet<string> Erased = new();
            public Timer? Timer;
            public readonly object Lock = new();
            /// <summary>Model + paper-space block records, cached so event handlers never open objects.</summary>
            public volatile HashSet<ObjectId> LayoutBlocks = new();
            public volatile bool LayoutsDirty;
            /// <summary>Cached on the main thread at Hook time; the timer thread must not touch the Document.</summary>
            public string DocId = "";
        }

        private readonly ConcurrentDictionary<Database, (Document doc, DocState st)> _dbs = new();
        public Action<string, JsonObject>? Notify { get; set; }

        public long RevisionOf(Document d) => _dbs.TryGetValue(d.Database, out var x) ? Interlocked.Read(ref x.st.Revision) : 1;

        public void Attach()
        {
            foreach (Document d in AcApp.DocumentManager) Hook(d);
            AcApp.DocumentManager.DocumentCreated += OnDocCreated;
            AcApp.DocumentManager.DocumentToBeDestroyed += OnDocToBeDestroyed;
        }

        private void OnDocCreated(object? s, DocumentCollectionEventArgs e) => Hook(e.Document);
        private void OnDocToBeDestroyed(object? s, DocumentCollectionEventArgs e) => Unhook(e.Document);

        public void Detach()
        {
            try { AcApp.DocumentManager.DocumentCreated -= OnDocCreated; } catch { /* shutting down */ }
            try { AcApp.DocumentManager.DocumentToBeDestroyed -= OnDocToBeDestroyed; } catch { /* shutting down */ }
            foreach (var (doc, _) in _dbs.Values.ToArray()) Unhook(doc, notify: false);
        }

        private void Hook(Document d)
        {
            if (d == null || _dbs.ContainsKey(d.Database)) return;
            var st = new DocState { DocId = Extractor.DocId(d) };
            RefreshLayouts(d.Database, st);
            _dbs[d.Database] = (d, st);
            d.Database.ObjectAppended += OnAppended;
            d.Database.ObjectModified += OnModified;
            d.Database.ObjectErased += OnErased;
        }

        private void Unhook(Document d, bool notify = true)
        {
            if (d == null) return;
            // Find by document (not d.Database) so this is safe even while the database is being torn down.
            var key = _dbs.FirstOrDefault(kv => kv.Value.doc == d).Key;
            if (key == null || !_dbs.TryRemove(key, out var x)) return;
            lock (x.st.Lock) { x.st.Timer?.Dispose(); x.st.Timer = null; x.st.Modified.Clear(); x.st.Erased.Clear(); }
            d.Database.ObjectAppended -= OnAppended;
            d.Database.ObjectModified -= OnModified;
            d.Database.ObjectErased -= OnErased;
            if (notify) Notify?.Invoke("doc.closed", new JsonObject { ["docId"] = x.st.DocId });
        }

        private static void RefreshLayouts(Database db, DocState st)
        {
            try
            {
                using var tr = db.TransactionManager.StartOpenCloseTransaction();
                st.LayoutBlocks = new HashSet<ObjectId>(Extractor.LayoutBlocks(db, tr).Select(x => x.id));
                tr.Commit();
            }
            catch { /* keep previous cache */ }
        }

        private void OnAppended(object? s, ObjectEventArgs e) => Record(e.DBObject, erased: false);
        private void OnModified(object? s, ObjectEventArgs e) => Record(e.DBObject, erased: false);
        private void OnErased(object? s, ObjectErasedEventArgs e) => Record(e.DBObject, erased: e.Erased);

        private void Record(DBObject o, bool erased)
        {
            if (o?.Database == null || !_dbs.TryGetValue(o.Database, out var x)) return;
            var st = x.st;
            if (o is Layout) { st.LayoutsDirty = true; return; }
            // Only top-level entities in model/paper space matter (not block contents, dictionaries…).
            if (o is not Entity ent || !st.LayoutBlocks.Contains(ent.BlockId)) return;
            var h = o.Handle.ToString();
            lock (st.Lock)
            {
                if (erased) { st.Erased.Add(h); st.Modified.Remove(h); }
                else { st.Modified.Add(h); st.Erased.Remove(h); }
                st.Timer ??= new Timer(_ => Flush(x.doc, st), null, Timeout.Infinite, Timeout.Infinite);
                st.Timer.Change(300, Timeout.Infinite);
            }
        }

        private void Flush(Document doc, DocState st)
        {
            if (st.LayoutsDirty) { st.LayoutsDirty = false; _ = MainThread.Run(() => { RefreshLayouts(doc.Database, st); return 0; }); }
            JsonObject payload;
            lock (st.Lock)
            {
                if (st.Modified.Count == 0 && st.Erased.Count == 0) return;
                var rev = Interlocked.Increment(ref st.Revision);
                payload = new JsonObject
                {
                    ["docId"] = st.DocId,
                    ["revision"] = rev,
                    ["modified"] = new JsonArray(st.Modified.Select(h => (JsonNode)h!).ToArray()),
                    ["erased"] = new JsonArray(st.Erased.Select(h => (JsonNode)h!).ToArray()),
                };
                st.Modified.Clear(); st.Erased.Clear();
            }
            Notify?.Invoke("doc.changed", payload);
        }
    }
}
