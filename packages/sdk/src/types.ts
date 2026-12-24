/**
 * Public contract types shared by Common and every plugin.
 * These types mirror the JSON that crosses the process boundary, so a plugin in any
 * language can implement them. See docs/plugin-protocol.md.
 */

/** Version of the plugin API. Follows semver: breaking protocol changes bump the major. */
export const API_VERSION = "1.0.0";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: unknown };
/** A JSON Schema (draft 2020-12 or draft-07) object. */
export type JsonSchema = { [key: string]: unknown };

// ---------------------------------------------------------------------------------------------
// Diagnostics and results

export type Severity = "error" | "warning" | "info";

export interface Diagnostic {
  severity: Severity;
  message: string;
  /** Stable machine-readable code, e.g. "GDScript/parse" or "CS0103". */
  code?: string;
  /** Path relative to the project root when the file is inside it. */
  file?: string;
  line?: number;
  column?: number;
  /** What to do about it. */
  hint?: string;
  /** Official page that explains or fixes it. */
  url?: string;
  source?: string;
}

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; /** base64 */ data: string; caption?: string }
  | { type: "json"; value: unknown };

export interface ToolError {
  /** Stable code, e.g. "invalid_input", "permission_denied", "capability_unsupported", "timeout". */
  code: string;
  message: string;
  hint?: string;
}

export interface ToolResult {
  ok: boolean;
  /** One line for the activity log. */
  summary?: string;
  /** Structured payload. Prefer this over prose: agents and panels both read it. */
  data?: unknown;
  /** Rich parts such as text and images. */
  content?: ContentPart[];
  diagnostics?: Diagnostic[];
  error?: ToolError;
}

// ---------------------------------------------------------------------------------------------
// Tools

/**
 * What a tool can do to the world. The permission policy decides on these, so declare every one
 * that applies. An undeclared effect is a bug in the plugin.
 */
export type Effect =
  /** Reads project or machine state. */
  | "read"
  /** Changes files in the project. Always checkpointed. */
  | "write"
  /** Starts a process or runs code. */
  | "execute"
  /** Talks to a network service. */
  | "network"
  /** Changes a running game or editor. Not covered by file undo. */
  | "live"
  /** Cannot be undone by Common. */
  | "destructive"
  /** Installs software, needs elevation or changes the machine. */
  | "system"
  /** Updates the notes and tasks Common keeps for the project. Not for game files. */
  | "notes"
  /** Makes something visible to other people: publish, deploy, push. */
  | "publish";

export interface ToolDefinition {
  /** Globally unique. Letters, digits, "_" and "-", at most 64 characters. */
  id: string;
  title: string;
  /** Written for an AI agent: what it does, when to use it, what it returns. */
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  effects: Effect[];
  /** Default 120000. 0 disables the timeout. */
  timeoutMs?: number;
  /** Words that help tool search. */
  tags?: string[];
  /** Offer the tool only when a project of this engine is open. */
  engine?: string;
  /** Offer the tool only when any project is open. */
  requiresProject?: boolean;
  /** Always present in the agent's tool list instead of being found through tool search. */
  core?: boolean;
}

/** Shown to the human before an action is approved. */
export interface ToolPreview {
  summary: string;
  files?: FilePreview[];
  command?: string;
}

export interface FilePreview {
  path: string;
  /** null when the file does not exist yet. */
  before: string | null;
  /** null when the file will be deleted. */
  after: string | null;
}

// ---------------------------------------------------------------------------------------------
// Projects and engines

export interface EngineInstall {
  /** Stable for this machine, e.g. "godot:C:/Godot/Godot.exe". */
  id: string;
  engine: string;
  version: string;
  /** Install root. */
  path: string;
  /** Main executable when there is one. */
  executable?: string;
  /** Free-form flags such as "mono", "source-build", "tools-missing". */
  features?: string[];
  /** Problems found while inspecting the install. */
  diagnostics?: Diagnostic[];
}

export interface EngineProjectInfo {
  engine: string;
  name: string;
  /** Engine version the project asks for, when it says. */
  engineVersion?: string;
  languages?: string[];
  mainScene?: string;
  targets?: string[];
  metadata?: JsonObject;
}

export type CapabilityLevel = "full" | "partial" | "none";

export interface Capability {
  level: CapabilityLevel;
  /** Mechanism behind it, e.g. "headless GDScript" or "RunUAT BuildCookRun". */
  via?: string;
  /** Limits the user should know about. Required in spirit for "partial" and "none". */
  note?: string;
}

