import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { defineEngine, definePlugin, defineTool, searchApi, success } from "@common/sdk";
import type { ApiEntry, EngineCallContext, EngineInstall, JsonObject, LaunchSpec, OpResult, ProblemMatcher, ProjectRef } from "@common/sdk";
import { headerClass, pythonApi, stubPath } from "./api.ts";

type ProjectContext = EngineCallContext & { project: ProjectRef };

const MATCHERS: ProblemMatcher[] = [
  { pattern: "^\\s*(.+?)\\((\\d+)(?:,(\\d+))?\\)\\s*: (?:fatal )?(error|warning) (\\w+): (.+)$", source: "compiler", groups: { file: 1, line: 2, column: 3, severity: 4, code: 5, message: 6 } },
  { pattern: "^(.+?):(\\d+):(\\d+): (?:fatal )?(error|warning): (.+)$", source: "compiler", groups: { file: 1, line: 2, column: 3, severity: 4, message: 5 } },
  { pattern: "^(.+?)\\((\\d+)\\): [Ee]rror: (.+)$", source: "unreal-header-tool", severity: "error", groups: { file: 1, line: 2, message: 3 } },
  { pattern: "(?:^|\\])\\s*(Log\\w+): (Error|Warning): (.+)$", source: "unreal", groups: { code: 1, severity: 2, message: 3 } },
  { pattern: "^(?:ERROR|AutomationTool exiting with ExitCode=\\d+)[: ]+(.+)$", source: "automation-tool", severity: "error", groups: { message: 1 } },
];

const PLATFORMS: Record<string, string> = { windows: "Win64", macos: "Mac", linux: "Linux", android: "Android", ios: "IOS" };

function host(ctx: EngineCallContext): "Win64" | "Mac" | "Linux" {
  return ctx.platform === "win32" ? "Win64" : ctx.platform === "darwin" ? "Mac" : "Linux";
}

function root(ctx: EngineCallContext): string {
  if (!ctx.install) throw new Error("No matching Unreal Engine is installed. Install it under Environment.");
  return ctx.install.path;
}

function editor(ctx: EngineCallContext, commandlet: boolean): string {
  const name = commandlet ? "UnrealEditor-Cmd" : "UnrealEditor";
  if (ctx.platform === "win32") return path.join(root(ctx), "Engine", "Binaries", "Win64", `${name}.exe`);
  if (ctx.platform === "darwin") return commandlet ? path.join(root(ctx), "Engine", "Binaries", "Mac", name) : path.join(root(ctx), "Engine", "Binaries", "Mac", "UnrealEditor.app", "Contents", "MacOS", "UnrealEditor");
  return path.join(root(ctx), "Engine", "Binaries", "Linux", name);
}

function script(ctx: EngineCallContext, name: "Build" | "RunUAT"): string {
  const batch = path.join(root(ctx), "Engine", "Build", "BatchFiles");
  if (ctx.platform === "win32") return path.join(batch, `${name}.bat`);
  return name === "Build" ? path.join(batch, host(ctx), "Build.sh") : path.join(batch, "RunUAT.sh");
}

async function projectFile(dir: string): Promise<string | null> {
  const name = (await fs.readdir(dir)).find((entry) => entry.endsWith(".uproject"));
  return name ? path.join(dir, name) : null;
}

async function uproject(ctx: ProjectContext): Promise<string> {
  const file = await projectFile(ctx.project.root);
  if (!file) throw new Error("The project folder has no .uproject file");
  return file;
}

/** The C++ editor target, or null for a Blueprint project. */
async function editorTarget(ctx: ProjectContext): Promise<string | null> {
  const targets = await ctx.host.files.list({ glob: "Source/*.Target.cs", limit: 50 });
  const target = targets.find((file) => file.path.endsWith("Editor.Target.cs"));
  return target ? path.basename(target.path, ".Target.cs") : null;
}

async function compileSpec(ctx: ProjectContext, target: string): Promise<LaunchSpec> {
  return { command: script(ctx, "Build"), args: [target, host(ctx), "Development", `-Project=${await uproject(ctx)}`, "-WaitMutex", "-NoHotReloadFromIDE"], matchers: MATCHERS };
}

function errorCode(error: unknown): unknown {
  const value = error as { code?: unknown; data?: { code?: string } };
  return value.data?.code ?? value.code;
}

