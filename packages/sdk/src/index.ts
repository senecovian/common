import type { EngineOpId } from "./engine-ops.ts";
import type {
  BridgeEndpoint,
  EngineDescriptor,
  EngineInstall,
  EngineProjectInfo,
  EnvironmentComponent,
  JsonObject,
  ModelDelta,
  ModelInfo,
  ModelRequest,
  ModelResponse,
  OpResult,
  ProjectRef,
  ProviderDescriptor,
  ToolDefinition,
  ToolPreview,
  ToolResult,
} from "./types.ts";

export * from "./types.ts";
export { ENGINE_OPS } from "./engine-ops.ts";
export type { EngineOpDefinition, EngineOpId } from "./engine-ops.ts";
export { failure, success, text, parseKeyValues, parseVersion, stringifyKeyValues } from "./helpers.ts";
export type { KeyValues } from "./helpers.ts";
export { parseXmlDocs, searchApi } from "./api-index.ts";
export type { ApiEntry, ApiMatches } from "./api-index.ts";

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface FileEntry {
  path: string;
  type: "file" | "directory";
  size: number;
}

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

/** Everything a plugin can ask Common to do. Each call is checked against the manifest's permissions. */
export interface HostApi {
  log(level: "debug" | "info" | "warn" | "error", message: string): void;
  /** Settings the user entered for this plugin. */
  config(): Promise<JsonObject>;
  /** Small persistent key-value store private to this plugin. */
  storage: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };
  /** null when the user has not stored it. */
  secret(name: string): Promise<string | null>;
  /** Project files. Paths are relative to the project root and cannot leave it. */
  files: {
    read(path: string): Promise<string>;
    readBase64(path: string): Promise<string>;
    write(path: string, content: string): Promise<void>;
    /** Writes binary content such as images and sounds. */
    writeBase64(path: string, data: string): Promise<void>;
    remove(path: string): Promise<void>;
    move(from: string, to: string): Promise<void>;
    list(options?: { glob?: string; limit?: number }): Promise<FileEntry[]>;
    search(options: { pattern: string; glob?: string; regex?: boolean; caseSensitive?: boolean; limit?: number }): Promise<SearchMatch[]>;
    exists(path: string): Promise<boolean>;
  };
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  callTool(tool: string, input: JsonObject): Promise<ToolResult>;
  /** Call a method on the connected game or editor. */
  bridge(method: string, params?: JsonObject): Promise<unknown>;
  emit(event: string, payload: unknown): void;
}

export interface PluginContext {
  pluginId: string;
  /** Folder the plugin was loaded from. */
  pluginDir: string;
  /** Private writable folder. */
  dataDir: string;
  platform: NodeJS.Platform;
  host: HostApi;
}

export interface CallContext extends PluginContext {
  signal: AbortSignal;
  /** The open project, if any. */
  project: ProjectRef | null;
  /** The engine install the project uses. Set for tools that name an `engine`, when one is installed. */
  install: EngineInstall | null;
  progress(message: string, fraction?: number): void;
}

export interface EngineCallContext extends CallContext {
  /** Where a game or editor started by this call should connect. */
  bridgeEndpoint: BridgeEndpoint | null;
}

export interface ToolModule<I = any> extends ToolDefinition {
  execute(input: I, ctx: CallContext): Promise<ToolResult> | ToolResult;
  /** Describe the effect before it happens. Must not change anything. */
  preview?(input: I, ctx: CallContext): Promise<ToolPreview> | ToolPreview;
}

export interface EngineModule extends EngineDescriptor {
  discover(ctx: EngineCallContext): Promise<EngineInstall[]>;
  /** Return null when the folder is not a project of this engine. */
  detect(dir: string, ctx: EngineCallContext): Promise<EngineProjectInfo | null>;
  /** An engine that picks the folder name itself reports it as `data.root`. */
  create(input: { dir: string; name: string; template?: string }, ctx: EngineCallContext): Promise<OpResult>;
  ops: Partial<Record<EngineOpId, (input: any, ctx: EngineCallContext & { project: ProjectRef }) => Promise<OpResult>>>;
}

export interface ProviderModule extends ProviderDescriptor {
  models(ctx: CallContext): Promise<ModelInfo[]>;
  stream(request: ModelRequest, onDelta: (delta: ModelDelta) => void, ctx: CallContext): Promise<ModelResponse>;
}

export interface EnvironmentModule {
  scan(ctx: CallContext): Promise<EnvironmentComponent[]>;
}

export interface PluginModule {
  activate?(ctx: PluginContext): Promise<void> | void;
  deactivate?(): Promise<void> | void;
  tools?: ToolModule[];
  engines?: EngineModule[];
  providers?: ProviderModule[];
  environment?: EnvironmentModule;
  /** Receives the event types listed in the manifest's `events`. */
  onEvent?(event: { type: string; payload: unknown }, ctx: PluginContext): Promise<void> | void;
}

/** Identity function that gives a plugin module full typing. */
export function definePlugin(plugin: PluginModule): PluginModule {
  return plugin;
}

export function defineTool<I>(tool: ToolModule<I>): ToolModule<I> {
  return tool;
}

export function defineEngine(engine: EngineModule): EngineModule {
  return engine;
}

export function defineProvider(provider: ProviderModule): ProviderModule {
  return provider;
}
