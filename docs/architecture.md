# Architecture

```
 desktop (Electron)      command line        MCP clients, other programs
        │ WebSocket            │ in process            │ stdio, HTTP, WebSocket
        └──────────────┬───────┴───────────────────────┘
                 core (Node.js, no interface)
   tools · permissions · history · agent · skills · runs · bridge
        │ JSON-RPC over stdio             │ JSON-RPC over loopback TCP
   plugin processes                  running game or editor
        │ command line, editor scripts
      engines
```

| Package | Contents |
| --- | --- |
| `packages/sdk` | Public plugin API, protocol types, manifest schema, test host. Versioned on its own with semantic versioning. |
| `packages/core` | Everything Common does. No dependency on Electron or on any engine. |
| `packages/cli` | The `common` command. Runs the core in its own process. |
| `packages/desktop` | The Electron app. Runs the core as a child process. |
| `plugins` | Engine integrations, AI providers, Git, publishing and project tools. They use only the public SDK. |
| `templates` | Starting points for new plugins. |

## Decisions

- **The core has no interface.** The desktop app, the command line and other programs use the same API, so nothing works only with a window.
- **Everything is a tool.** Agents, people, plugins and MCP clients call the same tools through one pipeline: validate the input, decide permission, take a checkpoint, run, collect changes and problems, record.
- **Engines are plugins with fixed operations.** The core knows operations such as "read a scene", never an engine. A plugin states for each operation whether it is supported fully, partly or not at all. Unsupported operations are not offered to the AI.
- **Plugins are processes.** A crash stops one plugin. Common restarts it, and turns it off after repeated failures.
- **TypeScript runs directly.** Node.js removes the types, so plugins need no build step and reload when a file changes. Only the desktop interface and the release build are bundled.
- **Undo does not depend on Git.** Checkpoints are stored by content in `.common/history`. Git stays under your control.
- **Few tools in the prompt.** The AI sees a small core set and finds the rest by search. The prompt and the tool list of a session stay the same, which keeps provider caches valid.

## Files

| Place | Contents |
| --- | --- |
| `<project>/.common/` | Context documents, tasks, conversations, checkpoints, captures, and skills and plugins of the project |
| The Common data folder | Settings, plugins, skills and plugin data. `COMMON_HOME` changes the place. |
| System credential store | API keys. Never in a file. |

| Variable | Use |
| --- | --- |
| `COMMON_HOME` | Data folder |
| `COMMON_NODE` | Node.js program that runs plugins |
| `COMMON_RESOURCES` | Folder with `plugins` and `templates` |
| `COMMON_TOKEN` | Token of `common serve`. Random if not set. |
| `COMMON_SECRET_<NAME>` | Overrides a stored credential, for automation |