/** Runs an operation in the open editor when it is connected, otherwise in a commandlet. */
async function runOperation(request: JsonObject, ctx: ProjectContext): Promise<any> {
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
    ctx.progress("Starting Unreal without a window");
    const result = await ctx.host.exec(
      editor(ctx, true),
      [await uproject(ctx), "-run=pythonscript", `-script=${path.join(ctx.pluginDir, "python", "common_ops.py")}`, "-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities", "-unattended", "-nopause", "-nosplash", "-stdout", "-FullStdOutLogOutput"],
      { env: { COMMON_REQUEST: input, COMMON_RESULT: output }, timeoutMs: 1_800_000 },
    );
    const source = await fs.readFile(output, "utf8").catch(() => null);
    if (source === null) {
      const errors = result.stdout.split(/\r?\n/).filter((line) => /Error:/.test(line));
      throw new Error(`Unreal ended without a result (exit code ${result.code}).\n${(errors.length ? errors.slice(-10).join("\n") : result.stdout.slice(-1500)).trim()}`);
    }
    const answer = JSON.parse(source) as { value?: unknown; error?: string };
    if (answer.error) throw new Error(answer.error);
    return answer.value;
  } finally {
    await Promise.all([fs.rm(input, { force: true }), fs.rm(output, { force: true })]);
  }
}

/** Reads an Unreal .ini file. Keys can repeat, so values are lists. */
function readIni(source: string): Record<string, Record<string, string[]>> {
  const sections: Record<string, Record<string, string[]>> = {};
  let section: Record<string, string[]> = {};
  for (const line of source.split(/\r?\n/)) {
    const header = /^\[(.+)\]\s*$/.exec(line);
    if (header) {
      section = sections[header[1]!] ??= {};
      continue;
    }
    const pair = /^([^;=\s][^=]*)=(.*)$/.exec(line);
    if (pair) (section[pair[1]!.trim()] ??= []).push(pair[2]!.trim());
  }
  return sections;
}

async function editorSpec(ctx: ProjectContext, args: string[]): Promise<OpResult> {
  const bridge = ctx.bridgeEndpoint;
  return {
    kind: "process",
    label: "Unreal editor",
    wait: false,
    expectsBridge: Boolean(bridge),
    spec: {
      command: editor(ctx, false),
      args: [await uproject(ctx), ...args, "-EnablePlugins=PythonScriptPlugin,EditorScriptingUtilities", "-log", "-stdout", "-FullStdOutLogOutput"],
      env: bridge ? { UE_PYTHONPATH: path.join(ctx.pluginDir, "python"), COMMON_BRIDGE_HOST: bridge.host, COMMON_BRIDGE_PORT: String(bridge.port), COMMON_BRIDGE_TOKEN: bridge.token } : {},
      matchers: MATCHERS,
    },
  };
}

const apiCache = new Map<string, Promise<ApiEntry[]>>();

