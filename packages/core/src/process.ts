import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { ExecOptions, ExecResult } from "@common/sdk";
import { CommonError, which } from "./util.ts";

const MAX_OUTPUT = 32 * 1024 * 1024;

/**
 * Starts a program without a shell. Batch files need cmd.exe, whose quoting rules cannot express
 * every argument, so arguments that could be reinterpreted are refused.
 */
export function spawnProgram(program: string, args: string[], options: SpawnOptions = {}): ChildProcess {
  // Windows only finds .exe files by itself. Tools such as npm are batch files.
  const command = process.platform === "win32" && !/[\\/]/.test(program) ? (which(program, options.env) ?? program) : program;
  if (process.platform === "win32" && /\.(bat|cmd)$/i.test(command)) {
    for (const arg of [command, ...args]) {
      if (/["%\r\n]/.test(arg)) throw new CommonError("unsafe_argument", `Cannot pass this argument to a batch file safely: ${arg}`);
    }
    const line = [command, ...args].map((arg) => `"${arg.replace(/\\+$/, "$&$&")}"`).join(" ");
    return spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { ...options, windowsVerbatimArguments: true, windowsHide: true, shell: false });
  }
  return spawn(command, args, { windowsHide: true, ...options, shell: false });
}

/** Ends a process and everything it started. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
}

/** Runs a program to completion and collects its output. Rejects only when it cannot start. */
export function exec(command: string, args: string[], options: ExecOptions & { signal?: AbortSignal } = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawnProgram(command, args, {
      cwd: options.cwd,
      env: userEnvironment(options.env),
      stdio: "pipe",
      detached: process.platform !== "win32",
    });
    const chunks = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    let size = 0;
    let timedOut = false;
    const collect = (name: "stdout" | "stderr") => (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_OUTPUT) chunks[name].push(chunk);
    };
    child.stdout!.on("data", collect("stdout"));
    child.stderr!.on("data", collect("stderr"));
    child.stdin!.on("error", () => {});
    child.stdin!.end(options.input ?? "");
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(child);
        }, options.timeoutMs)
      : undefined;
    const abort = () => killTree(child);
    if (options.signal?.aborted) abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const cleanup = () => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
    };
    child.on("error", (error: NodeJS.ErrnoException) => {
      cleanup();
      reject(error.code === "ENOENT" ? new CommonError("command_not_found", `Could not start ${command}: not found`) : error);
    });
    child.on("close", (code) => {
      cleanup();
      resolve({ code, stdout: Buffer.concat(chunks.stdout).toString("utf8"), stderr: Buffer.concat(chunks.stderr).toString("utf8"), timedOut });
    });
  });
}

/** The user's environment without the AI credentials that Common itself may have been started with. */
export function userEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !/^(COMMON_SECRET_|ANTHROPIC_|OPENAI_)/i.test(name)) out[name] = value;
  return { ...out, ...extra };
}

/** Environment for plugin processes: only what programs need to work. */
export function cleanEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const keep =
    /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|ALLUSERSPROFILE|PROGRAMFILES.*|PROGRAMW6432|COMMONPROGRAMFILES.*|LANG|LC_.*|USER|LOGNAME|USERNAME|SHELL|DISPLAY|WAYLAND_DISPLAY|XDG_.*|DBUS_SESSION_BUS_ADDRESS|NUMBER_OF_PROCESSORS|PROCESSOR_.*|OS|FACEPUNCH_ENGINE|VCINSTALLDIR|ANDROID_HOME|JAVA_HOME|DOTNET_ROOT)$/i;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined && keep.test(name)) out[name] = value;
  return { ...out, ...extra };
}
