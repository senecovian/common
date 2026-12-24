import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { API_VERSION } from "@common/sdk";
import type { ContentPart, Effect, ModelDelta, PluginContributions, PluginManifest, ToolResult } from "@common/sdk";
import { RpcPeer, readLines } from "@common/sdk/rpc";
import { cleanEnvironment, killTree, spawnProgram } from "./process.ts";
import { CommonError } from "./util.ts";

/** A started plugin, whatever it is written in. */
export interface PluginRuntimeHandle {
  contributions: PluginContributions;
  request<T>(method: string, params: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  notify(method: string, params: unknown): void;
  stop(): Promise<void>;
}

export interface RuntimeOptions {
  manifest: PluginManifest;
  dir: string;
  dataDir: string;
  projectRoot: string | null;
  /** Folder whose node_modules a bundled plugin may read. */
  bundled: boolean;
  registerHost(peer: RpcPeer): void;
  onDelta(streamId: string, delta: ModelDelta): void;
  onLog(level: string, message: string): void;
  onExit(reason: string): void;
  secret(name: string): Promise<string | null>;
}

const START_TIMEOUT = 20_000;

export function nodeBinary(): string {
  return process.env.COMMON_NODE ?? process.execPath;
}

/** Replaces $home, $data, $plugin and $project. Returns null when no project is open. */
function expandPath(value: string, options: RuntimeOptions): string | null {
  if (value.includes("$project") && !options.projectRoot) return null;
  return path.resolve(
    value
      .replace("$home", os.homedir())
      .replace("$appdata", process.env.APPDATA ?? path.join(os.homedir(), ".config"))
      .replace("$data", options.dataDir)
      .replace("$plugin", options.dir)
      .replace("$project", options.projectRoot ?? ""),
  );
}

/** A file of the plugin SDK, for processes that Common starts. */
export function sdkFile(name: "host" | "index" | "testing"): string {
  // Packaged builds place the SDK next to the service. Development runs it from the workspace.
  const packaged = path.join(path.dirname(fileURLToPath(import.meta.url)), "sdk", `${name}.js`);
  return existsSync(packaged) ? packaged : fileURLToPath(import.meta.resolve(name === "index" ? "@common/sdk" : `@common/sdk/${name}`));
}

function nodeArguments(main: string, options: RuntimeOptions): string[] {
  const permissions = options.manifest.permissions ?? {};
  const host = sdkFile("host");
  const read = new Set([path.dirname(host), options.dir, options.dataDir]);
  const write = new Set([options.dataDir]);
  if (options.bundled) {
    // Bundled plugins keep their libraries in the workspace during development.
    for (let folder = path.dirname(options.dir); ; folder = path.dirname(folder)) {
      const modules = path.join(folder, "node_modules");
      if (existsSync(modules)) read.add(modules);
      if (folder === path.dirname(folder)) break;
    }
  }
  for (const item of permissions.paths?.read ?? []) {
    if (item === "*") {
      read.add("*");
      continue;
    }
    const expanded = expandPath(item, options);
    if (expanded) read.add(expanded);
  }
  for (const item of permissions.paths?.write ?? []) {
    const expanded = expandPath(item, options);
    if (!expanded) continue;
    write.add(expanded);
    read.add(expanded);
  }
  return [
    "--permission",
    ...[...read].map((item) => `--allow-fs-read=${item}`),
    ...[...write].map((item) => `--allow-fs-write=${item}`),
    ...(permissions.network?.length ? ["--allow-net"] : []),
    ...(permissions.nativeProcess ? ["--allow-child-process"] : []),
    host,
    main,
  ];
}

function programPath(command: string, dir: string): string {
  // The python.org installer for Windows has no python3, and current macOS and Linux have no python.
  if (command === "python" && process.platform !== "win32") return "python3";
  const local = path.resolve(dir, command);
  return /[\\/]/.test(command) && existsSync(local) ? local : command;
}

export async function startRuntime(options: RuntimeOptions): Promise<PluginRuntimeHandle> {
  const { runtime } = options.manifest;
  await fs.mkdir(options.dataDir, { recursive: true });
  switch (runtime.type) {
    case "none":
      return { contributions: {}, request: () => Promise.reject(new CommonError("unsupported", "This plugin has no code")), notify() {}, stop: async () => {} };
    case "node":
      return startProcess(nodeBinary(), nodeArguments(path.resolve(options.dir, runtime.main), options), options, { COMMON_PLUGIN_NETWORK: JSON.stringify(options.manifest.permissions?.network ?? []) });
    case "process":
      return startProcess(programPath(runtime.command, options.dir), runtime.args ?? [], options, runtime.env ?? {});
    case "mcp":
      return startMcp(options);
  }
}

async function startProcess(command: string, args: string[], options: RuntimeOptions, env: Record<string, string>): Promise<PluginRuntimeHandle> {
  const child: ChildProcess = spawnProgram(command, args, { cwd: options.dir, env: cleanEnvironment(env), stdio: "pipe" });
  const peer = new RpcPeer((line) => void child.stdin!.write(line + "\n"));
  let stopping = false;
  let lastError = "";
  child.stdin!.on("error", () => {});
  readLines(child.stdout!, (line) => peer.receive(line));
  readLines(child.stderr!, (line) => {
    if (!line.trim()) return;
    lastError = `${lastError}\n${line}`.slice(-4000);
    options.onLog("info", line);
  });
  peer.onNoise = (line) => options.onLog("debug", line);
  peer.handle("provider/delta", ({ streamId, delta }) => options.onDelta(streamId, delta));
  options.registerHost(peer);
  const exited = new Promise<void>((resolve) => {
    const finish = (reason: string) => {
      peer.close(new CommonError("plugin_stopped", `${options.manifest.name} stopped: ${reason}`, lastError.trim() || undefined));
      if (!stopping) options.onExit(`${reason}${lastError ? `\n${lastError.trim()}` : ""}`);
      resolve();
    };
    child.on("error", (error) => finish(error.message));
    child.on("exit", (code, signal) => finish(signal ? `signal ${signal}` : `exit code ${code}`));
  });
  let contributions: PluginContributions;
  try {
    contributions =
      (await peer.request<PluginContributions | null>(
        "initialize",
        { apiVersion: API_VERSION, pluginId: options.manifest.id, pluginDir: options.dir, dataDir: options.dataDir },
        { timeoutMs: START_TIMEOUT },
      )) ?? {};
  } catch (error) {
    stopping = true;
    killTree(child);
    throw new CommonError("plugin_start_failed", `${options.manifest.name} could not start: ${(error as Error).message}`, lastError.trim() || undefined);
  }
  return {
    contributions,
    request: (method, params, requestOptions) => peer.request(method, params, requestOptions),
    notify: (method, params) => peer.notify(method, params),
    async stop() {
      if (stopping) return exited;
      stopping = true;
      await peer.request("shutdown", {}, { timeoutMs: 2000 }).catch(() => {});
      const forced = setTimeout(() => killTree(child), 1000);
      await exited;
      clearTimeout(forced);
    },
  };
}

/** Presents an MCP server as a plugin. Its tools become ordinary Common tools. */
async function startMcp(options: RuntimeOptions): Promise<PluginRuntimeHandle> {
  const { runtime, id, name } = options.manifest;
  if (runtime.type !== "mcp") throw new Error("Not an MCP runtime");
  const client = new Client({ name: "common", version: API_VERSION });
  if (runtime.transport === "stdio") {
    const transport = new StdioClientTransport({ command: programPath(runtime.command, options.dir), args: runtime.args ?? [], env: cleanEnvironment(runtime.env), cwd: options.dir, stderr: "pipe" });
    transport.stderr?.on("data", (chunk: Buffer) => options.onLog("info", chunk.toString("utf8").trimEnd()));
    await client.connect(transport, { timeout: START_TIMEOUT });
  } else {
    const token = runtime.secret ? await options.secret(runtime.secret) : null;
    await client.connect(new StreamableHTTPClientTransport(new URL(runtime.url), { requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined }), { timeout: START_TIMEOUT });
  }
  let stopping = false;
  client.onclose = () => {
    if (!stopping) options.onExit("the MCP server closed the connection");
  };
  const prefix = (id.split(".").at(-1) ?? id).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 20);
  const names = new Map<string, string>();
  const tools: NonNullable<PluginContributions["tools"]> = [];
  let cursor: string | undefined;
  do {
    const page = await client.listTools(cursor ? { cursor } : undefined);
    for (const tool of page.tools) {
      const toolId = `${prefix}__${tool.name.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
      names.set(toolId, tool.name);
      // Servers describe themselves, so a "read only" hint must not lower the guard.
      const effects: Effect[] = ["execute", "network"];
      if (tool.annotations?.destructiveHint) effects.push("destructive");
      tools.push({ id: toolId, title: tool.title ?? tool.annotations?.title ?? tool.name, description: tool.description ?? `${tool.name} from ${name}`, inputSchema: tool.inputSchema as Record<string, unknown>, effects, tags: ["mcp", name] });
    }
    cursor = page.nextCursor;
  } while (cursor);
  return {
    contributions: { tools },
    async request<T>(method: string, params: unknown, requestOptions?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
      if (method === "tool/preview") return null as T;
      if (method !== "tool/call") throw new CommonError("unsupported", `MCP servers do not support ${method}`);
      const { tool, input } = params as { tool: string; input: Record<string, unknown> };
      const result = await client.callTool({ name: names.get(tool) ?? tool, arguments: input }, undefined, { timeout: requestOptions?.timeoutMs || 24 * 3600_000, signal: requestOptions?.signal });
      return fromMcp(result as McpResult) as T;
    },
    notify() {},
    async stop() {
      stopping = true;
      await client.close();
    },
  };
}

interface McpResult {
  isError?: boolean;
  structuredContent?: unknown;
  content?: { type: string; text?: string; data?: string; mimeType?: string; resource?: { text?: string; uri: string } }[];
}

function fromMcp(result: McpResult): ToolResult {
  const content: ContentPart[] = (result.content ?? []).map((part): ContentPart => {
    if (part.type === "text") return { type: "text", text: part.text ?? "" };
    if (part.type === "image") return { type: "image", mimeType: part.mimeType ?? "image/png", data: part.data ?? "" };
    if (part.type === "resource") return { type: "text", text: part.resource?.text ?? part.resource?.uri ?? "" };
    return { type: "json", value: part };
  });
  if (result.isError) {
    const message = content.map((part) => (part.type === "text" ? part.text : "")).join("\n").trim();
    return { ok: false, error: { code: "tool_failed", message: message || "The tool reported an error" }, content };
  }
  return { ok: true, data: result.structuredContent, content };
}
