import fs from "node:fs/promises";
import path from "node:path";
import { defineEngine, defineTool, failure, parseXmlDocs, searchApi, success } from "@common/sdk";
import type { ApiEntry, CallContext, Diagnostic, EngineCallContext, EngineInstall, JsonObject, OpResult, ProjectRef, ToolModule, ToolResult } from "@common/sdk";
import { exists, steamApps } from "./steam.ts";

type ProjectContext = EngineCallContext & { project: ProjectRef };

function cli(ctx: CallContext): string {
  if (!ctx.install) throw new Error("s&box is not installed. Install it from Steam.");
  return path.join(ctx.install.path, "bin", "managed", "sbox-cli.exe");
}

interface CliAnswer {
  ok: boolean;
  connected: boolean;
  text: string;
  value: unknown;
  images: string[];
}

/** One call to the running editor. Structured results are JSON, and images arrive as file paths. */
async function invoke(tool: string, input: JsonObject, ctx: CallContext, timeoutMs = 120_000): Promise<CliAnswer> {
  const result = await ctx.host.exec(cli(ctx), ["--call", tool, JSON.stringify(input)], { cwd: ctx.project!.root, timeoutMs });
  const text = (result.code === 0 ? result.stdout : result.stderr || result.stdout).trim();
  let value: unknown = text;
  if (result.code === 0) {
    try {
      value = JSON.parse(text);
    } catch {
      // Text answers are fine as they are.
    }
  }
  return { ok: result.code === 0, connected: result.code !== 1, text, value, images: text.match(/[A-Za-z]:[\\/][^\r\n"<>|*?]+\.(?:png|jpe?g)/gi) ?? [] };
}

function toResult(answer: CliAnswer): ToolResult {
  if (answer.ok) return typeof answer.value === "string" ? { ok: true, content: [{ type: "text", text: answer.value }] } : success(answer.value);
  if (!answer.connected) return failure("not_running", answer.text || "No s&box editor is running for this project", "Start it with engine_editor_open and wait until it has loaded.");
  return failure("tool_failed", answer.text);
}

async function forward(tool: string, input: JsonObject, ctx: CallContext): Promise<OpResult> {
  const { ok, ...rest } = toResult(await invoke(tool, input, ctx));
  return { kind: "result", ok, ...rest };
}

async function picture(answer: CliAnswer): Promise<ToolResult> {
  const [file] = answer.images;
  if (!answer.ok || !file) return toResult(answer);
  const data = await fs.readFile(file);
  return { ok: true, content: [{ type: "image", mimeType: /\.png$/i.test(file) ? "image/png" : "image/jpeg", data: data.toString("base64"), caption: "s&box" }] };
}

/** Compiler problems in whatever shape the editor reports them. */
function compilerDiagnostics(value: unknown): Diagnostic[] {
  const found: Diagnostic[] = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) return item.forEach(visit);
    if (!item || typeof item !== "object") return;
    const entry = Object.fromEntries(Object.entries(item).map(([key, field]) => [key.toLowerCase(), field])) as Record<string, unknown>;
    const severity = String(entry.severity ?? entry.level ?? "").toLowerCase();
    const message = entry.message ?? entry.text;
    if (typeof message === "string" && /error|warn/.test(severity)) {
      found.push({ severity: severity.includes("error") ? "error" : "warning", message, code: entry.code === undefined ? undefined : String(entry.code), file: typeof (entry.file ?? entry.path) === "string" ? String(entry.file ?? entry.path) : undefined, line: Number(entry.line) || undefined, source: "sbox" });
      return;
    }
    Object.values(item).forEach(visit);
  };
  visit(value);
  return found;
}

const apiCache = new Map<string, Promise<ApiEntry[]>>();

function apiIndex(install: EngineInstall): Promise<ApiEntry[]> {
  const key = `${install.id}:${install.version}`;
  let index = apiCache.get(key);
  if (!index) {
    index = (async () => {
      const folder = path.join(install.path, "bin", "managed");
      const names = (await fs.readdir(folder)).filter((name) => /^Sandbox\..+\.xml$/i.test(name));
      return (await Promise.all(names.map(async (name) => parseXmlDocs(await fs.readFile(path.join(folder, name), "utf8"))))).flat();
    })();
    index.catch(() => apiCache.delete(key));
    apiCache.set(key, index);
  }
  return index;
}

async function projectFile(dir: string): Promise<string | null> {
  const name = (await fs.readdir(dir).catch(() => [] as string[])).find((entry) => entry.endsWith(".sbproj"));
  return name ? path.join(dir, name) : null;
}

export const sbox = defineEngine({
  id: "sbox",
  name: "s&box",
  projectMarkers: ["*.sbproj"],
  ignore: [".sbox/", "obj/", "bin/", "*.csproj", "*.sln", "*.slnx", "**/*_c", "Properties/", "build/"],
  requirements: [{ component: "steam", reason: "Installs s&box and signs in to its services" }],
  installMethods: [{ id: "steam", title: "Install s&box with Steam", url: "steam://install/590830", instructions: "Steam opens and asks for a folder. Start s&box once so that it finishes the setup." }],
  profile: {
    summary: "Facepunch's game platform on Source 2, with C#, instant code reload and tools made for AI agents.",
    licensing: { summary: "Free to use. Games are published on the s&box platform, and standalone export has its own terms. Check them before a commercial release.", openSource: false, royalty: "None listed. Platform terms apply.", url: "https://sbox.game/legal" },
    platforms: ["Windows"],
    languages: ["C#"],
    scores: { visual3d: 4, twoD: 2, performance: 4, easeOfUse: 4, aiOperability: 5, iterationSpeed: 5, ecosystem: 2 },
    strengths: ["Code changes apply in the running game within seconds", "The editor exposes hundreds of tools that AI can call", "Modern Source 2 rendering and physics"],
    limitations: ["Runs on Windows only", "Young platform whose API still changes", "Players usually need s&box itself"],
    docsUrl: "https://sbox.game/dev/doc",
    downloadUrl: "steam://install/590830",
    reviewed: "2026-12-24",
  },
  capabilities: {
    project_inspect: { level: "full", via: "project files" },
    project_configure: { level: "partial", via: ".sbproj file", note: "Sets keys of the project file. Reopen the editor to apply them." },
    editor_open: { level: "full", via: "sbox-cli" },
    game_run: { level: "partial", via: "play mode in the editor", note: "The editor must be open. Start it with engine_editor_open first." },
    project_build: { level: "none", note: "s&box compiles code by itself. Publishing and standalone export are done in the editor." },
    assets_import: { level: "full", via: "sbox-cli asset_compile" },
    script_validate: { level: "full", via: "the editor's compiler", note: "The editor must be open." },
    scene_read: { level: "full", via: "sbox-cli", note: "Opens the scene in the editor." },
    scene_edit: { level: "none", note: "The editor's own scene tools do this better, with undo. Find them with sbox_tools and call them with sbox_call." },
    tests_run: { level: "none", note: "Unit tests run in Visual Studio or with dotnet test." },
    api_lookup: { level: "full", via: "API documentation files of the installed version" },
    script_exec: { level: "full", via: "run_csharp" },
    live_tree: { level: "full", via: "sbox-cli" },
    live_get: { level: "full", via: "sbox-cli" },
    live_set: { level: "partial", via: "sbox-cli", note: "Sets game object values. Use sbox_call with set_component for components." },
    live_call: { level: "none", note: "Use engine_live_eval." },
    live_screenshot: { level: "full", via: "sbox-cli", note: "Needs play mode or a camera in the scene." },
    live_input: { level: "none", note: "The editor's tools do not send player input. Call the game code with engine_live_eval." },
    live_metrics: { level: "full", via: "sbox-cli perf_overview" },
    live_eval: { level: "full", via: "run_csharp" },
  },

  async discover(ctx) {
    if (ctx.platform !== "win32") return [];
    const folders = [process.env.FACEPUNCH_ENGINE, (await steamApps(ctx)).find((app) => app.id === "590830")?.path].filter((folder): folder is string => Boolean(folder));
    const installs = new Map<string, EngineInstall>();
    for (const folder of folders) {
      if (!(await exists(path.join(folder, "bin", "managed", "sbox-cli.exe")))) continue;
      const root = await fs.realpath(folder);
      const version = (await fs.readFile(path.join(root, ".version"), "utf8").catch(() => "")).trim().split(/\s/)[0];
      installs.set(root.toLowerCase(), { id: `sbox:${root}`, engine: "sbox", version: version || "current", path: root, executable: path.join(root, "sbox-dev.exe") });
    }
    return [...installs.values()];
  },

  async detect(dir) {
    const file = await projectFile(dir);
    if (!file) return null;
    const project = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "")) as { Title?: string; Type?: string; Org?: string; Ident?: string; Metadata?: { StartupScene?: string } };
    return { engine: "sbox", name: project.Title || path.basename(file, ".sbproj"), languages: ["C#"], mainScene: project.Metadata?.StartupScene, metadata: { type: project.Type, ident: [project.Org, project.Ident].filter(Boolean).join(".") } };
  },

  async create(input, ctx) {
    const parent = path.dirname(input.dir);
    const result = await ctx.host.exec(cli(ctx), ["--new", input.name, "--template", input.template ?? "game.minimal", "--in", parent], { cwd: parent, timeoutMs: 120_000 });
    const file = /[^\r\n]+\.sbproj/.exec(result.stdout)?.[0]?.trim();
    if (result.code !== 0 || !file) return { kind: "result", ok: false, error: { code: "create_failed", message: result.stderr.trim() || result.stdout.trim() || "s&box did not create the project" } };
    // s&box names the folder after the project's ident, for example my_game.
    return { kind: "result", summary: "Created an s&box project", data: { root: path.dirname(path.resolve(parent, file)) } };
  },

  ops: {
    async project_inspect(_input, ctx) {
      const file = (await projectFile(ctx.project.root))!;
      const files = (await ctx.host.files.list({ limit: 50_000 })).map((entry) => entry.path);
      const pick = (pattern: RegExp, limit = 300) => files.filter((entry) => pattern.test(entry)).slice(0, limit);
      const status = await invoke("editor_status", {}, ctx, 20_000).catch(() => null);
      return { kind: "result", data: { ...ctx.project.info, install: ctx.install && { version: ctx.install.version }, project: JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "")), scenes: pick(/\.scene$/), prefabs: pick(/\.prefab$/), code: pick(/\.(cs|razor|scss)$/, 500), models: pick(/\.vmdl$/), materials: pick(/\.vmat$/), editor: status?.ok ? status.value : "not running" } };
    },
    async project_configure({ settings }, ctx) {
      const file = path.basename((await projectFile(ctx.project.root))!);
      const project = JSON.parse((await ctx.host.files.read(file)).replace(/^\uFEFF/, "")) as JsonObject;
      const previous: JsonObject = {};
      for (const [key, value] of Object.entries(settings as JsonObject)) {
        const parts = key.split(".");
        const last = parts.pop()!;
        if ([...parts, last].some((part) => part === "__proto__" || part === "constructor")) throw new Error(`Invalid key ${key}`);
        let owner = project;
        for (const part of parts) owner = (owner[part] ??= {}) as JsonObject;
        previous[key] = owner[last] ?? null;
        if (value === null) delete owner[last];
        else owner[last] = value;
      }
      await ctx.host.files.write(file, `${JSON.stringify(project, null, 2)}\n`);
      return { kind: "result", data: { previous } };
    },
    async editor_open(_input, ctx) {
      // The editor closes when the command line tool ends, so stopping this run closes both.
      return { kind: "process", label: "s&box editor", wait: false, spec: { command: cli(ctx), args: ["--project", (await projectFile(ctx.project.root))!] } };
    },
    async game_run({ scene, headless }, ctx): Promise<OpResult> {
      if (headless) return { kind: "result", ok: false, error: { code: "capability_unsupported", message: "s&box runs the game in the editor window" } };
      const calls = [...(scene ? [{ name: "open_scene", arguments: { path: scene } }] : []), { name: "play_start", arguments: {} }];
      const { ok, ...rest } = toResult(await invoke("call_tools", { calls }, ctx));
      return { kind: "result", ok, ...rest, summary: ok ? "Started play mode. Stop it with sbox_call and play_stop." : undefined };
    },
    async assets_import({ paths }, ctx) {
      if (!paths?.length) return { kind: "result", summary: "The editor compiles changed assets by itself. Name files to force it." };
      return forward("call_tools", { calls: (paths as string[]).map((file) => ({ name: "asset_compile", arguments: { path: file } })) }, ctx);
    },
    async script_validate(_input, ctx) {
      const answer = await invoke("compile_status", {}, ctx);
      const diagnostics = compilerDiagnostics(answer.value);
      const failed = diagnostics.some((item) => item.severity === "error");
      const { ok, error, ...rest } = toResult(answer);
      return { kind: "result", ok: ok && !failed, ...rest, diagnostics, error: error ?? (failed ? { code: "invalid_scripts", message: "The code does not compile" } : undefined) };
    },
    async scene_read({ path: scene, depth }, ctx) {
      return forward("call_tools", { calls: [{ name: "open_scene", arguments: { path: scene } }, { name: "scene_tree", arguments: depth ? { maxDepth: depth } : {} }] }, ctx);
    },
    async api_lookup({ symbol, limit = 20 }, ctx) {
      cli(ctx);
      const result = searchApi(await apiIndex(ctx.install!), symbol, limit);
      return { kind: "result", summary: result.exact ? undefined : `${symbol} is not documented in s&box ${ctx.install!.version}. Similar names are listed.`, data: { version: ctx.install!.version, ...result } };
    },
    async script_exec({ code }, ctx) {
      return runCode(code, ctx);
    },
    async live_tree({ root, depth = 4 }, ctx) {
      return root ? forward("get_game_object", { id: root, includeComponentProperties: false }, ctx) : forward("scene_tree", { maxDepth: depth }, ctx);
    },
    async live_get({ target }, ctx) {
      return forward("get_game_object", { id: target, includeComponentProperties: true }, ctx);
    },
    async live_set({ target, properties }, ctx) {
      return forward("set_game_object", { id: target, ...properties }, ctx);
    },
    async live_screenshot(_input, ctx) {
      const { ok, ...rest } = await picture(await invoke("camera_screenshot", {}, ctx));
      return { kind: "result", ok, ...rest };
    },
    async live_metrics(_input, ctx) {
      return forward("perf_overview", {}, ctx);
    },
    async live_eval({ code }, ctx) {
      return runCode(code, ctx);
    },
  },
});

