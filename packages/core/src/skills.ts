import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Diagnostic } from "@common/sdk";
import semver from "semver";
import YAML from "yaml";
import type { EngineService } from "./engines.ts";
import type { EventBus } from "./events.ts";
import type { PluginManager } from "./plugins.ts";
import type { OpenProject } from "./project.ts";
import { exec } from "./process.ts";
import { CommonError, JsonStore, errorMessage, isInside, newId, walk, writeAtomic } from "./util.ts";

/** Front matter of a SKILL.md file. See docs/skills.md. */
export interface SkillMeta {
  name: string;
  description: string;
  version: string;
  /** Engine id. Leave out for skills that apply to every engine. */
  engine?: string;
  /** Semver range of engine versions the skill was written for. */
  engineVersions?: string;
  tags?: string[];
  /** Where the facts come from. */
  sources?: { title: string; url: string }[];
  /** Engine API symbols the skill relies on. `skill validate` looks each one up in the installed engine. */
  symbols?: string[];
}

export interface Skill extends SkillMeta {
  /** "<origin>/<name>". */
  id: string;
  dir: string;
  origin: "plugin" | "user" | "project";
  plugin?: string;
  editable: boolean;
  files: string[];
  diagnostics: Diagnostic[];
  /** Does the skill fit the open project? */
  applies: boolean;
  compatibility: "compatible" | "untested-version" | "other-engine" | "unknown";
  validation?: SkillValidation;
}

export interface SkillValidation {
  at: string;
  skillVersion: string;
  engineVersion: string;
  passed: boolean;
  missing: string[];
  checked: number;
}

export interface SkillServiceOptions {
  home: string;
  plugins: PluginManager;
  engines: EngineService;
  events: EventBus;
  project(): OpenProject | null;
  validations: JsonStore<Record<string, SkillValidation>>;
  sources: JsonStore<Record<string, { url: string; ref?: string }>>;
}

const NAME = /^[a-z0-9][a-z0-9-]{1,63}$/;

/**
 * Finds, validates and edits skills. A skill is a folder with a SKILL.md, so it can be updated on
 * its own, without a new version of Common or of the engine plugin.
 */
export class SkillService {
  #options: SkillServiceOptions;

  constructor(options: SkillServiceOptions) {
    this.#options = options;
  }

  get #userDir(): string {
    return path.join(this.#options.home, "skills");
  }

