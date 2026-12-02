// Minimal MCP Apps host used by the browser test: embeds the viewer in an iframe and
// bridges it with AppBridge, the same protocol Claude Desktop speaks. Like a real host, the
// bridge is connected BEFORE the iframe navigates, so the app's ui/initialize is not missed.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";

declare global {
  interface Window {
    __result: unknown; __ctx: unknown[]; __msgs: unknown[]; __calls: unknown[];
    callTool(name: string, args: unknown): Promise<unknown>;
    __ready: boolean;
  }
}
window.__ctx = []; window.__msgs = []; window.__calls = [];
const iframe = document.getElementById("app") as HTMLIFrameElement;
const bridge = new AppBridge(null, { name: "TestHost", version: "1" }, { serverTools: {}, updateModelContext: { text: {} }, message: { text: {} } } as never, {
  hostContext: { theme: "light", displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"] },
} as never);
bridge.oninitialized = async () => { await bridge.sendToolResult(window.__result as never); window.__ready = true; };
bridge.onupdatemodelcontext = async (p) => { window.__ctx.push(p); return {}; };
bridge.onmessage = async (p) => { window.__msgs.push(p); return {}; };
bridge.oncalltool = async (p) => { window.__calls.push(p); return (await window.callTool(p.name, p.arguments)) as never; };
bridge.connect(new PostMessageTransport(iframe.contentWindow!, iframe.contentWindow!)).then(() => { iframe.src = "/viewer.html"; });
