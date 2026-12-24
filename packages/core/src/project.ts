import fs from "node:fs/promises";
import path from "node:path";
import type { EngineProjectInfo, ProjectRef, ToolResult } from "@common/sdk";
import type { EngineService } from "./engines.ts";
import type { EventBus } from "./events.ts";
import { ProjectFiles } from "./files.ts";
import { History } from "./history.ts";
import type { PluginManager } from "./plugins.ts";
import { CommonError, JsonStore, isInside, newId, resolveInside, walk, writeAtomic } from "./util.ts";

interface ProjectConfig {
  engine: string;
  /** Engine install to use on this machine. */
  installId?: string;
}

export interface Task {
  id: string;
  title: string;
  status: "todo" | "doing" | "done" | "dropped";
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

/** Documents every agent session starts from. They live in the project, so they travel with it. */
export const CONTEXT_DOCUMENTS = {
  brief: { file: "brief.md", title: "Brief", purpose: "What the game is, for whom, and the direction the human has set." },
  decisions: { file: "decisions.md", title: "Decisions", purpose: "Architecture and design decisions with their reasons." },
  conventions: { file: "conventions.md", title: "Conventions", purpose: "Code style, naming, folder layout and asset rules." },
  journal: { file: "journal.md", title: "Journal", purpose: "What was done, newest last." },
} as const;

export type ContextDocument = keyof typeof CONTEXT_DOCUMENTS;

export interface OpenProject {
  ref: ProjectRef & { installId?: string };
  files: ProjectFiles;
  history: History;
  tasks: JsonStore<Task[]>;
  config: JsonStore<ProjectConfig>;
}

export interface RecentProject {
  root: string;
  name: string;
  engine: string;
  openedAt: string;
}

export class ProjectService {
  #engines: EngineService;
  #plugins: PluginManager;
  #events: EventBus;
  #recent: JsonStore<RecentProject[]>;
  current: OpenProject | null = null;

  constructor(options: { engines: EngineService; plugins: PluginManager; events: EventBus; recent: JsonStore<RecentProject[]> }) {
    this.#engines = options.engines;
    this.#plugins = options.plugins;
    this.#events = options.events;
    this.#recent = options.recent;
  }

  require(): OpenProject {
    if (!this.current) throw new CommonError("no_project", "No project is open", "Open or create a project first.");
    return this.current;
  }

  recent(): RecentProject[] {
    return this.#recent.value;
  }

  async forget(root: string): Promise<void> {
    await this.#recent.update((items) => items.filter((item) => item.root !== root));
  }

