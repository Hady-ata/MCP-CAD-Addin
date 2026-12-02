using System;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Threading;

namespace CadMcp.Addin
{
    /// <summary>
    /// The AutoCAD API is single-threaded. Pipe I/O runs on background threads; every request is
    /// marshalled onto AutoCAD's main (UI) thread via its WPF dispatcher, where we are in the
    /// application context and may lock documents.
    /// </summary>
    internal static class MainThread
    {
        private static Dispatcher? _dispatcher;

        public static void Capture() => _dispatcher = Dispatcher.CurrentDispatcher;

        public static Task<T> Run<T>(Func<T> work, CancellationToken ct = default)
        {
            if (_dispatcher == null) throw new InvalidOperationException("Main thread dispatcher not captured.");
            if (_dispatcher.CheckAccess()) return Task.FromResult(work());
            // Background priority keeps AutoCAD's own UI/input responsive.
            return _dispatcher.InvokeAsync(work, DispatcherPriority.Background, ct).Task;
        }
    }
}
