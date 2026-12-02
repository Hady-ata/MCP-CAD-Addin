/**
 * Client for the AutoCAD add-in's local named pipe.
 *
 * Transport: Windows named pipe (`\\.\pipe\cad-mcp-<user>`), or a Unix socket in tests.
 * Framing:   4-byte little-endian length prefix + UTF-8 JSON-RPC 2.0 message.
 * Auth:      first request must be `session.hello { token }`; the token is read from the
 *            add-in's session file (%LOCALAPPDATA%\CadMcp\session.json, user-only ACL).
 */
import { connect, type Socket } from "node:net";
import { readFileSync, existsSync } from "node:fs";
import { EventEmitter } from "node:events";

export interface SessionInfo { pipe: string; token: string; pid?: number; acadVersion?: string; addinVersion?: string }

export class AcadUnavailable extends Error {}
export class AcadRpcError extends Error { constructor(msg: string, public code: number, public data?: unknown) { super(msg); } }

const MAX_FRAME = 256 * 1024 * 1024;

export function readSessionFile(path: string): SessionInfo | null {
  if (!existsSync(path)) return null;
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as SessionInfo;
    return s.pipe && s.token ? s : null;
  } catch { return null; }
}

export class AcadClient extends EventEmitter {
  private sock: Socket | null = null;
  private buf = Buffer.alloc(0);
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private connecting: Promise<void> | null = null;
  info: { acadVersion?: string; addinVersion?: string } = {};

  constructor(private resolveSession: () => SessionInfo | null) { super(); }

  get connected() { return !!this.sock && !this.sock.destroyed; }

  async ensure(): Promise<void> {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    this.connecting = this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private async open(): Promise<void> {
    const s = this.resolveSession();
    if (!s) throw new AcadUnavailable("AutoCAD add-in is not running (no session file). Start AutoCAD and NETLOAD CadMcp.Addin.dll, or use cad_open_file for DXF/DWG files.");
    await new Promise<void>((resolve, reject) => {
      const sock = connect(s.pipe);
      const onErr = (e: Error) => { sock.destroy(); reject(new AcadUnavailable(`Cannot connect to AutoCAD add-in at ${s.pipe}: ${e.message}`)); };
      sock.once("error", onErr);
      sock.once("connect", () => {
        sock.off("error", onErr);
        this.sock = sock;
        this.buf = Buffer.alloc(0);
        sock.on("data", (d) => this.onData(d as Buffer));
        sock.on("error", (e) => this.emit("log", `pipe error: ${e.message}`));
        sock.on("close", () => this.onClose());
        resolve();
      });
    });
    try {
      const hello = (await this.rawCall("session.hello", { token: s.token, client: "cad-mcp-server", protocol: 1 }, 10_000)) as { acadVersion?: string; addinVersion?: string };
      this.info = hello ?? {};
    } catch (e) {
      this.close();
      throw e instanceof AcadRpcError ? new AcadUnavailable(`AutoCAD add-in rejected the session: ${e.message}`) : e;
    }
  }

  private onClose() {
    this.sock = null;
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new AcadUnavailable("Connection to AutoCAD closed.")); }
    this.pending.clear();
    this.emit("disconnected");
  }

  private onData(d: Buffer) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len > MAX_FRAME) { this.emit("log", "oversized frame; closing"); this.close(); return; }
      if (this.buf.length < 4 + len) return;
      const body = this.buf.subarray(4, 4 + len).toString("utf8");
      this.buf = this.buf.subarray(4 + len);
      let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { code: number; message: string; data?: unknown } };
      try { msg = JSON.parse(body); } catch { this.emit("log", "bad JSON frame"); continue; }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error)) {
        const p = this.pending.get(msg.id);
        if (!p) continue;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new AcadRpcError(msg.error.message, msg.error.code, msg.error.data)); else p.resolve(msg.result);
      } else if (msg.method) {
        this.emit("notification", msg.method, msg.params);
      }
    }
  }

  private send(obj: unknown) {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    const hdr = Buffer.alloc(4);
    hdr.writeUInt32LE(body.length, 0);
    this.sock!.write(Buffer.concat([hdr, body]));
  }

  private rawCall(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (!this.sock) return Promise.reject(new AcadUnavailable("Not connected"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new AcadRpcError(`AutoCAD did not answer ${method} within ${timeoutMs / 1000}s (is a command or dialog active?)`, -32000)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      signal?.addEventListener("abort", () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id); clearTimeout(timer);
        this.send({ jsonrpc: "2.0", method: "$/cancel", params: { id } });
        reject(new AcadRpcError("cancelled", -32800));
      }, { once: true });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async call<T = unknown>(method: string, params: unknown = {}, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    await this.ensure();
    return (await this.rawCall(method, params, opts.timeoutMs ?? 60_000, opts.signal)) as T;
  }

  close() { this.sock?.destroy(); this.sock = null; }
}
