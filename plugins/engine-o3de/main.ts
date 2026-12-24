import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineEngine, definePlugin, defineTool, success } from "@common/sdk";
import type { EngineCallContext, EngineInstall, JsonObject, OpResult, ProblemMatcher, ProjectRef } from "@common/sdk";

type ProjectContext = EngineCallContext & { project: ProjectRef };

const MATCHERS: ProblemMatcher[] = [
  { pattern: "^\\s*(.+?)\\((\\d+)(?:,(\\d+))?\\)\\s*: (?:fatal )?(error|warning) (\\w+): (.+)$", source: "compiler", groups: { file: 1, line: 2, column: 3, severity: 4, code: 5, message: 6 } },
  { pattern: "^(.+?):(\\d+):(\\d+): (?:fatal )?(error|warning): (.+)$", source: "compiler", groups: { file: 1, line: 2, column: 3, severity: 4, message: 5 } },
  { pattern: "^CMake (Error|Warning)(?: at (.+?):(\\d+))?.*?:?\\s*(.*)$", source: "cmake", groups: { severity: 1, file: 2, line: 3, message: 4 } },
  { pattern: "^(?:<\\d\\d:\\d\\d:\\d\\d> )?\\[?(Error|Warning)\\]? ?(.+)$", source: "o3de", groups: { severity: 1, message: 2 } },
];

const PRESETS = { win32: "windows-default", linux: "linux-default", darwin: "mac-default" } as Record<string, string>;

function root(ctx: EngineCallContext): string {
  if (!ctx.install) throw new Error("O3DE is not installed. Install it under Environment.");
  return ctx.install.path;
}

function o3de(ctx: EngineCallContext): string {
  return path.join(root(ctx), "scripts", ctx.platform === "win32" ? "o3de.bat" : "o3de.sh");
}

const buildDir = (ctx: ProjectContext) => path.join(ctx.project.root, "build", PRESETS[ctx.platform] ?? "default");

/** Programs of an SDK install, or of the project's own build when it compiles C++. */
async function program(ctx: ProjectContext, name: string): Promise<string> {
  const file = ctx.platform === "win32" ? `${name}.exe` : name;
  const system = ctx.platform === "win32" ? "Windows" : ctx.platform === "darwin" ? "Mac" : "Linux";
  const candidates = [path.join(buildDir(ctx), "bin", "profile", file), path.join(root(ctx), "bin", system, "profile", "Default", file), path.join(root(ctx), "build", "bin", "profile", file)];
  for (const candidate of candidates) if (await fs.access(candidate).then(() => true, () => false)) return candidate;
  throw new Error(`${file} is not built yet. Run engine_script_validate first.`);
}

function errorCode(error: unknown): unknown {
  const value = error as { code?: unknown; data?: { code?: string } };
  return value.data?.code ?? value.code;
}

async function runOperation(request: JsonObject, ctx: ProjectContext): Promise<unknown> {
  try {
    return await ctx.host.bridge("editor.op", request);
  } catch (error) {
    if (errorCode(error) !== "not_running" && errorCode(error) !== "capability_unsupported") throw error;
  }
  const id = randomUUID();
  const input = path.join(ctx.dataDir, `${id}.request.json`);
  const output = path.join(ctx.dataDir, `${id}.result.json`);
  await fs.writeFile(input, JSON.stringify(request));
  try {
    ctx.progress("Starting the O3DE editor");
    const result = await ctx.host.exec(await program(ctx, "Editor"), ["--project-path", ctx.project.root, "--BatchMode", "--autotest_mode", "--runpython", path.join(ctx.pluginDir, "python", "common_bridge.py")], { env: { COMMON_REQUEST: input, COMMON_RESULT: output }, timeoutMs: 1_800_000 });
    const source = await fs.readFile(output, "utf8").catch(() => null);
    if (source === null) throw new Error(`The editor ended without a result (exit code ${result.code}).\n${result.stdout.slice(-1500)}`);
    const answer = JSON.parse(source) as { value?: unknown; error?: string };
    if (answer.error) throw new Error(answer.error);
    return answer.value;
  } finally {
    await Promise.all([fs.rm(input, { force: true }), fs.rm(output, { force: true })]);
  }
}

