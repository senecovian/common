import fs from "node:fs/promises";
import path from "node:path";
import { ENGINE_OPS } from "@common/sdk";
import type { Capability, EngineDescriptor, EngineInstall, EngineOpDefinition, EngineProjectInfo, JsonObject, OpResult, ProjectRef, ToolResult } from "@common/sdk";
import semver from "semver";
import type { Bridge } from "./bridge.ts";
import type { EventBus } from "./events.ts";
import type { PluginManager } from "./plugins.ts";
import type { RunInfo, Runs } from "./runs.ts";
import type { ToolEntry, ToolRunContext } from "./tools.ts";
import { CommonError, errorMessage, globToRegExp, resolveInside, writeAtomic } from "./util.ts";

export interface EngineInfo extends EngineDescriptor {
  plugin: string;
}

export interface AdvisorRequest {
  dimension?: "2d" | "3d";
  platforms?: string[];
  /** 0 to 5 weights. */
  priorities?: Partial<Record<"visual3d" | "twoD" | "performance" | "easeOfUse" | "aiOperability" | "iterationSpeed" | "ecosystem", number>>;
  openSourceOnly?: boolean;
  noRoyalties?: boolean;
  languages?: string[];
}

export interface AdvisorResult {
  engine: string;
  name: string;
  /** 0 to 100. */
  score: number;
  installed: boolean;
  reasons: string[];
  concerns: string[];
  excluded?: string;
}

const OPS = ENGINE_OPS as Record<string, EngineOpDefinition>;

export interface EngineServiceOptions {
  plugins: PluginManager;
  runs: Runs;
  bridge: Bridge;
  events: EventBus;
  project(): (ProjectRef & { installId?: string }) | null;
}

/** Engine-neutral layer over the adapters that plugins contribute. */
export class EngineService {
  #options: EngineServiceOptions;
  #installs: EngineInstall[] = [];
  #discovery: Promise<EngineInstall[]> | null = null;

