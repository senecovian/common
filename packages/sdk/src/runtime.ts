import type {
  CallContext,
  EngineCallContext,
  HostApi,
  PluginContext,
  PluginModule,
} from "./index.ts";
import { RPC, RpcError } from "./rpc.ts";
import type { RpcPeer } from "./rpc.ts";
import type { PluginContributions, ToolDefinition } from "./types.ts";

export interface InitializeParams {
  apiVersion: string;
  pluginId: string;
  pluginDir: string;
  dataDir: string;
}

/** Host API backed by requests to Common. */
export function remoteHost(peer: RpcPeer): HostApi {
  const call = <T>(method: string, params?: unknown) => peer.request<T>(`host/${method}`, params);
  return {
    log: (level, message) => peer.notify("host/log", { level, message }),
    config: () => call("config"),
    storage: { get: (key) => call("storage.get", { key }), set: (key, value) => call("storage.set", { key, value }) },
    secret: (name) => call("secret", { name }),
    files: {
      read: (path) => call("files.read", { path }),
      readBase64: (path) => call("files.readBase64", { path }),
      write: (path, content) => call("files.write", { path, content }),
      writeBase64: (path, data) => call("files.writeBase64", { path, data }),
      remove: (path) => call("files.remove", { path }),
      move: (from, to) => call("files.move", { from, to }),
      list: (options) => call("files.list", options ?? {}),
      search: (options) => call("files.search", options),
      exists: (path) => call("files.exists", { path }),
    },
    exec: (command, args, options) => call("exec", { command, args, options }),
    callTool: (tool, input) => call("tools.call", { tool, input }),
    bridge: (method, params) => call("bridge", { method, params }),
    emit: (event, payload) => peer.notify("host/emit", { event, payload }),
  };
}

function toolDefinition(tool: NonNullable<PluginModule["tools"]>[number]): ToolDefinition {
  const { execute: _execute, preview: _preview, ...definition } = tool;
  return definition;
}

export function describePlugin(module: PluginModule): PluginContributions {
  return {
    tools: module.tools?.map(toolDefinition),
    engines: module.engines?.map(({ discover: _d, detect: _t, create: _c, ops, ...descriptor }) => {
      // An operation without an implementation must not be advertised, whatever the table says.
      for (const op of Object.keys(ops)) {
        if (!descriptor.capabilities[op]) throw new Error(`Engine "${descriptor.id}" implements ${op} but does not declare its capability`);
      }
      return descriptor;
    }),
    providers: module.providers?.map(({ models: _m, stream: _s, ...descriptor }) => descriptor),
    environment: Boolean(module.environment),
  };
}

/** Connects a plugin module to the plugin protocol. Used by the Node plugin host and by tests. */
export function servePlugin(module: PluginModule, peer: RpcPeer, onShutdown: () => void = () => {}): void {
  let context: PluginContext | null = null;
  const base = (): PluginContext => {
    if (!context) throw new RpcError(RPC.invalid, "The plugin is not initialized");
    return context;
  };
  const callContext = (params: any, signal: AbortSignal): EngineCallContext => ({
    ...base(),
    signal,
    project: params.context?.project ?? null,
    install: params.context?.install ?? null,
    bridgeEndpoint: params.context?.bridgeEndpoint ?? null,
    progress: (message, fraction) => peer.notify("host/progress", { callId: params.context?.callId, message, fraction }),
  });
  const find = <T extends { id: string }>(list: T[] | undefined, id: string, kind: string): T => {
    const item = list?.find((entry) => entry.id === id);
    if (!item) throw new RpcError(RPC.params, `Unknown ${kind}: ${id}`);
    return item;
  };

  peer
    .handle("initialize", async (params: InitializeParams) => {
      context = { pluginId: params.pluginId, pluginDir: params.pluginDir, dataDir: params.dataDir, platform: process.platform, host: remoteHost(peer) };
      await module.activate?.(context);
      return describePlugin(module);
    })
    .handle("tool/call", (params, signal) => find(module.tools, params.tool, "tool").execute(params.input, callContext(params, signal) as CallContext))
    .handle("tool/preview", (params, signal) => find(module.tools, params.tool, "tool").preview?.(params.input, callContext(params, signal)) ?? null)
    .handle("engine/discover", (params, signal) => find(module.engines, params.engine, "engine").discover(callContext(params, signal)))
    .handle("engine/detect", (params, signal) => find(module.engines, params.engine, "engine").detect(params.dir, callContext(params, signal)))
    .handle("engine/create", (params, signal) => find(module.engines, params.engine, "engine").create(params.input, callContext(params, signal)))
    .handle("engine/op", (params, signal) => {
      const engine = find(module.engines, params.engine, "engine");
      const op = engine.ops[params.op as keyof typeof engine.ops];
      if (!op) throw new RpcError(RPC.method, `${engine.name} does not implement ${params.op}`);
      const ctx = callContext(params, signal);
      if (!ctx.project) throw new RpcError(RPC.params, "No project is open");
      return op(params.input, ctx as Parameters<typeof op>[1]);
    })
    .handle("provider/models", (params, signal) => find(module.providers, params.provider, "provider").models(callContext(params, signal)))
    .handle("provider/stream", (params, signal) =>
      find(module.providers, params.provider, "provider").stream(
        params.request,
        (delta) => peer.notify("provider/delta", { streamId: params.streamId, delta }),
        callContext(params, signal),
      ),
    )
    .handle("environment/scan", (params, signal) => module.environment?.scan(callContext(params, signal)) ?? [])
    .handle("event", (params) => module.onEvent?.(params, base()))
    .handle("shutdown", async () => {
      await module.deactivate?.();
      // Let the reply leave before the process ends.
      setTimeout(onShutdown, 20);
      return null;
    });
}
