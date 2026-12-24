import { createHash } from "node:crypto";
import { existsSync, watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Diagnostic, JsonObject, ModelDelta, PluginContributions, PluginManifest } from "@common/sdk";
import type { RpcPeer } from "@common/sdk/rpc";
import { unzipSync, zipSync } from "fflate";
import semver from "semver";
import type { EventBus } from "./events.ts";
import { MANIFEST_FILE, checkManifest, describePermissions, permissionKey, readManifest } from "./manifest.ts";
import { startRuntime } from "./plugin-runtime.ts";
import type { PluginRuntimeHandle } from "./plugin-runtime.ts";
import { exec } from "./process.ts";
import { validateSchema } from "./schema.ts";
import { CommonError, JsonStore, Mutex, errorMessage, globToRegExp, isInside, newId, readJson, walk, writeAtomic } from "./util.ts";

export type PluginSource =
  | { type: "bundled" }
  /** Linked, not copied. Reloads when files change. */
  | { type: "local"; path: string }
  | { type: "git"; url: string; ref?: string; commit?: string }
  | { type: "package"; path: string }
  | { type: "registry"; registry: string };

interface PluginState {
  enabled: boolean;
  source: PluginSource;
  /** permissionKey() the user agreed to. */
  granted?: string;
  config?: JsonObject;
}

export type PluginStatus = "ready" | "running" | "disabled" | "needs-approval" | "invalid" | "faulted";

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  homepage?: string;
  license?: string;
  status: PluginStatus;
  source: PluginSource;
  dir: string;
  sandboxed: boolean;
  permissions: { text: string; risk: "low" | "medium" | "high" }[];
  diagnostics: Diagnostic[];
  contributes: { tools: string[]; engines: string[]; providers: string[]; skills: number; panels: { id: string; title: string; entry: string }[]; workflows: string[]; templates: string[]; commands: { id: string; title: string; tool: string; input?: JsonObject }[] };
  settings?: { schema: JsonObject; values: JsonObject };
}

export interface RegistryEntry {
  id: string;
  name: string;
  description: string;
  author?: string;
  versions: { version: string; url: string; sha256: string; common: string }[];
}

interface Plugin {
  manifest: PluginManifest;
  dir: string;
  source: PluginSource;
  diagnostics: Diagnostic[];
  contributions: PluginContributions;
  handle: Promise<PluginRuntimeHandle> | null;
  running: boolean;
  idle: NodeJS.Timeout | null;
  busy: number;
  crashes: number[];
  fault: string | null;
  watcher: FSWatcher | null;
}

const CRASH_LIMIT = 3;
const CRASH_WINDOW = 5 * 60_000;
const MAX_PACKAGE = 200 * 1024 * 1024;

export interface PluginManagerOptions {
  home: string;
  bundledDir: string;
  events: EventBus;
  registries(): string[];
  projectRoot(): string | null;
  secret(name: string): Promise<string | null>;
  registerHost(peer: RpcPeer, pluginId: string, manifest: PluginManifest): void;
}

/**
 * Loads plugins and routes calls to them. A plugin process starts on first use and stops when it
 * is idle. What it contributes is cached, so listing tools does not start anything.
 */
export class PluginManager {
  #options: PluginManagerOptions;
  #state: JsonStore<Record<string, PluginState>>;
  #cache: JsonStore<Record<string, { key: string; contributions: PluginContributions }>>;
  #plugins = new Map<string, Plugin>();
  #streams = new Map<string, (delta: ModelDelta) => void>();
  #lock = new Mutex();

  private constructor(options: PluginManagerOptions, state: JsonStore<Record<string, PluginState>>, cache: JsonStore<Record<string, { key: string; contributions: PluginContributions }>>) {
    this.#options = options;
    this.#state = state;
    this.#cache = cache;
  }

