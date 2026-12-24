import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineEngine, definePlugin } from "@common/sdk";
import type { Diagnostic, EngineCallContext, EngineInstall, OpResult, ProblemMatcher, ProjectRef } from "@common/sdk";
import { lookup } from "./api.ts";
import { inputActions, readConfig, unquote } from "./config.ts";

type ProjectContext = EngineCallContext & { project: ProjectRef };

/** Godot prints a message and then the place on the next line. */
const LOCATION = "^\\s+at: .*?\\((?:res://)?(.+?):(\\d+)\\)";
const MATCHERS: ProblemMatcher[] = [
  { pattern: "^(?:SCRIPT |USER SCRIPT )?ERROR: (?:Parse Error: )?(.+)$", source: "godot", severity: "error", groups: { message: 1 }, next: { pattern: LOCATION, file: 1, line: 2 } },
  { pattern: "^(?:USER )?WARNING: (.+)$", source: "godot", severity: "warning", groups: { message: 1 }, next: { pattern: LOCATION, file: 1, line: 2 } },
  { pattern: "^(.+?)\\((\\d+),(\\d+)\\): (error|warning) (\\w+): (.+?)(?: \\[.+\\])?$", source: "dotnet", groups: { file: 1, line: 2, column: 3, severity: 4, code: 5, message: 6 } },
];

function installed(ctx: EngineCallContext): EngineInstall & { executable: string } {
  if (!ctx.install?.executable) throw new Error("Godot is not installed on this machine. Install it under Environment.");
  return ctx.install as EngineInstall & { executable: string };
}

/** On Windows the console build waits for the engine and passes its output through. */
async function consoleExecutable(install: EngineInstall & { executable: string }): Promise<string> {
  const candidate = install.executable.replace(/\.exe$/i, "_console.exe");
  if (candidate === install.executable) return candidate;
  return fs.access(candidate).then(
    () => candidate,
    () => install.executable,
  );
}

/** Runs one request of gd/ops.gd and returns its value. */
async function runOps(request: Record<string, unknown>, ctx: ProjectContext): Promise<{ value: unknown; diagnostics: Diagnostic[] }> {
  const install = installed(ctx);
  const id = randomUUID();
  const input = path.join(ctx.dataDir, `${id}.request.json`);
  const output = path.join(ctx.dataDir, `${id}.result.json`);
  await fs.writeFile(input, JSON.stringify(request));
  try {
    const result = await ctx.host.exec(await consoleExecutable(install), ["--headless", "--path", ctx.project.root, "-s", path.join(ctx.pluginDir, "gd", "ops.gd"), "--", input, output], { timeoutMs: 180_000 });
    const log = `${result.stdout}\n${result.stderr}`;
    const diagnostics = scan(log);
    const source = await fs.readFile(output, "utf8").catch(() => null);
    if (source === null) throw new Error(`Godot ended without a result${result.timedOut ? " after a timeout" : ""}: ${log.trim().slice(-1500)}`);
    const answer = JSON.parse(source) as { value?: unknown; error?: string };
    if (answer.error) throw new Error([answer.error, ...diagnostics.filter((item) => item.severity === "error").slice(0, 5).map((item) => item.message)].join("\n"));
    return { value: answer.value, diagnostics };
  } finally {
    await Promise.all([fs.rm(input, { force: true }), fs.rm(output, { force: true })]);
  }
}