  #projectDir(): string | null {
    const project = this.#options.project();
    return project && path.join(project.ref.root, ".common", "skills");
  }

  /** Later origins override earlier ones with the same name: plugin, then user, then project. */
  async list(): Promise<Skill[]> {
    const found = new Map<string, Skill>();
    for (const plugin of this.#options.plugins.active()) {
      for (const pattern of plugin.manifest.contributes?.skills ?? []) {
        const base = path.join(plugin.dir, pattern.replace(/\/\*$/, ""));
        const dirs = pattern.endsWith("/*") ? await childFolders(base) : [base];
        for (const dir of dirs) await this.#add(found, dir, "plugin", plugin.id);
      }
    }
    for (const dir of await childFolders(this.#userDir)) await this.#add(found, dir, "user");
    const projectDir = this.#projectDir();
    if (projectDir) for (const dir of await childFolders(projectDir)) await this.#add(found, dir, "project");
    return [...found.values()].sort((a, b) => Number(b.applies) - Number(a.applies) || a.name.localeCompare(b.name));
  }

  async #add(found: Map<string, Skill>, dir: string, origin: Skill["origin"], plugin?: string): Promise<void> {
    const file = path.join(dir, "SKILL.md");
    if (!existsSync(file)) return;
    const diagnostics: Diagnostic[] = [];
    let meta: Partial<SkillMeta> = {};
    try {
      meta = parseSkill(await fs.readFile(file, "utf8")).meta;
    } catch (error) {
      diagnostics.push({ severity: "error", message: errorMessage(error), file });
    }
    diagnostics.push(...checkMeta(meta).map((message): Diagnostic => ({ severity: "error", message, file })));
    const name = meta.name ?? path.basename(dir);
    const compatibility = await this.#compatibility(meta);
    const files: string[] = [];
    for await (const entry of walk(dir)) if (entry.type === "file" && entry.path !== "SKILL.md") files.push(entry.path);
    const id = `${plugin ?? origin}/${name}`;
    found.set(name, {
      description: "",
      version: "0.0.0",
      ...meta,
      name,
      id,
      dir,
      origin,
      plugin,
      editable: origin !== "plugin",
      files,
      diagnostics,
      applies: !diagnostics.length && compatibility !== "other-engine",
      compatibility,
      validation: this.#options.validations.value[id],
    });
  }

  async #compatibility(meta: Partial<SkillMeta>): Promise<Skill["compatibility"]> {
    const project = this.#options.project();
    if (!meta.engine) return "compatible";
    if (!project) return "unknown";
    if (project.ref.engine !== meta.engine) return "other-engine";
    if (!meta.engineVersions) return "compatible";
    const version = semver.coerce((await this.#options.engines.installFor(project.ref))?.version ?? project.ref.engineVersion ?? "");
    if (!version) return "unknown";
    return semver.satisfies(version, meta.engineVersions) ? "compatible" : "untested-version";
  }

  async get(name: string): Promise<Skill> {
    const skill = (await this.list()).find((candidate) => candidate.name === name || candidate.id === name);
    if (!skill) throw new CommonError("unknown_skill", `There is no skill ${name}`, "skill_list shows the available ones.");
    return skill;
  }

  async read(name: string, file = "SKILL.md"): Promise<{ skill: Skill; content: string }> {
    const skill = await this.get(name);
    const target = path.resolve(skill.dir, file);
    if (!isInside(skill.dir, target)) throw new CommonError("invalid_input", `${file} is outside the skill`);
    const content = await fs.readFile(target, "utf8").catch(() => {
      throw new CommonError("not_found", `${skill.name} has no file ${file}`, skill.files.length ? `Files: ${skill.files.join(", ")}` : undefined);
    });
    return { skill, content: file === "SKILL.md" ? parseSkill(content).body : content };
  }

  /** Creates or replaces a skill. Editing a plugin's skill creates an override that wins over it. */
  async save(input: { meta: SkillMeta; body: string; scope: "user" | "project"; files?: Record<string, string> }): Promise<Skill> {
    const problems = checkMeta(input.meta);
    if (problems.length) throw new CommonError("invalid_input", problems.join("; "));
    const base = input.scope === "project" ? this.#projectDir() : this.#userDir;
    if (!base) throw new CommonError("no_project", "Open a project to save a project skill");
    const dir = path.join(base, input.meta.name);
    for (const [name, content] of Object.entries(input.files ?? {})) {
      const target = path.resolve(dir, name);
      if (!isInside(dir, target) || path.basename(target) === "SKILL.md") throw new CommonError("invalid_input", `Invalid file name: ${name}`);
      await writeAtomic(target, content);
    }
    await writeAtomic(path.join(dir, "SKILL.md"), `---\n${YAML.stringify(input.meta)}---\n\n${input.body.trim()}\n`);
    this.#options.events.emit("skills.changed");
    return this.get(input.meta.name);
  }

  async remove(name: string): Promise<void> {
    const skill = await this.get(name);
    if (!skill.editable) throw new CommonError("unsupported", "This skill belongs to a plugin. Disable the plugin, or save an override.");
    await fs.rm(skill.dir, { recursive: true, force: true });
    await this.#options.sources.update((all) => void delete all[name]);
    this.#options.events.emit("skills.changed");
  }

  /** Installs every skill found in a folder or Git repository. */
  async install(location: string, ref?: string): Promise<Skill[]> {
    const staging = path.join(this.#options.home, "cache", newId("skills"));
    try {
      const remote = /^(https?|ssh|git):\/\/|^git@/.test(location);
      if (remote) {
        if (ref?.startsWith("-")) throw new CommonError("invalid_input", "Invalid Git reference");
        const result = await exec("git", ["-c", "core.hooksPath=/dev/null", "clone", "--depth", "1", "--no-recurse-submodules", ...(ref ? ["--branch", ref] : []), "--", location, staging], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: "0" } });
        if (result.code !== 0) throw new CommonError("git_failed", result.stderr.trim());
      }
      const root = remote ? staging : path.resolve(location);
      const names: string[] = [];
      for await (const entry of walk(root, (relative) => /(^|\/)(\.git|node_modules)$/.test(relative))) {
        if (entry.type !== "file" || path.basename(entry.path) !== "SKILL.md") continue;
        const source = path.dirname(path.join(root, entry.path));
        const { meta } = parseSkill(await fs.readFile(path.join(source, "SKILL.md"), "utf8"));
        const problems = checkMeta(meta);
        if (problems.length) throw new CommonError("invalid_skill", `${entry.path}: ${problems.join("; ")}`);
        const target = path.join(this.#userDir, meta.name!);
        await fs.rm(target, { recursive: true, force: true });
        await fs.cp(source, target, { recursive: true, filter: (item) => !/[\\/]\.git([\\/]|$)/.test(item) });
        if (remote) await this.#options.sources.update((all) => void (all[meta.name!] = { url: location, ref }));
        names.push(meta.name!);
      }
      if (!names.length) throw new CommonError("not_found", `No SKILL.md was found in ${location}`);
      this.#options.events.emit("skills.changed");
      return (await this.list()).filter((skill) => names.includes(skill.name));
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  /** Fetches skills that came from Git again. */
  async update(name?: string): Promise<Skill[]> {
    const sources = Object.entries(this.#options.sources.value).filter(([key]) => !name || key === name);
    if (name && !sources.length) throw new CommonError("unsupported", `${name} was not installed from Git`);
    const updated: Skill[] = [];
    for (const key of new Set(sources.map(([, source]) => JSON.stringify(source)))) {
      const source = JSON.parse(key) as { url: string; ref?: string };
      updated.push(...(await this.install(source.url, source.ref)));
    }
    return updated;
  }

  /** Checks a skill's symbols against the API of the engine that is installed. */
  async validate(name: string, signal: AbortSignal = AbortSignal.timeout(300_000)): Promise<SkillValidation> {
    const skill = await this.get(name);
    if (skill.diagnostics.length) throw new CommonError("invalid_skill", skill.diagnostics.map((item) => item.message).join("; "));
    const project = this.#options.project();
    if (skill.engine && project?.ref.engine !== skill.engine) throw new CommonError("no_project", `Open a ${skill.engine} project to validate this skill`);
    const install = project && (await this.#options.engines.installFor(project.ref));
    const missing: string[] = [];
    const symbols = skill.symbols ?? [];
    for (const symbol of symbols) {
      const result = await this.#options.engines.run("api_lookup", { symbol, limit: 1 }, { callId: newId("call"), signal });
      const matches = (result.data as { matches?: { symbol: string }[] } | undefined)?.matches ?? [];
      if (!result.ok) throw new CommonError(result.error!.code, result.error!.message, result.error!.hint);
      if (!matches.some((match) => match.symbol.toLowerCase() === symbol.toLowerCase())) missing.push(symbol);
    }
    const validation: SkillValidation = { at: new Date().toISOString(), skillVersion: skill.version, engineVersion: install?.version ?? "none", passed: !missing.length, missing, checked: symbols.length };
    await this.#options.validations.update((all) => void (all[skill.id] = validation));
    this.#options.events.emit("skills.changed");
    return validation;
  }
}

export function parseSkill(source: string): { meta: Partial<SkillMeta>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) throw new CommonError("invalid_skill", "SKILL.md must start with YAML front matter between --- lines");
  const meta = YAML.parse(match[1]!) as Partial<SkillMeta> | null;
  if (!meta || typeof meta !== "object") throw new CommonError("invalid_skill", "The front matter is empty");
  return { meta, body: match[2]!.trim() };
}

function checkMeta(meta: Partial<SkillMeta>): string[] {
  const problems: string[] = [];
  if (!meta.name || !NAME.test(meta.name)) problems.push("name must use lower-case letters, digits and hyphens");
  if (!meta.description || meta.description.length > 500) problems.push("description is required, at most 500 characters");
  if (!meta.version || !semver.valid(meta.version)) problems.push("version must be a semantic version such as 1.0.0");
  if (meta.engineVersions && !semver.validRange(meta.engineVersions)) problems.push(`engineVersions is not a version range: ${meta.engineVersions}`);
  if (meta.engineVersions && !meta.engine) problems.push("engineVersions needs engine");
  if (meta.symbols && !Array.isArray(meta.symbols)) problems.push("symbols must be a list");
  return problems;
}

async function childFolders(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));
}
