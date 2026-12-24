# Plugin protocol 1.0

For plugins with `"runtime": { "type": "process" }`, in any language. Node.js plugins get the same protocol from the SDK.

Common starts the program and exchanges JSON-RPC 2.0 messages, one per line, in UTF-8. Messages for the plugin arrive on stdin, answers and requests of the plugin go to stdout. stderr goes to the plugin's log. Both sides may send requests at any time and in parallel, and each side numbers its own requests. The types are in [types.ts](../packages/sdk/src/types.ts).

## Common to plugin

| Method | Parameters | Result |
| --- | --- | --- |
| `initialize` | `{ apiVersion, pluginId, pluginDir, dataDir }` | `{ tools?, engines?, providers?, environment? }`: descriptions of what the plugin adds. `environment` is a boolean. |
| `tool/call` | `{ tool, input, context }` | `ToolResult` |
| `tool/preview` | `{ tool, input, context }` | `ToolPreview` or null. Must not change anything. |
| `engine/discover` | `{ engine, context }` | `EngineInstall[]` |
| `engine/detect` | `{ engine, dir, context }` | `EngineProjectInfo` or null |
| `engine/create` | `{ engine, input: { dir, name, template? }, context }` | `OpResult` |
| `engine/op` | `{ engine, op, input, context }` | `OpResult` |
| `provider/models` | `{ provider, context }` | `ModelInfo[]` |
| `provider/stream` | `{ provider, streamId, request, context }` | `ModelResponse`. Send `provider/delta` notifications meanwhile. |
| `environment/scan` | `{ context }` | `EnvironmentComponent[]` |
| `event` (notification) | `{ type, payload }` | Only types listed in the manifest's `events` |
| `shutdown` | | null. End the process after answering. |

`context` holds `callId`, and where they apply `project`, `install` and `bridgeEndpoint`. The input of a tool was already checked against its schema.

`$/cancel` with `{ id }` is a notification in both directions: the result of that request is no longer needed.

## Plugin to Common

Notifications: `host/log { level, message }`, `host/emit { event, payload }`, `host/progress { callId, message, fraction? }`, `provider/delta { streamId, delta }`.

| Request | Parameters | Permission |
| --- | --- | --- |
| `host/config` | | |
| `host/storage.get`, `host/storage.set` | `{ key, value? }` | |
| `host/secret` | `{ name }` | `secrets` |
| `host/files.read`, `host/files.readBase64`, `host/files.exists` | `{ path }` | `files: "read"` |
| `host/files.list` | `{ glob?, limit? }` | `files: "read"` |
| `host/files.search` | `{ pattern, glob?, regex?, caseSensitive?, limit? }` | `files: "read"` |
| `host/files.write` | `{ path, content }` | `files: "write"` |
| `host/files.writeBase64` | `{ path, data }` | `files: "write"` |
| `host/files.remove` | `{ path }` | `files: "write"` |
| `host/files.move` | `{ from, to }` | `files: "write"` |
| `host/exec` | `{ command, args, options: { cwd?, env?, input?, timeoutMs? } }` | `process` |
| `host/tools.call` | `{ tool, input }` | `tools` |
| `host/bridge` | `{ method, params }` | `bridge` |

Project files can only be changed while a tool of the plugin runs, so that every change belongs to an approved call and a checkpoint.

## Errors

Problems that a user or an agent can act on are results: `{ "ok": false, "error": { "code", "message", "hint" } }`. JSON-RPC errors are for faults. Common's own errors carry `data: { code, hint }`.
