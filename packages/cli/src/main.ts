#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import readline from "node:readline/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Common, CommonError, checkManifest, nodeBinary, packPlugin, readManifest, resourceDir, resultText, scaffoldPlugin, sdkFile, serveMcp, startServer, writeAtomic } from "@common/core";
import type { ApprovalRequest, PermissionMode, SessionInfo, TranscriptItem } from "@common/core";

const HELP = `Common: AI-first harness for game engines

Usage: common <command> [options]

Projects
  open [dir]                       Show what Common finds in a project
  create <engine> <name>           Create a project in the current folder
  advise [--2d|--3d]               Recommend an engine
  doctor                           Check engines, compilers and tools
  install engine|component <id> <method>

AI
  agent "<task>"                   Run an agent on the project
  models                           List AI providers and models
  secret set|remove|list [name]    Manage stored credentials (value is read from stdin)
  mcp                              Serve Common's tools over MCP on stdio

Tools
  tools [query]                    List or search tools
  call <tool> [json]               Run a tool. "-" reads the input from stdin
  capabilities [engine]            What an engine integration supports
  checkpoints                      List checkpoints
  restore <id>                     Return the project to a checkpoint

Extensions
  plugin list|search|install|approve|enable|disable|update|uninstall|restart
  plugin new <id> [--template node|python|declarative]
  plugin validate <dir>|--all
  plugin test <dir>
  plugin pack <dir>
  skill list|read|validate|install|update|remove [name]

Service
  serve [--port n]                 JSON-RPC service for other programs

Options
  -p, --project <dir>              Project folder. Default: the current folder
  -m, --mode <mode>                observe, ask, auto-edit or autonomous. For this run only
  --provider, --model, --reasoning AI model for this run
  --json                           Machine-readable output
  -h, --help`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: "string", short: "p" },
    mode: { type: "string", short: "m" },
    provider: { type: "string" },
    model: { type: "string" },
    reasoning: { type: "string" },
    template: { type: "string" },
    ref: { type: "string" },
    port: { type: "string" },
    "2d": { type: "boolean" },
    "3d": { type: "boolean" },
    all: { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    json: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

const [command, ...args] = positionals;

function print(value: unknown, human?: () => string): void {
  process.stdout.write(`${flags.json || !human ? JSON.stringify(value, null, 2) : human()}\n`);
}

function need(value: string | undefined, name: string): string {
  if (!value) throw new CommonError("usage", `Missing ${name}`, "Run common --help.");
  return value;
}

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length))) ?? [];
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column]!))).join("  ")).join("\n");
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function confirm(question: string): Promise<boolean> {
  if (flags.yes) return true;
  if (!process.stdin.isTTY) return false;
  const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
  const answer = await prompt.question(`${question} [y/N] `);
  prompt.close();
  return /^y(es)?$/i.test(answer.trim());
}

/** Asks for approvals in the terminal, one at a time. */
function answerApprovals(common: Common): void {
  let queue: Promise<void> = Promise.resolve();
  common.events.on("approval.requested", (event) => {
    const request = event.payload as ApprovalRequest;
    queue = queue.then(async () => {
      const files = request.preview?.files?.map((file) => `  ${file.before === null ? "new" : file.after === null ? "delete" : "change"} ${file.path}`).join("\n");
      process.stderr.write(`\n${request.title} (${request.tool}) wants: ${request.effects.join(", ")}\n${request.preview?.summary ?? JSON.stringify(request.input, null, 2).slice(0, 2000)}\n${request.preview?.command ? `  ${request.preview.command}\n` : ""}${files ? `${files}\n` : ""}`);
      const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
      const answer = (await prompt.question("Allow? [y]es, [a]lways in this session, [n]o, or type a reason: ")).trim();
      prompt.close();
      const yes = /^(y|yes|a|always)$/i.test(answer);
      await common.permissions.answer(request.id, { decision: yes ? "approve" : "reject", remember: /^a/i.test(answer) && yes ? "session" : undefined, feedback: yes || /^(n|no)?$/i.test(answer) ? undefined : answer });
    });
  });
}

async function withCommon<T>(work: (common: Common) => Promise<T>, options: { project?: boolean } = {}): Promise<T> {
  const interactive = Boolean(process.stdin.isTTY) && command !== "mcp";
  const common = await Common.start({ interactive });
  try {
    if (flags.mode) {
      // In memory only: a flag must not change the saved policy.
      const mode = flags.mode as PermissionMode;
      if (!["observe", "ask", "auto-edit", "autonomous"].includes(mode)) throw new CommonError("usage", `Unknown mode: ${mode}`);
      common.permissions.policy.mode = mode;
    }
    if (interactive) answerApprovals(common);
    if (options.project) {
      const dir = path.resolve(flags.project ?? ".");
      await common.projects.open(dir).catch((error: unknown) => {
        if (flags.project || (error as CommonError).code !== "not_a_project") throw error;
      });
    }
    return await work(common);
  } finally {
    await common.close();
  }
}

