# API

Three ways to use Common from other programs. All need Common's own rules: a person's calls run at once, calls of agents and MCP clients follow the permission mode.

## MCP server

`common mcp -p <project>` serves Common's tools over stdio, so another AI application can work on the project. Its calls have the origin `mcp` and follow the permission mode. Set the mode with `-m`, because nobody can answer questions there.

## Command line

`common --help` lists the commands. `--json` prints machine-readable output. The exit code is 0 on success. See `common tools` for the tools and `common call <tool> '<json>'` to run one.

## JSON-RPC service

```sh
common serve --port 7420
```

prints one line, `{"url":"http://127.0.0.1:7420","token":"…"}`. Set `COMMON_TOKEN` to choose the token.

- `POST /rpc`: one JSON-RPC 2.0 request
- `GET /ws`: WebSocket with requests in parallel, and events as notifications `event` with `{ type, time, payload }`
- `GET /health`: the list of methods

Every request needs the header `Authorization: Bearer <token>`. Requests from web pages are refused. **The token gives full control as the person**, including answers to approvals. Do not give it to an agent. Use the MCP server for that.

```sh
curl -s http://127.0.0.1:7420/rpc -H "Authorization: Bearer $COMMON_TOKEN" -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools.call","params":{"tool":"engine_project_inspect","input":{}}}'
```

### Methods

Parameters and results are defined in [api.ts](../packages/core/src/api.ts).

| Group | Methods |
| --- | --- |
| `app` | `app.state` |
| `settings` | `settings.update` |
| `project` | `project.open`, `project.close`, `project.create`, `project.forget`, `project.templates`, `project.selectInstall`, `project.capabilities` |
| `files` | `files.tree`, `files.read`, `files.write`, `files.import`, `files.list`, `files.search` |
| `review` | `review.pending`, `review.diff`, `review.image`, `review.accept`, `review.reject` |
| `history` | `history.list`, `history.diff`, `history.restore`, `history.undo` |
| `approvals` | `approvals.list`, `approvals.answer` |
| `permissions` | `permissions.set` |
| `tools` | `tools.list`, `tools.call`, `tools.cancel`, `tools.activity` |
| `runs` | `runs.list`, `runs.logs`, `runs.stop` |
| `bridge` | `bridge.connections`, `bridge.call` |
| `engines` | `engines.list`, `engines.installs`, `engines.advise`, `engines.capabilities` |
| `environment` | `environment.components`, `environment.engines`, `environment.install` |
| `plugins` | `plugins.list`, `plugins.search`, `plugins.install`, `plugins.approve`, `plugins.setEnabled`, `plugins.configure`, `plugins.update`, `plugins.restart`, `plugins.uninstall`, `plugins.panelFile`, `plugins.panelCall` |
| `skills` | `skills.list`, `skills.read`, `skills.save`, `skills.remove`, `skills.install`, `skills.update`, `skills.validate` |
| `providers` | `providers.list`, `providers.models` |
| `secrets` | `secrets.list`, `secrets.set`, `secrets.remove` |
| `agent` | `agent.suggestModel`, `agent.sessions`, `agent.create`, `agent.get`, `agent.send`, `agent.stop`, `agent.resume`, `agent.configure`, `agent.remove` |
| `context` | `context.read`, `context.write` |
| `tasks` | `tasks.list`, `tasks.save`, `tasks.delete` |
| `captures` | `captures.list`, `captures.read`, `captures.compare` |
| `workflows` | `workflows.list`, `workflows.run` |
| `terminal` | `terminal.open`, `terminal.write`, `terminal.resize`, `terminal.close` |

### Events

`agent.delta`, `agent.item`, `agent.status`, `agent.sessions`, `approval.requested`, `approval.resolved`, `bridge.connected`, `bridge.disconnected`, `captures.changed`, `checkpoint.created`, `context.changed`, `engines.discovered`, `environment.changed`, `files.changed`, `permissions.changed`, `plugin.log`, `plugin.reloaded`, `plugins.changed`, `project.opened`, `project.closed`, `review.changed`, `run.started`, `run.output`, `run.finished`, `settings.changed`, `skills.changed`, `tasks.changed`, `terminal.data`, `terminal.exit`, `tool.started`, `tool.updated`, `tool.finished`. Events of a plugin are named `plugin.<id>.<event>`.
