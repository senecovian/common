import fs from "node:fs/promises";
import path from "node:path";
import { defineEngine } from "@common/sdk";
import type { EngineCallContext, EngineInstall, OpResult, ProblemMatcher, ProjectRef } from "@common/sdk";
import { exists, steamApps } from "./steam.ts";

type ProjectContext = EngineCallContext & { project: ProjectRef };

/** Source 2 games with public workshop tools. */
const GAMES: Record<string, { mod: string; executable: string }> = {
  "730": { mod: "csgo", executable: "cs2.exe" },
  "570": { mod: "dota", executable: "dota2.exe" },
  "546560": { mod: "hlvr", executable: "hlvr.exe" },
};

const MATCHERS: ProblemMatcher[] = [
  { pattern: "^\\s*(?:ERROR|Error)[!: ]+(.+)$", source: "source2", severity: "error", groups: { message: 1 } },
  { pattern: "^\\s*(?:WARNING|Warning)[!: ]+(.+)$", source: "source2", severity: "warning", groups: { message: 1 } },
  { pattern: "^(FAILED: .+)$", source: "source2", severity: "error", groups: { message: 1 } },
];

const SOURCES = /\.(vmap|vmat|vmdl|vsndevts|vpcf|vtex|vxml|vcss|vjs|vts|vanmgrph|vsmart|vpost|vdata)$/i;

/** <game>/content/<mod>_addons/<addon> holds sources, <game>/game/<mod>_addons/<addon> the compiled files. */
function addon(dir: string): { root: string; mod: string; name: string; output: string } | null {
  const match = /^(.*)[\\/]content[\\/](\w+)_addons[\\/]([^\\/]+)$/i.exec(path.resolve(dir));
  return match && { root: match[1]!, mod: match[2]!, name: match[3]!, output: path.join(match[1]!, "game", `${match[2]}_addons`, match[3]!) };
}

function program(ctx: ProjectContext, name: string): string {
  if (!ctx.install) throw new Error("The game this addon belongs to is not installed");
  return path.join(ctx.install.path, "game", "bin", "win64", name);
}

async function compile(paths: string[] | undefined, force: boolean, label: string, ctx: ProjectContext): Promise<OpResult> {
  const place = addon(ctx.project.root)!;
  const compiler = program(ctx, "resourcecompiler.exe");
  if (!(await exists(compiler))) return { kind: "result", ok: false, error: { code: "tools_missing", message: "The workshop tools of this game are not installed", hint: "In Steam, open the game's Properties, then DLC, and enable the Workshop Tools." } };
  const files = paths?.length ? paths : (await ctx.host.files.list({ limit: 50_000 })).map((file) => file.path).filter((file) => SOURCES.test(file));
  if (!files.length) return { kind: "result", summary: "The addon has no source assets to compile" };
  return {
    kind: "process",
    label,
    wait: true,
    data: { output: place.output, files: files.length },
    spec: { command: compiler, args: ["-game", path.join(place.root, "game", place.mod), ...(paths?.length ? files.flatMap((file) => ["-i", path.join(ctx.project.root, file)]) : ["-r", "-i", path.join(ctx.project.root, "*")]), ...(force ? ["-f"] : []), "-nop4"], matchers: MATCHERS },
  };
}