/** Same matching as Common applies to supervised processes, for output the adapter reads itself. */
function scan(log: string, root?: string): Diagnostic[] {
  const lines = log.split(/\r?\n/);
  const found = new Map<string, Diagnostic>();
  lines.forEach((line, index) => {
    for (const matcher of MATCHERS) {
      const match = new RegExp(matcher.pattern).exec(line);
      if (!match) continue;
      const next = matcher.next && new RegExp(matcher.next.pattern).exec(lines[index + 1] ?? "");
      const { groups } = matcher;
      const file = next ? next[matcher.next!.file!] : groups.file ? match[groups.file] : undefined;
      const diagnostic: Diagnostic = {
        severity: groups.severity ? (match[groups.severity] as "error") : (matcher.severity ?? "error"),
        message: match[groups.message]!,
        code: groups.code ? match[groups.code] : undefined,
        file: file && root && path.isAbsolute(file) ? path.relative(root, file).replaceAll("\\", "/") : file,
        line: Number(next ? next[matcher.next!.line!] : groups.line ? match[groups.line] : 0) || undefined,
        source: matcher.source,
      };
      found.set(JSON.stringify([diagnostic.message, diagnostic.file, diagnostic.line]), diagnostic);
      break;
    }
  });
  return [...found.values()];
}

/** Scripts can only resolve class_name types and imported assets after an import run. */
async function ensureImported(ctx: ProjectContext): Promise<void> {
  const cache = await fs.readFile(path.join(ctx.project.root, ".godot", "global_script_class_cache.cfg"), "utf8").catch(() => null);
  const classes = await ctx.host.files.search({ pattern: "^class_name\\s+\\w+", regex: true, glob: "*.gd", limit: 2000 });
  const known = cache !== null && classes.every((match) => cache.includes(`&"${match.text.split(/\s+/)[1]}"`));
  if (known) return;
  ctx.progress("Importing the project");
  await ctx.host.exec(await consoleExecutable(installed(ctx)), ["--headless", "--path", ctx.project.root, "--import"], { timeoutMs: 600_000 });
}

async function presets(ctx: ProjectContext): Promise<{ name: string; platform: string; output: string }[]> {
  if (!(await ctx.host.files.exists("export_presets.cfg"))) return [];
  const sections = readConfig(await ctx.host.files.read("export_presets.cfg"));
  return Object.entries(sections)
    .filter(([name]) => /^preset\.\d+$/.test(name))
    .map(([, values]) => ({ name: unquote(values.name), platform: unquote(values.platform), output: unquote(values.export_path) }));
}

const EXTENSIONS: Record<string, string> = { "Windows Desktop": ".exe", Linux: ".x86_64", "Linux/X11": ".x86_64", macOS: ".zip", Android: ".apk", Web: ".html", iOS: ".ipa" };