/** Used by the engine advisor. Scores run from 0 (poor) to 5 (excellent). */
export interface EngineProfile {
  summary: string;
  licensing: { summary: string; openSource: boolean; royalty: string; url: string };
  platforms: string[];
  languages: string[];
  scores: {
    visual3d: number;
    twoD: number;
    performance: number;
    easeOfUse: number;
    aiOperability: number;
    iterationSpeed: number;
    ecosystem: number;
  };
  strengths: string[];
  limitations: string[];
  docsUrl: string;
  downloadUrl: string;
  /** Date the facts above were last reviewed, ISO format. */
  reviewed: string;
}

export interface EngineInstallMethod {
  id: string;
  title: string;
  /** Automated: Common runs this after approval. */
  command?: { command: string; args: string[]; elevated?: boolean };
  /** Manual: open this official page. */
  url?: string;
  instructions?: string;
}

export interface EngineDescriptor {
  id: string;
  name: string;
  profile: EngineProfile;
  capabilities: Partial<Record<string, Capability>>;
  /** Globs of generated content that checkpoints and search skip. */
  ignore: string[];
  /** Environment component ids this engine needs. */
  requirements?: { component: string; optional?: boolean; reason: string }[];
  installMethods: EngineInstallMethod[];
  /** Folder names or globs, relative to a project root, that mark a project. */
  projectMarkers: string[];
}

export interface ProblemMatcher {
  /** JavaScript regular expression source, applied per line. */
  pattern: string;
  source?: string;
  severity?: Severity;
  /** Capture group numbers. */
  groups: { severity?: number; code?: number; file?: number; line?: number; column?: number; message: number };
  /** Location on the line after the message, for engines that print it there. */
  next?: { pattern: string; file?: number; line?: number; column?: number };
}

export interface LaunchSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Also follow this log file, for engines that do not log to stdout. */
  logFile?: string;
  matchers?: ProblemMatcher[];
  /** Exit codes that mean success. Default [0]. */
  okExitCodes?: number[];
}

/** What an engine operation returns: a finished result, or a process for Common to supervise. */
export type OpResult =
  | ({
      kind: "result";
      /** Only for project creation: text files Common writes into the new project folder. */
      files?: Record<string, string>;
    } & Omit<ToolResult, "ok"> & { ok?: boolean })
  | {
      kind: "process";
      label: string;
      spec: LaunchSpec;
      /** true: the tool call finishes with the process. false: it returns a run id at once. */
      wait: boolean;
      /** The process will connect back over the Common Bridge Protocol. */
      expectsBridge?: boolean;
      /** Reported when the process succeeds, e.g. the build output folder. */
      data?: unknown;
    };

export interface BridgeEndpoint {
  host: string;
  port: number;
  token: string;
}

export interface ProjectRef {
  root: string;
  name: string;
  engine: string;
  engineVersion?: string;
  info: EngineProjectInfo;
}

// ---------------------------------------------------------------------------------------------
// Environment

export type ComponentStatus = "ok" | "missing" | "outdated" | "incompatible" | "unknown";

export interface EnvironmentComponent {
  id: string;
  name: string;
  category: "compiler" | "sdk" | "runtime" | "build-tool" | "vcs" | "launcher" | "other";
  status: ComponentStatus;
  version?: string;
  path?: string;
  /** Why it matters. */
  purpose: string;
  diagnostics?: Diagnostic[];
  install?: EngineInstallMethod[];
}

// ---------------------------------------------------------------------------------------------
// AI providers

export type ReasoningLevel = "off" | "low" | "medium" | "high" | "max";

export interface ModelInfo {
  id: string;
  name: string;
  contextWindow: number;
  maxOutput: number;
  supportsTools: boolean;
  supportsImages: boolean;
  reasoning: ReasoningLevel[];
  /** The model runs on this machine. */
  local?: boolean;
}

export interface ProviderDescriptor {
  id: string;
  name: string;
  /** Secret that holds the credential, if the provider needs one. */
  secret?: string;
  /** false when the provider can run without the secret. */
  secretRequired?: boolean;
  defaultModel?: string;
  docsUrl?: string;
}

export type MessagePart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  /** `opaque` carries provider data that must be replayed unchanged, such as signatures. */
  | { type: "thinking"; text: string; opaque?: unknown }
  | { type: "tool_call"; id: string; name: string; input: unknown; /** Set when arguments were not valid JSON. */ invalid?: string }
  | { type: "tool_result"; id: string; name: string; isError: boolean; content: ({ type: "text"; text: string } | { type: "image"; mimeType: string; data: string })[] };