export const source2 = defineEngine({
  id: "source2",
  name: "Source 2",
  // An addon has no project file. Its location tells what it is, see detect.
  projectMarkers: ["maps", "materials", "models", "panorama", "particles", "scripts", "soundevents"],
  ignore: ["_bakeresourcecache/", "*.los", "build/"],
  requirements: [{ component: "steam", reason: "Installs the game and its workshop tools" }],
  installMethods: [{ id: "steam", title: "Install Counter-Strike 2 with Steam", url: "steam://install/730", instructions: "After the install, open the game's Properties in Steam, then DLC, and enable the Workshop Tools." }],
  profile: {
    summary: "Valve's current engine. Open to the public only as workshop tools for Counter-Strike 2, Dota 2 and Half-Life: Alyx.",
    licensing: { summary: "Content is made for the workshop of a Valve game under the Steam Workshop terms. There is no license for standalone games. For those, see s&box.", openSource: false, royalty: "None. Standalone games are not possible.", url: "https://steamcommunity.com/workshop/workshoplegalagreement/" },
    platforms: ["Windows"],
    languages: ["TypeScript", "Lua", "Panorama"],
    scores: { visual3d: 4, twoD: 0, performance: 5, easeOfUse: 2, aiOperability: 2, iterationSpeed: 3, ecosystem: 2 },
    strengths: ["Modern rendering and a strong map editor", "Players get the content through the Steam Workshop"],
    limitations: ["Cannot make standalone games", "Maps are binary, so AI cannot edit them", "The tools have no public automation interface beyond the resource compiler"],
    docsUrl: "https://developer.valvesoftware.com/wiki/Source_2",
    downloadUrl: "steam://install/730",
    reviewed: "2026-12-24",
  },
  capabilities: {
    project_inspect: { level: "full", via: "addon folders" },
    project_configure: { level: "none", note: "Addon settings are stored by the workshop tools." },
    editor_open: { level: "partial", via: "workshop tools", note: "The tools have no interface for other programs, so Common cannot see what is open in them." },
    game_run: { level: "partial", via: "command line", note: "The log is followed when the game writes one. There is no live inspection." },
    project_build: { level: "full", via: "resourcecompiler", note: "Publishing to the workshop is done in the workshop tools." },
    assets_import: { level: "full", via: "resourcecompiler" },
    scene_read: { level: "none", note: "Source 2 maps are binary, and Valve ships no command line reader." },
    scene_edit: { level: "none", note: "Maps can only be edited in Hammer." },
    script_validate: { level: "none", note: "Scripts are checked when the resource compiler compiles them. Use engine_assets_import." },
    tests_run: { level: "none", note: "Source 2 has no test runner." },
    api_lookup: { level: "none", note: "Valve ships no machine-readable API. Use the wiki pages in the skill." },
    script_exec: { level: "none", note: "The tools have no scripting interface." },
    live_tree: { level: "none", note: "The engine has no interface for live inspection." },
    live_screenshot: { level: "none", note: "The engine has no interface for screenshots." },
    live_input: { level: "none", note: "The engine has no interface for input." },
  },

  async discover(ctx) {
    if (ctx.platform !== "win32") return [];
    const installs: EngineInstall[] = [];
    for (const app of await steamApps(ctx)) {
      const game = GAMES[app.id];
      if (!game) continue;
      const bin = path.join(app.path, "game", "bin", "win64");
      if (!(await exists(path.join(bin, game.executable)))) continue;
      const inf = await fs.readFile(path.join(app.path, "game", game.mod, "steam.inf"), "utf8").catch(() => "");
      const tools = await exists(path.join(bin, "resourcecompiler.exe"));
      installs.push({
        id: `source2:${app.id}`,
        engine: "source2",
        version: /PatchVersion=(\S+)/.exec(inf)?.[1] ?? app.buildId,
        path: app.path,
        executable: path.join(bin, game.executable),
        features: [app.name, ...(tools ? [] : ["tools-missing"])],
        diagnostics: tools ? [] : [{ severity: "warning", message: `The workshop tools of ${app.name} are not installed`, hint: "In Steam, open the game's Properties, then DLC, and enable the Workshop Tools.", url: "https://developer.valvesoftware.com/wiki/Counter-Strike_2_Workshop_Tools" }],
      });
    }
    return installs;
  },

  async detect(dir) {
    const place = addon(dir);
    return place && { engine: "source2", name: place.name, metadata: { game: place.mod, compiled: place.output } };
  },

  async create(input): Promise<OpResult> {
    if (!addon(input.dir)) return { kind: "result", ok: false, error: { code: "invalid_location", message: "A Source 2 addon must be inside the game's addon folder", hint: "Choose <game folder>/content/csgo_addons as the parent folder, or create the addon in the workshop tools." } };
    if (!/^[a-z0-9_]+$/.test(path.basename(input.dir))) return { kind: "result", ok: false, error: { code: "invalid_name", message: "Addon names can only contain lowercase letters, digits and underscores" } };
    return { kind: "result", summary: "Created a Source 2 addon", files: { "maps/.keep": "", "materials/.keep": "", "models/.keep": "" } };
  },

  ops: {
    async project_inspect(_input, ctx) {
      const files = (await ctx.host.files.list({ limit: 50_000 })).map((file) => file.path);
      const groups: Record<string, string[]> = {};
      for (const file of files) if (SOURCES.test(file)) (groups[path.extname(file).slice(1)] ??= []).push(file);
      const compiled = await fs.readdir(addon(ctx.project.root)!.output, { recursive: true }).catch(() => []);
      return { kind: "result", data: { ...ctx.project.info, install: ctx.install && { name: ctx.install.features?.[0], version: ctx.install.version, toolsInstalled: !ctx.install.features?.includes("tools-missing") }, sources: groups, compiledFiles: compiled.filter((file) => /_c$/.test(file)).length } };
    },
    async editor_open(_input, ctx) {
      return { kind: "process", label: "Workshop tools", wait: false, spec: { command: ctx.install!.executable!, args: ["-tools", "-addon", addon(ctx.project.root)!.name], cwd: path.dirname(ctx.install!.executable!) } };
    },
    async game_run({ scene, headless, args = [] }, ctx): Promise<OpResult> {
      if (headless) return { kind: "result", ok: false, error: { code: "capability_unsupported", message: "This game cannot run without a window" } };
      const place = addon(ctx.project.root)!;
      const map = scene ? path.basename(scene).replace(/\.vmap$/i, "") : "";
      return { kind: "process", label: ctx.project.name, wait: false, spec: { command: ctx.install!.executable!, args: ["-addon", place.name, "-insecure", "-windowed", "-w", "1280", "-h", "720", "-condebug", ...(map ? ["+map", map] : []), ...args], cwd: path.dirname(ctx.install!.executable!), logFile: path.join(place.root, "game", place.mod, "console.log"), matchers: MATCHERS } };
    },
    async project_build({ configuration }, ctx) {
      return compile(undefined, configuration === "release", "Compile addon", ctx);
    },
    async assets_import({ paths }, ctx) {
      return compile(paths, true, "Compile assets", ctx);
    },
  },
});