const unreal = defineEngine({
  id: "unreal",
  name: "Unreal Engine",
  projectMarkers: ["*.uproject"],
  ignore: ["Binaries/", "Intermediate/", "Saved/", "DerivedDataCache/", "Plugins/*/Binaries/", "Plugins/*/Intermediate/", ".vs/", "*.sln", "*.slnx", "build/"],
  requirements: [
    { component: "msvc", optional: true, reason: "Compiles C++ projects and packages on Windows" },
    { component: "windows-sdk", optional: true, reason: "Compiles C++ projects and packages on Windows" },
  ],
  installMethods: [
    { id: "winget", title: "Install the Epic Games Launcher with winget", command: { command: "winget", args: ["install", "--id", "EpicGames.EpicGamesLauncher", "--exact", "--accept-source-agreements", "--accept-package-agreements"] }, instructions: "Then sign in to the launcher, accept the Unreal Engine license and install an engine version from the Library tab. Epic does not allow this part to be automated." },
    { id: "manual", title: "Download from unrealengine.com", url: "https://www.unrealengine.com/download", instructions: "Install the Epic Games Launcher, sign in and install an engine version from the Library tab. Source builds are available on GitHub to accounts linked with Epic." },
  ],
  profile: {
    summary: "High-end engine for realistic 3D games, with C++ and the Blueprint visual language.",
    licensing: { summary: "Proprietary with source access. Free until a game passes a lifetime revenue limit, then a royalty applies. Check the current terms.", openSource: false, royalty: "5% above the lifetime revenue limit of each game", url: "https://www.unrealengine.com/license" },
    platforms: ["Windows", "macOS", "Linux", "Android", "iOS", "PlayStation", "Xbox", "Nintendo Switch"],
    languages: ["C++", "Blueprint"],
    scores: { visual3d: 5, twoD: 1, performance: 5, easeOfUse: 2, aiOperability: 3, iterationSpeed: 2, ecosystem: 5 },
    strengths: ["Best visual quality without custom rendering work", "Complete tools for large worlds, animation and cinematics", "Full engine source for licensees"],
    limitations: ["Needs a strong computer and well over 100 GB of disk space", "Blueprints are binary, so AI can create and place them but cannot edit their graphs", "Compile and cook times are long"],
    docsUrl: "https://dev.epicgames.com/documentation/unreal-engine",
    downloadUrl: "https://www.unrealengine.com/download",
    reviewed: "2026-12-24",
  },
  capabilities: {
    project_inspect: { level: "full", via: "project files" },
    project_configure: { level: "partial", via: "configuration files", note: "Writes Config/*.ini values with one value per key. Array settings need a direct file edit." },
    editor_open: { level: "full", via: "command line with the Common bridge" },
    game_run: { level: "partial", via: "standalone game process", note: "The live tools work with play mode in the connected editor (unreal_play_control). A standalone game only reports its log." },
    project_build: { level: "full", via: "RunUAT BuildCookRun" },
    assets_import: { level: "full", via: "editor Python", note: "Needs the list of source files." },
    script_validate: { level: "partial", via: "Unreal Build Tool", note: "Compiles C++. Blueprints are checked when the game is cooked." },
    scene_read: { level: "full", via: "editor Python" },
    scene_edit: { level: "partial", via: "editor Python", note: "Edits actors in levels. attach_script and connect are not supported, because behavior belongs to C++ or Blueprint classes." },
    tests_run: { level: "full", via: "Automation framework" },
    api_lookup: { level: "partial", via: "Python API stub and C++ headers", note: "The stub appears after the first editor start. C++ results come from headers named like the class." },
    script_exec: { level: "full", via: "editor Python" },
    live_tree: { level: "full", via: "bridge" },
    live_get: { level: "full", via: "bridge" },
    live_set: { level: "full", via: "bridge" },
    live_call: { level: "full", via: "bridge", note: "Blueprint-callable methods." },
    live_screenshot: { level: "partial", via: "bridge", note: "Captures the level viewport. Interface widgets may be missing." },
    live_input: { level: "none", note: "Unreal's editor Python cannot send player input. Test behavior with live calls or automation tests." },
    live_metrics: { level: "partial", via: "bridge", note: "Frame time of the editor only. Use unreal_console with stat commands for more." },
    live_eval: { level: "full", via: "bridge" },
  },

  async discover(ctx) {
    const config = await ctx.host.config();
    const folders = new Set<string>((config.searchPaths as string[] | undefined) ?? []);
    if (ctx.platform === "win32") {
      const launcher = await fs.readFile(path.join(process.env.ProgramData ?? "C:\\ProgramData", "Epic", "UnrealEngineLauncher", "LauncherInstalled.dat"), "utf8").catch(() => null);
      if (launcher) {
        for (const item of (JSON.parse(launcher) as { InstallationList?: { AppName: string; InstallLocation: string }[] }).InstallationList ?? []) {
          if (/^UE_\d/.test(item.AppName)) folders.add(item.InstallLocation);
        }
      }
      // Source builds register themselves here when the user runs their setup.
      const builds = await ctx.host.exec("reg", ["query", "HKCU\\Software\\Epic Games\\Unreal Engine\\Builds"], { timeoutMs: 10_000 }).catch(() => null);
      for (const match of builds?.code === 0 ? builds.stdout.matchAll(/REG_SZ\s+(.+)/g) : []) folders.add(path.normalize(match[1]!.trim()));
    }
    for (const parent of ctx.platform === "win32" ? ["C:\\Program Files\\Epic Games", "D:\\Epic Games"] : ctx.platform === "darwin" ? ["/Users/Shared/Epic Games"] : ["/opt"]) {
      for (const name of await fs.readdir(parent).catch(() => [] as string[])) if (/^(UE_|UnrealEngine)/.test(name)) folders.add(path.join(parent, name));
    }
    const installs = new Map<string, EngineInstall>();
    for (const folder of folders) {
      const version = await fs.readFile(path.join(folder, "Engine", "Build", "Build.version"), "utf8").then(
        (source) => JSON.parse(source) as { MajorVersion: number; MinorVersion: number; PatchVersion: number },
        () => null,
      );
      // Unreal 4 has other program names and no editor subsystems in Python.
      if (!version || version.MajorVersion < 5) continue;
      const real = await fs.realpath(folder);
      const installed = await fs.access(path.join(folder, "Engine", "Build", "InstalledBuild.txt")).then(() => true, () => false);
      const executable = editor({ ...ctx, install: { id: "", engine: "unreal", version: "", path: real } }, false);
      const ready = await fs.access(executable).then(() => true, () => false);
      installs.set(real.toLowerCase(), {
        id: `unreal:${real}`,
        engine: "unreal",
        version: `${version.MajorVersion}.${version.MinorVersion}.${version.PatchVersion}`,
        path: real,
        executable: ready ? executable : undefined,
        features: installed ? [] : ["source-build"],
        diagnostics: ready ? [] : [{ severity: "error", message: "The editor of this source build is not compiled", hint: "Run Setup and GenerateProjectFiles, then build the UnrealEditor target.", url: "https://dev.epicgames.com/documentation/unreal-engine/building-unreal-engine-from-source" }],
      });
    }
    return [...installs.values()];
  },

  async detect(dir) {
    const file = await projectFile(dir);
    if (!file) return null;
    const project = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "")) as { EngineAssociation?: string; Modules?: { Name: string }[]; Plugins?: { Name: string; Enabled: boolean }[] };
    return {
      engine: "unreal",
      name: path.basename(file, ".uproject"),
      // A source build is identified by a GUID, which says nothing about the version.
      engineVersion: /^\d+\.\d+/.exec(project.EngineAssociation ?? "")?.[0],
      languages: project.Modules?.length ? ["C++", "Blueprint"] : ["Blueprint"],
      targets: Object.keys(PLATFORMS),
      metadata: { modules: project.Modules?.map((module) => module.Name), plugins: project.Plugins?.filter((plugin) => plugin.Enabled).map((plugin) => plugin.Name) },
    };
  },

  async create(input, ctx) {
    const version = (ctx.install?.version ?? "5.5.0").split(".").slice(0, 2);
    const module = input.name.replace(/\W/g, "").replace(/^\d+/, "") || "Game";
    const target = (type: "Game" | "Editor") =>
      `using UnrealBuildTool;\n\npublic class ${module}${type === "Editor" ? "Editor" : ""}Target : TargetRules\n{\n\tpublic ${module}${type === "Editor" ? "Editor" : ""}Target(TargetInfo Target) : base(Target)\n\t{\n\t\tType = TargetType.${type};\n\t\tDefaultBuildSettings = BuildSettingsVersion.Latest;\n\t\tIncludeOrderVersion = EngineIncludeOrderVersion.Latest;\n\t\tExtraModuleNames.Add("${module}");\n\t}\n}\n`;
    const blueprint = input.template === "blueprint";
    const files: Record<string, string> = {
      [`${module}.uproject`]: `${JSON.stringify({ FileVersion: 3, EngineAssociation: version.join("."), Category: "", Description: "", ...(blueprint ? {} : { Modules: [{ Name: module, Type: "Runtime", LoadingPhase: "Default" }] }), Plugins: [{ Name: "PythonScriptPlugin", Enabled: true, TargetAllowList: ["Editor"] }, { Name: "EditorScriptingUtilities", Enabled: true, TargetAllowList: ["Editor"] }] }, null, "\t")}\n`,
      "Config/DefaultEngine.ini": "[/Script/EngineSettings.GameMapsSettings]\nGameDefaultMap=/Engine/Maps/Templates/OpenWorld\nEditorStartupMap=/Engine/Maps/Templates/OpenWorld\n\n[/Script/Engine.RendererSettings]\nr.DynamicGlobalIlluminationMethod=1\nr.ReflectionMethod=1\nr.Shadow.Virtual.Enable=1\n",
      "Config/DefaultGame.ini": `[/Script/EngineSettings.GeneralProjectSettings]\nProjectName=${input.name}\n`,
      "Config/DefaultInput.ini": "[/Script/Engine.InputSettings]\nDefaultPlayerInputClass=/Script/EnhancedInput.EnhancedPlayerInput\nDefaultInputComponentClass=/Script/EnhancedInput.EnhancedInputComponent\n",
      ".gitignore": "Binaries/\nIntermediate/\nSaved/\nDerivedDataCache/\n.vs/\n*.sln\n*.slnx\nbuild/\n",
      ".gitattributes": "*.uasset filter=lfs diff=lfs merge=lfs -text\n*.umap filter=lfs diff=lfs merge=lfs -text\n",
    };
    if (!blueprint) {
      files[`Source/${module}.Target.cs`] = target("Game");
      files[`Source/${module}Editor.Target.cs`] = target("Editor");
      files[`Source/${module}/${module}.Build.cs`] = `using UnrealBuildTool;\n\npublic class ${module} : ModuleRules\n{\n\tpublic ${module}(ReadOnlyTargetRules Target) : base(Target)\n\t{\n\t\tPCHUsage = PCHUsageMode.UseExplicitOrSharedPCHs;\n\t\tPublicDependencyModuleNames.AddRange(new[] { "Core", "CoreUObject", "Engine", "InputCore", "EnhancedInput" });\n\t}\n}\n`;
      files[`Source/${module}/${module}.h`] = "#pragma once\n\n#include \"CoreMinimal.h\"\n";
      files[`Source/${module}/${module}.cpp`] = `#include "${module}.h"\n#include "Modules/ModuleManager.h"\n\nIMPLEMENT_PRIMARY_GAME_MODULE(FDefaultGameModuleImpl, ${module}, "${module}");\n`;
    }
    return { kind: "result", summary: `Created an Unreal ${version.join(".")} ${blueprint ? "Blueprint" : "C++"} project`, files };
  },

  ops: {
    async project_inspect(_input, ctx) {
      const files = (await ctx.host.files.list({ limit: 50_000 })).map((file) => file.path);
      const maps = readIni(await ctx.host.files.read("Config/DefaultEngine.ini").catch(() => ""))["/Script/EngineSettings.GameMapsSettings"] ?? {};
      return {
        kind: "result",
        data: {
          ...ctx.project.info,
          install: ctx.install && { version: ctx.install.version, features: ctx.install.features },
          defaultMap: maps.GameDefaultMap?.[0],
          gameMode: maps.GlobalDefaultGameMode?.[0],
          levels: files.filter((file) => file.endsWith(".umap")).slice(0, 300),
          assets: files.filter((file) => file.endsWith(".uasset")).slice(0, 500),
          assetCount: files.filter((file) => file.endsWith(".uasset")).length,
          source: files.filter((file) => /^(Source|Plugins)\/.*\.(h|cpp|cs)$/.test(file)).slice(0, 500),
          config: files.filter((file) => /^Config\/.*\.ini$/.test(file)),
        },
      };
    },
    async project_configure({ settings }, ctx): Promise<OpResult> {
      const previous: JsonObject = {};
      const changes = new Map<string, string>();
      for (const [key, value] of Object.entries(settings as JsonObject)) {
        // DefaultEngine:/Script/Engine.RendererSettings:r.ReflectionMethod
        const match = /^(\w+):(.+):([^:]+)$/.exec(key);
        if (!match) return { kind: "result", ok: false, error: { code: "invalid_input", message: `Write settings as File:Section:Key, for example "DefaultEngine:/Script/Engine.RendererSettings:r.ReflectionMethod". Got: ${key}` } };
        const file = `Config/${match[1]}.ini`;
        const source = changes.get(file) ?? (await ctx.host.files.read(file).catch(() => ""));
        const updated = setIni(source, match[2]!, match[3]!, value === null ? null : String(value));
        if (!updated) return { kind: "result", ok: false, error: { code: "unsupported", message: `${key} has several values. Edit ${file} directly.` } };
        previous[key] = updated.previous;
        changes.set(file, updated.source);
      }
      for (const [file, source] of changes) await ctx.host.files.write(file, source);
      return { kind: "result", data: { previous, files: [...changes.keys()] } };
    },
    async editor_open({ path: level }, ctx) {
      return editorSpec(ctx, level ? [gamePath(level)] : []);
    },
    async game_run({ scene, headless, args = [] }, ctx): Promise<OpResult> {
      return {
        kind: "process",
        label: ctx.project.name,
        wait: false,
        spec: { command: editor(ctx, false), args: [await uproject(ctx), ...(scene ? [gamePath(scene)] : []), "-game", "-log", "-stdout", "-FullStdOutLogOutput", ...(headless ? ["-nullrhi", "-nosound", "-unattended"] : ["-windowed", "-ResX=1280", "-ResY=720"]), ...args], matchers: MATCHERS },
      };
    },
    async project_build({ target, configuration = "debug", output }, ctx): Promise<OpResult> {
      const name = String(target ?? "").toLowerCase();
      const platform = name ? PLATFORMS[name] : host(ctx);
      if (!platform) return { kind: "result", ok: false, error: { code: "invalid_input", message: `Unknown target "${target}". Use one of: ${Object.keys(PLATFORMS).join(", ")}` } };
      const folder = output ?? `build/${name || platform.toLowerCase()}`;
      return {
        kind: "process",
        label: `Package for ${platform}`,
        wait: true,
        data: { output: folder },
        spec: {
          command: script(ctx, "RunUAT"),
          args: ["BuildCookRun", `-project=${await uproject(ctx)}`, `-platform=${platform}`, `-clientconfig=${configuration === "release" ? "Shipping" : "Development"}`, "-build", "-cook", "-stage", "-pak", "-archive", `-archivedirectory=${path.resolve(ctx.project.root, folder)}`, "-noP4", "-utf8output", "-unattended"],
          matchers: MATCHERS,
        },
      };
    },
    async assets_import({ paths }, ctx): Promise<OpResult> {
      if (!paths?.length) return { kind: "result", ok: false, error: { code: "invalid_input", message: "Name the source files to import, such as SourceArt/Props/crate.fbx." } };
      const imported = (await runOperation({ op: "import", paths }, ctx)) as { source: string; assets: string[] }[];
      const failed = imported.filter((item) => !item.assets.length).map((item) => item.source);
      return { kind: "result", ok: !failed.length, data: imported, error: failed.length ? { code: "import_failed", message: `Unreal could not import ${failed.join(", ")}` } : undefined };
    },
    async script_validate(_input, ctx): Promise<OpResult> {
      const target = await editorTarget(ctx);
      if (!target) return { kind: "result", summary: "This project has no C++ code to compile", data: { note: "Blueprints are checked when the project is cooked by engine_project_build." } };
      return { kind: "process", label: "Compile C++", wait: true, spec: await compileSpec(ctx, target) };
    },
    async scene_read({ path: level, depth }, ctx) {
      return { kind: "result", data: await runOperation({ op: "scene_read", path: level, depth }, ctx) };
    },
    async scene_edit(input, ctx) {
      return { kind: "result", summary: `Applied ${input.operations.length} edits to ${input.path}`, data: await runOperation({ op: "scene_edit", ...input }, ctx) };
    },
    async tests_run({ filter }, ctx) {
      return {
        kind: "process",
        label: "Automation tests",
        wait: true,
        spec: {
          command: editor(ctx, true),
          args: [await uproject(ctx), `-ExecCmds=Automation RunTests ${(filter ?? "Project").replace(/[;"]/g, "")};Quit`, "-unattended", "-nopause", "-nosplash", "-nullrhi", "-stdout", "-FullStdOutLogOutput", "-testexit=Automation Test Queue Empty"],
          matchers: [{ pattern: "Test Completed\\. Result=\\{?Fail(?:ed)?\\}? (.+)$", source: "tests", severity: "error", groups: { message: 1 } }, ...MATCHERS],
        },
      };
    },
    async api_lookup({ symbol, limit = 20 }, ctx): Promise<OpResult> {
      const engineRoot = root(ctx);
      const stub = stubPath(ctx.project);
      const available = await fs.stat(stub).catch(() => null);
      let index: ApiEntry[] = [];
      if (available) {
        const key = `${stub}:${available.mtimeMs}`;
        if (!apiCache.has(key)) apiCache.set(key, pythonApi(stub));
        index = await apiCache.get(key)!;
      }
      const python = searchApi(index, symbol, limit);
      const [owner, member] = String(symbol).replaceAll("::", ".").split(".");
      const headers = await headerClass(engineRoot, owner!, member);
      return {
        kind: "result",
        summary: python.exact || headers.length ? undefined : `${symbol} was not found in Unreal ${ctx.install!.version}`,
        data: {
          version: ctx.install!.version,
          matches: [...(headers.length ? [{ symbol: String(symbol).replaceAll("::", "."), kind: "c++", signature: headers[0]!.text, description: `${headers[0]!.file}:${headers[0]!.line}` }] : []), ...python.matches],
          members: python.members,
          headers: headers.slice(0, Math.max(limit, 40)),
          ...(available ? {} : { note: "The Python API is not indexed yet. Enable Developer Mode in the Python plugin's settings and open the editor once." }),
        },
      };
    },
    async script_exec({ code }, ctx) {
      return { kind: "result", data: { value: await runOperation({ op: "exec", code }, ctx) }, summary: "Ran Python in the editor" };
    },
  },
});

