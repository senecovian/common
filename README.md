# Common

Common is a development environment for making games with AI on the engine of your choice: Unity, Unreal, Godot, O3DE, Source, Source 2, s&box, or any other through a plugin. You direct, the AI does the technical work, and you can review, change or undo everything it does.

Common is not an engine. It operates the engines you install, and finished games do not need Common or AI.

> **State:** version 0.1.0 builds on Windows, and the packaged app was started and checked by hand. No game has been built or run through an engine integration yet, and there are no automated tests. Expect problems there. [docs/engines.md](docs/engines.md) lists what each engine integration covers.

<img width="1442" height="901" alt="image" src="https://github.com/user-attachments/assets/907f974e-c227-4865-abd7-9aa3e5d38b25" />

## Example screenshot of game made with Common
<img width="1919" height="1079" alt="image" src="https://github.com/user-attachments/assets/974a8803-ad00-4549-879c-6b8561134184" />

## Start from source

You need [Node.js 26](https://nodejs.org/en/download) or later.

```sh
npm install
npm run typecheck
npm run dev                 # desktop app
npm run common -- --help    # command line
```

Connect an AI provider under Settings, AI:

- Anthropic:

  ```sh
  ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
  ```
- OpenAI, OpenRouter or a compatible service: enter the key in the settings.
- Ollama or LM Studio: start them. No key is needed, and nothing leaves your computer.

## Make an installer

```sh
npm run dist
```

This builds for the platform it runs on and writes to `release/`. The installer brings its own Node.js. Signing is not configured, so Windows and macOS warn about an unknown publisher until you add a certificate to `electron-builder.yml`.

## What it does

- **Projects:** recommends an engine, installs engines and compilers after asking, creates projects, keeps a brief, decisions and tasks that every AI session reads.
- **Work:** code editor, scene inspection, live game view, output, problems, terminal, performance, Git, builds and publishing.
- **Control:** four permission modes, rules for single tools, previews before changes, review per file, checkpoints and undo.
- **AI:** any provider and model, reasoning levels, automatic context compaction, tools that are loaded when needed.
- **Extension:** engines, providers, tools, skills, panels, templates and workflows are plugins. Common's own integrations use the same interface.

## Not included yet

- No step debugger and no language server in the editor. Use the IDE of the engine for breakpoints and completion.
- No public plugin registry. Common reads any registry in the [documented format](docs/plugin-sdk.md#registries), but none is hosted.
- Desktop apps update by installing the new version.

## Documentation

| | |
| --- | --- |
| [Architecture](docs/architecture.md) | Parts, processes and data |
| [Engines](docs/engines.md) | What each integration supports |
| [Plugin SDK](docs/plugin-sdk.md) | Make tools, engines, providers and panels |
| [Plugin protocol](docs/plugin-protocol.md) | Plugins in any language |
| [Bridge protocol](docs/bridge-protocol.md) | Connect a running game or editor |
| [Skills](docs/skills.md) | Teach the AI about an engine |
| [API](docs/api.md) | JSON-RPC, command line and MCP |
| [Security](docs/security.md) | Permissions, isolation and their limits |
| [Dependencies](docs/dependencies.md) | Why each library was chosen, and licenses |

## License

Copyright 2026 senecovian. Licensed under [Apache-2.0](LICENSE). Engines and external tools have their own licenses.
