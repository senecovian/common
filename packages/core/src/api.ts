import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { JsonObject } from "@common/sdk";
import type { AgentSettings } from "./agent.ts";
import type { Common, Settings } from "./common.ts";
import type { AdvisorRequest } from "./engines.ts";
import { compareImages } from "./images.ts";
import { MODES } from "./permissions.ts";
import type { ApprovalAnswer, PermissionPolicy } from "./permissions.ts";
import type { ContextDocument, Task } from "./project.ts";
import type { SkillMeta } from "./skills.ts";
import { CommonError, isInside } from "./util.ts";

/**
 * Methods of the human API, used by the desktop app and by remote clients over JSON-RPC.
 * Whoever holds the server token acts as the human: these calls can answer approvals. Agents and
 * plugins never get this interface. They use the tool registry.
 */
export const API_METHODS = {
  // Application
  "app.state": (common) => ({
    platform: process.platform,
    home: common.home,
    settings: common.settings.value,
    projectsFolder: common.settings.value.projectsFolder ?? path.join(os.homedir(), "Common Projects"),
    policy: common.permissions.policy,
    modes: MODES,
    project: common.projects.current?.ref ?? null,
    recent: common.projects.recent(),
    approvals: common.permissions.pending(),
  }),
  "settings.update": (common, change: Partial<Settings>) => common.updateSettings(change),

  // Projects
  "project.open": (common, { path: folder }: { path: string }) => common.projects.open(folder),
  "project.close": (common) => common.projects.close(),
  "project.create": (common, input: { engine: string; parent: string; name: string; installId?: string; template?: string; brief?: string }) => common.projects.create(input),
  "project.forget": (common, { root }: { root: string }) => common.projects.forget(root),
  "project.templates": (common, { engine }: { engine?: string }) => common.projects.templates(engine).map(({ id, engine: owner, title, description }) => ({ id, engine: owner, title, description })),
  "project.selectInstall": (common, { installId }: { installId: string }) => common.projects.selectInstall(installId),
  "project.capabilities": (common) => common.engines.capabilities(common.projects.require().ref.engine),

  // Files. These are the human's own edits.
  "files.tree": async (common, { dir = "" }: { dir?: string }) => {
    const { ref, history } = common.projects.require();
    const base = path.resolve(ref.root, dir);
    if (!isInside(ref.root, base)) throw new CommonError("path_outside_project", `${dir} is outside the project`);
    const entries = await fs.readdir(base, { withFileTypes: true });
    return entries
      .map((entry) => ({ name: entry.name, path: dir ? `${dir}/${entry.name}` : entry.name, type: entry.isDirectory() ? ("directory" as const) : ("file" as const) }))
      .map((entry) => ({ ...entry, generated: history.ignored(entry.path) }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
  },
  "files.read": async (common, { path: file }: { path: string }) => {
    const content = await common.projects.require().files.readBuffer(file, false);
    const image = /\.(png|jpe?g|gif|webp|bmp|svg)$/i.exec(file);
    if (image) return { kind: "image" as const, mimeType: image[1]!.toLowerCase() === "svg" ? "image/svg+xml" : `image/${image[1]!.toLowerCase().replace("jpg", "jpeg")}`, data: content.toString("base64") };
    if (content.subarray(0, 8000).includes(0)) return { kind: "binary" as const, size: content.length };
    return { kind: "text" as const, text: content.toString("utf8") };
  },
  "files.write": async (common, { path: file, content }: { path: string; content: string }) => {
    await common.projects.require().files.writeHuman(file, content);
    common.events.emit("files.changed", { changes: [{ path: file, kind: "modified" }], origin: "human" });
  },
  /** Copies files from anywhere on the machine into the project, for example art the user dropped in. */
  "files.import": async (common, { sources, dir }: { sources: string[]; dir: string }) => {
    const { files } = common.projects.require();
    const changes: { path: string; kind: "added" }[] = [];
    for (const source of sources) {
      const target = [dir, path.basename(source)].filter(Boolean).join("/");
      if (await files.exists(target)) throw new CommonError("already_exists", `${target} already exists`, "Rename one of the files first.");
      await files.writeHuman(target, await fs.readFile(path.resolve(source)));
      changes.push({ path: target, kind: "added" });
    }
    if (changes.length) common.events.emit("files.changed", { changes, origin: "human" });
    return changes.map((change) => change.path);
  },
  "files.list": (common, options: { glob?: string; limit?: number }) => common.projects.require().files.list(options),
  "files.search": (common, options: { pattern: string; glob?: string; regex?: boolean; caseSensitive?: boolean; limit?: number }) => common.projects.require().files.search(options),

  // Review and history
  "review.pending": (common) => common.projects.require().history.pending(),
  "review.diff": (common, { path: file }: { path: string }) => common.projects.require().history.pendingDiff(file),
  "review.image": async (common, { path: file, side }: { path: string; side: "before" | "after" }) => (await common.projects.require().history.content(file, side))?.toString("base64") ?? null,
  "review.accept": (common, { paths }: { paths?: string[] }) => common.projects.require().history.accept(paths),
  "review.reject": (common, { paths }: { paths?: string[] }) => common.projects.require().history.reject(paths),
  "history.list": (common, { limit }: { limit?: number }) => common.projects.require().history.list(limit),
  "history.diff": (common, { id }: { id: string }) => common.projects.require().history.checkpointDiff(id),
  "history.restore": (common, { id, paths }: { id: string; paths?: string[] }) => common.projects.require().history.restore(id, paths),
  "history.undo": (common) => common.projects.require().history.undo(),

  // Approvals and permissions
  "approvals.list": (common) => common.permissions.pending(),
  "approvals.answer": (common, { id, answer }: { id: string; answer: ApprovalAnswer }) => common.permissions.answer(id, answer),
  "permissions.set": (common, policy: PermissionPolicy) => common.permissions.setPolicy(policy),

  // Tools
  "tools.list": (common) => common.tools.list(),
  "tools.call": (common, { tool, input }: { tool: string; input: unknown }) => common.tools.call({ tool, input, origin: "human" }),
  "tools.cancel": (common, { callId }: { callId: string }) => common.tools.cancel(callId),
  "tools.activity": (common, { limit }: { limit?: number }) => common.tools.activity(limit),

  // Runs
  "runs.list": (common) => common.runs.list(),
  "runs.logs": (common, { id, ...options }: { id: string; since?: number; limit?: number; filter?: string }) => common.runs.logs(id, options),
  "runs.stop": (common, { id }: { id: string }) => common.runs.stop(id),
  "bridge.connections": (common) => common.bridge.connections(),
  "bridge.call": (common, { method, params }: { method: string; params?: JsonObject }) => common.bridge.call(method, params),

  // Engines and environment
  "engines.list": (common) => common.engines.list(),
  "engines.installs": (common, { refresh }: { refresh?: boolean }) => common.engines.installs(refresh),
  "engines.advise": (common, request: AdvisorRequest) => common.engines.advise(request),
  "engines.capabilities": (common, { engine }: { engine: string }) => common.engines.capabilities(engine),
  "environment.components": (common, { refresh }: { refresh?: boolean }) => common.environment.components(refresh),
  "environment.engines": (common, { refresh }: { refresh?: boolean }) => common.environment.engines(refresh),
  "environment.install": (common, { kind, id, method }: { kind: "engine" | "component"; id: string; method: string }) => common.environment.install(kind, id, method),

  // Plugins
  "plugins.list": (common) => common.plugins.list(),
  "plugins.search": (common, { query }: { query?: string }) => common.plugins.search(query),
  "plugins.install": (common, { location, ref }: { location: string; ref?: string }) => common.plugins.install(location, { ref }),
  "plugins.approve": (common, { id }: { id: string }) => common.plugins.approve(id),
  "plugins.setEnabled": (common, { id, enabled }: { id: string; enabled: boolean }) => common.plugins.setEnabled(id, enabled),
  "plugins.configure": (common, { id, values }: { id: string; values: JsonObject }) => common.plugins.configure(id, values),
  "plugins.update": (common, { id }: { id: string }) => common.plugins.update(id),
  "plugins.restart": (common, { id }: { id: string }) => common.plugins.restart(id),
  "plugins.uninstall": (common, { id }: { id: string }) => common.plugins.uninstall(id),
  /** File of a plugin's panel, for the sandboxed frame that shows it. */
  "plugins.panelFile": async (common, { id, path: file }: { id: string; path: string }) => {
    const info = common.plugins.info(id);
    if (info.status !== "ready" && info.status !== "running") throw new CommonError("plugin_unavailable", `${info.name} is ${info.status}`);
    const target = path.resolve(info.dir, file);
    if (!isInside(info.dir, target)) throw new CommonError("path_outside_project", "The file is outside the plugin");
    return (await fs.readFile(target)).toString("base64");
  },
  /** A panel can only use tools of its own plugin, under the plugin's rights and not the human's. */
  "plugins.panelCall": (common, { id, tool, input }: { id: string; tool: string; input: unknown }) => {
    if (!common.plugins.info(id).contributes.tools.includes(tool)) throw new CommonError("permission_denied", `This panel cannot use ${tool}`);
    return common.tools.call({ tool, input, origin: "plugin", caller: id });
  },

  // Skills
  "skills.list": (common) => common.skills.list(),
  "skills.read": (common, { name, file }: { name: string; file?: string }) => common.skills.read(name, file),
  "skills.save": (common, input: { meta: SkillMeta; body: string; scope: "user" | "project" }) => common.skills.save(input),
  "skills.remove": (common, { name }: { name: string }) => common.skills.remove(name),
  "skills.install": (common, { location, ref }: { location: string; ref?: string }) => common.skills.install(location, ref),
  "skills.update": (common, { name }: { name?: string }) => common.skills.update(name),
  "skills.validate": (common, { name }: { name: string }) => common.skills.validate(name),

  // AI
  "providers.list": (common) => common.providers.list(),
  "providers.models": (common, { provider, refresh }: { provider: string; refresh?: boolean }) => common.providers.models(provider, refresh),
  "secrets.list": (common) => common.secrets.list(),
  "secrets.set": (common, { name, value }: { name: string; value: string }) => common.secrets.set(name, value),
  "secrets.remove": (common, { name }: { name: string }) => common.secrets.remove(name),
  "agent.suggestModel": (common) => common.suggestModel(),
  "agent.sessions": (common) => common.agents.list(),
  "agent.create": (common, settings: Partial<AgentSettings>) => common.agents.create(settings),
  "agent.get": (common, { id }: { id: string }) => common.agents.get(id),
  "agent.send": (common, { id, text, images }: { id: string; text: string; images?: { mimeType: string; data: string }[] }) => common.agents.send(id, { text, images }),
  "agent.stop": (common, { id }: { id: string }) => common.agents.stop(id),
  "agent.resume": (common, { id }: { id: string }) => common.agents.resume(id),
  "agent.configure": (common, { id, settings }: { id: string; settings: Partial<AgentSettings> }) => common.agents.configure(id, settings),
  "agent.remove": (common, { id }: { id: string }) => common.agents.remove(id),

  // Project memory
  "context.read": (common, { document }: { document: ContextDocument }) => common.projects.readContext(document),
  "context.write": (common, { document, content }: { document: ContextDocument; content: string }) => common.projects.writeContext(document, content),
  "tasks.list": (common) => common.projects.tasks(),
  "tasks.save": (common, input: { id?: string; title?: string; status?: Task["status"]; notes?: string }) => common.projects.saveTask(input),
  "tasks.delete": (common, { id }: { id: string }) => common.projects.deleteTask(id),
  "captures.list": (common) => common.projects.captures(),
  "captures.read": async (common, { name }: { name: string }) => (await common.projects.readCapture(name)).toString("base64"),
  "captures.compare": async (common, { before, after }: { before: string; after: string }) => {
    const { image, ...data } = compareImages(await common.projects.readCapture(before), await common.projects.readCapture(after));
    return { ...data, image: image.toString("base64") };
  },

  // Workflows
  "workflows.list": (common) => common.workflows.list(),
  "workflows.run": (common, { id, input }: { id: string; input?: JsonObject }) => common.workflows.run(id, input ?? {}, "human"),

  // Terminals
  "terminal.open": (common, { cols, rows }: { cols?: number; rows?: number }) => common.terminals.open({ cwd: common.projects.current?.ref.root ?? os.homedir(), cols, rows }),
  "terminal.write": (common, { id, data }: { id: string; data: string }) => common.terminals.write(id, data),
  "terminal.resize": (common, { id, cols, rows }: { id: string; cols: number; rows: number }) => common.terminals.resize(id, cols, rows),
  "terminal.close": (common, { id }: { id: string }) => common.terminals.close(id),
} satisfies Record<string, (common: Common, params: any) => unknown>;

export type ApiMethod = keyof typeof API_METHODS;
export type ApiParams<M extends ApiMethod> = Parameters<(typeof API_METHODS)[M]> extends [any, infer P] ? P : undefined;
export type ApiResult<M extends ApiMethod> = Awaited<ReturnType<(typeof API_METHODS)[M]>>;

export async function handleRequest(common: Common, method: string, params: unknown): Promise<unknown> {
  if (!Object.hasOwn(API_METHODS, method)) throw new CommonError("unknown_method", `Unknown method: ${method}`);
  return (API_METHODS[method as ApiMethod] as (common: Common, params: unknown) => unknown)(common, params ?? {});
}
