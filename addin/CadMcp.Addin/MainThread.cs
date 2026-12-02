using System;
using System.Collections.Concurrent;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;
using AcApp = Autodesk.AutoCAD.ApplicationServices.Core.Application;

namespace CadMcp.Addin
{
    /// <summary>
    /// The AutoCAD API is single-threaded and must only be used when AutoCAD is quiescent.
    /// Pipe I/O runs on background threads and queues work here; the queue is drained from
    /// <see cref="AcApp.Idle"/> — i.e. on the main thread, in the application context, and only
    /// when no command is running. The WPF dispatcher is used solely to wake the message loop
    /// so Idle fires; it never runs AutoCAD API calls itself.
    /// </summary>
    internal static class MainThread
    {
        private sealed class Item
        {
            public required Func<object?> Work;
            public required TaskCompletionSource<object?> Done;
            public CancellationToken Ct;
        }

        private static readonly ConcurrentQueue<Item> Queue = new();
        private static Dispatcher? _dispatcher;
        private static volatile bool _stopped = true;

        public static void Start()
        {
            _dispatcher = Dispatcher.CurrentDispatcher;
            _stopped = false;
            AcApp.Idle += OnIdle;
        }

        /// <summary>Called from Terminate / app shutdown: no AutoCAD calls run after this.</summary>
        public static void Stop()
        {
            _stopped = true;
            try { AcApp.Idle -= OnIdle; } catch { /* shutting down */ }
            while (Queue.TryDequeue(out var it)) it.Done.TrySetException(new RpcException(-32012, "AutoCAD is shutting down."));
        }

        public static async Task<T> Run<T>(Func<T> work, CancellationToken ct = default)
        {
            if (_stopped) throw new RpcException(-32012, "AutoCAD is shutting down.");
            var item = new Item { Work = () => work(), Done = new TaskCompletionSource<object?>(TaskCreationOptions.RunContinuationsAsynchronously), Ct = ct };
            Queue.Enqueue(item);
            Wake();
            using (ct.Register(() => item.Done.TrySetCanceled(ct)))
                return (T)(await item.Done.Task.ConfigureAwait(false))!;
        }

        private static void Wake()
        {
            // Post an empty message so the main loop goes idle again (Idle fires once per idle transition).
            try { _dispatcher?.BeginInvoke(DispatcherPriority.Background, new Action(() => { })); } catch { /* dispatcher gone */ }
        }

        private static void OnIdle(object? sender, EventArgs e)
        {
            if (_stopped || Queue.IsEmpty) return;
            // Never run while a command, jig, dialog or document switch is in progress.
            if (!AcApp.IsQuiescent) { Retry(); return; }
            var deadline = Environment.TickCount64 + 50; // keep AutoCAD responsive: ≤ ~50 ms per idle slice
            while (!_stopped && Environment.TickCount64 < deadline && Queue.TryDequeue(out var it))
            {
                if (it.Ct.IsCancellationRequested) { it.Done.TrySetCanceled(it.Ct); continue; }
                try { it.Done.TrySetResult(it.Work()); }
                catch (Exception ex) { Log.Error("main-thread work failed", ex); it.Done.TrySetException(ex); }
            }
            if (!Queue.IsEmpty) Wake();
        }

        private static void Retry()
        {
            // Check again shortly without spinning the CPU.
            _ = Task.Delay(100).ContinueWith(_ => Wake(), TaskScheduler.Default);
        }
    }
}
