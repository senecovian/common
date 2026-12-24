import path from "node:path";
import type { IPty } from "node-pty";
import type { EventBus } from "./events.ts";
import { userEnvironment } from "./process.ts";
import { CommonError, newId, which } from "./util.ts";

/** Interactive terminals for the human. Agents use the shell tool, which goes through approval. */
export class Terminals {
  #events: EventBus;
  #terminals = new Map<string, IPty>();

  constructor(events: EventBus) {
    this.#events = events;
  }

  async open(options: { cwd: string; cols?: number; rows?: number }): Promise<{ id: string; shell: string }> {
    // Loaded on demand: headless use does not need the native module.
    let pty: typeof import("node-pty");
    try {
      pty = await import("node-pty");
    } catch (error) {
      throw new CommonError("terminal_unavailable", `The terminal component could not be loaded: ${(error as Error).message}`, "Run npm rebuild node-pty.");
    }
    const shell = process.platform === "win32" ? (which("pwsh") ?? which("powershell") ?? "powershell.exe") : (process.env.SHELL ?? "/bin/sh");
    const terminal = pty.spawn(shell, process.platform === "win32" ? ["-NoLogo"] : ["-l"], { name: "xterm-256color", cwd: options.cwd, cols: options.cols ?? 100, rows: options.rows ?? 24, env: userEnvironment({ TERM_PROGRAM: "Common" }) });
    const id = newId("term");
    this.#terminals.set(id, terminal);
    terminal.onData((data) => this.#events.emit("terminal.data", { id, data }));
    terminal.onExit(({ exitCode }) => {
      this.#terminals.delete(id);
      this.#events.emit("terminal.exit", { id, exitCode });
    });
    return { id, shell: path.basename(shell).replace(/\.exe$/i, "") };
  }

  #get(id: string): IPty {
    const terminal = this.#terminals.get(id);
    if (!terminal) throw new CommonError("unknown_terminal", "This terminal has ended");
    return terminal;
  }

  write(id: string, data: string): void {
    this.#get(id).write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    if (cols > 1 && rows > 1) this.#get(id).resize(cols, rows);
  }

  close(id: string): void {
    this.#terminals.get(id)?.kill();
  }

  closeAll(): void {
    for (const id of this.#terminals.keys()) this.close(id);
  }
}
