import type { Readable, Writable } from "node:stream";

/** JSON-RPC 2.0 over newline-delimited JSON. The framing is the same as MCP's stdio transport. */

export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

export const RPC = { parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603, cancelled: -32800, denied: -32001 } as const;

export type RpcHandler = (params: any, signal: AbortSignal) => unknown;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
}

const MAX_LINE = 256 * 1024 * 1024;

export class RpcPeer {
  #send: (line: string) => void;
  #nextId = 1;
  #pending = new Map<number | string, Pending>();
  #running = new Map<number | string, AbortController>();
  #handlers = new Map<string, RpcHandler>();
  #closed: Error | null = null;
  /** Receives lines that are not JSON-RPC, so stray prints do not break the connection. */
  onNoise: (line: string) => void = () => {};

  constructor(send: (message: string) => void) {
    this.#send = send;
  }

  handle(method: string, handler: RpcHandler): this {
    this.#handlers.set(method, handler);
    return this;
  }

  request<T = unknown>(method: string, params?: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closed);
    if (options.signal?.aborted) return Promise.reject(new RpcError(RPC.cancelled, "Cancelled"));
    const id = this.#nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const abandon = (error: Error) => {
        const pending = this.#pending.get(id);
        if (!pending) return;
        this.#pending.delete(id);
        pending.cleanup();
        this.notify("$/cancel", { id });
        reject(error);
      };
      const onAbort = () => abandon(new RpcError(RPC.cancelled, "Cancelled"));
      if (options.timeoutMs) {
        timer = setTimeout(() => abandon(new RpcError(RPC.cancelled, `${method} timed out after ${options.timeoutMs} ms`, { timeout: true })), options.timeoutMs);
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
        },
      });
      try {
        this.#send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        abandon(error as Error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.#closed) return;
    try {
      this.#send(JSON.stringify({ jsonrpc: "2.0", method, params }));
    } catch {
      // The other side is gone. close() reports it to callers.
    }
  }

  /** Feed one complete message. */
  receive(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: any;
    try {
      message = JSON.parse(trimmed);
    } catch {
      this.onNoise(line);
      return;
    }
    if (!message || typeof message !== "object" || message.jsonrpc !== "2.0") {
      this.onNoise(line);
      return;
    }
    if (typeof message.method === "string") {
      if (message.method === "$/cancel") this.#running.get(message.params?.id)?.abort();
      else void this.#dispatch(message);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    pending.cleanup();
    if (message.error) pending.reject(new RpcError(message.error.code ?? RPC.internal, String(message.error.message ?? "Unknown error"), message.error.data));
    else pending.resolve(message.result);
  }

  async #dispatch(message: { id?: number | string; method: string; params?: unknown }): Promise<void> {
    const { id, method, params } = message;
    const handler = this.#handlers.get(method);
    const reply = (body: object) => {
      if (id === undefined || this.#closed) return;
      try {
        this.#send(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
      } catch (error) {
        // Usually an unserializable result.
        this.#send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: RPC.internal, message: `Cannot send result: ${(error as Error).message}` } }));
      }
    };
    if (!handler) {
      reply({ error: { code: RPC.method, message: `Unknown method: ${method}` } });
      return;
    }
    const controller = new AbortController();
    if (id !== undefined) this.#running.set(id, controller);
    try {
      const result = await handler(params ?? {}, controller.signal);
      reply({ result: result === undefined ? null : result });
    } catch (error) {
      const rpc = error instanceof RpcError ? error : null;
      const detail = error as { code?: unknown; hint?: unknown };
      // String codes and hints from host errors survive the process boundary.
      const data = rpc?.data ?? (typeof detail?.code === "string" ? { code: detail.code, hint: detail.hint } : undefined);
      reply({ error: { code: rpc?.code ?? RPC.internal, message: error instanceof Error ? error.message : String(error), data } });
    } finally {
      if (id !== undefined) this.#running.delete(id);
    }
  }

  close(reason: Error = new Error("Connection closed")): void {
    if (this.#closed) return;
    this.#closed = reason;
    for (const pending of this.#pending.values()) {
      pending.cleanup();
      pending.reject(reason);
    }
    this.#pending.clear();
    for (const controller of this.#running.values()) controller.abort();
  }
}

/** Splits a byte stream into lines without breaking multi-byte characters. */
export function readLines(stream: Readable, onLine: (line: string) => void, onEnd?: () => void): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    if (index < 0) {
      if (buffer.length > MAX_LINE) stream.destroy(new Error("Message too large"));
      return;
    }
    let start = 0;
    while (index >= 0) {
      onLine(buffer.slice(start, index));
      start = index + 1;
      index = buffer.indexOf("\n", start);
    }
    buffer = buffer.slice(start);
  });
  stream.on("end", () => {
    if (buffer) onLine(buffer);
    onEnd?.();
  });
}

export function streamPeer(input: Readable, output: Writable): RpcPeer {
  const peer = new RpcPeer((line) => void output.write(line + "\n"));
  output.on("error", (error) => peer.close(error));
  readLines(input, (line) => peer.receive(line), () => peer.close());
  return peer;
}
