import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { RpcPeer, readLines } from "@common/sdk/rpc";
import { app } from "electron";
import { WebSocket } from "ws";
import type { ServiceState } from "../shared.ts";

const START_TIMEOUT = 30_000;

/** Where the background service lives. Packaged builds carry their own Node.js runtime. */
function location(): { node: string; script: string; env: NodeJS.ProcessEnv } {
  if (app.isPackaged) {
    const resources = process.resourcesPath;
    const node = path.join(resources, "runtime", process.platform === "win32" ? "node.exe" : "node");
    return { node, script: path.join(resources, "service", "service.js"), env: { COMMON_NODE: node, COMMON_RESOURCES: resources } };
  }
  const root = path.resolve(__dirname, "..", "..", "..");
  const node = process.env.COMMON_NODE ?? "node";
  return { node, script: path.join(root, "packages", "core", "src", "service.ts"), env: { COMMON_NODE: node, COMMON_RESOURCES: root } };
}

/** Starts the background service, connects to it and passes requests and events through. */
export class Service {
  state: ServiceState = { status: "starting" };
  #child: ChildProcess | null = null;
  #socket: WebSocket | null = null;
  #peer: RpcPeer | null = null;
  #ready: Promise<RpcPeer> | null = null;
  #closing = false;
  #onEvent: (event: unknown) => void;
  #onState: (state: ServiceState) => void;

  constructor(options: { onEvent(event: unknown): void; onState(state: ServiceState): void }) {
    this.#onEvent = options.onEvent;
    this.#onState = options.onState;
  }

  #set(state: ServiceState): void {
    this.state = state;
    this.#onState(state);
  }

  start(): Promise<RpcPeer> {
    this.#ready ??= this.#launch().catch((error: Error) => {
      this.#ready = null;
      this.#set({ status: "stopped", message: error.message });
      throw error;
    });
    return this.#ready;
  }

  async #launch(): Promise<RpcPeer> {
    this.#set({ status: "starting" });
    const { node, script, env } = location();
    const child = spawn(node, [script], { env: { ...process.env, ...env }, stdio: "pipe", windowsHide: true });
    this.#child = child;
    let errors = "";
    readLines(child.stderr!, (line) => {
      errors = `${errors}\n${line}`.slice(-4000);
      console.error(line);
    });
    const { url, token } = await new Promise<{ url: string; token: string }>((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`Common's background service did not start in time.${errors}`));
      }, START_TIMEOUT);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(new Error(`Common's background service could not start: ${error.message}`));
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Common's background service ended with exit code ${code}.${errors}`));
      });
      readLines(child.stdout!, (line) => {
        try {
          resolve(JSON.parse(line) as { url: string; token: string });
          clearTimeout(timer);
        } catch {
          console.log(line);
        }
      });
    });

    const socket = new WebSocket(`${url.replace(/^http/, "ws")}/ws`, { headers: { authorization: `Bearer ${token}` }, maxPayload: 256 * 1024 * 1024 });
    this.#socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const peer = new RpcPeer((line) => socket.send(line));
    this.#peer = peer;
    peer.handle("event", (event) => this.#onEvent(event));
    socket.on("message", (data) => peer.receive(String(data)));
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      peer.close(new Error("The background service stopped"));
      if (this.#peer !== peer) return;
      this.#peer = null;
      this.#ready = null;
      if (!this.#closing) this.#set({ status: "stopped", message: `Common's background service stopped.${errors}` });
    });
    this.#set({ status: "ready" });
    return peer;
  }

  async request(method: string, params: unknown): Promise<unknown> {
    const peer = await this.start();
    // Builds and agent work take as long as they take. The service has its own timeouts.
    return peer.request(method, params);
  }

  async restart(): Promise<void> {
    await this.stop();
    this.#closing = false;
    await this.start();
  }

  /** Closing stdin tells the service to stop its games, builds and plugins, and then end. */
  async stop(): Promise<void> {
    this.#closing = true;
    this.#ready = null;
    this.#peer = null;
    const child = this.#child;
    this.#child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const forced = setTimeout(() => child.kill(), 7000);
      child.once("exit", () => {
        clearTimeout(forced);
        resolve();
      });
      child.stdin!.end();
    });
    this.#socket?.terminate();
  }
}
