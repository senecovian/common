import fs from "node:fs/promises";
import path from "node:path";
import { defineEngine, parseKeyValues } from "@common/sdk";
import type { Diagnostic, EngineCallContext, EngineInstall, OpResult, ProblemMatcher, ProjectRef } from "@common/sdk";
import { child, exists, field, steamApps } from "./steam.ts";
import { describeMap, editMap } from "./vmf.ts";

type ProjectContext = EngineCallContext & { project: ProjectRef };

/** Games and SDK bases whose tools can compile content. Value: folder with gameinfo.txt. */
const APPS: Record<string, string> = { "243750": "hl2mp", "243730": "hl2", "440": "tf", "240": "cstrike", "220": "hl2", "550": "left4dead2", "620": "portal2", "4000": "garrysmod" };

const MATCHERS: ProblemMatcher[] = [
  { pattern: "^(?:\\*\\*\\* )?(?:Error|ERROR)[!:]+\\s*(.+)$", source: "source", severity: "error", groups: { message: 1 } },
  { pattern: "^(\\*\\*\\*\\* leaked \\*\\*\\*\\*|.*(?:Too many|MAX_)\\w*.*exceed.*|Can't (?:load|find|open) .+)$", source: "source", severity: "error", groups: { message: 1 } },
  { pattern: "^(?:WARNING|Warning)[!:]+\\s*(.+)$", source: "source", severity: "warning", groups: { message: 1 } },
  { pattern: "^(material \".+\" not found\\.?)$", source: "source", severity: "warning", groups: { message: 1 } },
];

function install(ctx: EngineCallContext): EngineInstall {
  if (!ctx.install) throw new Error("No Source game with modding tools is installed. Install Source SDK Base 2013 Multiplayer from Steam.");
  return ctx.install;
}

async function tool(ctx: EngineCallContext, name: string): Promise<string> {
  const root = install(ctx).path;
  // The 64-bit tools have higher limits.
  for (const folder of ["bin/x64", "bin"]) {
    const file = path.join(root, folder, `${name}.exe`);
    if (await exists(file)) return file;
  }
  throw new Error(`${path.basename(root)} does not include ${name}.exe`);
}

function scan(output: string): Diagnostic[] {
  const found = new Map<string, Diagnostic>();
  for (const line of output.split(/\r?\n/)) {
    for (const matcher of MATCHERS) {
      const match = new RegExp(matcher.pattern).exec(line);
      if (!match) continue;
      found.set(line, { severity: matcher.severity!, message: match[1]!, source: "source" });
      break;
    }
  }
  return [...found.values()];
}

/** vbsp, vvis and vrad, then a copy of the .bsp into maps/. */
async function compileMap(file: string, final: boolean, ctx: ProjectContext): Promise<{ ok: boolean; diagnostics: Diagnostic[]; log: string }> {
  const map = path.join(ctx.project.root, file.replace(/\.vmf$/i, ""));
  const steps: [string, string[]][] = [
    ["vbsp", []],
    ["vvis", final ? [] : ["-fast"]],
    ["vrad", final ? ["-both", "-final"] : ["-fast"]],
  ];
  const diagnostics: Diagnostic[] = [];
  let log = "";
  for (const [index, [name, options]] of steps.entries()) {
    ctx.progress(`${path.basename(map)}: ${name}`, index / steps.length);
    const result = await ctx.host.exec(await tool(ctx, name), ["-game", ctx.project.root, ...options, map], { timeoutMs: 0 });
    log = result.stdout;
    diagnostics.push(...scan(result.stdout).map((item) => ({ ...item, file, source: name })));
    // vvis and vrad work on leaked maps, but the result is wrong, so stop at the first real problem.
    if (result.code !== 0 || (name === "vbsp" && diagnostics.some((item) => item.message.includes("leaked")))) {
      return { ok: false, diagnostics, log: log.slice(-3000) };
    }
  }
  return { ok: true, diagnostics, log: "" };
}