  static async open(options: PluginManagerOptions): Promise<PluginManager> {
    const manager = new PluginManager(options, await JsonStore.open(path.join(options.home, "plugins.json"), {}), await JsonStore.open(path.join(options.home, "cache", "contributions.json"), {}));
    options.events.on("*", (event) => manager.#forward(event));
    await manager.reload();
    return manager;
  }

  // -- Loading ----------------------------------------------------------------------------------

  async reload(): Promise<void> {
    await this.#lock.run(async () => {
      const found = new Map<string, { dir: string; source: PluginSource }>();
      for (const entry of await fs.readdir(this.#options.bundledDir, { withFileTypes: true }).catch(() => [])) {
        const dir = path.join(this.#options.bundledDir, entry.name);
        if (entry.isDirectory() && existsSync(path.join(dir, MANIFEST_FILE))) found.set((await readManifest(dir)).id, { dir, source: { type: "bundled" } });
      }
      for (const [id, state] of Object.entries(this.#state.value)) {
        if (state.source.type === "bundled") continue;
        found.set(id, { dir: state.source.type === "local" ? state.source.path : this.#installDir(id), source: state.source });
      }
      for (const id of [...this.#plugins.keys()]) if (!found.has(id)) await this.#unload(id);
      await Promise.all([...found].map(([id, item]) => this.#load(id, item.dir, item.source)));
    });
    this.#options.events.emit("plugins.changed");
  }

  #installDir(id: string): string {
    return path.join(this.#options.home, "plugins", id);
  }

  async #load(id: string, dir: string, source: PluginSource): Promise<void> {
    await this.#unload(id);
    let manifest: PluginManifest;
    let diagnostics: Diagnostic[];
    try {
      manifest = await readManifest(dir);
      diagnostics = checkManifest(manifest, dir);
      if (manifest.id !== id) diagnostics.push({ severity: "error", message: `The manifest id is ${manifest.id}, but it was installed as ${id}` });
    } catch (error) {
      manifest = { manifestVersion: 1, id, name: id, version: "0.0.0", description: "This plugin could not be read.", common: "*", runtime: { type: "none" } };
      diagnostics = [{ severity: "error", message: errorMessage(error) }];
    }
    const plugin: Plugin = { manifest, dir, source, diagnostics, contributions: {}, handle: null, running: false, idle: null, busy: 0, crashes: [], fault: null, watcher: null };
    this.#plugins.set(id, plugin);
    if (source.type === "local") this.#watch(plugin);
    if (this.#usable(plugin)) await this.#describe(plugin);
  }

  async #unload(id: string): Promise<void> {
    const plugin = this.#plugins.get(id);
    if (!plugin) return;
    plugin.watcher?.close();
    this.#plugins.delete(id);
    await this.#stop(plugin);
  }

  #watch(plugin: Plugin): void {
    let timer: NodeJS.Timeout | null = null;
    try {
      plugin.watcher = watch(plugin.dir, { recursive: true }, (_event, file) => {
        if (file && /(^|[\\/])(node_modules|\.git|__pycache__)([\\/]|$)/.test(String(file))) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          void this.#lock
            .run(() => this.#load(plugin.manifest.id, plugin.dir, plugin.source))
            .then(() => {
              this.#options.events.emit("plugin.reloaded", { id: plugin.manifest.id, diagnostics: this.#plugins.get(plugin.manifest.id)?.diagnostics });
              this.#options.events.emit("plugins.changed");
            });
        }, 200);
      });
      plugin.watcher.on("error", () => plugin.watcher?.close());
    } catch {
      this.#log(plugin.manifest.id, "warn", "This folder cannot be watched. Reload the plugin by hand after changes.");
    }
  }

  /** Reads contributions from the cache, or starts the plugin once to ask. */
  async #describe(plugin: Plugin): Promise<void> {
    const { manifest } = plugin;
    if (manifest.runtime.type === "none") return;
    const key = await fingerprint(plugin.dir);
    const cached = this.#cache.value[manifest.id];
    if (cached?.key === key && manifest.runtime.type !== "mcp") {
      plugin.contributions = cached.contributions;
      return;
    }
    try {
      const handle = await this.#start(plugin);
      plugin.contributions = handle.contributions;
      this.#checkContributions(plugin);
      await this.#cache.update((value) => void (value[manifest.id] = { key, contributions: plugin.contributions }));
    } catch (error) {
      plugin.fault = errorMessage(error);
      plugin.diagnostics.push({ severity: "error", message: errorMessage(error), hint: (error as CommonError).hint });
      this.#log(manifest.id, "error", errorMessage(error));
    }
  }

  #checkContributions(plugin: Plugin): void {
    const permissions = plugin.manifest.permissions ?? {};
    plugin.contributions.tools = plugin.contributions.tools?.filter((tool) => {
      const problem = !/^[A-Za-z0-9_-]{1,64}$/.test(tool.id) ? "has an invalid id" : !tool.effects?.length ? "declares no effects" : tool.effects.includes("write") && permissions.files !== "write" && !permissions.process?.length && !permissions.paths?.write?.length && plugin.manifest.runtime.type === "node" ? "changes files, but the manifest does not ask for that permission" : null;
      if (problem) plugin.diagnostics.push({ severity: "error", message: `Tool "${tool.id}" ${problem}` });
      return !problem;
    });
  }

  #usable(plugin: Plugin): boolean {
    return this.#status(plugin) === "ready" || this.#status(plugin) === "running";
  }

  #status(plugin: Plugin): PluginStatus {
    const state = this.#state.value[plugin.manifest.id];
    if (state && !state.enabled) return "disabled";
    if (plugin.fault) return "faulted";
    if (plugin.diagnostics.some((item) => item.severity === "error" && item.source === "manifest") || plugin.manifest.version === "0.0.0") return "invalid";
    // Bundled plugins ship with Common, so installing Common is the agreement.
    if (plugin.source.type !== "bundled" && state?.granted !== permissionKey(plugin.manifest)) return "needs-approval";
    return plugin.running ? "running" : "ready";
  }

  // -- Calls ------------------------------------------------------------------------------------

  #start(plugin: Plugin): Promise<PluginRuntimeHandle> {
    if (plugin.handle) return plugin.handle;
    const { manifest } = plugin;
    const starting = startRuntime({
      manifest,
      dir: plugin.dir,
      dataDir: path.join(this.#options.home, "plugin-data", manifest.id),
      projectRoot: this.#options.projectRoot(),
      bundled: plugin.source.type === "bundled",
      registerHost: (peer) => this.#options.registerHost(peer, manifest.id, manifest),
      onDelta: (streamId, delta) => this.#streams.get(streamId)?.(delta),
      onLog: (level, message) => this.#log(manifest.id, level, message),
      secret: this.#options.secret,
      onExit: (reason) => {
        if (plugin.handle !== starting) return;
        plugin.handle = null;
        plugin.running = false;
        const now = Date.now();
        plugin.crashes = [...plugin.crashes.filter((time) => now - time < CRASH_WINDOW), now];
        this.#log(manifest.id, "error", `Stopped unexpectedly: ${reason}`);
        if (plugin.crashes.length >= CRASH_LIMIT) {
          plugin.fault = `Stopped ${CRASH_LIMIT} times in a short period. Last reason: ${reason}`;
          plugin.diagnostics.push({ severity: "error", message: plugin.fault, hint: "Common turned the plugin off to protect the rest of the application. Reload it to try again." });
        }
        this.#options.events.emit("plugins.changed");
      },
    });
    plugin.handle = starting;
    starting.then(
      () => (plugin.running = true),
      () => {
        if (plugin.handle === starting) plugin.handle = null;
      },
    );
    return starting;
  }

  /** Folder permissions are fixed when a process starts, so a new project needs a new process. */
  async projectChanged(): Promise<void> {
    await Promise.all(
      [...this.#plugins.values()].map((plugin) => {
        const { paths } = plugin.manifest.permissions ?? {};
        return [...(paths?.read ?? []), ...(paths?.write ?? [])].some((item) => item.includes("$project")) ? this.#stop(plugin) : undefined;
      }),
    );
  }

