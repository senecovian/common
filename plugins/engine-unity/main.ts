import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineEngine, definePlugin, defineTool, failure, parseXmlDocs, searchApi, success } from "@common/sdk";
import type { ApiEntry, Diagnostic, EngineCallContext, EngineInstall, JsonObject, OpResult, ProblemMatcher, ProjectRef } from "@common/sdk";

type ProjectContext = EngineCallContext & { project: ProjectRef };

const PACKAGE = "Packages/com.common.bridge";
const MATCHERS: ProblemMatcher[] = [
  { pattern: "^(.+?\\.cs)\\((\\d+),(\\d+)\\): (error|warning) (\\w+): (.+)$", source: "unity", groups: { file: 1, line: 2, column: 3, severity: 4, code: 5, message: 6 } },
  { pattern: "^(?:Error building Player|BuildFailedException|Aborting batchmode due to failure)[: ]*(.*)$", source: "unity", severity: "error", groups: { message: 1 } },
  { pattern: "^(\\w*Exception: .+)$", source: "unity", severity: "error", groups: { message: 1 }, next: { pattern: "\\(at (.+?):(\\d+)\\)", file: 1, line: 2 } },
  { pattern: "^(.*(?:No valid Unity Editor license|License is not active|has no valid license).*)$", source: "unity", severity: "error", groups: { message: 1 } },
];

const TARGETS: Record<string, { flag: string; extension: string }> = {
  windows: { flag: "Win64", extension: ".exe" },
  macos: { flag: "OSXUniversal", extension: ".app" },
  linux: { flag: "Linux64", extension: ".x86_64" },
  android: { flag: "Android", extension: ".apk" },
  ios: { flag: "iOS", extension: "" },
  web: { flag: "WebGL", extension: "" },
};

function executable(ctx: EngineCallContext): string {
  if (!ctx.install?.executable) throw new Error("No matching Unity editor is installed. Install it under Environment.");
  return ctx.install.executable;
}

/**
 * Puts the editor-only bridge package into the project. It holds its own .gitignore, so it stays
 * out of version control, and its assemblies are limited to the editor, so it stays out of builds.
 */
async function ensureBridge(ctx: ProjectContext): Promise<void> {
  const source = path.join(ctx.pluginDir, "bridge");
  const target = `${PACKAGE}/package.json`;
  const wanted = await fs.readFile(path.join(source, "package.json"), "utf8");
  if ((await ctx.host.files.exists(target)) && (await ctx.host.files.read(target)) === wanted) return;
  ctx.progress("Adding the editor bridge");
  for (const entry of await fs.readdir(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name === "package.json") continue;
    const file = path.join(entry.parentPath, entry.name);
    await ctx.host.files.write(`${PACKAGE}/${path.relative(source, file).replaceAll("\\", "/")}`, await fs.readFile(file, "utf8"));
  }
  await ctx.host.files.write(`${PACKAGE}/.gitignore`, "*\n");
  // Last, because it marks the package as complete.
  await ctx.host.files.write(target, wanted);
}

