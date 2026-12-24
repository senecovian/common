import type { Diagnostic, EngineInstallMethod, EnvironmentComponent } from "@common/sdk";
import type { EngineService } from "./engines.ts";
import type { EventBus } from "./events.ts";
import type { PluginManager } from "./plugins.ts";
import type { Runs } from "./runs.ts";
import { CommonError, errorMessage } from "./util.ts";

export interface EngineReadiness {
  engine: string;
  name: string;
  installs: { id: string; version: string; path: string; diagnostics?: Diagnostic[] }[];
  requirements: { component: string; name: string; optional: boolean; reason: string; status: string }[];
  ready: boolean;
  installMethods: EngineInstallMethod[];
}

/** What is installed on this machine, what is missing and how to get it. */
export class EnvironmentService {
  #plugins: PluginManager;
  #engines: EngineService;
  #runs: Runs;
  #events: EventBus;
  #scan: Promise<EnvironmentComponent[]> | null = null;

  constructor(options: { plugins: PluginManager; engines: EngineService; runs: Runs; events: EventBus }) {
    this.#plugins = options.plugins;
    this.#engines = options.engines;
    this.#runs = options.runs;
    this.#events = options.events;
  }

  components(refresh = false): Promise<EnvironmentComponent[]> {
    if (this.#scan && !refresh) return this.#scan;
    this.#scan = Promise.all(
      this.#plugins
        .active()
        .filter((plugin) => plugin.contributions.environment)
        .map((plugin) =>
          this.#plugins.request<EnvironmentComponent[]>(plugin.id, "environment/scan", { context: {} }, { timeoutMs: 60_000 }).catch((error: unknown) => {
            this.#events.emit("plugin.log", { plugin: plugin.id, level: "error", message: `Environment scan failed: ${errorMessage(error)}` });
            return [];
          }),
        ),
    ).then((lists) => lists.flat());
    return this.#scan;
  }

  async engines(refresh = false): Promise<EngineReadiness[]> {
    const [components, installs] = await Promise.all([this.components(refresh), this.#engines.installs(refresh)]);
    return this.#engines.list().map((engine) => {
      const requirements = (engine.requirements ?? []).map((requirement) => {
        const component = components.find((candidate) => candidate.id === requirement.component);
        return { component: requirement.component, name: component?.name ?? requirement.component, optional: requirement.optional ?? false, reason: requirement.reason, status: component?.status ?? "unknown" };
      });
      const own = installs.filter((install) => install.engine === engine.id);
      return {
        engine: engine.id,
        name: engine.name,
        installs: own.map(({ id, version, path, diagnostics }) => ({ id, version, path, diagnostics })),
        requirements,
        ready: own.length > 0 && requirements.every((requirement) => requirement.optional || requirement.status === "ok"),
        installMethods: engine.installMethods,
      };
    });
  }

  /** Runs an automated install step. The caller has already asked the user. */
  async install(kind: "engine" | "component", id: string, methodId: string): Promise<{ runId: string; verified: boolean; message: string }> {
    const methods = kind === "engine" ? this.#engines.get(id).installMethods : ((await this.components()).find((component) => component.id === id)?.install ?? []);
    const method = methods.find((candidate) => candidate.id === methodId);
    if (!method) throw new CommonError("not_found", `There is no install method ${methodId} for ${id}`);
    if (!method.command) throw new CommonError("manual_step", method.instructions ?? `Install it from ${method.url}`, method.url);
    const { command, args } = method.command;
    const run = this.#runs.start({ command, args }, { label: method.title, kind: "install" });
    const info = await this.#runs.wait(run.id);
    // The installer's exit code is not proof. Look again.
    const verified = kind === "engine" ? (await this.engines(true)).some((engine) => engine.engine === id && engine.installs.length > 0) : (await this.components(true)).some((component) => component.id === id && component.status === "ok");
    this.#events.emit("environment.changed");
    return {
      runId: run.id,
      verified,
      message: verified ? "Installed and verified" : info.status === "succeeded" ? "The installer finished, but Common cannot find the result yet. A restart of Common or Windows may be needed." : `The installer ended with exit code ${info.exitCode}. Its output is in the run log.`,
    };
  }
}
