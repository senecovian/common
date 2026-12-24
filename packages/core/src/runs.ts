import type { ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Diagnostic, LaunchSpec, ProblemMatcher, Severity } from "@common/sdk";
import type { EventBus } from "./events.ts";
import { killTree, spawnProgram, userEnvironment } from "./process.ts";
import { CommonError, isInside, newId, toPosix } from "./util.ts";

export interface LogLine {
  /** Position in the run's output. Pass it back as `since` to read only newer lines. */
  seq: number;
  stream: "stdout" | "stderr" | "file";
  text: string;
}

export interface RunInfo {
  id: string;
  label: string;
  kind: string;
  status: "running" | "succeeded" | "failed" | "stopped";
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  command: string;
  diagnostics: Diagnostic[];
  data?: unknown;
}

interface Run {
  info: RunInfo;
  child: ChildProcess;
  lines: LogLine[];
  seq: number;
  done: Promise<RunInfo>;
  stopping: boolean;
}

const MAX_LINES = 20_000;
const MAX_DIAGNOSTICS = 500;
const MAX_RUNS = 50;

// Built from a code point so the source stays readable.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");

/** Supervises long-lived processes: games, editors, builds and tests. */
export class Runs {
  #runs = new Map<string, Run>();
  #events: EventBus;

  constructor(events: EventBus) {
    this.#events = events;
  }

