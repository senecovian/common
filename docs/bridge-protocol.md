# Bridge protocol

A running game or editor connects to Common, so that people and agents can see and control it. Use it in development only. Never include a bridge in a released game.

## Connection

Common listens on a random loopback port and starts the program with these environment variables:

| Variable | Value |
| --- | --- |
| `COMMON_BRIDGE_HOST` | `127.0.0.1` |
| `COMMON_BRIDGE_PORT` | Port |
| `COMMON_BRIDGE_TOKEN` | Secret for this run |

The program opens a TCP connection and exchanges JSON-RPC 2.0 messages, one per line, in UTF-8. Its first message, within five seconds, is the request `hello`:

```json
{ "jsonrpc": "2.0", "id": 1, "method": "hello", "params": { "token": "…", "role": "game", "engine": "godot", "methods": ["scene.tree", "view.capture"] } }
```

`role` is `game` or `editor`. `methods` lists what the program can answer. A wrong token closes the connection. After that, Common sends requests and the program may send the notification `event` with `{ type, payload }`.

## Standard methods

A program implements the ones it can. The parameters are those of the matching engine operation in [engine-ops.ts](../packages/sdk/src/engine-ops.ts).

| Method | Operation | Result |
| --- | --- | --- |
| `scene.tree` | `engine_live_tree` | Nested objects with `name`, `type`, `path` or `id`, and `children` |
| `object.get` | `engine_live_get` | Object with property values |
| `object.set` | `engine_live_set` | Confirmation |
| `object.call` | `engine_live_call` | Return value |
| `view.capture` | `engine_live_screenshot` | `{ image: { mimeType, data }, viewport: { width, height } }`. `viewport` is the full size in pixels, which is the space of input positions. |
| `input.send` | `engine_live_input` | Confirmation, after the events were delivered |
| `metrics.get` | `engine_live_metrics` | Flat object of numbers such as `fps`, `frameMs`, `memoryMb`, `drawCalls` |
| `script.eval` | `engine_live_eval` | Value of the code |

Programs may add their own methods. A plugin with the `bridge` permission calls them with `ctx.host.bridge(method, params)`.

A method that needs time on the main thread of the engine should queue the request there and answer later. Common waits 30 seconds.