function gamePath(level: string): string {
  if (level.startsWith("/")) return level;
  return `/Game/${level.replaceAll("\\", "/").replace(/^Content\//, "").replace(/\.umap$/, "")}`;
}

/** Sets one key. Returns null when the key has several values, because replacing one would be a guess. */
function setIni(source: string, section: string, key: string, value: string | null): { source: string; previous: string | null } | null {
  const lines = source.split(/\r?\n/);
  const start = lines.indexOf(`[${section}]`);
  if (start < 0) {
    if (value === null) return { source, previous: null };
    return { source: `${source.trimEnd()}${source.trim() ? "\n\n" : ""}[${section}]\n${key}=${value}\n`, previous: null };
  }
  let end = lines.findIndex((line, index) => index > start && /^\[.+\]\s*$/.test(line));
  if (end < 0) end = lines.length;
  const matches = lines.flatMap((line, index) => (index > start && index < end && line.replace(/^[+\-.!]/, "").startsWith(`${key}=`) ? [index] : []));
  if (matches.length > 1 || (matches[0] !== undefined && /^[+\-.!]/.test(lines[matches[0]]!))) return null;
  const [match] = matches;
  const previous = match === undefined ? null : lines[match]!.slice(key.length + 1);
  if (match !== undefined) lines.splice(match, 1, ...(value === null ? [] : [`${key}=${value}`]));
  else if (value !== null) lines.splice(start + 1, 0, `${key}=${value}`);
  return { source: lines.join("\n"), previous };
}