  start(spec: LaunchSpec, options: { label: string; kind: string; root?: string; data?: unknown; onExit?: (info: RunInfo) => void }): RunInfo {
    const child = spawnProgram(spec.command, spec.args, {
      cwd: spec.cwd ?? options.root,
      env: userEnvironment(spec.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const info: RunInfo = {
      id: newId("run"),
      label: options.label,
      kind: options.kind,
      status: "running",
      startedAt: new Date().toISOString(),
      command: [spec.command, ...spec.args].map((part) => (/\s/.test(part) ? `"${part}"` : part)).join(" "),
      diagnostics: [],
      data: options.data,
    };
    const scanner = new DiagnosticScanner(spec.matchers ?? [], options.root, (diagnostic) => {
      if (info.diagnostics.length < MAX_DIAGNOSTICS) info.diagnostics.push(diagnostic);
    });
    const run: Run = { info, child, lines: [], seq: 0, stopping: false, done: Promise.resolve(info) };
    this.#runs.set(info.id, run);
    this.#prune();

    let batch: LogLine[] = [];
    let flushTimer: NodeJS.Timeout | null = null;
    const flush = () => {
      flushTimer = null;
      if (batch.length) this.#events.emit("run.output", { id: info.id, lines: batch });
      batch = [];
    };
    const addLine = (stream: LogLine["stream"], raw: string) => {
      const text = raw.replace(ANSI, "").replace(/\r$/, "");
      const line: LogLine = { seq: ++run.seq, stream, text };
      run.lines.push(line);
      if (run.lines.length > MAX_LINES) run.lines.splice(0, MAX_LINES / 10);
      scanner.line(text);
      batch.push(line);
      // Games can log thousands of lines a second. Batches keep the interface responsive.
      flushTimer ??= setTimeout(flush, 50);
    };
    const splitter = (stream: LogLine["stream"]) => {
      const decoder = new StringDecoder("utf8");
      let rest = "";
      return {
        push(chunk: Buffer) {
          const parts = (rest + decoder.write(chunk)).split("\n");
          rest = parts.pop()!;
          for (const part of parts) addLine(stream, part);
        },
        end() {
          rest += decoder.end();
          if (rest) addLine(stream, rest);
          rest = "";
        },
      };
    };
    const out = splitter("stdout");
    const err = splitter("stderr");
    child.stdout!.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr!.on("data", (chunk: Buffer) => err.push(chunk));
    const tail = spec.logFile ? followFile(path.resolve(spec.cwd ?? options.root ?? ".", spec.logFile), splitter("file")) : null;

    run.done = new Promise((resolve) => {
      let settled = false;
      const finish = async (code: number | null, failure?: Error) => {
        if (settled) return;
        settled = true;
        await tail?.stop();
        out.end();
        err.end();
        if (failure) addLine("stderr", `Could not start: ${failure.message}`);
        scanner.end();
        if (flushTimer) clearTimeout(flushTimer);
        flush();
        info.exitCode = code;
        info.finishedAt = new Date().toISOString();
        info.status = run.stopping ? "stopped" : !failure && code !== null && (spec.okExitCodes ?? [0]).includes(code) ? "succeeded" : "failed";
        if (failure) info.diagnostics.push({ severity: "error", message: `Could not start ${spec.command}: ${failure.message}` });
        options.onExit?.(info);
        this.#events.emit("run.finished", info);
        resolve(info);
      };
      child.on("error", (error) => void finish(null, error));
      child.on("close", (code) => void finish(code));
    });
    this.#events.emit("run.started", info);
    return info;
  }

  #get(id: string): Run {
    const run = this.#runs.get(id);
    if (!run) throw new CommonError("unknown_run", `There is no run ${id}`, "run_list shows the known runs.");
    return run;
  }

  #prune(): void {
    for (const [id, run] of this.#runs) {
      if (this.#runs.size <= MAX_RUNS) return;
      if (run.info.status !== "running") this.#runs.delete(id);
    }
  }

  list(): RunInfo[] {
    return [...this.#runs.values()].map((run) => run.info).reverse();
  }

  info(id: string): RunInfo {
    return this.#get(id).info;
  }

  wait(id: string): Promise<RunInfo> {
    return this.#get(id).done;
  }

  logs(id: string, options: { since?: number; limit?: number; filter?: string } = {}): { lines: LogLine[]; next: number; omitted: number } {
    const run = this.#get(id);
    const filter = options.filter?.toLowerCase();
    const matching = run.lines.filter((line) => line.seq > (options.since ?? 0) && (!filter || line.text.toLowerCase().includes(filter)));
    const lines = matching.slice(-(options.limit ?? 200));
    return { lines, next: run.seq, omitted: matching.length - lines.length };
  }

  async stop(id: string): Promise<RunInfo> {
    const run = this.#get(id);
    if (run.info.status !== "running") return run.info;
    run.stopping = true;
    killTree(run.child);
    const forced = setTimeout(() => run.child.kill("SIGKILL"), 5000);
    const info = await run.done;
    clearTimeout(forced);
    return info;
  }

  async stopAll(kinds?: string[]): Promise<void> {
    await Promise.all([...this.#runs.values()].filter((run) => run.info.status === "running" && (!kinds || kinds.includes(run.info.kind))).map((run) => this.stop(run.info.id)));
  }
}

type CompiledMatcher = ProblemMatcher & { expression: RegExp; nextExpression?: RegExp };

/** Turns log lines into diagnostics, without repeats. */
export class DiagnosticScanner {
  #matchers: CompiledMatcher[];
  #root: string | undefined;
  #report: (diagnostic: Diagnostic) => void;
  #seen = new Set<string>();
  #open: { diagnostic: Diagnostic; matcher: CompiledMatcher } | null = null;

  constructor(matchers: ProblemMatcher[], root: string | undefined, report: (diagnostic: Diagnostic) => void) {
    this.#matchers = matchers.map((matcher) => ({ ...matcher, expression: new RegExp(matcher.pattern), nextExpression: matcher.next && new RegExp(matcher.next.pattern) }));
    this.#root = root;
    this.#report = report;
  }

  line(text: string): void {
    if (this.#open) {
      const { diagnostic, matcher } = this.#open;
      const found = matcher.nextExpression!.exec(text);
      if (found) {
        const { file, line, column } = matcher.next!;
        if (file) diagnostic.file = localPath(found[file], this.#root);
        if (line) diagnostic.line = Number(found[line]) || undefined;
        if (column) diagnostic.column = Number(found[column]) || undefined;
      }
      this.end();
      if (found) return;
    }
    for (const matcher of this.#matchers) {
      const diagnostic = match(matcher, text, this.#root);
      if (!diagnostic) continue;
      this.#open = { diagnostic, matcher };
      if (!matcher.nextExpression) this.end();
      return;
    }
  }

  end(): void {
    if (!this.#open) return;
    const { diagnostic } = this.#open;
    this.#open = null;
    const key = JSON.stringify([diagnostic.message, diagnostic.file, diagnostic.line]);
    if (this.#seen.has(key)) return;
    this.#seen.add(key);
    this.#report(diagnostic);
  }
}

function localPath(value: string | undefined, root?: string): string | undefined {
  let file = value?.trim().replace(/^res:\/\//, "");
  if (file && root && path.isAbsolute(file) && isInside(root, file)) file = path.relative(root, file);
  return file ? toPosix(file) : undefined;
}

function match(matcher: CompiledMatcher, text: string, root?: string): Diagnostic | null {
  const found = matcher.expression.exec(text);
  if (!found) return null;
  const group = (index?: number) => (index === undefined ? undefined : found[index]?.trim() || undefined);
  const word = group(matcher.groups.severity)?.toLowerCase();
  const severity: Severity = word ? (/err|fatal/.test(word) ? "error" : word.startsWith("warn") ? "warning" : "info") : (matcher.severity ?? "error");
  return {
    severity,
    message: group(matcher.groups.message) ?? text,
    code: group(matcher.groups.code),
    file: localPath(group(matcher.groups.file), root),
    line: Number(group(matcher.groups.line)) || undefined,
    column: Number(group(matcher.groups.column)) || undefined,
    source: matcher.source,
  };
}

/** Polls a log file. File watching misses writes by engines that keep the file open. */
function followFile(file: string, sink: { push(chunk: Buffer): void; end(): void }): { stop(): Promise<void> } {
  let position = 0;
  let busy: Promise<void> = Promise.resolve();
  // Skip what an earlier run left in the file.
  const ready = fs.stat(file).then(
    (stat) => void (position = stat.size),
    () => {},
  );
  const poll = async () => {
    await ready;
    let handle;
    try {
      handle = await fs.open(file, "r");
      const { size } = await handle.stat();
      if (size < position) position = 0;
      while (position < size) {
        const buffer = Buffer.alloc(Math.min(size - position, 1024 * 1024));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        sink.push(buffer.subarray(0, bytesRead));
      }
    } catch {
      // Not created yet.
    } finally {
      await handle?.close();
    }
  };
  const timer = setInterval(() => void (busy = busy.then(poll)), 250);
  return {
    async stop() {
      clearInterval(timer);
      await busy;
      await poll();
      sink.end();
    },
  };
}
