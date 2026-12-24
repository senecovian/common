import type { HostApi, PluginModule } from "./index.ts";
import { RpcPeer } from "./rpc.ts";
import { servePlugin } from "./runtime.ts";
import type { JsonObject, OpResult, PluginContributions, ProjectRef, ToolPreview, ToolResult } from "./types.ts";

/**
 * Runs a plugin in the test process against an in-memory project.
 *
 *   const plugin = await createTestHost(module, { files: { "a.txt": "hi" } });
 *   const result = await plugin.callTool("my_tool", { path: "a.txt" });
 */
export interface TestHostOptions {
  files?: Record<string, string>;
  config?: JsonObject;
  secrets?: Record<string, string>;
  project?: Partial<ProjectRef>;
  /** Replace individual host methods, e.g. exec. */
  host?: Partial<Pick<HostApi, "exec" | "callTool" | "bridge">>;
}

export interface TestHost {
  contributions: PluginContributions;
  files: Map<string, string>;
  logs: { level: string; message: string }[];
  events: { event: string; payload: unknown }[];
  callTool(tool: string, input: unknown): Promise<ToolResult>;
  previewTool(tool: string, input: unknown): Promise<ToolPreview | null>;
  engineOp(engine: string, op: string, input: unknown, install?: unknown): Promise<OpResult>;
  detect(engine: string, dir: string): Promise<unknown>;
  close(): Promise<void>;
}

export async function createTestHost(module: PluginModule, options: TestHostOptions = {}): Promise<TestHost> {
  // Serializing every message keeps tests honest about what survives the process boundary.
  const common: RpcPeer = new RpcPeer((line) => queueMicrotask(() => plugin.receive(line)));
  const plugin: RpcPeer = new RpcPeer((line) => queueMicrotask(() => common.receive(line)));
  const files = new Map(Object.entries(options.files ?? {}));
  const logs: TestHost["logs"] = [];
  const events: TestHost["events"] = [];
  const storage = new Map<string, unknown>();
  const read = (path: string) => {
    const content = files.get(path);
    if (content === undefined) throw new Error(`File not found: ${path}`);
    return content;
  };
  const missing = (name: string) => () => {
    throw new Error(`The test did not provide host.${name}`);
  };
  common
    .handle("host/log", (entry) => void logs.push(entry))
    .handle("host/emit", (entry) => void events.push(entry))
    .handle("host/progress", () => {})
    .handle("host/config", () => options.config ?? {})
    .handle("host/storage.get", ({ key }) => storage.get(key) ?? null)
    .handle("host/storage.set", ({ key, value }) => void storage.set(key, value))
    .handle("host/secret", ({ name }) => options.secrets?.[name] ?? null)
    .handle("host/files.read", ({ path }) => read(path))
    .handle("host/files.readBase64", ({ path }) => Buffer.from(read(path)).toString("base64"))
    .handle("host/files.write", ({ path, content }) => void files.set(path, content))
    .handle("host/files.writeBase64", ({ path, data }) => void files.set(path, Buffer.from(data, "base64").toString("utf8")))
    .handle("host/files.remove", ({ path }) => void files.delete(path))
    .handle("host/files.move", ({ from, to }) => {
      files.set(to, read(from));
      files.delete(from);
    })
    .handle("host/files.exists", ({ path }) => files.has(path))
    .handle("host/files.list", () => [...files].map(([path, content]) => ({ path, type: "file", size: content.length })))
    .handle("host/files.search", ({ pattern, regex }) => {
      const expression = new RegExp(regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
      return [...files].flatMap(([path, content]) => content.split("\n").flatMap((text, index) => (expression.test(text) ? [{ path, line: index + 1, text }] : [])));
    })
    .handle("host/exec", ({ command, args, options: exec }) => (options.host?.exec ?? missing("exec"))(command, args, exec))
    .handle("host/tools.call", ({ tool, input }) => (options.host?.callTool ?? missing("callTool"))(tool, input))
    .handle("host/bridge", ({ method, params }) => (options.host?.bridge ?? missing("bridge"))(method, params));

  servePlugin(module, plugin);
  const project: ProjectRef = {
    root: "/project",
    name: "Test",
    engine: "test",
    info: { engine: "test", name: "Test" },
    ...options.project,
  };
  const context = { project, callId: "test" };
  const contributions = await common.request<PluginContributions>("initialize", { apiVersion: "1.0.0", pluginId: "test.plugin", pluginDir: "/plugin", dataDir: "/data" });
  return {
    contributions,
    files,
    logs,
    events,
    callTool: (tool, input) => common.request("tool/call", { tool, input, context }),
    previewTool: (tool, input) => common.request("tool/preview", { tool, input, context }),
    engineOp: (engine, op, input, install = null) => common.request("engine/op", { engine, op, input, context: { ...context, install } }),
    detect: (engine, dir) => common.request("engine/detect", { engine, dir, context }),
    close: async () => {
      await common.request("shutdown");
      common.close();
      plugin.close();
    },
  };
}
