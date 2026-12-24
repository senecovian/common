import type { Effect, JsonSchema } from "./types.ts";

/**
 * Standard engine operations. Common exposes each one as the tool `engine_<op>` when the open
 * project's adapter supports it, so agents use one vocabulary across engines. Anything that does
 * not fit belongs in an engine-specific tool from the same plugin.
 */
export interface EngineOpDefinition {
  title: string;
  description: string;
  inputSchema: JsonSchema;
  effects: Effect[];
  /** Served by Common over the bridge unless the adapter implements it itself. */
  bridgeMethod?: string;
  timeoutMs?: number;
  core?: boolean;
}

const object = (properties: Record<string, unknown> = {}, required: string[] = []): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });
const target = str("Node path or object id as returned by engine_live_tree.");

export const ENGINE_OPS = {
  project_inspect: {
    title: "Inspect project",
    description: "Structured overview of the project: settings, scenes, languages, targets and configured inputs. Start here on an unfamiliar project.",
    inputSchema: object(),
    effects: ["read"],
    core: true,
  },
  project_configure: {
    title: "Change project settings",
    description: "Set engine project settings by key. Keys use the engine's own names. Returns the previous values.",
    inputSchema: object({ settings: { type: "object", description: "Setting key to new value. null removes the setting.", additionalProperties: true } }, ["settings"]),
    effects: ["write"],
  },
  editor_open: {
    title: "Open engine editor",
    description: "Open the project in the engine's own editor, with the Common bridge when the engine supports it.",
    inputSchema: object({ path: str("Scene or asset to open, relative to the project.") }),
    effects: ["execute"],
  },
  game_run: {
    title: "Run game",
    description: "Start the game for testing and return a run id. Read output with run_logs, inspect it with the engine_live_* tools, stop it with run_stop.",
    inputSchema: object({
      scene: str("Scene or map to start. Default: the project's main scene."),
      headless: { type: "boolean", description: "Run without a window when the engine supports it." },
      args: { type: "array", items: { type: "string" }, description: "Extra command line arguments." },
    }),
    effects: ["execute"],
    core: true,
  },
  project_build: {
    title: "Build or package",
    description: "Build or package the game for a target. Compiler and engine errors come back as diagnostics.",
    inputSchema: object({
      target: str("Platform or export preset. engine_project_inspect lists the valid ones."),
      configuration: { type: "string", enum: ["debug", "release"], default: "debug" },
      output: str("Output folder relative to the project. Default: build/<target>."),
    }),
    effects: ["execute", "write"],
    timeoutMs: 0,
  },
  assets_import: {
    title: "Import or compile assets",
    description: "Run the engine's import or asset compile step so new or changed source assets become usable.",
    inputSchema: object({ paths: { type: "array", items: { type: "string" }, description: "Limit to these files when the engine can." } }),
    effects: ["execute", "write"],
    timeoutMs: 0,
  },
  script_validate: {
    title: "Check scripts",
    description: "Compile or parse game code without running the game. Run it after every code change. Returns diagnostics with file and line.",
    inputSchema: object({ paths: { type: "array", items: { type: "string" }, description: "Limit to these files when the engine can." } }),
    effects: ["read", "execute"],
    timeoutMs: 0,
    core: true,
  },
  scene_read: {
    title: "Read scene",
    description: "Object tree of a saved scene or map with types and non-default properties.",
    inputSchema: object({ path: str("Scene path relative to the project."), depth: { type: "integer", minimum: 1, description: "Limit tree depth." } }, ["path"]),
    effects: ["read"],
    core: true,
  },
  scene_edit: {
    title: "Edit scene",
    description:
      "Apply an ordered list of edits to a saved scene through the engine's own serializer. Nothing is saved if one edit fails. Creates the scene when `create` is given.",
    inputSchema: object(
      {
        path: str("Scene path relative to the project."),
        create: { type: "object", description: "Create the scene with this root.", properties: { type: { type: "string" }, name: { type: "string" } }, required: ["type", "name"] },
        operations: {
          type: "array",
          items: {
            type: "object",
            properties: {
              op: { type: "string", enum: ["add", "remove", "set", "move", "instance", "attach_script", "connect"] },
              target: str("Object the edit applies to. For add and instance: the parent."),
              type: str("Class to create, for add."),
              name: str("Name of the new object."),
              properties: { type: "object", additionalProperties: true, description: "Property values. Use the engine's text form for vectors and resources." },
              source: str("Scene or script path, for instance and attach_script."),
              parent: str("New parent, for move."),
              signal: str("Signal or event name, for connect."),
              receiver: str("Receiving object, for connect."),
              method: str("Receiving method, for connect."),
            },
            required: ["op"],
          },
        },
      },
      ["path", "operations"],
    ),
    effects: ["write", "execute"],
    core: true,
  },
  tests_run: {
    title: "Run game tests",
    description: "Run the project's automated tests with the engine's test runner.",
    inputSchema: object({ filter: str("Test name filter.") }),
    effects: ["execute"],
    timeoutMs: 0,
  },
  api_lookup: {
    title: "Look up engine API",
    description:
      "Look up a class, method or property in the API of the installed engine version. Use it before writing code against an API you are not certain about.",
    inputSchema: object({ symbol: str("Class or Class.member, e.g. CharacterBody3D.move_and_slide. Case-insensitive."), limit: { type: "integer", default: 20 } }, ["symbol"]),
    effects: ["read"],
    core: true,
  },
  script_exec: {
    title: "Run script in engine",
    description: "Run code inside the engine's scripting environment, for work no other tool covers. It can change anything in the project.",
    inputSchema: object({ code: str("Source in the engine's editor scripting language.") }, ["code"]),
    effects: ["execute", "write"],
  },
  live_tree: {
    title: "Live object tree",
    description: "Object tree of the running game.",
    inputSchema: object({ root: target, depth: { type: "integer", default: 4 } }),
    effects: ["read"],
    bridgeMethod: "scene.tree",
  },
  live_get: {
    title: "Read live object",
    description: "Properties of an object in the running game.",
    inputSchema: object({ target, properties: { type: "array", items: { type: "string" }, description: "Only these properties." } }, ["target"]),
    effects: ["read"],
    bridgeMethod: "object.get",
  },
  live_set: {
    title: "Change live object",
    description: "Set properties on an object in the running game. The change is lost when the game stops.",
    inputSchema: object({ target, properties: { type: "object", additionalProperties: true } }, ["target", "properties"]),
    effects: ["live"],
    bridgeMethod: "object.set",
  },
  live_call: {
    title: "Call live method",
    description: "Call a method on an object in the running game and return its result.",
    inputSchema: object({ target, method: str("Method name."), args: { type: "array" } }, ["target", "method"]),
    effects: ["live", "execute"],
    bridgeMethod: "object.call",
  },
  live_screenshot: {
    title: "Screenshot game",
    description: "Image of what the running game renders. Use it to check visual work.",
    inputSchema: object({ maxWidth: { type: "integer", default: 1024 } }),
    effects: ["read"],
    bridgeMethod: "view.capture",
    core: true,
  },
  live_input: {
    title: "Send game input",
    description: "Play the running game: an ordered list of input events with optional waits between them.",
    inputSchema: object(
      {
        events: {
          type: "array",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["key", "mouse_button", "mouse_move", "action", "text", "wait"] },
              key: str("Key name such as W, 1, Space, Enter, Escape, Up, Ctrl or Shift."),
              action: str("Named input action from the project settings."),
              button: { type: "string", enum: ["left", "right", "middle"] },
              x: { type: "number", description: "Viewport pixels." },
              y: { type: "number", description: "Viewport pixels." },
              pressed: { type: "boolean", description: "true press, false release. Omit for press and release." },
              durationMs: { type: "integer", description: "Hold time before release, or the wait time." },
              text: { type: "string" },
            },
            required: ["type"],
          },
        },
      },
      ["events"],
    ),
    effects: ["live"],
    bridgeMethod: "input.send",
    core: true,
  },
  live_metrics: {
    title: "Live performance",
    description: "Performance counters of the running game: frame rate, frame time, memory, draw calls, object counts.",
    inputSchema: object(),
    effects: ["read"],
    bridgeMethod: "metrics.get",
  },
  live_eval: {
    title: "Evaluate in game",
    description: "Evaluate an expression or script in the running game.",
    inputSchema: object({ code: str("Source in the engine's runtime scripting language.") }, ["code"]),
    effects: ["live", "execute"],
    bridgeMethod: "script.eval",
  },
} satisfies Record<string, EngineOpDefinition>;

export type EngineOpId = keyof typeof ENGINE_OPS;