export interface ModelMessage {
  role: "user" | "assistant";
  parts: MessagePart[];
  /** Provider-native copy of an assistant turn. Replayed as is to the provider that wrote it. */
  native?: { provider: string; model: string; content: unknown };
}

export interface ModelTool {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export interface ModelRequest {
  model: string;
  system: string;
  messages: ModelMessage[];
  tools: ModelTool[];
  reasoning: ReasoningLevel;
  maxOutputTokens?: number;
}

export type ModelDelta =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool_call_start"; id: string; name: string };

export type StopReason = "end" | "tool_calls" | "max_tokens" | "refusal" | "error";

export interface ModelResponse {
  message: ModelMessage;
  stopReason: StopReason;
  /** Explains a refusal or an unusual stop. */
  stopDetail?: string;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
}

// ---------------------------------------------------------------------------------------------
// Manifest

export interface PluginPermissions {
  /** Project files through the host API. */
  files?: "none" | "read" | "write";
  /** Absolute paths or $variables: $home, $appdata, $data, $plugin, $project. "*" reads anything. Enforced for Node plugins. */
  paths?: { read?: string[]; write?: string[] };
  /** Executables the plugin may start through the host. "$engine" is any discovered engine install. "*" is any. */
  process?: string[];
  /** Host names. "*" is any. */
  network?: string[];
  /** Named secrets the plugin may read. */
  secrets?: string[];
  /** Call other tools through the host. */
  tools?: boolean;
  /** Talk to running games and editors over the bridge. */
  bridge?: boolean;
  /** Start child processes directly instead of through the host. Removes most isolation. */
  nativeProcess?: boolean;
}

export type PluginRuntime =
  | { type: "node"; main: string }
  /** Any executable that speaks the plugin protocol over stdio. */
  | { type: "process"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "mcp"; transport: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "mcp"; transport: "http"; url: string; secret?: string }
  /** No code: only declarative contributions. */
  | { type: "none" };

/** A tool that needs no code. `{{name}}` in strings is replaced with the input value. */
export interface DeclarativeTool extends ToolDefinition {
  run:
    | { type: "command"; command: string; args: string[]; cwd?: string; output?: "text" | "json"; matchers?: ProblemMatcher[] }
    | { type: "http"; method: string; url: string; headers?: Record<string, string>; body?: unknown; output?: "text" | "json" };
}

export interface ProjectTemplate {
  id: string;
  engine: string;
  title: string;
  description: string;
  /** Folder in the plugin copied over a new project. `{{name}}` is replaced in text files. */
  path: string;
}

export interface WorkflowStep {
  id: string;
  tool: string;
  /** Strings may use {{input.x}} and {{steps.id.data.x}}. */
  input?: JsonObject;
  /** Continue when the step fails. */
  optional?: boolean;
}

export interface Workflow {
  id: string;
  title: string;
  description: string;
  inputSchema?: JsonSchema;
  steps: WorkflowStep[];
}

export interface PanelContribution {
  id: string;
  title: string;
  /** HTML file in the plugin. Runs in a sandboxed frame. */
  entry: string;
}

export interface CommandContribution {
  id: string;
  title: string;
  tool: string;
  input?: JsonObject;
}

export interface PluginManifest {
  $schema?: string;
  manifestVersion: 1;
  id: string;
  name: string;
  version: string;
  description: string;
  license?: string;
  author?: string;
  homepage?: string;
  /** Semver range of the plugin API this plugin supports. */
  common: string;
  platforms?: ("win32" | "darwin" | "linux")[];
  runtime: PluginRuntime;
  dependencies?: Record<string, string>;
  permissions?: PluginPermissions;
  /** Event types to receive. "*" at the end matches a prefix. */
  events?: string[];
  /** Stop the process after this long without calls. Default 300000. 0 keeps it running. */
  idleTimeoutMs?: number;
  contributes?: {
    tools?: DeclarativeTool[];
    /** Folders that contain SKILL.md. "skills/*" is allowed. */
    skills?: string[];
    templates?: ProjectTemplate[];
    workflows?: Workflow[];
    panels?: PanelContribution[];
    commands?: CommandContribution[];
    /** JSON Schema for the plugin's settings. Common builds the form from it. */
    settings?: JsonSchema;
  };
}

/** What a running plugin reports from `initialize`. */
export interface PluginContributions {
  tools?: ToolDefinition[];
  engines?: EngineDescriptor[];
  providers?: ProviderDescriptor[];
  environment?: boolean;
}
