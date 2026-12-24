# Security

## What the AI may do

Every tool declares its effects: `read`, `notes`, `write`, `live`, `execute`, `network`, `system`, `publish`, `destructive`. The mode decides which effects need your approval.

| Mode | Without asking | Otherwise |
| --- | --- | --- |
| Observe | read | refused |
| Ask first | read, notes | asks |
| Edit freely | also write, live | asks |
| Autonomous | also execute, network | asks |

Rules for single tools come before the mode. Shell commands count as destructive, because Common cannot know what they do, so they ask in every mode unless a rule allows them. If nobody can answer, as in scripts, a request that needs approval is refused.

Autonomous mode runs game code and build scripts that the AI wrote, with your rights. The history covers project files only. It cannot undo what a program did elsewhere.

## Plugins

Nothing runs before you approve the permissions in the manifest. An update that asks for more needs a new approval.

| Runtime | What enforces the permissions |
| --- | --- |
| `node` | A separate process with the Node.js permission model, plus Common's checks on every host call |
| `process`, `mcp` over stdio | Only the checks on host calls. The program itself has your rights. The interface marks these plugins as not isolated. |
| `mcp` over HTTP | Runs elsewhere. It gets the input of its tools. |
| `none` | Common runs exactly the declared commands and requests |

Limits you should know:

- The Node.js permission model limits trusted code. Its authors do not promise protection against malicious code. Install plugins only from people you trust.
- Network permission for Node plugins is all or nothing at the system level. The list of hosts is checked in `fetch` only.
- A plugin's tool descriptions are read by the AI. A malicious plugin can try to mislead it.

Panels of plugins run in a sandboxed frame without network access and without access to the application. They can only call the tools of their own plugin.

## Text from outside

Files, web pages, logs and tool results can contain instructions aimed at the AI. The system prompt tells it to treat them as data, but no model is immune. The permission mode is the real protection: keep `publish`, `system` and shell commands on "ask".

## Desktop app

- The interface runs in a sandboxed renderer with context isolation, no Node.js, a strict content security policy and no remote content.
- Only the main frame can use IPC, and only the functions in [preload.ts](../packages/desktop/src/main/preload.ts).
- Electron fuses turn off running as Node.js, inspection and `NODE_OPTIONS`, and check the integrity of the application package.

## Service

The service listens on loopback only. Every request needs a random token, and requests with an `Origin` header are refused, so web pages cannot reach it. Whoever has the token acts as you.

## Credentials

Keys are in the Windows data protection API, the macOS Keychain or the Secret Service on Linux. The interface can store and remove them but not read them. A plugin gets only the credentials that its manifest names.

## Data

What you write, files that the AI reads and pictures of the game go to the provider of the chosen model. Local providers keep them on your computer. Common sends no usage data.