export default definePlugin({
  engines: [unreal],
  tools: [
    defineTool<{ action: string; scene?: string }>({
      id: "unreal_play_control",
      title: "Control Unreal play mode",
      description: "Start or stop Play In Editor in the connected Unreal editor. While it runs, the engine_live_* tools work with the game world.",
      inputSchema: { type: "object", properties: { action: { type: "string", enum: ["start", "stop"] }, scene: { type: "string", description: "Level to open first, e.g. Content/Maps/Arena.umap" } }, required: ["action"], additionalProperties: false },
      effects: ["live"],
      engine: "unreal",
      core: true,
      async execute(input, ctx) {
        return success(await ctx.host.bridge("play.control", input));
      },
    }),
    defineTool<{ command: string }>({
      id: "unreal_console",
      title: "Run Unreal console command",
      description: "Run a console command in the connected Unreal editor, such as \"stat fps\" or \"r.ScreenPercentage 75\".",
      inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
      effects: ["live", "execute"],
      engine: "unreal",
      async execute({ command }, ctx) {
        const code = `subsystem = unreal.get_editor_subsystem(unreal.UnrealEditorSubsystem)\nworld = subsystem.get_game_world() or subsystem.get_editor_world()\nunreal.SystemLibrary.execute_console_command(world, ${JSON.stringify(command)})`;
        await ctx.host.bridge("script.eval", { code });
        return success(undefined, `Ran ${command}. Its output is in the editor's log.`);
      },
    }),
  ],
});