/** Unity keeps this file locked while an editor has the project open. */
async function editorIsOpen(ctx: ProjectContext): Promise<boolean> {
  const file = path.join(ctx.project.root, "Temp", "UnityLockfile");
  try {
    const handle = await fs.open(file, "r");
    await handle.close();
    // On macOS and Linux the file can be opened anyway. It is removed when the editor closes normally.
    return ctx.platform !== "win32";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

const CLOSE_EDITOR = "Close the Unity editor, or open it with engine_editor_open so that Common can work inside it.";

/** Runs an operation in the open editor when it is connected, otherwise in batch mode. */
async function runOperation(request: JsonObject, ctx: ProjectContext): Promise<{ value: any; diagnostics?: Diagnostic[] }> {
  const live = await ctx.host.bridge("editor.op", request).then(
    (value) => ({ value }),
    (error: { code?: unknown; data?: { code?: string }; message: string }) => {
      const code = error.data?.code ?? error.code;
      if (code === "not_running" || code === "capability_unsupported") return null;
      throw error;
    },
  );
  if (live) return live;
  if (await editorIsOpen(ctx)) throw new Error(`The project is open in an editor that Common did not start. ${CLOSE_EDITOR}`);
  await ensureBridge(ctx);
  const id = randomUUID();
  const input = path.join(ctx.dataDir, `${id}.request.json`);
  const output = path.join(ctx.dataDir, `${id}.result.json`);
  await fs.writeFile(input, JSON.stringify(request));
  try {
    ctx.progress("Starting Unity in batch mode");
    const result = await ctx.host.exec(executable(ctx), [...batch(ctx), "-quit", "-executeMethod", "Common.Bridge.Operations.Batch", "-commonRequest", input, "-commonResult", output], { timeoutMs: 1_800_000 });
    const diagnostics = scan(result.stdout);
    const source = await fs.readFile(output, "utf8").catch(() => null);
    if (source === null) throw new Error([`Unity ended without a result (exit code ${result.code}).`, ...diagnostics.slice(0, 8).map(describe)].join("\n") + (diagnostics.length ? "" : `\n${result.stdout.slice(-1500)}`));
    const answer = JSON.parse(source) as { value?: unknown; error?: string };
    if (answer.error) throw new Error(answer.error);
    return { value: answer.value, diagnostics };
  } finally {
    await Promise.all([fs.rm(input, { force: true }), fs.rm(output, { force: true })]);
  }
}

function batch(ctx: ProjectContext): string[] {
  return ["-batchmode", "-nographics", "-projectPath", ctx.project.root, "-logFile", "-"];
}

function describe(item: Diagnostic): string {
  return `${item.file ? `${item.file}:${item.line}: ` : ""}${item.message}`;
}

function scan(log: string): Diagnostic[] {
  const found = new Map<string, Diagnostic>();
  for (const line of log.split(/\r?\n/)) {
    const match = /^(.+?\.cs)\((\d+),(\d+)\): (error|warning) (\w+): (.+)$/.exec(line);
    const plain = !match && /^(?:\w*Exception: |.*(?:No valid Unity Editor license|License is not active)).*$/.exec(line);
    if (match) found.set(line, { severity: match[4] as "error", message: match[6]!, code: match[5], file: match[1]!.replaceAll("\\", "/"), line: Number(match[2]), column: Number(match[3]), source: "unity" });
    else if (plain) found.set(line, { severity: "error", message: plain[0], source: "unity" });
  }
  return [...found.values()];
}

const apiCache = new Map<string, Promise<ApiEntry[]>>();

function apiIndex(install: EngineInstall): Promise<ApiEntry[]> {
  let index = apiCache.get(install.id);
  if (!index) {
    index = (async () => {
      const root = path.dirname(install.executable!);
      const folders = [path.join(root, "Data", "Managed"), path.join(root, "Data", "Managed", "UnityEngine"), path.join(root, "..", "Managed"), path.join(root, "..", "Managed", "UnityEngine"), path.join(root, "..", "Resources", "Scripting", "Managed"), path.join(root, "..", "Resources", "Scripting", "Managed", "UnityEngine")];
      const entries = new Map<string, ApiEntry>();
      for (const folder of folders) {
        for (const name of await fs.readdir(folder).catch(() => [])) {
          if (!/^Unity(Engine|Editor).*\.xml$/.test(name)) continue;
          for (const entry of parseXmlDocs(await fs.readFile(path.join(folder, name), "utf8"))) entries.set(`${entry.kind} ${entry.signature}`, entry);
        }
      }
      if (!entries.size) throw new Error("This Unity install has no API documentation files. Add the Documentation module in Unity Hub.");
      return [...entries.values()];
    })();
    index.catch(() => apiCache.delete(install.id));
    apiCache.set(install.id, index);
  }
  return index;
}

const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const unity = defineEngine({
  id: "unity",
  name: "Unity",
  projectMarkers: ["ProjectSettings"],
  ignore: ["Library/", "Temp/", "Obj/", "obj/", "Logs/", "UserSettings/", "Build/", "Builds/", "build/", "MemoryCaptures/", "*.csproj", "*.sln", "*.slnx", `${PACKAGE}/`],
  requirements: [
    { component: "unity-hub", reason: "Installs editors and signs in to your Unity license" },
    { component: "msvc", optional: true, reason: "Only for Windows builds with IL2CPP" },
  ],
  installMethods: [
    { id: "winget", title: "Install Unity Hub with winget", command: { command: "winget", args: ["install", "--id", "Unity.UnityHub", "--exact", "--accept-source-agreements", "--accept-package-agreements"] }, instructions: "Then open Unity Hub, sign in, activate a license and install an editor version. Unity does not allow this part to be automated for personal licenses." },
    { id: "manual", title: "Download Unity Hub", url: "https://unity.com/download", instructions: "Install Unity Hub, sign in, activate a license, then install an editor version." },
  ],
  profile: {
    summary: "Widely used engine for 2D, 3D, mobile and VR, with the largest asset store and C# as its language.",
    licensing: { summary: "Proprietary. Unity Personal is free below a yearly revenue limit. Above it, paid seats are required. Check the current terms.", openSource: false, royalty: "None. Paid seats above the revenue limit.", url: "https://unity.com/products/compare-plans" },
    platforms: ["Windows", "macOS", "Linux", "Android", "iOS", "Web", "PlayStation", "Xbox", "Nintendo Switch"],
    languages: ["C#"],
    scores: { visual3d: 4, twoD: 4, performance: 4, easeOfUse: 3, aiOperability: 4, iterationSpeed: 3, ecosystem: 5 },
    strengths: ["Exports to almost every platform", "Largest choice of assets, packages and tutorials", "C# with strong compiler diagnostics"],
    limitations: ["Needs a Unity account and an activated license", "Batch operations take a minute or more because the editor starts each time", "Console builds need platform holder approval"],
    docsUrl: "https://docs.unity3d.com/Manual/index.html",
    downloadUrl: "https://unity.com/download",
    reviewed: "2026-12-24",
  },
  capabilities: {
    project_inspect: { level: "full", via: "project files" },
    project_configure: { level: "partial", via: "editor scripting", note: "Covers static editor settings such as PlayerSettings.productName and Physics.gravity, and the build scene list." },
    editor_open: { level: "full", via: "command line with the Common bridge" },
    game_run: { level: "partial", via: "play mode in the editor", note: "The game runs in the editor's play mode, so an editor window opens. There is no headless run." },
    project_build: { level: "full", via: "BuildPipeline in batch mode", note: "Needs the platform module in Unity Hub and a closed editor." },
    assets_import: { level: "full", via: "AssetDatabase" },
    script_validate: { level: "full", via: "Unity's script compiler" },
    scene_read: { level: "full", via: "editor scripting" },
    scene_edit: { level: "full", via: "editor scripting" },
    tests_run: { level: "partial", via: "Unity Test Framework", note: "Runs edit mode tests. The editor must be closed." },
    api_lookup: { level: "full", via: "API documentation files of the installed version" },
    script_exec: { level: "none", note: "Unity must compile editor code before it runs. Write a static method in an Editor folder and start it with unity_execute_method." },
    live_tree: { level: "full", via: "bridge" },
    live_get: { level: "full", via: "bridge" },
    live_set: { level: "full", via: "bridge" },
    live_call: { level: "full", via: "bridge" },
    live_screenshot: { level: "full", via: "bridge", note: "The Game view must be visible in the editor." },
    live_input: { level: "partial", via: "bridge", note: "Needs the Input System package and a focused Game view. Named actions are not supported, so send the bound key." },
    live_metrics: { level: "partial", via: "bridge", note: "Measured in the editor, which is slower than a build." },
    live_eval: { level: "none", note: "Unity has no runtime script evaluation. Use engine_live_get, engine_live_set and engine_live_call." },
  },

  async discover(ctx) {
    const config = await ctx.host.config();
    const appData = ctx.platform === "win32" ? path.join(process.env.APPDATA ?? "", "UnityHub") : ctx.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", "UnityHub") : path.join(os.homedir(), ".config", "UnityHub");
    const secondary = await fs.readFile(path.join(appData, "secondaryInstallPath.json"), "utf8").then(
      (source) => JSON.parse(source) as string,
      () => "",
    );
    const folders = [
      ...((config.searchPaths as string[] | undefined) ?? []),
      secondary,
      ...(ctx.platform === "win32" ? ["C:\\Program Files\\Unity\\Hub\\Editor", "C:\\Program Files\\Unity"] : ctx.platform === "darwin" ? ["/Applications/Unity/Hub/Editor"] : [path.join(os.homedir(), "Unity", "Hub", "Editor"), "/opt/unity/editor"]),
    ].filter(Boolean);
    const relative = ctx.platform === "win32" ? "Editor/Unity.exe" : ctx.platform === "darwin" ? "Unity.app/Contents/MacOS/Unity" : "Editor/Unity";
    const installs = new Map<string, EngineInstall>();
    for (const folder of folders) {
      for (const name of await fs.readdir(folder).catch(() => [] as string[])) {
        // Unity versions look like 6000.0.32f1 or 2022.3.50f1.
        if (!/^\d+\.\d+\.\d+[abfp]\d+/.test(name)) continue;
        const root = path.join(folder, name);
        const program = path.join(root, relative);
        if (!(await fs.stat(program).catch(() => null))) continue;
        const engines = path.join(root, ctx.platform === "darwin" ? "PlaybackEngines" : "Editor/Data/PlaybackEngines");
        const modules = await fs.readdir(engines).catch(() => [] as string[]);
        installs.set(program, { id: `unity:${program}`, engine: "unity", version: name, path: root, executable: program, features: modules.map((module) => module.replace(/Support$|StandaloneSupport$/, "").toLowerCase()) });
      }
    }
    return [...installs.values()];
  },

  async detect(dir) {
    const version = await fs.readFile(path.join(dir, "ProjectSettings", "ProjectVersion.txt"), "utf8").catch(() => null);
    if (version === null) return null;
    const settings = await fs.readFile(path.join(dir, "ProjectSettings", "ProjectSettings.asset"), "utf8").catch(() => "");
    return {
      engine: "unity",
      name: /^\s*productName: (.+)$/m.exec(settings)?.[1]?.trim() || path.basename(dir),
      engineVersion: /m_EditorVersion: (\S+)/.exec(version)?.[1],
      languages: ["C#"],
      targets: Object.keys(TARGETS),
    };
  },

  async create(input, ctx) {
    return { kind: "process", label: `Create ${input.name}`, wait: true, spec: { command: executable(ctx), args: ["-batchmode", "-nographics", "-quit", "-createProject", input.dir, "-logFile", "-"], matchers: MATCHERS } };
  },

  ops: {
    async project_inspect(_input, ctx) {
      const files = await ctx.host.files.list({ limit: 50_000 });
      const paths = files.map((file) => file.path);
      const manifest = JSON.parse(await ctx.host.files.read("Packages/manifest.json").catch(() => "{}")) as { dependencies?: Record<string, string> };
      const buildScenes = await ctx.host.files.read("ProjectSettings/EditorBuildSettings.asset").catch(() => "");
      return {
        kind: "result",
        data: {
          ...ctx.project.info,
          install: ctx.install && { version: ctx.install.version, modules: ctx.install.features },
          buildScenes: [...buildScenes.matchAll(/enabled: (\d)\s+path: (.+)/g)].map((match) => ({ path: match[2]!.trim(), enabled: match[1] === "1" })),
          scenes: paths.filter((file) => file.startsWith("Assets/") && file.endsWith(".unity")).slice(0, 300),
          prefabs: paths.filter((file) => file.startsWith("Assets/") && file.endsWith(".prefab")).slice(0, 300),
          scripts: paths.filter((file) => file.startsWith("Assets/") && file.endsWith(".cs")).slice(0, 500),
          assemblies: paths.filter((file) => file.startsWith("Assets/") && file.endsWith(".asmdef")),
          inputActions: paths.filter((file) => file.endsWith(".inputactions")),
          packages: Object.fromEntries(Object.entries(manifest.dependencies ?? {}).filter(([name]) => !name.startsWith("com.unity.modules."))),
        },
      };
    },
    async project_configure({ settings }, ctx) {
      const { value, diagnostics } = await runOperation({ op: "configure", settings }, ctx);
      return { kind: "result", data: value, diagnostics };
    },
    async editor_open({ path: scene }, ctx) {
      return openEditor(ctx, { ...(scene ? { args: ["-openfile", path.join(ctx.project.root, scene)] } : {}) });
    },
    async game_run({ scene, headless }, ctx): Promise<OpResult> {
      if (headless) return { kind: "result", ok: false, error: { code: "capability_unsupported", message: "Unity runs the game in the editor window. A headless run is not supported.", hint: "Use engine_tests_run for checks without a window." } };
      const started = await ctx.host.bridge("play.control", { action: "start", scene }).then(
        (value) => value as JsonObject,
        (error: { code?: unknown; data?: { code?: string } }) => {
          const code = error.data?.code ?? error.code;
          if (code === "not_running" || code === "capability_unsupported") return null;
          throw error;
        },
      );
      if (started) return { kind: "result", summary: "Started play mode in the open editor", data: { ...started, note: "Stop the game with unity_play_control. run_stop would close the editor." } };
      return openEditor(ctx, { env: { COMMON_PLAY: "1", ...(scene ? { COMMON_SCENE: scene } : {}) } });
    },
    async project_build({ target, configuration = "debug", output }, ctx): Promise<OpResult> {
      const name = String(target ?? (ctx.platform === "win32" ? "windows" : ctx.platform === "darwin" ? "macos" : "linux")).toLowerCase();
      const platform = TARGETS[name];
      if (!platform) return { kind: "result", ok: false, error: { code: "invalid_input", message: `Unknown target "${target}". Use one of: ${Object.keys(TARGETS).join(", ")}` } };
      if (await editorIsOpen(ctx)) return { kind: "result", ok: false, error: { code: "editor_open", message: "Unity cannot build a project that is open in an editor.", hint: "Close the editor first." } };
      await ensureBridge(ctx);
      const folder = path.resolve(ctx.project.root, output ?? `Build/${name}`);
      const file = platform.extension ? path.join(folder, `${ctx.project.name.replace(/[<>:"/\\|?*]/g, "_")}${platform.extension}`) : folder;
      return {
        kind: "process",
        label: `Build for ${name}`,
        wait: true,
        data: { output: path.relative(ctx.project.root, file).replaceAll("\\", "/") },
        spec: { command: executable(ctx), args: ["-batchmode", "-projectPath", ctx.project.root, "-logFile", "-", "-buildTarget", platform.flag, "-executeMethod", "Common.Bridge.Operations.Build", "-commonOutput", file, "-commonConfiguration", configuration], matchers: MATCHERS },
      };
    },
    async assets_import(_input, ctx) {
      const { diagnostics } = await runOperation({ op: "import" }, ctx);
      return { kind: "result", summary: "Imported assets", diagnostics };
    },
    async script_validate(_input, ctx): Promise<OpResult> {
      const connected = await ctx.host.bridge("compile.status", { refresh: true }).then(
        () => true,
        () => false,
      );
      if (!connected) {
        if (await editorIsOpen(ctx)) return { kind: "result", ok: false, error: { code: "editor_open", message: "The project is open in an editor that Common did not start.", hint: CLOSE_EDITOR } };
        // Unity compiles all scripts on start and exits with an error when one fails.
        return { kind: "process", label: "Compile scripts", wait: true, spec: { command: executable(ctx), args: [...batch(ctx), "-quit"], matchers: MATCHERS } };
      }
      ctx.progress("Compiling in the open editor");
      for (let attempt = 0, idle = 0; attempt < 600; attempt++) {
        await wait(1000);
        ctx.signal.throwIfAborted();
        // The connection drops for a moment when Unity loads the new code.
        const status = (await ctx.host.bridge("compile.status").catch(() => null)) as { busy: boolean; failed: boolean; messages: string } | null;
        idle = status && !status.busy ? idle + 1 : 0;
        if (idle < 3) continue;
        const diagnostics = scan(status!.messages);
        return { kind: "result", ok: !status!.failed, summary: status!.failed ? undefined : "The scripts compile", diagnostics, error: status!.failed ? { code: "invalid_scripts", message: "The scripts do not compile" } : undefined };
      }
      return { kind: "result", ok: false, error: { code: "timeout", message: "Unity did not finish compiling within ten minutes" } };
    },
    async scene_read({ path: scene, depth }, ctx) {
      const { value, diagnostics } = await runOperation({ op: "scene_read", path: scene, depth }, ctx);
      return { kind: "result", data: value, diagnostics };
    },
    async scene_edit(input, ctx) {
      const { value, diagnostics } = await runOperation({ op: "scene_edit", ...input }, ctx);
      return { kind: "result", summary: `Applied ${input.operations.length} edits to ${input.path}`, data: value, diagnostics };
    },
    async tests_run({ filter }, ctx): Promise<OpResult> {
      if (await editorIsOpen(ctx)) return { kind: "result", ok: false, error: { code: "editor_open", message: "Unity cannot run batch tests while the project is open in an editor.", hint: "Close the editor first." } };
      const file = path.join(ctx.dataDir, `${randomUUID()}.xml`);
      const run = await ctx.host.exec(executable(ctx), [...batch(ctx), "-runTests", "-testPlatform", "EditMode", "-testResults", file, ...(filter ? ["-testFilter", filter] : [])], { timeoutMs: 3_600_000 });
      const report = await fs.readFile(file, "utf8").catch(() => null);
      await fs.rm(file, { force: true });
      if (report === null) return { kind: "result", ok: false, error: { code: "process_failed", message: `The test run did not finish (exit code ${run.code})`, hint: "The project needs the Test Framework package, and its scripts must compile." }, diagnostics: scan(run.stdout), content: [{ type: "text", text: run.stdout.slice(-2000) }] };
      const attribute = (tag: string, name: string) => new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
      const summary = /<test-run [^>]*>/.exec(report)?.[0] ?? "";
      const failed = [...report.matchAll(/<test-case [^>]*result="Failed"[^>]*>[\s\S]*?<\/test-case>/g)].map(([block]) => ({
        severity: "error" as const,
        message: `${attribute(block, "fullname")}: ${/<message>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/message>/.exec(block)?.[1]?.trim() ?? "failed"}`,
        source: "tests",
      }));
      const ok = run.code === 0 && !failed.length;
      return { kind: "result", ok, summary: `${attribute(summary, "passed")} of ${attribute(summary, "total")} tests passed`, data: { total: Number(attribute(summary, "total")), passed: Number(attribute(summary, "passed")), failed: failed.length }, diagnostics: failed, error: ok ? undefined : { code: "tests_failed", message: `${failed.length} tests failed` } };
    },
    async api_lookup({ symbol, limit = 20 }, ctx) {
      executable(ctx);
      const result = searchApi(await apiIndex(ctx.install!), symbol, limit);
      return { kind: "result", summary: result.exact ? undefined : `${symbol} is not documented in Unity ${ctx.install!.version}. Similar names are listed.`, data: { version: ctx.install!.version, ...result } };
    },
  },
});

async function openEditor(ctx: ProjectContext, options: { args?: string[]; env?: Record<string, string> }): Promise<OpResult> {
  if (await editorIsOpen(ctx)) return { kind: "result", ok: false, error: { code: "editor_open", message: "The project is already open in a Unity editor.", hint: CLOSE_EDITOR } };
  await ensureBridge(ctx);
  const bridge = ctx.bridgeEndpoint;
  return {
    kind: "process",
    label: "Unity editor",
    wait: false,
    expectsBridge: Boolean(bridge),
    spec: {
      command: executable(ctx),
      args: ["-projectPath", ctx.project.root, "-logFile", "-", ...(options.args ?? [])],
      env: { ...options.env, ...(bridge ? { COMMON_BRIDGE_HOST: bridge.host, COMMON_BRIDGE_PORT: String(bridge.port), COMMON_BRIDGE_TOKEN: bridge.token } : {}) },
      matchers: MATCHERS,
    },
  };
}

export default definePlugin({
  engines: [unity],
  tools: [
    defineTool<{ action: string; scene?: string }>({
      id: "unity_play_control",
      title: "Control Unity play mode",
      description: "Start, stop, pause, resume or step play mode in the connected Unity editor.",
      inputSchema: { type: "object", properties: { action: { type: "string", enum: ["start", "stop", "pause", "resume", "step"] }, scene: { type: "string", description: "Scene to start with, e.g. Assets/Scenes/Main.unity" } }, required: ["action"], additionalProperties: false },
      effects: ["live"],
      engine: "unity",
      core: true,
      async execute(input, ctx) {
        return success(await ctx.host.bridge("play.control", input));
      },
    }),
    defineTool<{ method: string }>({
      id: "unity_execute_method",
      title: "Run Unity editor method",
      description: "Run a static method from an Editor script in batch mode, e.g. MyTools.BakeLevels. The Unity editor must be closed.",
      inputSchema: { type: "object", properties: { method: { type: "string", pattern: "^[\\w.]+$" } }, required: ["method"], additionalProperties: false },
      effects: ["execute", "write"],
      engine: "unity",
      timeoutMs: 0,
      async execute({ method }, ctx) {
        const context: ProjectContext = { ...ctx, project: ctx.project!, bridgeEndpoint: null };
        if (!context.install?.executable) return failure("engine_not_installed", "No matching Unity editor is installed");
        if (await editorIsOpen(context)) return failure("editor_open", "The project is open in a Unity editor", "Close the editor first.");
        const result = await ctx.host.exec(context.install.executable, [...batch(context), "-quit", "-executeMethod", method], { timeoutMs: 3_600_000 });
        const diagnostics = scan(result.stdout);
        return result.code === 0 ? { ...success({ log: result.stdout.slice(-3000) }), diagnostics } : { ...failure("process_failed", `Unity ended with exit code ${result.code}`), diagnostics, content: [{ type: "text", text: result.stdout.slice(-3000) }] };
      },
    }),
  ],
});