async function compileAll(paths: string[], final: boolean, ctx: ProjectContext): Promise<OpResult> {
  const done: string[] = [];
  const failed: string[] = [];
  const diagnostics: Diagnostic[] = [];
  let log = "";
  for (const file of paths) {
    ctx.signal.throwIfAborted();
    if (/\.vmf$/i.test(file)) {
      const result = await compileMap(file, final, ctx);
      diagnostics.push(...result.diagnostics);
      if (result.ok) {
        const bsp = `${file.replace(/\.vmf$/i, "")}.bsp`;
        const target = `maps/${path.posix.basename(bsp)}`;
        if (bsp !== target) {
          if (await ctx.host.files.exists(target)) await ctx.host.files.remove(target);
          await ctx.host.files.move(bsp, target);
        }
        done.push(target);
      } else {
        failed.push(file);
        log ||= result.log;
      }
    } else if (/\.qc$/i.test(file) || /^materialsrc\/.+\.(tga|psd|txt)$/i.test(file)) {
      const model = /\.qc$/i.test(file);
      const result = await ctx.host.exec(await tool(ctx, model ? "studiomdl" : "vtex"), [...(model ? ["-nop4"] : ["-nopause", "-nop4"]), "-game", ctx.project.root, path.join(ctx.project.root, file)], { timeoutMs: 0 });
      diagnostics.push(...scan(result.stdout).map((item) => ({ ...item, file })));
      if (result.code === 0) done.push(file);
      else {
        failed.push(file);
        log ||= result.stdout.slice(-3000);
      }
    }
  }
  const ok = !failed.length;
  return { kind: "result", ok, summary: ok ? `Compiled ${done.length} files` : undefined, data: { compiled: done, failed }, diagnostics, content: log ? [{ type: "text", text: log }] : undefined, error: ok ? undefined : { code: "compile_failed", message: `Could not compile ${failed.join(", ")}`, hint: diagnostics.some((item) => item.message.includes("leaked")) ? "The map has a leak: an entity can see the void. Close the gap in the outer walls." : undefined } };
}

async function sources(ctx: ProjectContext, pattern: RegExp): Promise<string[]> {
  return (await ctx.host.files.list({ limit: 50_000 })).map((file) => file.path).filter((file) => pattern.test(file));
}

