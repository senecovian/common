import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { RPC, RpcPeer } from "@common/sdk/rpc";
import { WebSocketServer } from "ws";
import type { WebSocket } from "ws";
import { API_METHODS, handleRequest } from "./api.ts";
import type { Common } from "./common.ts";
import { toolError } from "./tools.ts";

export interface ServerHandle {
  url: string;
  token: string;
  close(): Promise<void>;
}

const MAX_BODY = 64 * 1024 * 1024;

/**
 * JSON-RPC 2.0 over WebSocket (/ws, with events) and HTTP POST (/rpc). Loopback only, and every
 * request needs the bearer token. See docs/api.md.
 */
export async function startServer(common: Common, options: { port?: number; token?: string } = {}): Promise<ServerHandle> {
  const token = options.token ?? randomBytes(32).toString("base64url");
  const authorized = (request: http.IncomingMessage): boolean => {
    // Web pages must not reach the service, even if one learns the token. This also stops DNS rebinding.
    if (request.headers.origin) return false;
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(request.headers.host ?? "")) return false;
    const given = Buffer.from((request.headers.authorization ?? "").replace(/^Bearer /, ""));
    const expected = Buffer.from(token);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const server = http.createServer((request, response) => {
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify(body));
    };
    if (!authorized(request)) return send(401, { error: "unauthorized" });
    if (request.method === "GET" && request.url === "/health") return send(200, { ok: true, methods: Object.keys(API_METHODS) });
    if (request.method !== "POST" || request.url !== "/rpc") return send(404, { error: "not found" });
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) request.destroy();
      else chunks.push(chunk);
    });
    request.on("end", async () => {
      let message: { id?: unknown; method?: unknown; params?: unknown };
      try {
        message = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(400, { jsonrpc: "2.0", id: null, error: { code: RPC.parse, message: "Invalid JSON" } });
      }
      try {
        const result = await handleRequest(common, String(message.method), message.params);
        send(200, { jsonrpc: "2.0", id: message.id ?? null, result: result ?? null });
      } catch (error) {
        const { code, message: text, hint } = toolError(error);
        send(200, { jsonrpc: "2.0", id: message.id ?? null, error: { code: RPC.internal, message: text, data: { code, hint } } });
      }
    });
  });

  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_BODY });
  server.on("upgrade", (request, socket, head) => {
    if (!authorized(request) || request.url !== "/ws") {
      socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => connect(client));
  });

  const connect = (client: WebSocket) => {
    const peer = new RpcPeer((line) => client.send(line));
    for (const method of Object.keys(API_METHODS)) peer.handle(method, (params) => handleRequest(common, method, params));
    const stop = common.events.on("*", (event) => peer.notify("event", event));
    client.on("message", (data) => peer.receive(String(data)));
    client.on("close", () => {
      stop();
      peer.close();
    });
    client.on("error", () => client.terminate());
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token,
    close: () =>
      new Promise((resolve) => {
        for (const client of sockets.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}