  async #stop(plugin: Plugin): Promise<void> {
    if (plugin.idle) clearTimeout(plugin.idle);
    const handle = plugin.handle;
    plugin.handle = null;
    plugin.running = false;
    await handle?.then((runtime) => runtime.stop()).catch(() => {});
  }

  /** Sends a protocol request to a plugin, starting it when needed. */
  async request<T>(id: string, method: string, params: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    const plugin = this.#plugins.get(id);
    if (!plugin) throw new CommonError("unknown_plugin", `There is no plugin ${id}`);
    if (!this.#usable(plugin)) throw new CommonError("plugin_unavailable", `${plugin.manifest.name} is ${this.#status(plugin)}`, plugin.fault ?? "Open Plugins to fix it.");
    if (plugin.idle) clearTimeout(plugin.idle);
    plugin.busy++;
    try {
      const handle = await this.#start(plugin);
      return await handle.request<T>(method, params, options);
    } finally {
      plugin.busy--;
      const timeout = plugin.manifest.idleTimeoutMs ?? 300_000;
      if (timeout && !plugin.busy) {
        plugin.idle = setTimeout(() => {
          if (!plugin.busy) void this.#stop(plugin);
        }, timeout);
        plugin.idle.unref();
      }
    }
  }

  async stream<T>(id: string, method: string, params: JsonObject, onDelta: (delta: ModelDelta) => void, signal?: AbortSignal): Promise<T> {
    const streamId = newId("st");
    this.#streams.set(streamId, onDelta);
    try {
      return await this.request<T>(id, method, { ...params, streamId }, { signal });
    } finally {
      this.#streams.delete(streamId);
    }
  }

  #forward(event: { type: string; payload: unknown }): void {
    // Only running plugins get events. Starting a process for each event would be wasteful.
    for (const plugin of this.#plugins.values()) {
      if (!plugin.running || !plugin.handle || !plugin.manifest.events?.some((pattern) => globToRegExp(pattern).test(event.type))) continue;
      void plugin.handle.then((handle) => handle.notify("event", { type: event.type, payload: event.payload })).catch(() => {});
    }
  }

  #log(plugin: string, level: string, message: string): void {
    this.#options.events.emit("plugin.log", { plugin, level, message });
  }

  // -- What plugins provide ---------------------------------------------------------------------

  /** Usable plugins with their manifest and runtime contributions. */
  active(): { id: string; dir: string; manifest: PluginManifest; contributions: PluginContributions; bundled: boolean }[] {
    return [...this.#plugins.values()]
      .filter((plugin) => this.#usable(plugin))
      .map((plugin) => ({ id: plugin.manifest.id, dir: plugin.dir, manifest: plugin.manifest, contributions: plugin.contributions, bundled: plugin.source.type === "bundled" }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  list(): PluginInfo[] {
    return [...this.#plugins.values()].map((plugin) => this.#info(plugin)).sort((a, b) => a.name.localeCompare(b.name));
  }

  info(id: string): PluginInfo {
    const plugin = this.#plugins.get(id);
    if (!plugin) throw new CommonError("unknown_plugin", `There is no plugin ${id}`);
    return this.#info(plugin);
  }

  #info(plugin: Plugin): PluginInfo {
    const { manifest, contributions } = plugin;
    const declared = manifest.contributes ?? {};
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      author: manifest.author,
      homepage: manifest.homepage,
      license: manifest.license,
      status: this.#status(plugin),
      source: plugin.source,
      dir: plugin.dir,
      sandboxed: manifest.runtime.type === "none" || (manifest.runtime.type === "node" && !manifest.permissions?.nativeProcess),
      permissions: describePermissions(manifest),
      diagnostics: [...plugin.diagnostics, ...this.#dependencyProblems(manifest)],
      contributes: {
        tools: [...(declared.tools ?? []).map((tool) => tool.id), ...(contributions.tools ?? []).map((tool) => tool.id)],
        engines: (contributions.engines ?? []).map((engine) => engine.name),
        providers: (contributions.providers ?? []).map((provider) => provider.name),
        skills: declared.skills?.length ?? 0,
        panels: (declared.panels ?? []).map(({ id, title, entry }) => ({ id, title, entry })),
        workflows: (declared.workflows ?? []).map((workflow) => workflow.title),
        templates: (declared.templates ?? []).map((template) => template.title),
        commands: declared.commands ?? [],
      },
      settings: declared.settings ? { schema: declared.settings, values: this.config(manifest.id) } : undefined,
    };
  }

  #dependencyProblems(manifest: PluginManifest): Diagnostic[] {
    return Object.entries(manifest.dependencies ?? {}).flatMap(([id, range]): Diagnostic[] => {
      const other = this.#plugins.get(id);
      if (!other) return [{ severity: "error", message: `Needs the plugin ${id} ${range}, which is not installed` }];
      if (!semver.satisfies(other.manifest.version, range)) return [{ severity: "error", message: `Needs ${id} ${range}, but ${other.manifest.version} is installed` }];
      return this.#usable(other) ? [] : [{ severity: "error", message: `Needs ${other.manifest.name}, which is ${this.#status(other)}` }];
    });
  }

  config(id: string): JsonObject {
    const schema = this.#plugins.get(id)?.manifest.contributes?.settings as { properties?: Record<string, { default?: unknown }> } | undefined;
    const defaults = Object.fromEntries(Object.entries(schema?.properties ?? {}).flatMap(([key, value]) => (value.default === undefined ? [] : [[key, value.default]])));
    return { ...defaults, ...this.#state.value[id]?.config };
  }

  async configure(id: string, values: JsonObject): Promise<void> {
    const plugin = this.#plugins.get(id);
    const schema = plugin?.manifest.contributes?.settings;
    if (!plugin || !schema) throw new CommonError("invalid_input", `${id} has no settings`);
    const problems = validateSchema(schema, values);
    if (problems.length) throw new CommonError("invalid_input", problems.join("; "));
    await this.#change(id, (state) => void (state.config = values));
    this.#options.events.emit("plugins.changed");
  }

  // -- Managing ---------------------------------------------------------------------------------

  async #change(id: string, change: (state: PluginState) => void): Promise<void> {
    const source = this.#plugins.get(id)?.source ?? { type: "bundled" };
    await this.#state.update((all) => change((all[id] ??= { enabled: true, source })));
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginInfo> {
    const plugin = this.#plugins.get(id);
    if (!plugin) throw new CommonError("unknown_plugin", `There is no plugin ${id}`);
    await this.#change(id, (state) => void (state.enabled = enabled));
    await this.#lock.run(() => this.#load(id, plugin.dir, plugin.source));
    this.#options.events.emit("plugins.changed");
    return this.info(id);
  }

  /** Records that the user agreed to the plugin's current permissions. */
  async approve(id: string): Promise<PluginInfo> {
    const plugin = this.#plugins.get(id);
    if (!plugin) throw new CommonError("unknown_plugin", `There is no plugin ${id}`);
    await this.#change(id, (state) => {
      state.granted = permissionKey(plugin.manifest);
      state.enabled = true;
    });
    return this.setEnabled(id, true);
  }

  async restart(id: string): Promise<PluginInfo> {
    const plugin = this.#plugins.get(id);
    if (!plugin) throw new CommonError("unknown_plugin", `There is no plugin ${id}`);
    await this.#lock.run(() => this.#load(id, plugin.dir, plugin.source));
    this.#options.events.emit("plugins.changed");
    return this.info(id);
  }

  /**
   * Installs from a folder (linked), a Git URL, a .commonplugin package or "registry:<id>".
   * The plugin stays inactive until `approve` records the user's agreement.
   */
  async install(location: string, options: { ref?: string } = {}): Promise<PluginInfo> {
    const staging = path.join(this.#options.home, "cache", newId("staging"));
    let source: PluginSource;
    try {
      if (location.startsWith("registry:")) {
        source = await this.#fetchRegistry(location.slice(9), staging);
      } else if (/^(https?|ssh|git):\/\/|^git@/.test(location) && !/\.commonplugin$/.test(location)) {
        source = await cloneRepository(location, options.ref, staging);
      } else {
        const absolute = path.resolve(location);
        const stat = await fs.stat(absolute).catch(() => null);
        if (!stat) throw new CommonError("not_found", `${absolute} does not exist`);
        if (stat.isDirectory()) {
          const { id } = await readManifest(absolute);
          return await this.#register(id, { type: "local", path: absolute });
        }
        await extractPackage(await fs.readFile(absolute), staging);
        source = { type: "package", path: absolute };
      }
      const manifest = await readManifest(staging);
      const problems = checkManifest(manifest, staging).filter((item) => item.severity === "error");
      if (problems.length) throw new CommonError("invalid_manifest", problems.map((item) => item.message).join("; "));
      const target = this.#installDir(manifest.id);
      const existing = this.#plugins.get(manifest.id);
      if (existing?.source.type === "bundled") throw new CommonError("already_exists", `${manifest.id} is part of Common and cannot be replaced`);
      if (existing) await this.#lock.run(() => this.#unload(manifest.id));
      await fs.rm(target, { recursive: true, force: true });
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(staging, target);
      return await this.#register(manifest.id, source);
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }

  async #register(id: string, source: PluginSource): Promise<PluginInfo> {
    if (this.#plugins.get(id)?.source.type === "bundled") throw new CommonError("already_exists", `${id} is part of Common and cannot be replaced`);
    await this.#state.update((all) => void (all[id] = { ...all[id], enabled: true, source }));
    await this.#lock.run(() => this.#load(id, source.type === "local" ? source.path : this.#installDir(id), source));
    this.#options.events.emit("plugins.changed");
    return this.info(id);
  }

  async update(id: string): Promise<PluginInfo> {
    const { source } = this.info(id);
    if (source.type === "git") return this.install(source.url, { ref: source.ref });
    if (source.type === "registry") return this.install(`registry:${id}`);
    if (source.type === "package") return this.install(source.path);
    throw new CommonError("unsupported", source.type === "bundled" ? "This plugin is updated together with Common" : "A linked folder is always current");
  }

  async uninstall(id: string): Promise<void> {
    const plugin = this.#plugins.get(id);
    if (!plugin) throw new CommonError("unknown_plugin", `There is no plugin ${id}`);
    if (plugin.source.type === "bundled") throw new CommonError("unsupported", "This plugin is part of Common. You can disable it.");
    await this.#lock.run(() => this.#unload(id));
    // A linked folder belongs to its developer and stays.
    if (plugin.source.type !== "local") await fs.rm(this.#installDir(id), { recursive: true, force: true });
    await fs.rm(path.join(this.#options.home, "plugin-data", id), { recursive: true, force: true });
    await this.#state.update((all) => void delete all[id]);
    this.#options.events.emit("plugins.changed");
  }

  // -- Registries -------------------------------------------------------------------------------

  async search(query = ""): Promise<{ entries: (RegistryEntry & { registry: string; installed?: string })[]; diagnostics: Diagnostic[] }> {
    const diagnostics: Diagnostic[] = [];
    const lists = await Promise.all(
      this.#options.registries().map(async (registry) => {
        try {
          return (await readRegistry(registry)).map((entry) => ({ ...entry, registry, installed: this.#plugins.get(entry.id)?.manifest.version }));
        } catch (error) {
          diagnostics.push({ severity: "warning", message: `${registry} could not be read: ${errorMessage(error)}` });
          return [];
        }
      }),
    );
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return { entries: lists.flat().filter((entry) => words.every((word) => `${entry.id} ${entry.name} ${entry.description}`.toLowerCase().includes(word))), diagnostics };
  }

  async #fetchRegistry(id: string, staging: string): Promise<PluginSource> {
    const { API_VERSION } = await import("@common/sdk");
    const entry = (await this.search()).entries.find((candidate) => candidate.id === id);
    if (!entry) throw new CommonError("not_found", `No registry offers ${id}`);
    const version = entry.versions.filter((candidate) => semver.satisfies(API_VERSION, candidate.common)).sort((a, b) => semver.rcompare(a.version, b.version))[0];
    if (!version) throw new CommonError("incompatible", `No version of ${id} supports this version of Common`);
    const content = await download(new URL(version.url, entry.registry).href);
    const digest = createHash("sha256").update(content).digest("hex");
    if (digest !== version.sha256.toLowerCase()) throw new CommonError("checksum_mismatch", `The download of ${id} ${version.version} does not match its checksum`, "Do not install it. Tell the registry's maintainer.");
    await extractPackage(content, staging);
    return { type: "registry", registry: entry.registry };
  }

  async close(): Promise<void> {
    await Promise.all([...this.#plugins.keys()].map((id) => this.#unload(id)));
  }
}

async function fingerprint(dir: string): Promise<string> {
  const { API_VERSION } = await import("@common/sdk");
  const hash = createHash("sha256").update(API_VERSION);
  for await (const entry of walk(dir, (relative) => /(^|\/)(node_modules|\.git|__pycache__)(\/|$)/.test(relative))) {
    if (entry.type !== "file") continue;
    const stat = await fs.stat(path.join(dir, entry.path));
    hash.update(`${entry.path}:${stat.size}:${stat.mtimeMs}\n`);
  }
  return hash.digest("hex");
}

async function cloneRepository(url: string, ref: string | undefined, target: string): Promise<PluginSource> {
  if (ref?.startsWith("-") || url.startsWith("-")) throw new CommonError("invalid_input", "Invalid Git address");
  // Hooks and submodules are not needed to read a plugin, and both can run code.
  const result = await exec("git", ["-c", "core.hooksPath=/dev/null", "clone", "--depth", "1", "--no-recurse-submodules", ...(ref ? ["--branch", ref] : []), "--", url, target], { timeoutMs: 120_000, env: { GIT_TERMINAL_PROMPT: "0" } });
  if (result.code !== 0) throw new CommonError("git_failed", `Git could not clone ${url}: ${result.stderr.trim()}`);
  const commit = (await exec("git", ["-C", target, "rev-parse", "HEAD"])).stdout.trim();
  await fs.rm(path.join(target, ".git"), { recursive: true, force: true });
  return { type: "git", url, ref, commit };
}

async function download(url: string): Promise<Buffer> {
  if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) throw new CommonError("insecure", `Plugins are only downloaded over HTTPS: ${url}`);
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new CommonError("download_failed", `${url} answered ${response.status}`);
  if (Number(response.headers.get("content-length") ?? 0) > MAX_PACKAGE) throw new CommonError("too_large", `${url} is too large`);
  return Buffer.from(await response.arrayBuffer());
}

async function readRegistry(url: string): Promise<RegistryEntry[]> {
  const source = /^https?:/.test(url) ? JSON.parse((await download(url)).toString("utf8")) : await readJson<unknown>(url, null);
  const plugins = (source as { plugins?: RegistryEntry[] } | null)?.plugins;
  if (!Array.isArray(plugins)) throw new CommonError("invalid_registry", "The registry index has no plugin list");
  return plugins;
}

async function extractPackage(content: Uint8Array, target: string): Promise<void> {
  let total = 0;
  const files = unzipSync(content, {
    filter: (file) => {
      total += file.originalSize;
      if (total > MAX_PACKAGE) throw new CommonError("too_large", "The package is too large when unpacked");
      return !file.name.endsWith("/");
    },
  });
  for (const [name, data] of Object.entries(files)) {
    const file = path.resolve(target, name);
    if (!isInside(target, file)) throw new CommonError("invalid_package", `The package contains an unsafe path: ${name}`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, data);
  }
}

/** Creates a .commonplugin package. Returns its path and checksum for a registry entry. */
export async function packPlugin(dir: string, output?: string): Promise<{ path: string; sha256: string; size: number }> {
  const manifest = await readManifest(dir);
  const problems = checkManifest(manifest, dir).filter((item) => item.severity === "error");
  if (problems.length) throw new CommonError("invalid_manifest", problems.map((item) => item.message).join("; "));
  const files: Record<string, Uint8Array> = {};
  for await (const entry of walk(dir, (relative) => /(^|\/)(node_modules|\.git|__pycache__)(\/|$)|\.commonplugin$/.test(relative))) {
    if (entry.type === "file") files[entry.path] = await fs.readFile(path.join(dir, entry.path));
  }
  const content = zipSync(files, { level: 9 });
  const target = path.resolve(output ?? `${manifest.id}-${manifest.version}.commonplugin`);
  await writeAtomic(target, content);
  return { path: target, sha256: createHash("sha256").update(content).digest("hex"), size: content.length };
}