async function runAgent(common: Common): Promise<void> {
  const task = args.join(" ") || (process.stdin.isTTY ? "" : await readStdin());
  need(task, "a task");
  await common.suggestModel();
  const session = await common.agents.create({ ...(flags.provider && { provider: flags.provider }), ...(flags.model && { model: flags.model }), ...(flags.reasoning && { reasoning: flags.reasoning as SessionInfo["settings"]["reasoning"] }) });
  let failed = false;
  common.events.on("agent.item", (event) => {
    const { item } = event.payload as { item: TranscriptItem };
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(item)}\n`);
      return;
    }
    if (item.type === "assistant" && item.text) process.stdout.write(`\n${item.text}\n`);
    if (item.type === "tool" && item.status !== "running") process.stderr.write(`  ${item.status === "succeeded" ? "ok " : item.status} ${item.title}${item.error ? `: ${item.error}` : item.summary ? `: ${item.summary}` : ""}\n`);
    if (item.type === "notice") {
      if (item.level === "error") failed = true;
      process.stderr.write(`${item.text}\n`);
    }
  });
  process.once("SIGINT", () => common.agents.stop(session.id));
  await common.agents.send(session.id, { text: task });
  await common.agents.waitIdle(session.id);
  const pending = common.projects.current?.history.pending() ?? [];
  if (pending.length && !flags.json) process.stderr.write(`\n${pending.length} changed files await review: ${pending.map((change) => change.path).join(", ")}\n`);
  if (failed) process.exitCode = 1;
}

async function plugin(): Promise<void> {
  const [action, target] = args;
  switch (action) {
    case "new": {
      const id = need(target, "a plugin id");
      const dir = path.resolve(id.split(".").at(-1)!);
      if (existsSync(dir)) throw new CommonError("already_exists", `${dir} already exists`);
      const files = await scaffoldPlugin({ id, name: id.split(".").at(-1)!, description: "A plugin for Common.", template: flags.template });
      for (const [name, content] of Object.entries(files)) await writeAtomic(path.join(dir, name), content);
      print({ dir, files: Object.keys(files) }, () => `Created ${dir}\nNext: common plugin test ${dir}, then common plugin install ${dir}`);
      return;
    }
    case "validate": {
      const dirs = flags.all ? (await fs.readdir(resourceDir("plugins"))).map((name) => path.join(resourceDir("plugins"), name)).filter((dir) => existsSync(path.join(dir, "common-plugin.json"))) : [path.resolve(need(target, "a plugin folder"))];
      const results: { dir: string; problems: ReturnType<typeof checkManifest> }[] = [];
      for (const dir of dirs) results.push({ dir, problems: checkManifest(await readManifest(dir), dir) });
      if (results.some((result) => result.problems.length)) process.exitCode = 1;
      print(results, () => results.map((result) => `${result.problems.length ? "FAIL" : "ok  "} ${result.dir}${result.problems.map((item) => `\n     ${item.message}`).join("")}`).join("\n"));
      return;
    }
    case "test": {
      const dir = path.resolve(need(target, "a plugin folder"));
      const problems = checkManifest(await readManifest(dir), dir);
      if (problems.length) throw new CommonError("invalid_manifest", problems.map((item) => item.message).join("; "));
      // The loader lets test files import @common/sdk, as plugins do at run time.
      const loader = `import{registerHooks}from"node:module";const map={"@common/sdk":${JSON.stringify(pathToFileURL(sdkFile("index")).href)},"@common/sdk/testing":${JSON.stringify(pathToFileURL(sdkFile("testing")).href)}};registerHooks({resolve(s,c,n){return map[s]?{url:map[s],shortCircuit:true}:n(s,c)}});`;
      const child = spawn(nodeBinary(), ["--import", `data:text/javascript,${encodeURIComponent(loader)}`, "--test"], { cwd: dir, stdio: "inherit" });
      process.exitCode = await new Promise<number>((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
      return;
    }
    case "pack": {
      const result = await packPlugin(path.resolve(need(target, "a plugin folder")));
      print(result, () => `${result.path}\nsha256 ${result.sha256}`);
      return;
    }
  }
  await withCommon(async (common) => {
    const id = () => need(target, "a plugin id");
    switch (action) {
      case undefined:
      case "list":
        return print(common.plugins.list(), () => table(common.plugins.list().map((item) => [item.id, item.version, item.status, item.diagnostics[0]?.message ?? item.description])));
      case "search": {
        const { entries, diagnostics } = await common.plugins.search(args.slice(1).join(" "));
        for (const item of diagnostics) process.stderr.write(`${item.message}\n`);
        if (!common.settings.value.registries.length) process.stderr.write("No plugin registry is configured. Add one in the settings.\n");
        return print(entries, () => table(entries.map((entry) => [entry.id, entry.versions[0]?.version ?? "", entry.description])));
      }
      case "install": {
        const info = await common.plugins.install(need(target, "a folder, Git address, package or registry:<id>"), { ref: flags.ref });
        process.stderr.write(`${info.name} ${info.version}: ${info.description}\nPermissions:\n${info.permissions.map((item) => `  [${item.risk}] ${item.text}`).join("\n") || "  none"}\n${info.sandboxed ? "" : "Common cannot sandbox this plugin.\n"}`);
        if (!(await confirm("Allow this plugin to run?"))) return process.stderr.write(`Installed but inactive. Activate it with: common plugin approve ${info.id}\n`);
        const approved = await common.plugins.approve(info.id);
        return print(approved, () => `${approved.name} is ${approved.status}${approved.diagnostics.map((item) => `\n${item.message}`).join("")}`);
      }
      case "approve":
        return print(await common.plugins.approve(id()));
      case "enable":
      case "disable":
        return print(await common.plugins.setEnabled(id(), action === "enable"));
      case "update":
        return print(await common.plugins.update(id()));
      case "restart":
        return print(await common.plugins.restart(id()));
      case "uninstall":
        await common.plugins.uninstall(id());
        return print({ removed: target }, () => `Removed ${target}`);
      default:
        throw new CommonError("usage", `Unknown plugin command: ${action}`);
    }
  });
}

async function skill(common: Common): Promise<void> {
  const [action = "list", target] = args;
  switch (action) {
    case "list": {
      const skills = await common.skills.list();
      return print(skills, () => table(skills.map((item) => [item.name, item.version, item.engine ?? "any", item.compatibility, item.description])));
    }
    case "read":
      return void process.stdout.write(`${(await common.skills.read(need(target, "a skill name"))).content}\n`);
    case "validate": {
      const names = target ? [target] : (await common.skills.list()).filter((item) => item.applies && item.symbols?.length).map((item) => item.name);
      const results: ({ name: string } & Awaited<ReturnType<typeof common.skills.validate>>)[] = [];
      for (const name of names) results.push({ name, ...(await common.skills.validate(name)) });
      if (results.some((result) => !result.passed)) process.exitCode = 1;
      return print(results, () => results.map((result) => `${result.passed ? "ok  " : "FAIL"} ${result.name}: ${result.checked} symbols against ${result.engineVersion}${result.missing.length ? `, missing: ${result.missing.join(", ")}` : ""}`).join("\n"));
    }
    case "install":
      return print(await common.skills.install(need(target, "a folder or Git address"), flags.ref));
    case "update":
      return print(await common.skills.update(target));
    case "remove":
      return common.skills.remove(need(target, "a skill name"));
    default:
      throw new CommonError("usage", `Unknown skill command: ${action}`);
  }
}

async function main(): Promise<void> {
  if (!command || flags.help) return void process.stdout.write(`${HELP}\n`);
  switch (command) {
    case "plugin":
      return plugin();
    case "serve":
      return withCommon(async (common) => {
        const server = await startServer(common, { port: flags.port ? Number(flags.port) : undefined, token: process.env.COMMON_TOKEN });
        process.stdout.write(`${JSON.stringify({ url: server.url, token: server.token })}\n`);
        await new Promise<void>((resolve) => process.once("SIGINT", resolve).once("SIGTERM", resolve));
        await server.close();
      }, { project: true });
    case "mcp":
      return withCommon(serveMcp, { project: true });
    case "open":
      if (args[0]) flags.project = args[0];
      flags.project ??= ".";
      return withCommon(async (common) => {
        const { ref } = common.projects.require();
        const install = await common.engines.installFor(ref);
        print({ project: ref, install }, () => `${ref.name}\nEngine: ${ref.engine} ${ref.engineVersion ?? ""}\nInstall: ${install ? `${install.version} at ${install.path}` : "not found"}\nFolder: ${ref.root}`);
      }, { project: true });
    case "create":
      return withCommon(async (common) => {
        const result = await common.projects.create({ engine: need(args[0], "an engine id"), name: need(args[1], "a name"), parent: process.cwd(), template: flags.template });
        if (!result.ok) process.exitCode = 1;
        print(result, () => resultText(result));
      });
    case "advise":
      return withCommon(async (common) => {
        const results = await common.engines.advise({ dimension: flags["2d"] ? "2d" : flags["3d"] ? "3d" : undefined, platforms: args });
        print(results, () => results.map((item) => `${String(item.score).padStart(3)}  ${item.name}${item.excluded ? ` (excluded: ${item.excluded})` : ""}\n       + ${item.reasons.join("\n       + ")}\n       - ${item.concerns.join("\n       - ")}`).join("\n"));
      });
    case "doctor":
      return withCommon(async (common) => {
        const [components, engines] = await Promise.all([common.environment.components(true), common.environment.engines(true)]);
        print({ components, engines }, () => `${table(components.map((item) => [item.status, item.name, item.version ?? "", item.path ?? item.install?.[0]?.url ?? ""]))}\n\n${engines.map((engine) => `${engine.ready ? "ready  " : engine.installs.length ? "partial" : "missing"}  ${engine.name}${engine.installs.map((install) => `\n           ${install.version}  ${install.path}`).join("")}${engine.requirements.filter((item) => item.status !== "ok" && !item.optional).map((item) => `\n           needs ${item.name}: ${item.reason}`).join("")}`).join("\n")}`);
      });
    case "install":
      return withCommon(async (common) => {
        const [kind, id, method] = args;
        const result = await common.tools.call({ tool: "environment_install", input: { kind, id, method }, origin: "agent" });
        if (!result.ok) process.exitCode = 1;
        print(result, () => resultText(result));
      });
    case "models":
      return withCommon(async (common) => {
        const providers = await Promise.all(common.providers.list().map(async (provider) => ({ ...provider, models: provider.configured ? await common.providers.models(provider.id).catch((error: Error) => error.message) : "not configured" })));
        print(providers, () => providers.map((provider) => `${provider.name} (${provider.id})\n${typeof provider.models === "string" ? `  ${provider.models}` : provider.models.map((model) => `  ${model.id}`).join("\n")}`).join("\n"));
      });
    case "secret":
      return withCommon(async (common) => {
        if (args[0] === "list") return print(common.secrets.list(), () => common.secrets.list().join("\n") || "No stored credentials");
        const name = need(args[1], "a name");
        if (args[0] === "remove") return common.secrets.remove(name);
        if (args[0] !== "set") throw new CommonError("usage", "Use secret set, remove or list");
        if (process.stdin.isTTY) process.stderr.write("Paste the value, then press Ctrl+Z and Enter (Ctrl+D on macOS and Linux):\n");
        await common.secrets.set(name, await readStdin());
      });
    case "tools":
      return withCommon(async (common) => {
        const tools = args.length ? common.tools.search(args.join(" "), 30) : common.tools.list();
        print(tools, () => table(tools.map((tool) => [tool.id, tool.effects.join(","), tool.title])));
      }, { project: true });
    case "call":
      return withCommon(async (common) => {
        const source = args[1] === "-" ? await readStdin() : (args[1] ?? "{}");
        let input: unknown;
        try {
          input = JSON.parse(source);
        } catch (error) {
          throw new CommonError("usage", `The input is not valid JSON: ${(error as Error).message}`);
        }
        const result = await common.tools.call({ tool: need(args[0], "a tool id"), input, origin: "agent" });
        if (!result.ok) process.exitCode = 1;
        // Games started from the command line would end with this process, so keep it alive.
        print(result, () => resultText(result));
        const running = common.runs.list().filter((run) => run.status === "running" && run.kind === "game");
        for (const run of running) {
          process.stderr.write(`${run.label} is running. Press Ctrl+C to stop it.\n`);
          process.once("SIGINT", () => void common.runs.stop(run.id));
          common.events.on("run.output", (event) => {
            for (const line of (event.payload as { lines: { text: string }[] }).lines) process.stderr.write(`${line.text}\n`);
          });
          await common.runs.wait(run.id);
        }
      }, { project: true });
    case "capabilities":
      return withCommon(async (common) => {
        const items = common.engines.capabilities(args[0] ?? common.projects.require().ref.engine);
        print(items, () => table(items.map((item) => [item.capability.level, item.op, [item.capability.via, item.capability.note].filter(Boolean).join(". ")])));
      }, { project: !args[0] });
    case "checkpoints":
      return withCommon(async (common) => {
        const items = common.projects.require().history.list();
        print(items, () => table(items.map((item) => [item.id, item.createdAt, item.origin, `${item.changed.length} files`, item.label])));
      }, { project: true });
    case "restore":
      return withCommon(async (common) => print(await common.projects.require().history.restore(need(args[0], "a checkpoint id"))), { project: true });
    case "agent":
      return withCommon(runAgent, { project: true });
    case "skill":
      return withCommon(skill, { project: true });
    default:
      throw new CommonError("usage", `Unknown command: ${command}`, "Run common --help.");
  }
}

try {
  await main();
} catch (error) {
  const { code, message, hint } = error as CommonError;
  if (flags.json) process.stdout.write(`${JSON.stringify({ error: { code, message, hint } })}\n`);
  else process.stderr.write(`${message}${hint ? `\n${hint}` : ""}\n`);
  process.exitCode = code === "usage" ? 2 : 1;
}
