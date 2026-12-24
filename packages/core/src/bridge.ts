import { randomBytes, timingSafeEqual } from "node:crypto";
import net from "node:net";
import { RpcPeer, readLines } from "@common/sdk/rpc";
import type { BridgeEndpoint, JsonObject } from "@common/sdk";
import type { EventBus } from "./events.ts";
import { CommonError, newId } from "./util.ts";

export interface BridgeConnection {
  id: string;
  role: "game" | "editor";
  engine: string;
  methods: string[];
  runId: string | null;
  connectedAt: string;
}

interface Link extends BridgeConnection {
  peer: RpcPeer;
}

/**
 * Common Bridge Protocol: a running game or editor connects to this loopback server, presents the
 * token it was started with and then answers JSON-RPC requests. See docs/bridge-protocol.md.
 */
export class Bridge {
  #server: net.Server | null = null;
  #port = 0;
  #tokens = new Map<string, string | null>();
  #links = new Map<string, Link>();
  #events: EventBus;

  constructor(events: EventBus) {
    this.#events = events;
  }

  async #listen(): Promise<void> {
    if (this.#server) return;
    const server = net.createServer((socket) => this.#accept(socket));
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    this.#port = (server.address() as net.AddressInfo).port;
  }

  /** Creates credentials for one game or editor process. */
  async issue(runId: string | null): Promise<BridgeEndpoint> {
    await this.#listen();
    const token = randomBytes(24).toString("base64url");
    this.#tokens.set(token, runId);
    return { host: "127.0.0.1", port: this.#port, token };
  }

  /** Links a token to the run that was started with it. */
  assign(token: string, runId: string): void {
    this.#tokens.set(token, runId);
    // The game can connect before the caller knows the run id.
    for (const link of this.#links.values()) if (link.runId === `token:${token}`) link.runId = runId;
  }

  revoke(runId: string): void {
    for (const [token, owner] of this.#tokens) if (owner === runId) this.#tokens.delete(token);
  }

  #accept(socket: net.Socket): void {
    socket.setNoDelay(true);
    const peer = new RpcPeer((line) => void socket.write(line + "\n"));
    let link: Link | null = null;
    const deadline = setTimeout(() => socket.destroy(), 5000);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      clearTimeout(deadline);
      peer.close(new CommonError("bridge_disconnected", "The game or editor disconnected"));
      if (link) {
        this.#links.delete(link.id);
        this.#events.emit("bridge.disconnected", { id: link.id, runId: link.runId });
      }
    });
    peer.handle("hello", (params: { token?: string; role?: string; engine?: string; methods?: string[] }) => {
      const token = [...this.#tokens.keys()].find((known) => {
        const given = Buffer.from(String(params.token ?? ""));
        const expected = Buffer.from(known);
        return given.length === expected.length && timingSafeEqual(given, expected);
      });
      if (!token) {
        setImmediate(() => socket.destroy());
        throw new CommonError("unauthorized", "Unknown bridge token");
      }
      clearTimeout(deadline);
      link = {
        id: newId("br"),
        role: params.role === "editor" ? "editor" : "game",
        engine: String(params.engine ?? "unknown"),
        methods: Array.isArray(params.methods) ? params.methods.map(String) : [],
        runId: this.#tokens.get(token) ?? `token:${token}`,
        connectedAt: new Date().toISOString(),
        peer,
      };
      this.#links.set(link.id, link);
      const { peer: _peer, ...info } = link;
      this.#events.emit("bridge.connected", info);
      return { ok: true };
    });
    peer.handle("event", (params: { type?: string; payload?: unknown }) => {
      if (link) this.#events.emit(`bridge.event.${String(params.type)}`, params.payload);
    });
    readLines(socket, (line) => peer.receive(line));
  }

  connections(): BridgeConnection[] {
    return [...this.#links.values()].map(({ peer: _peer, ...info }) => info);
  }

  /** The most recent connection that supports a method, preferring a running game over an editor. */
  #select(method: string): Link {
    const links = [...this.#links.values()].reverse();
    const usable = links.filter((link) => link.methods.includes(method));
    const link = usable.find((candidate) => candidate.role === "game") ?? usable[0];
    if (link) return link;
    if (links.length) throw new CommonError("capability_unsupported", `The connected ${links[0]!.engine} ${links[0]!.role} does not support ${method}`);
    throw new CommonError("not_running", "No running game is connected", "Start it with engine_game_run and wait until run_status reports that the bridge is connected.");
  }

  call(method: string, params: JsonObject = {}, signal?: AbortSignal): Promise<unknown> {
    return this.#select(method).peer.request(method, params, { timeoutMs: 30_000, signal });
  }

  /** Waits until the process with this run id connects. */
  waitFor(runId: string, timeoutMs: number): Promise<boolean> {
    const connected = () => this.connections().some((link) => link.runId === runId);
    if (connected()) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (value: boolean) => {
        clearTimeout(timer);
        stop();
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      const stop = this.#events.on(["bridge.connected", "run.finished"], (event) => {
        if (event.type === "run.finished" && (event.payload as { id: string }).id === runId) finish(false);
        else setImmediate(() => connected() && finish(true));
      });
    });
  }

  close(): void {
    this.#server?.close();
    for (const link of this.#links.values()) link.peer.close();
  }
}
