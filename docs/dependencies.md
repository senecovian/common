# Dependencies

Each library is maintained, has a license that allows commercial distribution, and does something that is not worth rebuilding. The release build collects all license texts in `THIRD-PARTY-NOTICES.txt` and fails if one is missing.

| Library | License | Use | Alternatives considered |
| --- | --- | --- | --- |
| Electron | MIT | Desktop app | Tauri: smaller, but another browser on every system, and Monaco and xterm.js are less predictable there |
| Node.js | MIT | Service and plugin processes. Ships unchanged. | Electron's own Node.js: ties plugins to Electron releases |
| React, Zustand | MIT | Interface and its state | Redux: more code for the same result |
| Vite, esbuild | MIT | Builds | |
| Monaco Editor | MIT | Code and diff editor | CodeMirror: smaller, weaker diff view |
| DOMPurify (part of Monaco) | MPL-2.0 or Apache-2.0 | Used under Apache-2.0 | |
| xterm.js, node-pty | MIT | Terminal | |
| ws | MIT | WebSocket server | Node.js has only a client |
| Model Context Protocol SDK | MIT | MCP client and server | |
| Anthropic SDK | Apache-2.0 | Anthropic provider only | |
| Ajv | MIT | JSON Schema | |
| semver, yaml | ISC | Version ranges, skill headers | |
| fflate | MIT | Plugin packages | |
| pngjs, pixelmatch | MIT, ISC | Image comparison | |
| electron-builder | MIT | Installers. Not distributed. | Electron Forge |

OpenAI-compatible providers and Ollama use plain HTTP without a library.

Libraries with copyleft licenses are used only while building and are not distributed.

## External programs

Common starts Git, engines, FFmpeg, butler, SteamCMD and compilers that are installed on the computer. It contains none of them. When it installs one, it uses the official package or opens the official page, after you agree.