  constructor(options: EngineServiceOptions) {
    this.#options = options;
    options.events.on("plugins.changed", () => (this.#discovery = null));
  }

  list(): EngineInfo[] {
    return this.#options.plugins.active().flatMap((plugin) => (plugin.contributions.engines ?? []).map((engine) => ({ ...engine, plugin: plugin.id })));
  }

  get(id: string): EngineInfo {
    const engine = this.list().find((candidate) => candidate.id === id);
    if (!engine) throw new CommonError("unknown_engine", `No plugin supports the engine "${id}"`, "Install or enable a plugin for it.");
    return engine;
  }

  // -- Installs ---------------------------------------------------------------------------------

  /** Installs found so far, without starting a search. */
  known(): EngineInstall[] {
    return this.#installs;
  }

  installs(refresh = false): Promise<EngineInstall[]> {
    if (this.#discovery && !refresh) return this.#discovery;
    const discovery = Promise.all(
      this.list().map(async (engine) => {
        try {
          return await this.#options.plugins.request<EngineInstall[]>(engine.plugin, "engine/discover", { engine: engine.id, context: {} }, { timeoutMs: 60_000 });
        } catch (error) {
          this.#options.events.emit("plugin.log", { plugin: engine.plugin, level: "error", message: `Could not search for ${engine.name}: ${errorMessage(error)}` });
          return [];
        }
      }),
    ).then((lists) => {
      this.#installs = lists.flat().sort((a, b) => a.engine.localeCompare(b.engine) || compareVersions(b.version, a.version));
      this.#options.events.emit("engines.discovered", this.#installs);
      return this.#installs;
    });
    this.#discovery = discovery;
    return discovery;
  }

  /** The install a project should use: the chosen one, else the closest version. */
  async installFor(project: ProjectRef & { installId?: string }): Promise<EngineInstall | null> {
    const installs = (await this.installs()).filter((install) => install.engine === project.engine);
    const chosen = installs.find((install) => install.id === project.installId);
    if (chosen) return chosen;
    const wanted = project.engineVersion;
    if (!wanted) return installs[0] ?? null;
    return installs.find((install) => install.version === wanted) ?? installs.find((install) => install.version.startsWith(`${majorMinor(wanted)}.`) || install.version === majorMinor(wanted)) ?? installs.find((install) => compareVersions(install.version, wanted) >= 0) ?? installs[0] ?? null;
  }

  // -- Projects ---------------------------------------------------------------------------------

  async detect(dir: string): Promise<EngineProjectInfo | null> {
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    const candidates = this.list().filter((engine) => engine.projectMarkers.some((marker) => names.some((name) => globToRegExp(marker).test(name))));
    for (const engine of candidates) {
      const info = await this.#options.plugins.request<EngineProjectInfo | null>(engine.plugin, "engine/detect", { engine: engine.id, dir, context: {} }, { timeoutMs: 30_000 });
      if (info) return info;
    }
    return null;
  }

  async create(engineId: string, input: { dir: string; name: string; template?: string }, installId?: string): Promise<ToolResult> {
    const engine = this.get(engineId);
    const installs = (await this.installs()).filter((install) => install.engine === engineId);
    const install = installs.find((candidate) => candidate.id === installId) ?? installs[0] ?? null;
    const result = await this.#options.plugins.request<OpResult>(engine.plugin, "engine/create", { engine: engineId, input, context: { install } }, { timeoutMs: 600_000 });
    return this.#finish(result, engine, input.dir, "create");
  }

  // -- Operations -------------------------------------------------------------------------------

  capability(engine: EngineInfo, op: string): Capability {
    return engine.capabilities[op] ?? { level: "none", note: `The ${engine.name} integration does not provide this.` };
  }

  /** Every standard operation with its support level, so limits are visible instead of hidden. */
  capabilities(engineId: string): { op: string; title: string; capability: Capability }[] {
    const engine = this.get(engineId);
    return Object.entries(OPS).map(([op, definition]) => ({ op, title: definition.title, capability: this.capability(engine, op) }));
  }

  /** Engine operations as tools. Unsupported ones are left out, so agents do not try them. */
  tools(): ToolEntry[] {
    const project = this.#options.project();
    if (!project) return [];
    const engine = this.list().find((candidate) => candidate.id === project.engine);
    if (!engine) return [];
    return Object.entries(OPS).flatMap(([op, definition]): ToolEntry[] => {
      const capability = this.capability(engine, op);
      if (capability.level === "none") return [];
      return [
        {
          owner: engine.plugin,
          definition: {
            id: `engine_${op}`,
            title: definition.title,
            description: capability.level === "partial" && capability.note ? `${definition.description} Limit in ${engine.name}: ${capability.note}` : definition.description,
            inputSchema: definition.inputSchema,
            effects: definition.effects,
            timeoutMs: definition.timeoutMs,
            core: definition.core,
            requiresProject: true,
            tags: ["engine", engine.name],
          },
          run: (input, context) => this.run(op, input, context),
        },
      ];
    });
  }

  async run(op: string, input: JsonObject, context: Pick<ToolRunContext, "callId" | "signal">): Promise<ToolResult> {
    const project = this.#options.project();
    if (!project) throw new CommonError("no_project", "No project is open");
    const engine = this.get(project.engine);
    const definition = OPS[op];
    const capability = this.capability(engine, op);
    if (!definition || capability.level === "none") throw new CommonError("capability_unsupported", `${engine.name} does not support ${op}`, capability.note);
    if (definition.bridgeMethod && capability.via === "bridge") return this.#overBridge(definition.bridgeMethod, input, context.signal);
    const install = await this.installFor(project);
    const starts = op === "game_run" || op === "editor_open";
    const bridgeEndpoint = starts ? await this.#options.bridge.issue(null) : null;
    const { installId: _installId, ...ref } = project;
    const result = await this.#options.plugins.request<OpResult>(engine.plugin, "engine/op", { engine: engine.id, op, input, context: { callId: context.callId, project: ref, install, bridgeEndpoint } }, { signal: context.signal });
    return this.#finish(result, engine, project.root, op, bridgeEndpoint?.token, context.signal);
  }

  async #finish(result: OpResult, engine: EngineInfo, root: string, op: string, token?: string, signal?: AbortSignal): Promise<ToolResult> {
    if (result.kind === "result") {
      const { kind: _kind, ok, files, ...rest } = result;
      if (op === "create") {
        for (const [relative, content] of Object.entries(files ?? {})) await writeAtomic(await resolveInside(root, relative), content);
      }
      return { ok: ok ?? !rest.error, ...rest };
    }
    const { runs, bridge } = this.#options;
    await fs.mkdir(result.spec.cwd ?? root, { recursive: true });
    const run = runs.start(result.spec, { label: result.label, kind: op === "game_run" ? "game" : op === "editor_open" ? "editor" : "build", root, data: result.data, onExit: (info) => bridge.revoke(info.id) });
    if (token) bridge.assign(token, run.id);
    if (!result.wait) {
      const connected = result.expectsBridge ? await bridge.waitFor(run.id, op === "game_run" ? 20_000 : 1_000) : false;
      const current = runs.info(run.id);
      if (current.status === "failed") return this.#processResult(current, engine);
      return {
        ok: true,
        summary: `${result.label} started`,
        data: { runId: run.id, status: current.status, bridgeConnected: connected, ...(result.expectsBridge && !connected && op === "game_run" ? { note: "The game has not connected to the bridge yet, so live tools do not work. Check run_logs for startup errors." } : {}) },
        diagnostics: current.diagnostics,
      };
    }
    const stop = () => void runs.stop(run.id);
    signal?.addEventListener("abort", stop, { once: true });
    const info = await runs.wait(run.id);
    signal?.removeEventListener("abort", stop);
    return this.#processResult(info, engine);
  }

  #processResult(info: RunInfo, engine: EngineInfo): ToolResult {
    const ok = info.status === "succeeded";
    const errors = info.diagnostics.filter((item) => item.severity === "error").length;
    const tail = this.#options.runs.logs(info.id, { limit: ok ? 15 : 60 }).lines.map((line) => line.text).join("\n");
    return {
      ok,
      summary: ok ? `${info.label} finished${errors ? ` with ${errors} reported errors` : ""}` : undefined,
      data: { runId: info.id, exitCode: info.exitCode, ...(info.data && typeof info.data === "object" ? info.data : {}) },
      diagnostics: info.diagnostics,
      // Diagnostics carry the useful part. Raw output is only added when there are none.
      content: !ok && !errors ? [{ type: "text", text: tail }] : undefined,
      error: ok ? undefined : { code: info.status === "stopped" ? "cancelled" : "process_failed", message: `${info.label} ended with exit code ${info.exitCode}`, hint: `run_logs with id ${info.id} has the full output from ${engine.name}.` },
    };
  }

  async #overBridge(method: string, input: JsonObject, signal: AbortSignal): Promise<ToolResult> {
    const value = await this.#options.bridge.call(method, input, signal);
    const image = value as { image?: { mimeType: string; data: string } } | null;
    if (image && typeof image === "object" && image.image?.data) {
      const { image: picture, ...rest } = image;
      return { ok: true, data: Object.keys(rest).length ? rest : undefined, content: [{ type: "image", mimeType: picture.mimeType, data: picture.data, caption: "Running game" }] };
    }
    return { ok: true, data: value };
  }