async function configure(ctx: ProjectContext): Promise<void> {
  if (await fs.access(path.join(buildDir(ctx), "CMakeCache.txt")).then(() => true, () => false)) return;
  ctx.progress("Configuring with CMake");
  const result = await ctx.host.exec("cmake", ["-B", buildDir(ctx), "-S", ctx.project.root, ...(ctx.platform === "win32" ? [] : ["-G", "Ninja Multi-Config"])], { cwd: ctx.project.root, timeoutMs: 3_600_000 });
  if (result.code !== 0) throw new Error(`CMake could not configure the project:\n${`${result.stdout}\n${result.stderr}`.trim().slice(-2500)}`);
}

async function editorSpec(ctx: ProjectContext, env: Record<string, string>): Promise<OpResult> {
  const bridge = ctx.bridgeEndpoint;
  return {
    kind: "process",
    label: "O3DE editor",
    wait: false,
    expectsBridge: Boolean(bridge),
    spec: { command: await program(ctx, "Editor"), args: ["--project-path", ctx.project.root, ...(bridge ? ["--runpython", path.join(ctx.pluginDir, "python", "common_bridge.py")] : [])], env: { ...env, ...(bridge ? { COMMON_BRIDGE_HOST: bridge.host, COMMON_BRIDGE_PORT: String(bridge.port), COMMON_BRIDGE_TOKEN: bridge.token } : {}) }, matchers: MATCHERS },
  };
}

