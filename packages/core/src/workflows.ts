import type { JsonObject, Workflow } from "@common/sdk";
import type { EventBus } from "./events.ts";
import type { Origin } from "./permissions.ts";
import type { PluginManager } from "./plugins.ts";
import { fillDeep } from "./tools.ts";
import type { ToolOutcome, ToolRegistry } from "./tools.ts";
import { validateSchema } from "./schema.ts";
import { CommonError, newId } from "./util.ts";

export interface WorkflowRun {
  id: string;
  workflow: string;
  ok: boolean;
  steps: { id: string; tool: string; ok: boolean; summary?: string; error?: string }[];
}

/** Runs the tool sequences that plugins declare. Every step passes the usual permission checks. */
export class WorkflowService {
  #plugins: PluginManager;
  #tools: ToolRegistry;
  #events: EventBus;

  constructor(options: { plugins: PluginManager; tools: ToolRegistry; events: EventBus }) {
    this.#plugins = options.plugins;
    this.#tools = options.tools;
    this.#events = options.events;
  }

  list(): (Workflow & { plugin: string })[] {
    return this.#plugins.active().flatMap((plugin) => (plugin.manifest.contributes?.workflows ?? []).map((workflow) => ({ ...workflow, plugin: plugin.id })));
  }

  async run(id: string, input: JsonObject, origin: Origin, options: { sessionId?: string; signal?: AbortSignal; parent?: string } = {}): Promise<WorkflowRun> {
    const workflow = this.list().find((candidate) => candidate.id === id);
    if (!workflow) throw new CommonError("unknown_workflow", `There is no workflow ${id}`);
    const problems = validateSchema(workflow.inputSchema ?? { type: "object" }, input);
    if (problems.length) throw new CommonError("invalid_input", problems.join("; "));
    const run: WorkflowRun = { id: newId("wf"), workflow: id, ok: true, steps: [] };
    const results: Record<string, ToolOutcome> = {};
    for (const step of workflow.steps) {
      this.#events.emit("workflow.step", { run: run.id, workflow: id, step: step.id });
      const result = await this.#tools.call({ tool: step.tool, input: fillDeep(step.input ?? {}, { input, steps: results }), origin, ...options });
      results[step.id] = result;
      run.steps.push({ id: step.id, tool: step.tool, ok: result.ok, summary: result.summary, error: result.error?.message });
      if (!result.ok && !step.optional) {
        run.ok = false;
        break;
      }
    }
    this.#events.emit("workflow.finished", run);
    return run;
  }
}