  // -- Advice -----------------------------------------------------------------------------------

  /** Ranks engines for a set of requirements. The facts come from each plugin's engine profile. */
  async advise(request: AdvisorRequest): Promise<AdvisorResult[]> {
    const installs = await this.installs();
    const weights = {
      visual3d: request.dimension === "2d" ? 0 : 2,
      twoD: request.dimension === "2d" ? 5 : 0,
      performance: 2,
      easeOfUse: 3,
      aiOperability: 4,
      iterationSpeed: 2,
      ecosystem: 1,
      ...request.priorities,
    };
    return this.list()
      .map((engine): AdvisorResult => {
        const { profile } = engine;
        const reasons: string[] = [];
        const concerns: string[] = [];
        let excluded: string | undefined;
        const missing = (request.platforms ?? []).filter((platform) => !profile.platforms.some((known) => known.toLowerCase() === platform.toLowerCase()));
        if (missing.length) excluded = `Does not export to ${missing.join(", ")}`;
        if (request.openSourceOnly && !profile.licensing.openSource) excluded = "Is not open source";
        if (request.noRoyalties && !/^none/i.test(profile.licensing.royalty)) excluded = `Royalties: ${profile.licensing.royalty}`;
        const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0) || 1;
        let score = (Object.entries(weights).reduce((sum, [key, weight]) => sum + weight * profile.scores[key as keyof typeof profile.scores], 0) / (total * 5)) * 100;
        if (request.languages?.length) {
          if (request.languages.some((language) => profile.languages.some((known) => known.toLowerCase() === language.toLowerCase()))) reasons.push(`Supports ${request.languages.join(", ")}`);
          else {
            score *= 0.85;
            concerns.push(`Uses ${profile.languages.join(", ")}`);
          }
        }
        const installed = installs.some((install) => install.engine === engine.id);
        if (installed) reasons.push("Already installed");
        reasons.push(...profile.strengths.slice(0, 3));
        concerns.push(...profile.limitations.slice(0, 3));
        return { engine: engine.id, name: engine.name, score: Math.round(score), installed, reasons, concerns, excluded };
      })
      .sort((a, b) => Number(Boolean(a.excluded)) - Number(Boolean(b.excluded)) || b.score - a.score);
  }
}

function majorMinor(version: string): string {
  return version.split(".").slice(0, 2).join(".");
}

export function compareVersions(a: string, b: string): number {
  const left = semver.coerce(a);
  const right = semver.coerce(b);
  return left && right ? semver.compare(left, right) : a.localeCompare(b);
}
