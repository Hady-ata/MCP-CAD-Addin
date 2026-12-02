using System;
using System.IO;
using System.Threading;

namespace CadMcp.Addin
{
    /// <summary>
    /// Tiny append-only diagnostics log: %LOCALAPPDATA%\CadMcp\addin.log (rotated at 2 MB).
    /// Records every RPC method before it runs, so after a crash the last line shows what was
    /// executing. Never logs drawing content or the session token.
    /// </summary>
    internal static class Log
    {
        private static readonly object Gate = new();
        private static readonly string PathName = System.IO.Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CadMcp", "addin.log");

        public static string FilePath => PathName;

        public static void Info(string msg) => Write("INFO", msg);
        public static void Error(string msg, Exception? ex = null) => Write("ERROR", ex == null ? msg : $"{msg}: {ex.GetType().Name}: {ex.Message}\n{ex.StackTrace}");

        private static void Write(string level, string msg)
        {
            try
            {
                lock (Gate)
                {
                    Directory.CreateDirectory(System.IO.Path.GetDirectoryName(PathName)!);
                    var fi = new FileInfo(PathName);
                    if (fi.Exists && fi.Length > 2 * 1024 * 1024) File.Move(PathName, PathName + ".1", overwrite: true);
                    File.AppendAllText(PathName, $"{DateTime.Now:O} [{level}] (t{Environment.CurrentManagedThreadId}) {msg}{Environment.NewLine}");
                }
            }
            catch { /* logging must never throw */ }
        }
    }
}