const engine = defineEngine({
  id: "o3de",
  name: "O3DE",
  projectMarkers: ["project.json"],
  ignore: ["build/", "Cache/", "user/", "AssetProcessorTemp/"],
  requirements: [
    { component: "cmake", reason: "Configures and builds every O3DE project" },
    { component: "msvc", optional: true, reason: "Compiles projects on Windows" },
    { component: "windows-sdk", optional: true, reason: "Compiles projects on Windows" },
  ],
  installMethods: [{ id: "manual", title: "Download from o3de.org", url: "https://o3de.org/download/", instructions: "Run the installer. It needs about 60 GB, and also CMake and a C++ compiler." }],
  profile: {
    summary: "Open source engine for large 3D worlds and simulation, governed by the Linux Foundation.",
    licensing: { summary: "Apache 2.0 or MIT. No fees and no royalties.", openSource: true, royalty: "None", url: "https://github.com/o3de/o3de/blob/development/LICENSE.txt" },
    platforms: ["Windows", "Linux", "Android", "iOS", "macOS"],
    languages: ["C++", "Lua", "Script Canvas"],
    scores: { visual3d: 4, twoD: 0, performance: 4, easeOfUse: 1, aiOperability: 3, iterationSpeed: 2, ecosystem: 2 },
    strengths: ["Permissive license with the full source", "Modular Gems, multiplayer and robotics support", "The editor can be scripted with Python"],
    limitations: ["Long builds, and a C++ toolchain is always needed", "Smaller community and fewer finished assets", "Mobile and macOS support is less mature"],
    docsUrl: "https://docs.o3de.org/docs/",
    downloadUrl: "https://o3de.org/download/",
    reviewed: "2026-12-24",
  },
  capabilities: {
    project_inspect: { level: "full", via: "project files" },
    project_configure: { level: "partial", via: "o3de command line", note: "Enables and disables Gems with the key gems.<Name>. Other settings are JSON files in Registry/." },
    editor_open: { level: "full", via: "command line with the Common bridge" },
    game_run: { level: "partial", via: "game launcher", note: "The live tools work with the connected editor (o3de_play_control). The launcher only reports its log." },
    project_build: { level: "full", via: "o3de export-project" },
    assets_import: { level: "full", via: "AssetProcessorBatch" },
    script_validate: { level: "partial", via: "CMake build", note: "Compiles C++. Lua and Script Canvas are checked by the asset processor." },
    scene_read: { level: "partial", via: "editor Python", note: "Lists entities with components and positions." },
    scene_edit: { level: "partial", via: "editor Python", note: "Entities, components and properties. Prefab instances and scripts need engine_script_exec." },
    tests_run: { level: "partial", via: "CTest", note: "Runs the tests that the project registers with CMake." },
    api_lookup: { level: "partial", via: "engine headers and Lua API", note: "Finds C++ classes by header name." },
    script_exec: { level: "full", via: "editor Python" },
    live_tree: { level: "partial", via: "bridge", note: "Shows the entities of the editor." },
    live_get: { level: "partial", via: "bridge", note: "Reads the entities of the editor." },
    live_set: { level: "partial", via: "bridge", note: "Changes the entities of the editor." },
    live_call: { level: "none", note: "Use engine_live_eval with editor Python." },
    live_screenshot: { level: "none", note: "The editor has no reliable way to return a picture to a script." },
    live_input: { level: "none", note: "Editor Python cannot send player input." },
    live_metrics: { level: "none", note: "Use the r_displayInfo console variable and the profiler in the editor." },
    live_eval: { level: "full", via: "bridge" },
  },

  async discover(ctx) {
    const config = await ctx.host.config();
    const manifest = await fs.readFile(path.join(os.homedir(), ".o3de", "o3de_manifest.json"), "utf8").then(
      (source) => JSON.parse(source) as { engines?: (string | { path: string })[] },
      () => null,
    );
    const folders = new Set([...((config.searchPaths as string[] | undefined) ?? []), ...(manifest?.engines ?? []).map((item) => (typeof item === "string" ? item : item.path))]);
    const parent = ctx.platform === "win32" ? "C:\\O3DE" : "/opt/O3DE";
    for (const name of await fs.readdir(parent).catch(() => [] as string[])) folders.add(path.join(parent, name));
    const installs = new Map<string, EngineInstall>();
    for (const folder of folders) {
      const info = await fs.readFile(path.join(folder, "engine.json"), "utf8").then(
        (source) => JSON.parse(source) as { O3DEVersion?: string; display_version?: string; version?: string; engine_name?: string },
        () => null,
      );
      if (!info) continue;
      const real = await fs.realpath(folder);
      const source = await fs.access(path.join(real, "Code", "Editor", "CMakeLists.txt")).then(() => true, () => false);
      installs.set(real.toLowerCase(), { id: `o3de:${real}`, engine: "o3de", version: info.display_version || info.version || info.O3DEVersion || "0.0", path: real, features: source ? ["source"] : [] });
    }
    return [...installs.values()];
  },

  async detect(dir) {
    const project = await fs.readFile(path.join(dir, "project.json"), "utf8").then(
      (source) => JSON.parse(source) as { project_name?: string; display_name?: string; gem_names?: (string | { name: string })[]; engine?: string },
      () => null,
    );
    if (!project?.project_name) return null;
    return { engine: "o3de", name: project.display_name || project.project_name, languages: ["C++", "Lua", "Script Canvas"], metadata: { projectName: project.project_name, engine: project.engine, gems: project.gem_names?.map((gem) => (typeof gem === "string" ? gem : gem.name)) } };
  },

  async create(input, ctx) {
    const name = input.name.replace(/\W/g, "").replace(/^\d+/, "") || "Game";
    return { kind: "process", label: `Create ${input.name}`, wait: true, spec: { command: o3de(ctx), args: ["create-project", "--project-path", input.dir, "--project-name", name, "--force", ...(input.template ? ["--template-name", input.template] : [])], matchers: MATCHERS } };
  },

  ops: {
    async project_inspect(_input, ctx) {
      const files = (await ctx.host.files.list({ limit: 50_000 })).map((file) => file.path);
      const pick = (pattern: RegExp, limit = 300) => files.filter((file) => pattern.test(file)).slice(0, limit);
      return { kind: "result", data: { ...ctx.project.info, install: ctx.install && { version: ctx.install.version, features: ctx.install.features }, levels: pick(/^Levels\/.+\.prefab$/i), prefabs: pick(/^(?!Levels\/).+\.prefab$/i), source: pick(/\.(h|cpp|cmake)$/i, 500), scripts: pick(/\.(lua|scriptcanvas)$/i), registry: pick(/^Registry\//i) } };
    },
    async project_configure({ settings }, ctx): Promise<OpResult> {
      const enabled = (ctx.project.info.metadata?.gems as string[] | undefined) ?? [];
      const previous: JsonObject = {};
      for (const [key, value] of Object.entries(settings as JsonObject)) {
        const gem = /^gems\.([\w-]+)$/.exec(key)?.[1];
        if (!gem) return { kind: "result", ok: false, error: { code: "invalid_input", message: `Only gems.<Name> can be set here. Edit Registry/*.setreg for ${key}.` } };
        const result = await ctx.host.exec(o3de(ctx), [value ? "enable-gem" : "disable-gem", "--project-path", ctx.project.root, "--gem-name", gem], { timeoutMs: 120_000 });
        if (result.code !== 0) return { kind: "result", ok: false, error: { code: "process_failed", message: (result.stderr || result.stdout).trim().slice(-800) } };
        previous[key] = enabled.includes(gem);
      }
      return { kind: "result", data: { previous }, summary: "Changed Gems. Build the project again to use them." };
    },
    async editor_open({ path: level }, ctx) {
      return editorSpec(ctx, level ? { COMMON_SCENE: level } : {});
    },
    async game_run({ scene, headless, args = [] }, ctx): Promise<OpResult> {
      const name = String(ctx.project.info.metadata?.projectName ?? ctx.project.name);
      const level = scene ? /^(?:levels\/)?(.+?)(?:\/[^/]+\.prefab)?$/i.exec(scene)?.[1] : undefined;
      return { kind: "process", label: ctx.project.name, wait: false, spec: { command: await program(ctx, `${name}.${headless ? "HeadlessServerLauncher" : "GameLauncher"}`), args: [`--project-path=${ctx.project.root}`, ...(headless ? ["-NullRenderer"] : []), ...(level ? [`+LoadLevel=${level}`] : []), ...args], matchers: MATCHERS } };
    },
    async project_build({ configuration = "debug", output }, ctx) {
      const folder = output ?? "build/export";
      const script = path.join(root(ctx), "scripts", "o3de", "ExportScripts", "export_source_built_project.py");
      return { kind: "process", label: "Export project", wait: true, data: { output: folder }, spec: { command: o3de(ctx), args: ["export-project", "--export-script", script, "--project-path", ctx.project.root, "--output-path", path.resolve(ctx.project.root, folder), "--config", configuration === "release" ? "release" : "profile", "--archive-output", "none"], matchers: MATCHERS } };
    },
    async assets_import(_input, ctx) {
      return { kind: "process", label: "Process assets", wait: true, spec: { command: await program(ctx, "AssetProcessorBatch"), args: [`--project-path=${ctx.project.root}`], matchers: MATCHERS } };
    },
    async script_validate(_input, ctx) {
      await configure(ctx);
      const name = String(ctx.project.info.metadata?.projectName ?? ctx.project.name);
      return { kind: "process", label: "Compile C++", wait: true, spec: { command: "cmake", args: ["--build", buildDir(ctx), "--config", "profile", "--target", `${name}.GameLauncher`, "Editor"], cwd: ctx.project.root, matchers: MATCHERS } };
    },
    async scene_read({ path: level, depth }, ctx) {
      return { kind: "result", data: await runOperation({ op: "scene_read", path: level, depth }, ctx) };
    },
    async scene_edit(input, ctx) {
      return { kind: "result", summary: `Applied ${input.operations.length} edits to ${input.path}`, data: await runOperation({ op: "scene_edit", ...input }, ctx) };
    },
    async tests_run({ filter }, ctx) {
      await configure(ctx);
      return { kind: "process", label: "CTest", wait: true, spec: { command: "cmake", args: ["-E", "chdir", buildDir(ctx), "ctest", "-C", "profile", "--output-on-failure", ...(filter ? ["-R", filter] : [])], cwd: ctx.project.root, matchers: [{ pattern: "^\\s*\\d+ - (.+) \\(Failed\\)$", source: "tests", severity: "error", groups: { message: 1 } }, ...MATCHERS] } };
    },
    async api_lookup({ symbol, limit = 20 }, ctx) {
      const [owner, member] = String(symbol).replaceAll("::", ".").split(".").slice(-2) as [string, string?];
      const wanted = new RegExp(`^\\s*(?:class|struct)\\s+(?:\\w+_API\\s+)?${owner.replace(/\W/g, "")}\\b(?!.*;\\s*$)`);
      const matches: { symbol: string; kind: string; signature: string; description: string }[] = [];
      const files: string[] = [];
      const collect = async (folder: string, depth: number): Promise<void> => {
        for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
          if (entry.isDirectory()) {
            if (depth < 9 && !/^(3rdParty|build|Tests|Cache|Assets)$/i.test(entry.name)) await collect(path.join(folder, entry.name), depth + 1);
          } else if (entry.name.toLowerCase() === `${owner.toLowerCase()}.h`) files.push(path.join(folder, entry.name));
        }
      };
      await Promise.all(["Code", "Gems", "include"].map((folder) => collect(path.join(root(ctx), folder), 0)));
      for (const file of files) {
        const lines = (await fs.readFile(file, "utf8")).split(/\r?\n/);
        const start = lines.findIndex((line) => wanted.test(line));
        if (start < 0) continue;
        const place = (index: number) => `${path.relative(root(ctx), file).replaceAll("\\", "/")}:${index + 1}`;
        if (!member) matches.push({ symbol: owner, kind: "class", signature: lines[start]!.trim(), description: place(start) });
        const name = new RegExp(`\\b${(member ?? "").replace(/\W/g, "")}\\s*\\(`);
        for (let index = start + 1; index < lines.length && !/^\s{0,4}\};/.test(lines[index]!) && matches.length < Math.max(limit, 40); index++) {
          const line = lines[index]!.trim();
          if (member ? name.test(line) : /^(?:virtual |static )?[\w:<>*&, ]+\s\w+\(.*/.test(line)) matches.push({ symbol: `${owner}.${member ?? /(\w+)\(/.exec(line)?.[1]}`, kind: "method", signature: line, description: place(index) });
        }
      }
      return { kind: "result", summary: matches.length ? undefined : `No header defines ${symbol} in O3DE ${ctx.install!.version}`, data: { version: ctx.install!.version, matches } };
    },
    async script_exec({ code }, ctx) {
      return { kind: "result", data: { value: await runOperation({ op: "exec", code }, ctx) } };
    },
  },
});

export default definePlugin({
  engines: [engine],
  tools: [
    defineTool<{ action: string; scene?: string }>({
      id: "o3de_play_control",
      title: "Control O3DE game mode",
      description: "Start or stop game mode in the connected O3DE editor.",
      inputSchema: { type: "object", properties: { action: { type: "string", enum: ["start", "stop"] }, scene: { type: "string", description: "Level to open first" } }, required: ["action"], additionalProperties: false },
      effects: ["live"],
      engine: "o3de",
      core: true,
      async execute(input, ctx) {
        return success(await ctx.host.bridge("play.control", input));
      },
    }),
  ],
});
