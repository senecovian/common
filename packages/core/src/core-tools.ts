import fs from "node:fs/promises";
import path from "node:path";
import type { Effect, JsonSchema, ToolResult } from "@common/sdk";
import type { Common } from "./common.ts";
import { compareImages } from "./images.ts";
import { checkManifest, readManifest } from "./manifest.ts";
import { CONTEXT_DOCUMENTS } from "./project.ts";
import type { ContextDocument } from "./project.ts";
import { scaffoldPlugin } from "./scaffold.ts";
import { schemaProblem } from "./schema.ts";
import type { ToolEntry, ToolRunContext } from "./tools.ts";
import { CommonError } from "./util.ts";

const text = (description: string, extra: object = {}) => ({ type: "string", description, ...extra });
const schema = (properties: Record<string, unknown> = {}, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const documents = Object.keys(CONTEXT_DOCUMENTS);

/** Tools for Common's own services: projects, runs, memory, skills, plugins and environment. */
export function coreTools(common: Common): ToolEntry[] {
  const tools: ToolEntry[] = [];
  const add = (id: string, title: string, description: string, effects: Effect[], inputSchema: JsonSchema, run: (input: any, context: ToolRunContext) => Promise<unknown> | unknown, options: { core?: boolean; requiresProject?: boolean; timeoutMs?: number; preview?: ToolEntry["preview"]; tags?: string[] } = {}) => {
    const { preview, ...rest } = options;
    tools.push({
      owner: "common",
      tracked: true,
      definition: { id, title, description, effects, inputSchema, ...rest },
      preview,
      run: async (input, context) => {
        const value = await run(input, context);
        return value && typeof value === "object" && typeof (value as ToolResult).ok === "boolean" ? (value as ToolResult) : { ok: true, data: value };
      },
    });
  };

  // -- Tool discovery ---------------------------------------------------------------------------

  add("tools_search", "Find tools", "Find tools that are not in your list, by keyword. Returns ids, descriptions and input schemas. Call a result with tool_use. An empty query lists everything available for this project.", ["read"], schema({ query: text("Keywords, e.g. 'export android' or 'git commit'."), limit: { type: "integer", default: 10 } }, ["query"]), ({ query, limit }) => {
    const all = !query.trim();
    return common.tools.search(query, all ? 500 : limit).map((tool) => (all ? { id: tool.id, title: tool.title } : { id: tool.id, title: tool.title, description: tool.description, effects: tool.effects, inputSchema: tool.inputSchema }));
  }, { core: true });

  add("tool_use", "Use a tool", "Call any tool by id, including those found with tools_search. The same permission rules apply.", ["read"], schema({ tool: text("Tool id."), input: { type: "object", additionalProperties: true, description: "Input that matches the tool's schema." } }, ["tool"]), ({ tool, input }, context) => {
    if (tool === "tool_use") throw new CommonError("invalid_input", "tool_use cannot call itself");
    return common.tools.call({ tool, input: input ?? {}, origin: context.origin === "human" ? "human" : context.origin, sessionId: context.sessionId, signal: context.signal, parent: context.callId });
  }, { core: true, timeoutMs: 0 });

  add("result_read", "Read rest of a result", "Read more of a tool result that was shortened.", ["read"], schema({ callId: text("Id from the shortened result."), offset: { type: "integer", minimum: 0 }, length: { type: "integer", default: 30000, maximum: 30000 } }, ["callId", "offset"]), ({ callId, offset, length }, context) => common.agents.readOverflow(context.sessionId, callId, offset, length), { core: true });

  // -- Projects and engines ---------------------------------------------------------------------

  add("engine_advise", "Recommend an engine", "Rank the supported engines for a project's requirements, with reasons, concerns and install state.", ["read"], schema({
    dimension: text("2D or 3D game.", { enum: ["2d", "3d"] }),
    platforms: { type: "array", items: { type: "string" }, description: "Target platforms: Windows, macOS, Linux, Android, iOS, Web, Consoles." },
    languages: { type: "array", items: { type: "string" }, description: "Preferred programming languages." },
    openSourceOnly: { type: "boolean" },
    noRoyalties: { type: "boolean" },
    priorities: { type: "object", description: "Weights from 0 to 5.", properties: Object.fromEntries(["visual3d", "twoD", "performance", "easeOfUse", "aiOperability", "iterationSpeed", "ecosystem"].map((key) => [key, { type: "number", minimum: 0, maximum: 5 }])), additionalProperties: false },
  }), (input) => common.engines.advise(input), { core: !common.projects.current });

  add("engine_capabilities", "Engine capabilities", "What Common can and cannot do with an engine, operation by operation, with the mechanism and known limits.", ["read"], schema({ engine: text("Engine id. Default: the open project's engine.") }), ({ engine }) => common.engines.capabilities(engine ?? common.projects.require().ref.engine));

  add("environment_status", "Check environment", "Installed engines, compilers, SDKs and tools, what is missing and how to install it.", ["read"], schema({ refresh: { type: "boolean", default: false } }), async ({ refresh }) => {
    const [components, engines] = await Promise.all([common.environment.components(refresh), common.environment.engines(false)]);
    return { components, engines };
  }, { core: !common.projects.current });

  add("environment_install", "Install engine or component", "Install an engine or a missing component with one of the methods environment_status lists. Always needs the user's approval.", ["system", "network", "execute"], schema({ kind: { type: "string", enum: ["engine", "component"] }, id: text("Engine or component id."), method: text("Install method id.") }, ["kind", "id", "method"]), async ({ kind, id, method }) => {
    const result = await common.environment.install(kind, id, method);
    return { ok: result.verified, summary: result.message, data: result, error: result.verified ? undefined : { code: "not_verified", message: result.message } };
  }, {
    timeoutMs: 0,
    preview: async ({ kind, id, method }) => {
      const methods = kind === "engine" ? common.engines.get(id).installMethods : ((await common.environment.components()).find((item) => item.id === id)?.install ?? []);
      const found = methods.find((item) => item.id === method);
      return { summary: `${found?.title ?? method}${found?.command?.elevated ? ". Windows will ask for administrator rights." : ""}`, command: found?.command && [found.command.command, ...found.command.args].join(" ") };
    },
  });

  add("project_create", "Create project", "Create and open a new game project.", ["system", "execute"], schema({ engine: text("Engine id."), parent: text("Absolute path of the folder that will contain the project folder."), name: text("Project name. Also the folder name."), template: text("Template id from project_templates or the engine."), installId: text("Engine install id. Default: the newest."), brief: text("What the game is, in the user's words. Saved as project context.") }, ["engine", "parent", "name"]), (input) => common.projects.create(input), { timeoutMs: 0, core: !common.projects.current });

  add("project_templates", "List project templates", "Templates for new projects.", ["read"], schema({ engine: text("Engine id.") }), ({ engine }) => common.projects.templates(engine).map(({ id, engine: owner, title, description }) => ({ id, engine: owner, title, description })));

  // -- Runs -------------------------------------------------------------------------------------

  add("run_list", "List runs", "Games, editors, builds and tools that run or ran in this session.", ["read"], schema(), () => common.runs.list().map(({ diagnostics, ...info }) => ({ ...info, errors: diagnostics.filter((item) => item.severity === "error").length })));
  add("run_status", "Run status", "State of a run, its reported errors, and whether the game is connected for live inspection.", ["read"], schema({ id: text("Run id.") }, ["id"]), ({ id }) => {
    const { diagnostics, ...info } = common.runs.info(id);
    return { ok: true, data: { ...info, bridgeConnected: common.bridge.connections().some((link) => link.runId === id) }, diagnostics };
  }, { core: true });
  add("run_logs", "Read run output", "Output of a run, newest lines last. Pass `next` back as `since` to read only new lines.", ["read"], schema({ id: text("Run id."), since: { type: "integer" }, limit: { type: "integer", default: 100, maximum: 2000 }, filter: text("Only lines that contain this text.") }, ["id"]), ({ id, ...options }) => {
    const { lines, next, omitted } = common.runs.logs(id, options);
    return { ok: true, data: { next, omitted }, content: [{ type: "text", text: lines.map((line) => line.text).join("\n") || "(no output)" }] };
  }, { core: true });
  add("run_stop", "Stop run", "Stop a game, editor or build that Common started.", ["live"], schema({ id: text("Run id.") }, ["id"]), async ({ id }) => {
    const { diagnostics: _diagnostics, ...info } = await common.runs.stop(id);
    return info;
  }, { core: true });

  // -- Memory -----------------------------------------------------------------------------------

  const list = Object.entries(CONTEXT_DOCUMENTS).map(([id, entry]) => `${id}: ${entry.purpose}`).join(" ");
  add("context_read", "Read project context", `Read a project context document. ${list}`, ["read"], schema({ document: { type: "string", enum: documents } }, ["document"]), async ({ document }) => ({ ok: true, content: [{ type: "text", text: (await common.projects.readContext(document as ContextDocument)) || "(empty)" }] }), { requiresProject: true });
  add("context_write", "Update project context", `Record lasting knowledge about the project for later sessions. ${list}`, ["notes"], schema({ document: { type: "string", enum: documents }, content: text("Markdown."), mode: { type: "string", enum: ["append", "replace"], default: "append" } }, ["document", "content"]), async ({ document, content, mode }) => {
    await common.projects.writeContext(document, content, mode === "append");
    return { ok: true, summary: `Updated ${document}` };
  }, { core: true, requiresProject: true });
  add("task_list", "List tasks", "The project's task list.", ["read"], schema(), () => common.projects.tasks(), { requiresProject: true });
  add("task_save", "Save task", "Create a task, or change one by id. The user sees this list, so keep titles meaningful.", ["notes"], schema({ id: text("Leave out to create a task."), title: text("Short and specific."), status: { type: "string", enum: ["todo", "doing", "done", "dropped"] }, notes: text("Details, findings or what is left.") }), (input) => common.projects.saveTask(input), { core: true, requiresProject: true });

  // -- Changes ----------------------------------------------------------------------------------

  add("changes_list", "List unreviewed changes", "Files changed since the user last accepted changes, and recent checkpoints.", ["read"], schema(), () => {
    const { history } = common.projects.require();
    return { pending: history.pending(), checkpoints: history.list(15).map(({ id, label, createdAt, origin, changed }) => ({ id, label, createdAt, origin, files: changed.length })) };
  }, { requiresProject: true });

  add("image_save", "Save screenshot", "Take a screenshot of the running game and store it under a name, to compare against later.", ["read", "notes"], schema({ name: text("File name without extension, e.g. menu-before.") }, ["name"]), async ({ name }, context) => {
    const shot = await common.engines.run("live_screenshot", { maxWidth: 1280 }, context);
    const image = shot.content?.find((part) => part.type === "image");
    if (!image || image.type !== "image") return shot;
    const file = await common.projects.saveCapture(`${name}.${image.mimeType === "image/jpeg" ? "jpg" : "png"}`, Buffer.from(image.data, "base64"));
    return { ok: true, summary: `Saved ${file}`, data: { path: file }, content: [image] };
  }, { requiresProject: true });
  add("image_compare", "Compare images", "Compare two PNG captures pixel by pixel. Returns the changed share and an image that marks the differences.", ["read"], schema({ before: text("Capture file name."), after: text("Capture file name."), threshold: { type: "number", default: 0.1, minimum: 0, maximum: 1 } }, ["before", "after"]), async ({ before, after, threshold }) => {
    const { image, ...data } = compareImages(await common.projects.readCapture(before), await common.projects.readCapture(after), threshold);
    return { ok: true, summary: `${data.changedPercent}% of the pixels changed`, data, content: [{ type: "image", mimeType: "image/png", data: image.toString("base64"), caption: "Differences" }] };
  }, { requiresProject: true });

  // -- Skills -----------------------------------------------------------------------------------

  add("skill_list", "List skills", "Skills with their engine, version range and validation state.", ["read"], schema(), async () => (await common.skills.list()).map(({ name, description, version, engine, engineVersions, origin, compatibility, validation, diagnostics }) => ({ name, description, version, engine, engineVersions, origin, compatibility, validation, problems: diagnostics.map((item) => item.message) })));
  add("skill_read", "Read skill", "Read a skill's instructions, or one of its extra files.", ["read"], schema({ name: text("Skill name."), file: text("Extra file inside the skill.") }, ["name"]), async ({ name, file }) => {
    const { skill, content } = await common.skills.read(name, file);
    const warning = skill.compatibility === "untested-version" ? `Written for engine versions ${skill.engineVersions}. Verify API details with engine_api_lookup.\n\n` : "";
    return { ok: true, content: [{ type: "text", text: `${warning}${content}${skill.files.length && !file ? `\n\nExtra files: ${skill.files.join(", ")}` : ""}` }] };
  }, { core: true });
  add("skill_save", "Save skill", "Create or update a skill: reusable, engine-specific instructions for future sessions. Read the skill 'extend-common' first. Use scope 'project' unless it helps every project.", ["notes", "destructive"], schema({
    meta: schema({ name: text("Lower-case with hyphens."), description: text("When to use it."), version: text("Semantic version."), engine: text("Engine id."), engineVersions: text("Semver range, e.g. >=4.2 <5."), tags: { type: "array", items: { type: "string" } }, sources: { type: "array", items: schema({ title: text("Title."), url: text("Official documentation or source.") }, ["title", "url"]) }, symbols: { type: "array", items: { type: "string" }, description: "Engine API symbols the skill relies on, for validation." } }, ["name", "description", "version"]),
    body: text("Markdown instructions."),
    scope: { type: "string", enum: ["project", "user"], default: "project" },
    files: { type: "object", additionalProperties: { type: "string" }, description: "Extra files by relative path." },
  }, ["meta", "body"]), async (input) => {
    const skill = await common.skills.save(input);
    return { ok: true, summary: `Saved skill ${skill.name} ${skill.version}`, data: { dir: skill.dir } };
  }, { preview: async ({ meta, body }) => ({ summary: `Save skill ${meta.name}`, files: [{ path: `${meta.name}/SKILL.md`, before: await common.skills.read(meta.name).then((item) => item.content, () => null), after: body }] }) });
  add("skill_validate", "Validate skill", "Check a skill's API symbols against the engine version that is installed.", ["read"], schema({ name: text("Skill name.") }, ["name"]), async ({ name }, context) => {
    const result = await common.skills.validate(name, context.signal);
    return { ok: true, summary: result.passed ? `All ${result.checked} symbols exist in ${result.engineVersion}` : `${result.missing.length} of ${result.checked} symbols are missing in ${result.engineVersion}`, data: result };
  }, { timeoutMs: 300_000 });

  // -- Extending Common -------------------------------------------------------------------------

  add("plugin_list", "List plugins", "Installed plugins with status, problems and what they provide.", ["read"], schema(), () => common.plugins.list().map(({ id, name, version, status, description, contributes, diagnostics }) => ({ id, name, version, status, description, contributes, problems: diagnostics.map((item) => item.message) })));
  add("plugin_create", "Create plugin", "Create a plugin from a template inside the open project at .common/plugins/<id>. Edit it with the file tools, check it with plugin_check, then activate it with plugin_install.", ["write"], schema({ id: text("Publisher-qualified id, e.g. studio.level-tools."), name: text("Display name."), description: text("What it does."), template: { type: "string", enum: ["node", "python", "declarative"], default: "node" } }, ["id", "name", "description"]), async (input) => {
    const project = common.projects.require();
    const relative = `.common/plugins/${input.id}`;
    const files = await scaffoldPlugin(input);
    if (await project.files.exists(relative)) throw new CommonError("already_exists", `${relative} already exists`);
    for (const [name, content] of Object.entries(files)) await project.files.write(`${relative}/${name}`, content);
    return { ok: true, summary: `Created ${relative}`, data: { dir: relative, files: Object.keys(files) } };
  }, { requiresProject: true });
  add("plugin_check", "Check plugin", "Validate a plugin folder: manifest, file references and tool schemas.", ["read"], schema({ dir: text("Plugin folder, relative to the project or absolute.") }, ["dir"]), async ({ dir }) => {
    const folder = path.resolve(common.projects.current?.ref.root ?? ".", dir);
    const manifest = await readManifest(folder);
    const diagnostics = checkManifest(manifest, folder);
    for (const tool of manifest.contributes?.tools ?? []) {
      const problem = schemaProblem(tool.inputSchema);
      if (problem) diagnostics.push({ severity: "error", message: `Tool ${tool.id}: invalid input schema: ${problem}` });
    }
    const ok = !diagnostics.some((item) => item.severity === "error");
    return { ok, summary: ok ? `${manifest.name} ${manifest.version} is valid` : undefined, diagnostics, error: ok ? undefined : { code: "invalid_manifest", message: `${diagnostics.length} problems` } };
  });
  add("plugin_install", "Install plugin", "Install a plugin from a folder, Git address, .commonplugin file or 'registry:<id>'. The user sees and approves its permissions. Folders are linked and reload when files change.", ["system"], schema({ location: text("Folder relative to the project, absolute path, Git address, or registry:<id>."), ref: text("Git branch or tag.") }, ["location"]), async ({ location, ref }) => {
    const local = path.resolve(common.projects.current?.ref.root ?? ".", location);
    const isLocal = !/^(registry:|git@|\w+:\/\/)/.test(location) && (await fs.stat(local).catch(() => null));
    const info = await common.plugins.install(isLocal ? local : location, { ref });
    // Permissions of a remote plugin are only known after the download, so they need their own approval.
    const approved = isLocal ? await common.plugins.approve(info.id) : info;
    return { ok: approved.status !== "invalid" && approved.status !== "faulted", summary: approved.status === "needs-approval" ? `${approved.name} was downloaded. The user must approve its permissions under Plugins before it runs.` : `${approved.name} is ${approved.status}`, data: { id: approved.id, status: approved.status, tools: approved.contributes.tools }, diagnostics: approved.diagnostics, error: approved.status === "faulted" || approved.status === "invalid" ? { code: "plugin_failed", message: approved.diagnostics.map((item) => item.message).join("; ") } : undefined };
  }, {
    timeoutMs: 180_000,
    preview: async ({ location }) => {
      const local = path.resolve(common.projects.current?.ref.root ?? ".", location);
      const manifest = await readManifest(local).catch(() => null);
      if (!manifest) return { summary: `Download the plugin from ${location}. It stays off until you approve its permissions.` };
      const { describePermissions } = await import("./manifest.ts");
      return { summary: `${manifest.name} ${manifest.version}: ${manifest.description}\nPermissions:\n${describePermissions(manifest).map((item) => `- ${item.text}`).join("\n") || "- none"}` };
    },
  });

  add("workflow_run", "Run workflow", "Run a declared workflow. Each step follows the usual permission rules.", ["read"], schema({ id: text("Workflow id."), input: { type: "object", additionalProperties: true } }, ["id"]), async ({ id, input }, context) => {
    const run = await common.workflows.run(id, input ?? {}, context.origin, { sessionId: context.sessionId, signal: context.signal, parent: context.callId });
    return { ok: run.ok, data: run, error: run.ok ? undefined : { code: "workflow_failed", message: run.steps.find((step) => !step.ok)?.error ?? "A step failed" } };
  }, { timeoutMs: 0 });

  return tools;
}