async function runCode(code: string, ctx: ProjectContext): Promise<OpResult> {
  const body = /\breturn\b/.test(code) || code.includes(";") ? code : `return ${code};`;
  const file = path.join(ctx.dataDir, `run-${Date.now()}.cs`);
  await fs.writeFile(file, body);
  try {
    return await forward("run_csharp", { path: file }, ctx);
  } finally {
    await fs.rm(file, { force: true });
  }
}

export const sboxTools: ToolModule[] = [
  defineTool<{ query?: string; toolset?: string }>({
    id: "sbox_tools",
    title: "Find s&box editor tools",
    description: "Search the tools of the running s&box editor (scenes, components, assets, Hammer, UI, networking, performance) and read their input schemas. Give a toolset name for all schemas in it.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, toolset: { type: "string", description: "e.g. scene, component, asset, hammer, ui, network, perf" } }, additionalProperties: false },
    effects: ["read"],
    engine: "sbox",
    core: true,
    async execute({ query, toolset }, ctx) {
      if (toolset) return toResult(await invoke("describe_toolset", { name: toolset }, ctx));
      return toResult(await (query ? invoke("search_tools", { query }, ctx) : invoke("list_toolsets", {}, ctx)));
    },
  }),
  defineTool<{ calls: { name: string; arguments?: JsonObject }[] }>({
    id: "sbox_call",
    title: "Use s&box editor tools",
    description: "Call one or more tools of the running s&box editor in order. It stops at the first failure. Find names and schemas with sbox_tools.",
    inputSchema: {
      type: "object",
      properties: { calls: { type: "array", minItems: 1, items: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object", additionalProperties: true } }, required: ["name"], additionalProperties: false } } },
      required: ["calls"],
      additionalProperties: false,
    },
    // The editor's tools can save scenes and run code, so this declares the most that a call can do.
    effects: ["live", "write", "execute"],
    engine: "sbox",
    core: true,
    timeoutMs: 600_000,
    async execute({ calls }, ctx) {
      const [only] = calls;
      const answer = calls.length === 1 ? await invoke(only!.name, only!.arguments ?? {}, ctx, 600_000) : await invoke("call_tools", { calls }, ctx, 600_000);
      return answer.images.length ? picture(answer) : toResult(answer);
    },
  }),
  defineTool<{ minimumLevel?: string; limit?: number; since?: number; filter?: string }>({
    id: "sbox_console",
    title: "Read s&box console",
    description: "Recent log lines of the running s&box editor. Pass the returned cursor as since to read only new lines.",
    inputSchema: { type: "object", properties: { minimumLevel: { type: "string", enum: ["Trace", "Info", "Warn", "Error"] }, limit: { type: "integer", minimum: 1, maximum: 500 }, since: { type: "integer" }, filter: { type: "string" } }, additionalProperties: false },
    effects: ["read"],
    engine: "sbox",
    core: true,
    async execute(input, ctx) {
      return toResult(await invoke("read_console", input, ctx));
    },
  }),
];