const godot = defineEngine({
  id: "godot",
  name: "Godot",
  projectMarkers: ["project.godot"],
  ignore: [".godot/", ".import/", "android/build/", "build/"],
  requirements: [{ component: "dotnet-sdk", optional: true, reason: "Only for projects that use C#" }],
  installMethods: [
    { id: "winget", title: "Install Godot with winget", command: { command: "winget", args: ["install", "--id", "GodotEngine.GodotEngine", "--exact", "--accept-source-agreements", "--accept-package-agreements"] } },
    { id: "manual", title: "Download from godotengine.org", url: "https://godotengine.org/download/", instructions: "Unpack the download into any folder. Add that folder to the Godot plugin's search folders if Common does not find it." },
  ],
  profile: {
    summary: "Small, fast to start, and fully open source. Strong in 2D and good for small to medium 3D games.",
    licensing: { summary: "MIT license. No fees, no royalties, and you own your game completely.", openSource: true, royalty: "None", url: "https://godotengine.org/license/" },
    platforms: ["Windows", "macOS", "Linux", "Android", "iOS", "Web"],
    languages: ["GDScript", "C#", "C++"],
    scores: { visual3d: 3, twoD: 5, performance: 3, easeOfUse: 5, aiOperability: 5, iterationSpeed: 5, ecosystem: 3 },
    strengths: ["Text-based scenes and scripts that AI can read and edit reliably", "Starts in seconds and needs no compiler", "Free without conditions"],
    limitations: ["Large, visually demanding 3D worlds need more manual work than in Unreal", "Console export needs a third-party publisher", "C# projects cannot be exported to the web"],
    docsUrl: "https://docs.godotengine.org/en/stable/",
    downloadUrl: "https://godotengine.org/download/",
    reviewed: "2026-12-24",
  },
  capabilities: {
    project_inspect: { level: "full", via: "project files" },
    project_configure: { level: "full", via: "headless GDScript" },
    editor_open: { level: "partial", via: "command line", note: "The editor opens normally, but Common's live tools work with the running game and not with the editor." },
    game_run: { level: "full", via: "command line with the Common bridge" },
    project_build: { level: "partial", via: "headless export", note: "Needs an export preset and the export templates of the same version. Signing for mobile stores is set up in the preset." },
    assets_import: { level: "full", via: "--import" },
    script_validate: { level: "full", via: "GDScript compiler and dotnet build" },
    scene_read: { level: "full", via: "headless GDScript" },
    scene_edit: { level: "full", via: "headless GDScript" },
    tests_run: { level: "partial", via: "GUT or gdUnit4", note: "Godot has no test runner of its own. The project needs the GUT or gdUnit4 addon." },
    api_lookup: { level: "full", via: "API export of the installed version" },
    script_exec: { level: "partial", via: "headless GDScript", note: "The script runs without the editor interface." },
    live_tree: { level: "full", via: "bridge" },
    live_get: { level: "full", via: "bridge" },
    live_set: { level: "full", via: "bridge" },
    live_call: { level: "full", via: "bridge" },
    live_screenshot: { level: "full", via: "bridge", note: "Not in headless runs." },
    live_input: { level: "full", via: "bridge" },
    live_metrics: { level: "full", via: "bridge" },
    live_eval: { level: "full", via: "bridge" },
  },

  async discover(ctx) {
    const config = await ctx.host.config();
    const home = os.homedir();
    const local = process.env.LOCALAPPDATA ?? "";
    const folders = [
      ...((config.searchPaths as string[] | undefined) ?? []),
      ...(process.env.PATH ?? process.env.Path ?? "").split(path.delimiter),
      ...(ctx.platform === "win32" ? [path.join(local, "Programs", "Godot"), path.join(local, "Microsoft", "WinGet", "Packages"), "C:\\Godot", "C:\\Program Files\\Godot", "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Godot Engine", path.join(home, "scoop", "apps", "godot", "current")] : []),
      ...(ctx.platform === "darwin" ? ["/Applications", path.join(home, "Applications")] : []),
      ...(ctx.platform === "linux" ? [path.join(home, ".local", "bin"), path.join(home, "Applications"), "/opt/godot"] : []),
      path.join(home, "Downloads"),
      path.join(home, "Godot"),
    ];
    const isDownload = (file: string) => !path.relative(path.join(home, "Downloads"), file).startsWith("..") && !path.isAbsolute(path.relative(path.join(home, "Downloads"), file));
    const candidates = new Set<string>();
    const search = async (folder: string, depth: number): Promise<void> => {
      for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
        const full = path.join(folder, entry.name);
        if (/^godot.*\.app$/i.test(entry.name)) candidates.add(path.join(full, "Contents", "MacOS", "Godot"));
        else if (entry.isDirectory()) {
          if (depth > 0 && /godot/i.test(entry.name)) await search(full, depth - 1);
        } else if (ctx.platform === "win32" ? /^godot.*\.exe$/i.test(entry.name) && !/console/i.test(entry.name) : /^godot(4|_v4)?[\w.-]*$/i.test(entry.name) && !/\.(zip|txt|desktop|png|svg)$/i.test(entry.name)) candidates.add(full);
      }
    };
    await Promise.all([...new Set(folders.filter(Boolean))].map((folder) => search(folder, 2)));
    const installs = await Promise.all(
      [...candidates].map(async (candidate): Promise<EngineInstall | null> => {
        // Package managers put links on PATH. The real file tells installs apart.
        const executable = await fs.realpath(candidate).catch(() => null);
        if (!executable) return null;
        const named = /_v(\d+\.\d+(?:\.\d+)?)-(\w+)/i.exec(path.basename(executable));
        if (named) {
          if (Number(named[1]!.split(".")[0]) < 4) return null;
          return { id: `godot:${executable}`, engine: "godot", version: named[1]!, path: path.dirname(executable), executable, features: [named[2]!, ...(/_mono_/i.test(executable) ? ["mono"] : [])] };
        }
        // Never start an unknown program from the download folder only to read its version.
        if (isDownload(executable)) return null;
        const command = executable.replace(/\.exe$/i, "_console.exe");
        const usable = command !== executable && (await fs.access(command).then(() => true, () => false)) ? command : executable;
        const result = await ctx.host.exec(usable, ["--version"], { timeoutMs: 15_000 }).catch(() => null);
        const version = /(\d+\.\d+(?:\.\d+)?)\.(\w+)/.exec(result?.stdout ?? "");
        // Godot 3 uses other command line options and script syntax.
        if (!version || Number(version[1]!.split(".")[0]) < 4) return null;
        const mono = /\.mono\b/.test(result!.stdout);
        return { id: `godot:${executable}`, engine: "godot", version: version[1]!, path: path.dirname(executable), executable, features: [version[2]!, ...(mono ? ["mono"] : [])] };
      }),
    );
    const unique = new Map(installs.flatMap((install) => (install ? [[install.id, install]] : [])));
    return [...unique.values()];
  },

  async detect(dir) {
    const source = await fs.readFile(path.join(dir, "project.godot"), "utf8").catch(() => null);
    if (source === null) return null;
    const config = readConfig(source);
    const application = config.application ?? {};
    const features = [...(application["config/features"] ?? "").matchAll(/"([^"]+)"/g)].map((match) => match[1]!);
    const csharp = features.includes("C#") || (await fs.readdir(dir)).some((name) => name.endsWith(".csproj"));
    return {
      engine: "godot",
      name: unquote(application["config/name"]) || path.basename(dir),
      engineVersion: features.find((feature) => /^\d+\.\d+$/.test(feature)),
      languages: csharp ? ["C#", "GDScript"] : ["GDScript"],
      mainScene: unquote(application["run/main_scene"]) || undefined,
      metadata: { renderer: features.find((feature) => /Forward|Mobile|Compatibility/.test(feature)) },
    };
  },

  async create(input, ctx) {
    const [major, minor] = (ctx.install?.version ?? "4.4").split(".");
    const name = JSON.stringify(input.name);
    return {
      kind: "result",
      summary: `Created a Godot ${major}.${minor} project`,
      files: {
        "project.godot": `; Engine configuration file.\nconfig_version=5\n\n[application]\n\nconfig/name=${name}\nrun/main_scene="res://scenes/main.tscn"\nconfig/features=PackedStringArray("${major}.${minor}", "Forward Plus")\n\n[display]\n\nwindow/size/viewport_width=1280\nwindow/size/viewport_height=720\nwindow/stretch/mode="canvas_items"\nwindow/stretch/aspect="expand"\n`,
        "scenes/main.tscn": `[gd_scene format=3]\n\n[node name="Main" type="Node"]\n`,
        ".gitignore": ".godot/\nbuild/\n*.translation\n",
        ".gitattributes": "* text=auto eol=lf\n",
      },
    };
  },

  ops: {
    async project_inspect(_input, ctx) {
      const config = readConfig(await ctx.host.files.read("project.godot"));
      const files = await ctx.host.files.list({ limit: 20_000 });
      const byExtension = (pattern: RegExp) => files.filter((file) => pattern.test(file.path)).map((file) => file.path);
      const count: Record<string, number> = {};
      for (const file of files) count[path.extname(file.path) || "(none)"] = (count[path.extname(file.path) || "(none)"] ?? 0) + 1;
      return {
        kind: "result",
        data: {
          ...ctx.project.info,
          install: ctx.install && { version: ctx.install.version, features: ctx.install.features },
          scenes: byExtension(/\.t?scn$/).slice(0, 300),
          scripts: byExtension(/\.(gd|cs)$/).slice(0, 500),
          autoloads: Object.fromEntries(Object.entries(config.autoload ?? {}).map(([key, value]) => [key, unquote(value).replace(/^\*/, "")])),
          inputActions: inputActions(config.input ?? {}),
          exportPresets: await presets(ctx),
          addons: [...new Set(files.map((file) => /^addons\/([^/]+)\//.exec(file.path)?.[1]).filter(Boolean))],
          fileCounts: count,
          display: config.display,
        },
      };
    },
    async project_configure({ settings }, ctx) {
      const { value, diagnostics } = await runOps({ op: "configure", settings }, ctx);
      return { kind: "result", data: value, diagnostics };
    },
    async editor_open({ path: scene }, ctx) {
      return { kind: "process", label: "Godot editor", wait: false, spec: { command: installed(ctx).executable, args: ["--path", ctx.project.root, "--editor", ...(scene ? [scene] : [])], matchers: MATCHERS } };
    },
    async game_run({ scene, headless, args = [] }, ctx) {
      await ensureImported(ctx);
      const install = installed(ctx);
      const csharp = ctx.project.info.languages?.includes("C#") && (await ctx.host.files.list({ glob: "*.csproj", limit: 1 })).length > 0;
      if (csharp) {
        const failed = await buildCsharp(ctx);
        if (failed) return failed;
      }
      const bridge = ctx.bridgeEndpoint;
      return {
        kind: "process",
        label: `${ctx.project.name}`,
        wait: false,
        expectsBridge: Boolean(bridge),
        spec: {
          command: await consoleExecutable(install),
          args: [...(headless ? ["--headless"] : []), "--path", ctx.project.root, "-s", path.join(ctx.pluginDir, "gd", "bridge.gd"), ...args],
          env: { ...(scene ? { COMMON_SCENE: scene.includes("://") ? scene : `res://${scene}` } : {}), ...(bridge ? { COMMON_BRIDGE_HOST: bridge.host, COMMON_BRIDGE_PORT: String(bridge.port), COMMON_BRIDGE_TOKEN: bridge.token } : {}) },
          matchers: MATCHERS,
        },
      };
    },
    async project_build({ target, configuration = "debug", output }, ctx): Promise<OpResult> {
      const available = await presets(ctx);
      const preset = available.find((item) => item.name.toLowerCase() === String(target ?? "").toLowerCase()) ?? available.find((item) => item.platform.toLowerCase().startsWith(String(target ?? "").toLowerCase()) && target) ?? (target ? undefined : available[0]);
      if (!preset) {
        return { kind: "result", ok: false, error: { code: "no_export_preset", message: available.length ? `There is no export preset "${target}". Available: ${available.map((item) => item.name).join(", ")}` : "The project has no export presets", hint: 'Create export_presets.cfg. The skill "godot-export" explains how.' } };
      }
      const file = output ? path.posix.join(output, `${ctx.project.name}${EXTENSIONS[preset.platform] ?? ""}`) : preset.output || `build/${preset.name.toLowerCase().replaceAll(" ", "-")}/${preset.platform === "Web" ? "index" : ctx.project.name}${EXTENSIONS[preset.platform] ?? ""}`;
      const absolute = path.resolve(ctx.project.root, file);
      return {
        kind: "process",
        label: `Export ${preset.name}`,
        wait: true,
        data: { output: file, preset: preset.name, platform: preset.platform },
        // Godot does not create the output folder. Common creates the working folder of a process.
        spec: { command: await consoleExecutable(installed(ctx)), args: ["--headless", "--path", ctx.project.root, configuration === "release" ? "--export-release" : "--export-debug", preset.name, absolute], cwd: path.dirname(absolute), matchers: MATCHERS },
      };
    },
    async assets_import(_input, ctx) {
      return { kind: "process", label: "Import assets", wait: true, spec: { command: await consoleExecutable(installed(ctx)), args: ["--headless", "--path", ctx.project.root, "--import"], matchers: MATCHERS } };
    },
    async script_validate({ paths }, ctx) {
      const all = paths?.length ? (paths as string[]) : (await ctx.host.files.list({ limit: 20_000 })).map((file) => file.path);
      const scripts = all.filter((file) => file.endsWith(".gd") && (paths?.length || !file.startsWith("addons/")));
      const diagnostics: Diagnostic[] = [];
      let failed: string[] = [];
      if (scripts.length) {
        await ensureImported(ctx);
        const result = await runOps({ op: "validate", paths: scripts }, ctx);
        diagnostics.push(...result.diagnostics);
        failed = (result.value as { failed: string[] }).failed;
      }
      if ((await ctx.host.files.list({ glob: "*.csproj", limit: 1 })).length) {
        const build = await ctx.host.exec("dotnet", ["build", "--nologo", "-v:quiet"], { cwd: ctx.project.root, timeoutMs: 600_000 });
        diagnostics.push(...scan(`${build.stdout}\n${build.stderr}`, ctx.project.root));
        if (build.code !== 0) failed.push("C# build");
      }
      const ok = !failed.length;
      return { kind: "result", ok, summary: ok ? `${scripts.length} scripts are valid` : undefined, data: { checked: scripts.length, failed }, diagnostics, error: ok ? undefined : { code: "invalid_scripts", message: `Problems in ${failed.join(", ")}` } };
    },
    async scene_read({ path: scene, depth }, ctx) {
      const { value, diagnostics } = await runOps({ op: "scene_read", path: scene, depth }, ctx);
      return { kind: "result", data: value, diagnostics };
    },
    async scene_edit(input, ctx) {
      await ensureImported(ctx);
      const { value, diagnostics } = await runOps({ op: "scene_edit", ...input }, ctx);
      return { kind: "result", summary: `Applied ${input.operations.length} edits to ${input.path}`, data: value, diagnostics };
    },
    async tests_run({ filter }, ctx): Promise<OpResult> {
      const command = await consoleExecutable(installed(ctx));
      const run = (label: string, args: string[]): OpResult => ({ kind: "process", label, wait: true, spec: { command, args: ["--headless", "--path", ctx.project.root, ...args], matchers: [{ pattern: "^\\s*(?:\\[Failed\\]|FAILED):?\\s*(.+)$", source: "tests", severity: "error", groups: { message: 1 } }, ...MATCHERS] } });
      if (await ctx.host.files.exists("addons/gut/gut_cmdln.gd")) return run("GUT tests", ["-s", "addons/gut/gut_cmdln.gd", "-gexit", ...((await ctx.host.files.exists(".gutconfig.json")) ? [] : ["-gdir=res://test,res://tests", "-ginclude_subdirs"]), ...(filter ? [`-gunit_test_name=${filter}`] : [])]);
      if (await ctx.host.files.exists("addons/gdUnit4/bin/GdUnitCmdTool.gd")) return run("gdUnit4 tests", ["-s", "addons/gdUnit4/bin/GdUnitCmdTool.gd", "--ignoreHeadlessMode", "-a", "res://test"]);
      return { kind: "result", ok: false, error: { code: "no_test_framework", message: "The project has no test framework", hint: "Install the GUT addon (https://github.com/bitwes/Gut) into addons/gut, or verify behavior with engine_game_run and engine_live_input." } };
    },
    async api_lookup({ symbol, limit = 20 }, ctx) {
      return lookup(symbol, limit, installed(ctx), ctx);
    },
    async script_exec({ code }, ctx) {
      const { value, diagnostics } = await runOps({ op: "exec", code }, ctx);
      return { kind: "result", data: { value }, diagnostics };
    },
  },
});

async function buildCsharp(ctx: ProjectContext): Promise<OpResult | null> {
  const build = await ctx.host.exec("dotnet", ["build", "--nologo", "-v:quiet"], { cwd: ctx.project.root, timeoutMs: 600_000 });
  if (build.code === 0) return null;
  return { kind: "result", ok: false, error: { code: "build_failed", message: "The C# code does not compile" }, diagnostics: scan(`${build.stdout}\n${build.stderr}`, ctx.project.root) };
}

export default definePlugin({ engines: [godot] });
