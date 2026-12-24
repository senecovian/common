---
name: extend-common
description: Add tools, plugins, engine integrations or skills to Common when the existing ones are not enough.
version: 1.0.0
tags: [plugin, tool, skill, mcp]
sources:
  - title: Understanding JSON Schema
    url: https://json-schema.org/understanding-json-schema/
---

# Extending Common

Pick the smallest thing that solves the need:

| Need | Use |
| --- | --- |
| Knowledge or a procedure | A skill (`skill_save`) |
| One command line program or web request as a tool | A declarative plugin, no code |
| Logic, project files or several steps | A Node plugin in TypeScript |
| An existing library in another language | A process plugin, for example Python |
| An existing MCP server | A plugin with `runtime.type: "mcp"` |

## Make a plugin

1. `plugin_create` with a template (`declarative`, `node` or `python`). It appears in `.common/plugins/<id>`.
2. Edit the files with the file tools.
3. `plugin_check` on the folder. Fix every error.
4. `plugin_install` with the folder. The user approves the permissions. After that, changes to the files reload it.
5. Call each new tool with `tool_use` and check the result, also with bad input. `plugin_list` shows start errors.

## Rules for tools

- `effects` decides when the user is asked. Declare everything the tool can do: `read`, `write`, `execute`, `network`, `live`, `destructive`, `system`, `publish`. A missing effect breaks the user's trust.
- Declare only the permissions the plugin needs, and name programs and hosts instead of `*`.
- Write the description for an agent: what it does, when to use it, what it returns.
- Close input schemas with `additionalProperties: false` and give limits.
- Return `{ ok, summary, data, diagnostics, error }`. Errors have a stable `code` and a `hint` that says what to do next.
- Add `preview` to tools that change things, so that the user sees the change before approving.
- Change project files only through `ctx.host.files`, or checkpoints and undo do not cover the change.
- Never store credentials in files. Declare them in `permissions.secrets` and read them with `ctx.host.secret(name)`.

A Node tool:

```ts
import { definePlugin, defineTool, success } from "@common/sdk";

export default definePlugin({
  tools: [
    defineTool<{ glob: string }>({
      id: "level_count",
      title: "Count levels",
      description: "Count the level files that match a glob.",
      inputSchema: { type: "object", properties: { glob: { type: "string" } }, required: ["glob"], additionalProperties: false },
      effects: ["read"],
      requiresProject: true,
      async execute({ glob }, ctx) {
        const files = await ctx.host.files.list({ glob });
        return success({ count: files.length }, `${files.length} levels`);
      },
    }),
  ],
});
```

Node runs the TypeScript directly. Use only types that can be erased: no `enum`, no `namespace`, no parameter properties, and `import type` for types.

## Make a skill

- Write down only what is not obvious: pitfalls, version differences, the order of steps. Leave out what any developer knows.
- Set `engine` and `engineVersions` to what you checked, for example `>=4.4 <5`.
- List the API names the text depends on in `symbols`. `skill_validate` checks them against the installed engine. Run it after saving, and again when the engine is updated.
- Name the official pages you used in `sources`.