  async open(folder: string): Promise<ProjectRef> {
    let root = path.resolve(folder);
    const stat = await fs.stat(root).catch(() => null);
    if (!stat) throw new CommonError("not_found", `${root} does not exist`);
    // Project files such as game.uproject are what people double-click.
    if (stat.isFile()) root = path.dirname(root);
    const info = await this.#engines.detect(root);
    if (!info) throw new CommonError("not_a_project", `No supported game project was found in ${root}`, "Choose the folder that contains the engine's project file.");
    const engine = this.#engines.get(info.engine);
    const state = path.join(root, ".common");
    await fs.mkdir(path.join(state, "context"), { recursive: true });
    // History and sessions are private to this machine. Context and tasks are worth sharing.
    await writeAtomic(path.join(state, ".gitignore"), "history/\nsessions/\ncaptures/\nlocal.json\n");
    const config = await JsonStore.open<ProjectConfig>(path.join(state, "local.json"), { engine: info.engine });
    const history = await History.open(root, engine.ignore, this.#events);
    const tasks = await JsonStore.open<Task[]>(path.join(state, "tasks.json"), []);
    const ref = { root, name: info.name, engine: info.engine, engineVersion: info.engineVersion, info, installId: config.value.installId };
    this.current = { ref, files: new ProjectFiles(root, history), history, tasks, config };
    await this.#recent.update((items) => [{ root, name: info.name, engine: info.engine, openedAt: new Date().toISOString() }, ...items.filter((item) => item.root !== root)].slice(0, 30));
    await this.#plugins.projectChanged();
    this.#events.emit("project.opened", ref);
    return ref;
  }

  async close(): Promise<void> {
    if (!this.current) return;
    this.current = null;
    await this.#plugins.projectChanged();
    this.#events.emit("project.closed");
  }

  /** Reads the engine's project file again after it changed. */
  async refresh(): Promise<EngineProjectInfo | null> {
    const project = this.current;
    if (!project) return null;
    const info = await this.#engines.detect(project.ref.root);
    if (info) Object.assign(project.ref, { info, name: info.name, engineVersion: info.engineVersion });
    return info;
  }

  /** An empty id goes back to the best match. */
  async selectInstall(installId: string): Promise<void> {
    const project = this.require();
    await project.config.update((value) => void (value.installId = installId || undefined));
    project.ref.installId = installId || undefined;
    this.#events.emit("project.opened", project.ref);
  }

  async create(input: { engine: string; parent: string; name: string; installId?: string; template?: string; brief?: string }): Promise<ToolResult> {
    const name = input.name.trim();
    if (!name || /[<>:"/\\|?*]/.test(name) || /^\.+$/.test(name)) throw new CommonError("invalid_input", `"${input.name}" cannot be used as a folder name`);
    const dir = path.join(path.resolve(input.parent), name);
    if ((await fs.readdir(dir).catch(() => [])).length) throw new CommonError("already_exists", `${dir} is not empty`, "Choose another name or folder.");
    const templates = this.templates(input.engine);
    const template = templates.find((candidate) => candidate.id === input.template);
    await fs.mkdir(dir, { recursive: true });
    // Templates from plugins are copied by Common. Others belong to the engine and go to its adapter.
    const result = await this.#engines.create(input.engine, { dir, name, template: template ? undefined : input.template }, input.installId);
    if (!result.ok) {
      if (!(await fs.readdir(dir)).length) await fs.rmdir(dir);
      return result;
    }
    // Some engines choose the folder name themselves and report it.
    const reported = (result.data as { root?: unknown } | undefined)?.root;
    const root = typeof reported === "string" && isInside(path.dirname(dir), reported) ? path.resolve(reported) : dir;
    if (root !== dir && !(await fs.readdir(dir)).length) await fs.rmdir(dir);
    if (template) await copyTemplate(path.join(template.dir, template.path), root, name);
    const ignoreFile = path.join(root, ".gitignore");
    const { ignore } = this.#engines.get(input.engine);
    // Generated content stays out of version control, whichever engine it is.
    if (ignore.length && !(await fs.stat(ignoreFile).catch(() => null))) await writeAtomic(ignoreFile, `${ignore.join("\n")}\n`);
    await this.open(root);
    if (input.installId) await this.selectInstall(input.installId);
    if (input.brief?.trim()) await this.writeContext("brief", `# ${name}\n\n${input.brief.trim()}\n`);
    return { ...result, summary: `Created ${name}`, data: { root } };
  }

  templates(engine?: string): { id: string; engine: string; title: string; description: string; path: string; dir: string }[] {
    return this.#plugins.active().flatMap((plugin) => (plugin.manifest.contributes?.templates ?? []).filter((template) => !engine || template.engine === engine).map((template) => ({ ...template, dir: plugin.dir })));
  }

  // -- Context ----------------------------------------------------------------------------------

  #contextFile(document: ContextDocument): string {
    const entry = CONTEXT_DOCUMENTS[document];
    if (!entry) throw new CommonError("invalid_input", `Unknown context document: ${document}`);
    return path.join(this.require().ref.root, ".common", "context", entry.file);
  }

  async readContext(document: ContextDocument): Promise<string> {
    return fs.readFile(this.#contextFile(document), "utf8").catch(() => "");
  }

  async writeContext(document: ContextDocument, content: string, append = false): Promise<void> {
    const file = this.#contextFile(document);
    const existing = append ? await this.readContext(document) : "";
    await writeAtomic(file, existing ? `${existing.trimEnd()}\n\n${content.trim()}\n` : `${content.trim()}\n`);
    this.#events.emit("context.changed", { document });
  }

  // -- Tasks ------------------------------------------------------------------------------------

  tasks(): Task[] {
    return this.require().tasks.value;
  }

  async saveTask(input: { id?: string; title?: string; status?: Task["status"]; notes?: string }): Promise<Task> {
    const now = new Date().toISOString();
    let saved: Task | undefined;
    await this.require().tasks.update((tasks) => {
      const existing = input.id ? tasks.find((task) => task.id === input.id) : undefined;
      if (input.id && !existing) throw new CommonError("unknown_task", `There is no task ${input.id}`);
      if (existing) {
        if (input.title) existing.title = input.title;
        if (input.status) existing.status = input.status;
        if (input.notes !== undefined) existing.notes = input.notes;
        existing.updatedAt = now;
        saved = existing;
        return;
      }
      if (!input.title) throw new CommonError("invalid_input", "A new task needs a title");
      saved = { id: newId("task"), title: input.title, status: input.status ?? "todo", notes: input.notes, createdAt: now, updatedAt: now };
      tasks.push(saved);
    });
    this.#events.emit("tasks.changed", this.tasks());
    return saved!;
  }

  async deleteTask(id: string): Promise<void> {
    await this.require().tasks.update((tasks) => tasks.filter((task) => task.id !== id));
    this.#events.emit("tasks.changed", this.tasks());
  }

  // -- Captures ---------------------------------------------------------------------------------

  async saveCapture(name: string, data: Buffer): Promise<string> {
    const relative = `.common/captures/${name.replace(/[^\w.-]/g, "_")}`;
    await writeAtomic(path.join(this.require().ref.root, relative), data);
    this.#events.emit("captures.changed", { path: relative });
    return relative;
  }

  async captures(): Promise<string[]> {
    const names = await fs.readdir(path.join(this.require().ref.root, ".common", "captures")).catch(() => [] as string[]);
    return names.filter((name) => /\.(png|jpe?g)$/i.test(name)).sort().reverse();
  }

  async readCapture(name: string): Promise<Buffer> {
    return fs.readFile(await resolveInside(path.join(this.require().ref.root, ".common", "captures"), path.basename(name)));
  }
}

async function copyTemplate(source: string, target: string, name: string): Promise<void> {
  for await (const entry of walk(source)) {
    const destination = path.join(target, entry.path);
    if (entry.type === "directory") {
      await fs.mkdir(destination, { recursive: true });
      continue;
    }
    const content = await fs.readFile(path.join(source, entry.path));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, content.includes(0) ? content : content.toString("utf8").replaceAll("{{name}}", name));
  }
}