export const source = defineEngine({
  id: "source",
  name: "Source",
  projectMarkers: ["gameinfo.txt"],
  ignore: ["*.prt", "*.lin", "*.log", "console.log", "maps/graphs/", "screenshots/", "save/", "download/", "*.sound.cache", "build/"],
  requirements: [
    { component: "steam", reason: "Installs the game and its modding tools" },
    { component: "msvc", optional: true, reason: "Only for mods that change the game's C++ code" },
  ],
  installMethods: [{ id: "steam", title: "Install Source SDK Base 2013 Multiplayer with Steam", url: "steam://install/243750", instructions: "Steam opens and asks for a folder. The SDK base is free. Start it once so that Steam finishes the setup." }],
  profile: {
    summary: "Valve's engine behind Half-Life 2 and Team Fortress 2. Used to make mods, maps and community games.",
    licensing: { summary: "Free for non-commercial mods under the Source SDK license. A commercial release needs a license from Valve.", openSource: false, royalty: "None for free mods. Commercial use needs an agreement.", url: "https://github.com/ValveSoftware/source-sdk-2013/blob/master/LICENSE" },
    platforms: ["Windows", "Linux"],
    languages: ["C++", "VScript"],
    scores: { visual3d: 2, twoD: 0, performance: 4, easeOfUse: 2, aiOperability: 3, iterationSpeed: 3, ecosystem: 2 },
    strengths: ["Text map format that AI can read and edit", "Proven first-person movement and networking", "Large archive of community knowledge"],
    limitations: ["Old rendering technology", "Selling a game needs a license from Valve", "The tools run on Windows only"],
    docsUrl: "https://developer.valvesoftware.com/wiki/SDK_Docs",
    downloadUrl: "steam://install/243750",
    reviewed: "2026-12-24",
  },
  capabilities: {
    project_inspect: { level: "full", via: "project files" },
    project_configure: { level: "none", note: "Settings are plain text in gameinfo.txt and cfg/. Edit those files directly." },
    editor_open: { level: "partial", via: "Hammer", note: "Hammer has no interface for other programs, so Common cannot see unsaved changes in it." },
    game_run: { level: "partial", via: "command line with a followed console log", note: "The engine has no interface for live inspection. Use source_console to send commands." },
    project_build: { level: "partial", via: "vbsp, vvis and vrad", note: "Compiles all maps, with final lighting for release. C++ code is built with the solution of the Source SDK." },
    assets_import: { level: "full", via: "vbsp, vvis, vrad, studiomdl and vtex" },
    script_validate: { level: "none", note: "The tools have no check for VScript or C++ outside the game." },
    scene_read: { level: "full", via: "VMF files" },
    scene_edit: { level: "partial", via: "VMF files", note: "Entities, outputs and box brushes. Other brush shapes and displacements need Hammer. Close the map in Hammer first." },
    tests_run: { level: "none", note: "Source has no test runner." },
    api_lookup: { level: "partial", via: "FGD files", note: "Covers entity classes with their properties, inputs and outputs." },
    script_exec: { level: "none", note: "The tools have no scripting interface." },
    live_tree: { level: "none", note: "Source has no interface for live inspection." },
    live_screenshot: { level: "none", note: "Send the command jpeg with source_console, then read the file in screenshots/." },
    live_input: { level: "none", note: "Send console commands such as +forward and -forward with source_console." },
  },

  async discover(ctx) {
    if (ctx.platform !== "win32") return [];
    const installs: EngineInstall[] = [];
    for (const app of await steamApps(ctx)) {
      const game = APPS[app.id];
      if (!game) continue;
      const compiler = (await exists(path.join(app.path, "bin", "x64", "vbsp.exe"))) || (await exists(path.join(app.path, "bin", "vbsp.exe")));
      if (!compiler) continue;
      let executable: string | undefined;
      for (const name of ["hl2_win64.exe", "tf_win64.exe", "cstrike_win64.exe", "hl2.exe", "left4dead2.exe", "portal2.exe"]) {
        if (!executable && (await exists(path.join(app.path, name)))) executable = path.join(app.path, name);
      }
      const inf = await fs.readFile(path.join(app.path, game, "steam.inf"), "utf8").catch(() => "");
      installs.push({ id: `source:${app.id}`, engine: "source", version: /PatchVersion=(\S+)/.exec(inf)?.[1] ?? app.buildId, path: app.path, executable, features: [app.name, `app-${app.id}`] });
    }
    return installs;
  },

  async detect(dir) {
    const source = await fs.readFile(path.join(dir, "gameinfo.txt"), "utf8").catch(() => null);
    if (source === null) return null;
    const info = child(parseKeyValues(source), "GameInfo");
    return {
      engine: "source",
      name: field(info, "game") || path.basename(dir),
      languages: ["VScript"],
      metadata: { type: field(info, "type"), steamAppId: field(child(info, "FileSystem"), "SteamAppId"), searchPaths: child(child(info, "FileSystem"), "SearchPaths").map((entry) => `${entry.key}: ${String(entry.value)}`) },
    };
  },

  async create(input, ctx) {
    const base = ctx.install?.features?.includes("app-243730") ? { app: "243730", game: "hl2" } : { app: "243750", game: "hl2mp" };
    const name = input.name.replace(/["\r\n]/g, "");
    return {
      kind: "result",
      summary: "Created a Source mod",
      files: {
        "gameinfo.txt": `"GameInfo"\n{\n\tgame\t"${name}"\n\ttitle\t"${name}"\n\ttype\tmultiplayer_only\n\n\tFileSystem\n\t{\n\t\tSteamAppId\t${base.app}\n\n\t\tSearchPaths\n\t\t{\n\t\t\tgame+mod\t|gameinfo_path|.\n\t\t\tgame_lv\t|all_source_engine_paths|hl2/hl2_lv.vpk\n\t\t\tgame+mod\t|all_source_engine_paths|hl2mp/hl2mp_pak.vpk\n\t\t\tgame\t|all_source_engine_paths|hl2/hl2_textures.vpk\n\t\t\tgame\t|all_source_engine_paths|hl2/hl2_sound_vo_english.vpk\n\t\t\tgame\t|all_source_engine_paths|hl2/hl2_sound_misc.vpk\n\t\t\tgame\t|all_source_engine_paths|hl2/hl2_misc.vpk\n\t\t\tplatform\t|all_source_engine_paths|platform/platform_misc.vpk\n\n\t\t\tgamebin\t|all_source_engine_paths|${base.game}/bin\n\t\t\tgame+mod\t|all_source_engine_paths|${base.game}\n\t\t\tgame\t|all_source_engine_paths|hl2\n\t\t\tplatform\t|all_source_engine_paths|platform\n\t\t}\n\t}\n}\n`,
        "cfg/autoexec.cfg": "// Commands that run when the game starts\n",
        "mapsrc/start.vmf": editMap(null, [
          { op: "add", type: "solid", properties: { mins: "-528 -528 -16", maxs: "528 528 0" } },
          { op: "add", type: "solid", properties: { mins: "-528 -528 256", maxs: "528 528 272", material: "TOOLS/TOOLSSKYBOX" } },
          { op: "add", type: "solid", properties: { mins: "-528 -528 0", maxs: "-512 528 256" } },
          { op: "add", type: "solid", properties: { mins: "512 -528 0", maxs: "528 528 256" } },
          { op: "add", type: "solid", properties: { mins: "-512 -528 0", maxs: "512 -512 256" } },
          { op: "add", type: "solid", properties: { mins: "-512 512 0", maxs: "512 528 256" } },
          { op: "add", type: "info_player_start", properties: { origin: "0 0 1" } },
          { op: "add", type: "info_player_deathmatch", properties: { origin: "64 0 1" } },
          { op: "add", type: "light_environment", properties: { origin: "0 0 200", _light: "255 244 214 300", _ambient: "150 170 200 80", angles: "-50 30 0", pitch: "-50" } },
        ]),
        ".gitignore": "*.bsp\n*.prt\n*.lin\n*.log\nmaps/graphs/\nscreenshots/\nsave/\nbuild/\n",
      },
    };
  },

  ops: {
    async project_inspect(_input, ctx) {
      const files = (await ctx.host.files.list({ limit: 50_000 })).map((file) => file.path);
      const pick = (pattern: RegExp, limit = 300) => files.filter((file) => pattern.test(file)).slice(0, limit);
      return { kind: "result", data: { ...ctx.project.info, install: ctx.install && { name: ctx.install.features?.[0], version: ctx.install.version }, mapSources: pick(/\.vmf$/i), maps: pick(/\.bsp$/i), modelSources: pick(/\.qc$/i), materials: pick(/\.vmt$/i), scripts: pick(/^scripts\//i), config: pick(/\.cfg$/i) } };
    },
    async editor_open({ path: map }, ctx) {
      return { kind: "process", label: "Hammer", wait: false, spec: { command: await tool(ctx, "hammer"), args: ["-game", ctx.project.root, "-nop4", ...(map ? [path.join(ctx.project.root, map)] : [])] } };
    },
    async game_run({ scene, headless, args = [] }, ctx): Promise<OpResult> {
      const { executable } = install(ctx);
      if (headless || !executable) return { kind: "result", ok: false, error: { code: "capability_unsupported", message: headless ? "Source needs a window to run the game" : "The install has no game executable" } };
      const map = scene ? path.basename(scene).replace(/\.(vmf|bsp)$/i, "") : "";
      return {
        kind: "process",
        label: ctx.project.name,
        wait: false,
        spec: { command: executable, args: ["-game", ctx.project.root, "-windowed", "-w", "1280", "-h", "720", "-novid", "-console", "-condebug", "-conclearlog", ...(map ? ["+map", map] : []), ...args], cwd: install(ctx).path, logFile: path.join(ctx.project.root, "console.log"), matchers: MATCHERS },
      };
    },
    async project_build({ configuration = "debug" }, ctx) {
      const maps = await sources(ctx, /^(mapsrc|maps)\/.+\.vmf$/i);
      if (!maps.length) return { kind: "result", ok: false, error: { code: "nothing_to_build", message: "There are no .vmf files in mapsrc/" } };
      return compileAll(maps, configuration === "release", ctx);
    },
    async assets_import({ paths }, ctx) {
      return compileAll(paths?.length ? paths : await sources(ctx, /^(mapsrc\/.+\.vmf|modelsrc\/.+\.qc|materialsrc\/.+\.tga)$/i), false, ctx);
    },
    async scene_read({ path: map }, ctx) {
      return { kind: "result", data: describeMap(await ctx.host.files.read(map)) };
    },
    async scene_edit({ path: map, create, operations }, ctx) {
      const known = await ctx.host.files.exists(map);
      if (create && known) return { kind: "result", ok: false, error: { code: "already_exists", message: `${map} already exists` } };
      if (!create && !known) return { kind: "result", ok: false, error: { code: "not_found", message: `There is no map ${map}. Pass create for a new one.` } };
      const updated = editMap(create ? null : await ctx.host.files.read(map), operations);
      await ctx.host.files.write(map, updated);
      const { entities, world } = describeMap(updated) as { entities: unknown[]; world: { solids: number } };
      return { kind: "result", summary: `Applied ${operations.length} edits to ${map}`, data: { entities: entities.length, solids: world.solids } };
    },
    async api_lookup({ symbol, limit = 20 }, ctx) {
      const root = path.join(install(ctx).path, "bin");
      const files = (await fs.readdir(root, { recursive: true })).filter((file) => file.endsWith(".fgd"));
      const entries = (await Promise.all(files.map(async (file) => parseFgd(await fs.readFile(path.join(root, file), "utf8"), path.basename(file))))).flat();
      const [name, member] = String(symbol).toLowerCase().split(".");
      const exact = entries.filter((entry) => entry.symbol.toLowerCase() === name && (!member || entry.members.some((item) => item.toLowerCase().includes(member))));
      const similar = exact.length ? [] : entries.filter((entry) => entry.symbol.toLowerCase().includes(name!)).slice(0, limit).map(({ members: _members, ...entry }) => entry);
      return { kind: "result", summary: exact.length ? undefined : `There is no entity ${symbol}. Similar names are listed.`, data: { version: install(ctx).version, matches: exact.length ? exact.map((entry) => ({ ...entry, symbol: member ? `${entry.symbol}.${member}` : entry.symbol })) : similar } };
    },
  },
});

interface FgdEntry {
  symbol: string;
  kind: string;
  file: string;
  description?: string;
  members: string[];
}

/** Entity definitions that Hammer uses. */
function parseFgd(source: string, file: string): FgdEntry[] {
  return [...source.matchAll(/^@(\w+Class)\s*([^=]*)=\s*(\w+)\s*(?::\s*((?:"[^"]*"[\s+]*)+))?[\s\S]*?\r?\n\[([\s\S]*?)\r?\n\]/gim)].map(([, kind, bases, symbol, description, body]) => ({
    symbol: symbol!,
    kind: kind!,
    file,
    description: description?.replace(/"\s*\+?\s*"?/g, "").trim() || undefined,
    members: [...(bases?.trim() ? [bases.trim()] : []), ...body!.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^(?:input |output )?\w+\s*\(\w+\)/.test(line)).slice(0, 120)],
  }));
}
