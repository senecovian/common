import path from "node:path";
import { AgentService } from "./agent.ts";
import type { AgentSettings } from "./agent.ts";
import { Bridge } from "./bridge.ts";
import { coreTools } from "./core-tools.ts";
import { EngineService } from "./engines.ts";
import { EnvironmentService } from "./environment.ts";
import { EventBus } from "./events.ts";
import { registerHostApi } from "./host-api.ts";
import { Permissions } from "./permissions.ts";
import type { PermissionPolicy } from "./permissions.ts";
import { PluginManager } from "./plugins.ts";
import { ProjectService } from "./project.ts";
import { buildSystemPrompt } from "./prompt.ts";
import { ProviderService } from "./providers.ts";
import { Runs } from "./runs.ts";
import { resourceDir } from "./scaffold.ts";
import { Secrets } from "./secrets.ts";
import { SkillService } from "./skills.ts";
import { Terminals } from "./terminal.ts";
import { ToolRegistry } from "./tools.ts";
import { JsonStore, defaultHome } from "./util.ts";
import { WorkflowService } from "./workflows.ts";

export interface Settings {
  agent: AgentSettings;
  /** Plugin registry indexes: HTTPS addresses or files. */
  registries: string[];
  /** Folder suggested for new projects. */
  projectsFolder?: string;
}

const DEFAULTS: Settings = {
  agent: { provider: "", model: "", reasoning: "medium", maxSteps: 250, compactAt: 200_000 },
  registries: [],
};

export interface CommonOptions {
  home?: string;
  pluginsDir?: string;
  /** Can a person answer approval requests? */
  interactive?: boolean;
}

/**
 * Common without an interface. The desktop app, the command line, the JSON-RPC server and the
 * MCP server are all thin layers over this object.
 */
export class Common {
  readonly home: string;
  readonly events: EventBus;
  readonly settings: JsonStore<Settings>;
  readonly secrets: Secrets;
  readonly permissions: Permissions;
  readonly runs: Runs;
  readonly bridge: Bridge;
  readonly plugins: PluginManager;
  readonly engines: EngineService;
  readonly projects: ProjectService;
  readonly tools: ToolRegistry;
  readonly skills: SkillService;
  readonly environment: EnvironmentService;
  readonly providers: ProviderService;
  readonly workflows: WorkflowService;
  readonly agents: AgentService;
  readonly terminals: Terminals;

  private constructor(parts: Omit<Common, "close" | "updateSettings" | "suggestModel">) {
    this.home = parts.home;
    this.events = parts.events;
    this.settings = parts.settings;
    this.secrets = parts.secrets;
    this.permissions = parts.permissions;
    this.runs = parts.runs;
    this.bridge = parts.bridge;
    this.plugins = parts.plugins;
    this.engines = parts.engines;
    this.projects = parts.projects;
    this.tools = parts.tools;
    this.skills = parts.skills;
    this.environment = parts.environment;
    this.providers = parts.providers;
    this.workflows = parts.workflows;
    this.agents = parts.agents;
    this.terminals = parts.terminals;
  }

  static async start(options: CommonOptions = {}): Promise<Common> {
    const home = options.home ?? defaultHome();
    const events = new EventBus();
    const settings = await JsonStore.open<Settings>(path.join(home, "settings.json"), DEFAULTS);
    // Settings written by an older version may lack newer fields.
    settings.value.agent = { ...DEFAULTS.agent, ...settings.value.agent };
    settings.value.registries ??= [];
    const secrets = await Secrets.open(home);
    const permissions = new Permissions(await JsonStore.open<PermissionPolicy>(path.join(home, "permissions.json"), { mode: "ask", rules: [] }), events);
    permissions.interactive = options.interactive ?? true;
    const runs = new Runs(events);
    const bridge = new Bridge(events);

    // Plugins reach services through this object, which is complete before any plugin makes a call.
    const late: { tools?: ToolRegistry; engines?: EngineService; projects?: ProjectService; plugins?: PluginManager } = {};
    const plugins = await PluginManager.open({
      home,
      bundledDir: options.pluginsDir ?? resourceDir("plugins"),
      events,
      registries: () => settings.value.registries,
      projectRoot: () => late.projects?.current?.ref.root ?? null,
      secret: (name) => secrets.get(name),
      registerHost: (peer, id, manifest) =>
        registerHostApi(peer, id, manifest, {
          home,
          events,
          secrets,
          bridge,
          tools: () => late.tools!,
          files: () => late.projects?.current?.files ?? null,
          installs: () => late.engines?.known() ?? [],
          config: (pluginId) => late.plugins?.config(pluginId) ?? {},
        }),
    });
    late.plugins = plugins;
    const engines = (late.engines = new EngineService({ plugins, runs, bridge, events, project: () => late.projects?.current?.ref ?? null }));
    const projects = (late.projects = new ProjectService({ engines, plugins, events, recent: await JsonStore.open(path.join(home, "recent.json"), []) }));
    const tools = (late.tools = new ToolRegistry({
      events,
      permissions,
      plugins,
      runs,
      project: () => projects.current && { root: projects.current.ref.root, engine: projects.current.ref.engine, history: projects.current.history },
    }));
    tools.projectRef = () => {
      const { installId: _installId, ...ref } = projects.require().ref;
      return ref;
    };
    tools.installRef = () => engines.installFor(projects.require().ref);
    const skills = new SkillService({ home, plugins, engines, events, project: () => projects.current, validations: await JsonStore.open(path.join(home, "skill-validations.json"), {}), sources: await JsonStore.open(path.join(home, "skill-sources.json"), {}) });
    const environment = new EnvironmentService({ plugins, engines, runs, events });
    const providers = new ProviderService({ plugins, secrets });
    const workflows = new WorkflowService({ plugins, tools, events });
    const agents = new AgentService({ events, tools, providers, project: projects, defaults: () => settings.value.agent, systemPrompt: () => buildSystemPrompt({ project: projects, engines, skills, workflows }) });

    const common = new Common({ home, events, settings, secrets, permissions, runs, bridge, plugins, engines, projects, tools, skills, environment, providers, workflows, agents, terminals: new Terminals(events) });
    tools.addSource(() => engines.tools());
    tools.addSource(() => coreTools(common));
    return common;
  }

  async updateSettings(change: Partial<Settings>): Promise<Settings> {
    await this.settings.update((value) => ({ ...value, ...change, agent: { ...value.agent, ...change.agent } }));
    this.events.emit("settings.changed", this.settings.value);
    return this.settings.value;
  }

  /** Picks a configured provider when the user has not chosen a model yet. */
  async suggestModel(): Promise<AgentSettings> {
    const { agent } = this.settings.value;
    if (agent.provider && agent.model) return agent;
    for (const provider of this.providers.list().filter((candidate) => candidate.configured)) {
      const models = await this.providers.models(provider.id).catch(() => []);
      const model = models.find((candidate) => candidate.id === provider.defaultModel) ?? models[0];
      if (model) return (await this.updateSettings({ agent: { ...agent, provider: provider.id, model: model.id } })).agent;
    }
    return agent;
  }

  async close(): Promise<void> {
    for (const session of await this.agents.list().catch(() => [])) this.agents.stop(session.id);
    // An open engine editor may hold the user's unsaved work, so it keeps running.
    await this.runs.stopAll(["game", "build", "tool"]);
    this.terminals.closeAll();
    await this.plugins.close();
    this.bridge.close();
  }
}
