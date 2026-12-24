# Plugin SDK

API version 1.0.0. The version follows semantic versioning: a plugin that asks for `"common": "^1.0.0"` works with every 1.x.

## Start

```sh
common plugin new studio.level-tools --template node    # or python, declarative
common plugin test level-tools                          # checks the manifest and runs *.test.ts
common plugin install ./level-tools                     # stays linked to the folder
common plugin approve studio.level-tools
common call level_tools_count '{"glob":"**/*.png"}'
```

While the plugin is installed from a folder, changes to its files reload it.

## Manifest

`common-plugin.json` describes the plugin. The [schema](../packages/sdk/schemas/common-plugin.schema.json) lists every field.

```json
{
  "manifestVersion": 1,
  "id": "studio.level-tools",
  "name": "Level tools",
  "version": "1.0.0",
  "description": "Checks and fixes levels.",
  "common": "^1.0.0",
  "runtime": { "type": "node", "main": "main.ts" },
  "dependencies": { "common.git": "^1.0.0" },
  "permissions": { "files": "write", "network": ["api.example.com"] },
  "events": ["project.opened"],
  "contributes": { "skills": ["skills/*"], "panels": [{ "id": "main", "title": "Levels", "entry": "panel/index.html" }] }
}
```

| `runtime.type` | For |
| --- | --- |
| `node` | TypeScript or JavaScript with the SDK, isolated |
| `process` | Any language, with the [plugin protocol](plugin-protocol.md) |
| `mcp` | An MCP server over `stdio` or `http`. Its tools become tools of Common. |
| `none` | Only declared content: commands and web requests as tools, skills, templates, workflows, panels |

| Permission | Allows |
| --- | --- |
| `files` | `read` or `write` project files through the host |
| `paths.read`, `paths.write` | Other folders. `$home`, `$appdata`, `$data`, `$plugin` and `$project` are replaced. |
| `process` | Programs to start: names, absolute paths, `$engine`, a glob such as `**/bin/tool*`, or `*` |
| `network` | Host names, `*.example.com` or `*` |
| `secrets` | Named credentials |
| `tools`, `bridge` | Call other tools, talk to running games |
| `nativeProcess` | Start programs directly instead of through the host. Avoid it: it bypasses the isolation. |

Ask for as little as possible. The user sees the list before the plugin runs.

A plugin can contribute `tools`, `skills`, `templates` (project templates), `workflows`, `panels`, `settings` (a JSON Schema that becomes a form), and in code also engines, AI providers and environment checks. A command for people is a tool: every tool appears in the command palette.

## Code

```ts
import { definePlugin, defineTool, success } from "@common/sdk";

export default definePlugin({
  activate(ctx) {},
  deactivate() {},
  onEvent(event, ctx) {},
  tools: [defineTool({ /* … */ })],
});
```

Node.js removes the types when it loads the file. Use only types that can be erased: no `enum`, no `namespace`, no parameter properties, and `import type` for types.

### Tools

| Field | Meaning |
| --- | --- |
| `id` | Unique, at most 64 letters, digits, `_` and `-`. Start with a prefix of your own. |
| `description` | For the AI: what it does, when to use it, what it returns |
| `inputSchema` | JSON Schema. Common checks the input before the call. |
| `effects` | Everything the tool can do. They decide when the user is asked. See [security.md](security.md). |
| `requiresProject`, `engine` | When the tool is offered |
| `timeoutMs` | 0 for no limit |
| `core` | Always in the prompt of the AI. Costs context in every session, so leave it out unless nearly every task needs the tool. |

Return `success(data, summary)` or `failure(code, message, hint)`. Put facts into `data`, one line for people into `summary`, and compiler messages into `diagnostics`. Add `preview` to tools that change something.

Change project files only through `ctx.host.files`. That is what makes review and undo work.

### Engines

`defineEngine` takes a descriptor (name, supported versions, `capabilities`, profile for the advisor, requirements and install methods) and these functions: `discover` finds installations, `detect` recognizes a project, `create` makes one, and `ops` implements the operations in [engine-ops.ts](../packages/sdk/src/engine-ops.ts).

Give every operation an honest level: `full`, `partial` with a note on the limits, or `none` with a note on what to do instead. For operations on the running game, set `via: "bridge"` and answer them with the [bridge protocol](bridge-protocol.md). Common then needs no code for them. The Godot plugin is a complete example.

### AI providers

`defineProvider` has `models(ctx)` and `stream(request, onDelta, ctx)`. Translate the request into the provider's format, report text as it arrives, and return the complete message. Keep data that must be replayed unchanged, such as signed reasoning, in the `native` field of the message. `plugins/provider-openai` is an example.

### Panels

A panel is an HTML page in a sandboxed frame. It loads its own files and nothing from the network.

```html
<link rel="stylesheet" href="/__common/panel.css" />
<script src="/__common/panel.js"></script>
<script type="module">
  const result = await common.callTool("level_tools_count", { glob: "**/*.png" });
  common.onEvent("progress", (event) => {});
</script>
```

It can call the tools of its own plugin and receives the events that the plugin sends with `ctx.host.emit(name, payload)`.

### Workflows

A workflow runs tools in order. Steps can use the input and earlier results, for example `"{{input.output}}"`. See `plugins/deploy`.

## Tests

`createTestHost(plugin, { files, config, secrets, host })` from `@common/sdk/testing` runs the plugin against a project in memory. See the Node template.

## Share

`common plugin pack <dir>` writes a `.commonplugin` file and prints its SHA-256. Users install it as a file, from a Git address, or from a registry.

### Registries

A registry is a JSON file at an address of your choice, in the format of [registry.schema.json](../registry/registry.schema.json). Users add the address in the plugin settings. Common checks the SHA-256 of each download against the index. That proves the file is the listed one, not that it is safe.
