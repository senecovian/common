import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { definePlugin, parseVersion } from "@common/sdk";
import type { CallContext, ComponentStatus, Diagnostic, EngineInstallMethod, EnvironmentComponent } from "@common/sdk";

type Found = { version?: string; path?: string; status?: ComponentStatus; diagnostics?: Diagnostic[] } | null;

interface Check extends Omit<EnvironmentComponent, "status" | "version" | "path" | "diagnostics" | "install"> {
  platforms?: NodeJS.Platform[];
  winget?: { id: string; override?: string };
  brew?: { name: string; cask?: boolean };
  /** Official page. */
  url: string;
  instructions?: string;
  find(ctx: CallContext): Promise<Found>;
}

const windows = process.platform === "win32";
const programFiles = process.env.ProgramFiles ?? "C:\\Program Files";
const programFilesX86 = process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");

const exists = (file: string) => fs.access(file).then(() => true, () => false);

async function firstExisting(candidates: (string | undefined)[]): Promise<string | null> {
  for (const candidate of candidates) if (candidate && (await exists(candidate))) return candidate;
  return null;
}

/** Runs a program from PATH, or from its usual folder, and reads the version it prints. */
async function version(ctx: CallContext, commands: string[], args: string[]): Promise<Found> {
  for (const command of commands) {
    const result = await ctx.host.exec(command, args, { cwd: os.homedir(), timeoutMs: 15_000 }).catch(() => null);
    if (result?.code === 0) return { version: parseVersion(`${result.stdout}\n${result.stderr}`) ?? undefined, path: path.isAbsolute(command) ? command : undefined };
  }
  return null;
}

function atLeast(actual: string | undefined, major: number): boolean {
  return Number(actual?.split(".")[0]) >= major;
}

async function newestFolder(root: string, pattern: RegExp): Promise<string | null> {
  const names = (await fs.readdir(root).catch(() => [] as string[])).filter((name) => pattern.test(name));
  names.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return names[0] ?? null;
}

async function findMsvc(ctx: CallContext): Promise<Found> {
  const vswhere = path.join(programFilesX86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!(await exists(vswhere))) return null;
  const query = async (...args: string[]) => JSON.parse((await ctx.host.exec(vswhere, ["-products", "*", "-prerelease", "-sort", "-format", "json", "-utf8", ...args], { cwd: os.homedir(), timeoutMs: 20_000 })).stdout || "[]") as { installationPath: string; displayName: string }[];
  const [complete] = await query("-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64");
  if (complete) {
    const toolset = await newestFolder(path.join(complete.installationPath, "VC", "Tools", "MSVC"), /^\d+\./);
    return { version: toolset ?? undefined, path: complete.installationPath };
  }
  const [other] = await query();
  if (!other) return null;
  return { path: other.installationPath, status: "missing", diagnostics: [{ severity: "error", message: `${other.displayName} is installed without the C++ compiler`, hint: 'Open the Visual Studio Installer, choose Modify, and select "Desktop development with C++".' }] };
}

const CHECKS: Check[] = [
  {
    id: "git",
    name: "Git",
    category: "vcs",
    purpose: "Version control, and installing plugins from Git addresses",
    url: "https://git-scm.com/downloads",
    winget: { id: "Git.Git" },
    brew: { name: "git" },
    find: (ctx) => version(ctx, ["git", ...(windows ? [path.join(programFiles, "Git", "cmd", "git.exe")] : [])], ["--version"]),
  },
  {
    id: "msvc",
    name: "Microsoft C++ compiler (MSVC)",
    category: "compiler",
    platforms: ["win32"],
    purpose: "Compiles C++ for Unreal, O3DE, Source and Unity IL2CPP",
    url: "https://visualstudio.microsoft.com/downloads/",
    winget: { id: "Microsoft.VisualStudio.2022.BuildTools", override: "--passive --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended" },
    instructions: 'Install the Build Tools or Visual Studio, and select "Desktop development with C++".',
    find: findMsvc,
  },
  {
    id: "windows-sdk",
    name: "Windows SDK",
    category: "sdk",
    platforms: ["win32"],
    purpose: "Headers and libraries for native Windows builds",
    url: "https://developer.microsoft.com/windows/downloads/windows-sdk/",
    instructions: 'It is part of "Desktop development with C++" in the Visual Studio Installer.',
    async find() {
      const root = path.join(programFilesX86, "Windows Kits", "10");
      const newest = await newestFolder(path.join(root, "Include"), /^10\./);
      return newest ? { version: newest, path: root } : null;
    },
  },
  {
    id: "xcode",
    name: "Xcode command line tools",
    category: "compiler",
    platforms: ["darwin"],
    purpose: "Compiles and signs macOS and iOS builds",
    url: "https://developer.apple.com/xcode/",
    instructions: "Run xcode-select --install in a terminal. iOS builds need the full Xcode from the App Store.",
    find: (ctx) => version(ctx, ["xcrun"], ["clang", "--version"]),
  },
  {
    id: "cc",
    name: "C++ compiler",
    category: "compiler",
    platforms: ["linux"],
    purpose: "Compiles C++ for Unreal, O3DE and Unity IL2CPP",
    url: "https://clang.llvm.org/get_started.html",
    instructions: "Install clang or gcc with your package manager, for example: sudo apt install clang.",
    find: (ctx) => version(ctx, ["cc"], ["--version"]),
  },
  {
    id: "cmake",
    name: "CMake",
    category: "build-tool",
    purpose: "Builds O3DE projects and many native libraries",
    url: "https://cmake.org/download/",
    winget: { id: "Kitware.CMake" },
    brew: { name: "cmake" },
    find: (ctx) => version(ctx, ["cmake", ...(windows ? [path.join(programFiles, "CMake", "bin", "cmake.exe")] : [])], ["--version"]),
  },
  {
    id: "dotnet-sdk",
    name: ".NET SDK",
    category: "sdk",
    purpose: "C# in Godot, s&box and editor tools",
    url: "https://dotnet.microsoft.com/download",
    winget: { id: "Microsoft.DotNet.SDK.10" },
    brew: { name: "dotnet-sdk", cask: true },
    async find(ctx) {
      // "dotnet --version" also works with only a runtime, so ask for the SDKs.
      const result = await ctx.host.exec(windows && !(await version(ctx, ["dotnet"], ["--list-sdks"])) ? path.join(programFiles, "dotnet", "dotnet.exe") : "dotnet", ["--list-sdks"], { cwd: os.homedir(), timeoutMs: 15_000 }).catch(() => null);
      const newest = result?.stdout.trim().split(/\r?\n/).at(-1);
      if (!newest) return null;
      const found = parseVersion(newest) ?? undefined;
      return atLeast(found, 8) ? { version: found } : { version: found, status: "outdated", diagnostics: [{ severity: "warning", message: "Current engines need .NET 8 or later" }] };
    },
  },
  {
    id: "jdk",
    name: "Java JDK 17",
    category: "sdk",
    purpose: "Android builds",
    url: "https://adoptium.net/temurin/releases/?version=17",
    winget: { id: "EclipseAdoptium.Temurin.17.JDK" },
    brew: { name: "temurin@17", cask: true },
    async find(ctx) {
      const home = process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, "bin", windows ? "java.exe" : "java");
      const found = await version(ctx, [...(home ? [home] : []), "java"], ["-version"]);
      if (found && !atLeast(found.version, 17)) return { ...found, status: "outdated", diagnostics: [{ severity: "warning", message: "Android builds need Java 17 or later" }] };
      return found;
    },
  },
  {
    id: "android-sdk",
    name: "Android SDK",
    category: "sdk",
    purpose: "Android builds",
    url: "https://developer.android.com/studio",
    winget: { id: "Google.AndroidStudio" },
    brew: { name: "android-studio", cask: true },
    instructions: "Install Android Studio and start it once. Its setup downloads the SDK.",
    async find() {
      const root = await firstExisting([process.env.ANDROID_HOME, windows ? path.join(localAppData, "Android", "Sdk") : process.platform === "darwin" ? path.join(os.homedir(), "Library", "Android", "sdk") : path.join(os.homedir(), "Android", "Sdk")]);
      if (!root) return null;
      const tools = await newestFolder(path.join(root, "build-tools"), /^\d/);
      return tools ? { version: tools, path: root } : { path: root, status: "missing", diagnostics: [{ severity: "error", message: "The Android SDK has no build tools", hint: "Install them in Android Studio under SDK Manager." }] };
    },
  },
  {
    id: "steam",
    name: "Steam",
    category: "launcher",
    purpose: "Installs Source, Source 2 and s&box tools",
    url: "https://store.steampowered.com/about/",
    winget: { id: "Valve.Steam" },
    brew: { name: "steam", cask: true },
    async find() {
      const found = await firstExisting(windows ? [path.join(programFilesX86, "Steam", "steam.exe"), path.join(programFiles, "Steam", "steam.exe")] : ["/Applications/Steam.app", path.join(os.homedir(), ".steam", "steam"), path.join(os.homedir(), ".local", "share", "Steam")]);
      return found ? { path: found } : null;
    },
  },
  {
    id: "unity-hub",
    name: "Unity Hub",
    category: "launcher",
    purpose: "Installs Unity editors and manages the Unity license",
    url: "https://unity.com/download",
    winget: { id: "Unity.UnityHub" },
    brew: { name: "unity-hub", cask: true },
    async find() {
      const found = await firstExisting([path.join(programFiles, "Unity Hub", "Unity Hub.exe"), "/Applications/Unity Hub.app", "/opt/unityhub/unityhub"]);
      return found ? { path: found } : null;
    },
  },
  {
    id: "epic-launcher",
    name: "Epic Games Launcher",
    category: "launcher",
    platforms: ["win32", "darwin"],
    purpose: "Installs Unreal Engine",
    url: "https://store.epicgames.com/download",
    winget: { id: "EpicGames.EpicGamesLauncher" },
    brew: { name: "epic-games", cask: true },
    async find() {
      const found = await firstExisting([path.join(programFilesX86, "Epic Games", "Launcher"), path.join(programFiles, "Epic Games", "Launcher"), "/Applications/Epic Games Launcher.app"]);
      return found ? { path: found } : null;
    },
  },
  {
    id: "blender",
    name: "Blender",
    category: "other",
    purpose: "Creates and converts 3D models. Godot imports .blend files through it",
    url: "https://www.blender.org/download/",
    winget: { id: "BlenderFoundation.Blender" },
    brew: { name: "blender", cask: true },
    async find(ctx) {
      const root = path.join(programFiles, "Blender Foundation");
      const newest = windows ? await newestFolder(root, /^Blender /) : null;
      if (newest) return { version: parseVersion(newest) ?? undefined, path: path.join(root, newest, "blender.exe") };
      if (await exists("/Applications/Blender.app")) return { path: "/Applications/Blender.app" };
      return version(ctx, ["blender"], ["--version"]);
    },
  },
  {
    id: "ffmpeg",
    name: "FFmpeg",
    category: "other",
    purpose: "Converts sound and video",
    url: "https://ffmpeg.org/download.html",
    winget: { id: "Gyan.FFmpeg" },
    brew: { name: "ffmpeg" },
    find: (ctx) => version(ctx, ["ffmpeg"], ["-version"]),
  },
];

function installMethods(check: Check): EngineInstallMethod[] {
  const methods: EngineInstallMethod[] = [];
  if (windows && check.winget) {
    const { id, override } = check.winget;
    methods.push({ id: "winget", title: `Install ${check.name} with winget`, command: { command: "winget", args: ["install", "--exact", "--id", id, "--source", "winget", "--accept-source-agreements", "--accept-package-agreements", "--disable-interactivity", ...(override ? ["--override", override] : [])], elevated: true } });
  }
  if (process.platform === "darwin" && check.brew) methods.push({ id: "brew", title: `Install ${check.name} with Homebrew`, command: { command: "brew", args: ["install", ...(check.brew.cask ? ["--cask"] : []), check.brew.name] } });
  methods.push({ id: "manual", title: "Open the official download page", url: check.url, instructions: check.instructions ?? `Download and install ${check.name}, then check again.` });
  return methods;
}

export default definePlugin({
  environment: {
    async scan(ctx) {
      return Promise.all(
        CHECKS.filter((check) => !check.platforms || check.platforms.includes(ctx.platform)).map(async (check): Promise<EnvironmentComponent> => {
          const { platforms: _platforms, winget: _winget, brew: _brew, url: _url, instructions: _instructions, find, ...component } = check;
          try {
            const found = await find(ctx);
            const status = found ? (found.status ?? "ok") : "missing";
            return { ...component, ...found, status, install: status === "ok" ? undefined : installMethods(check) };
          } catch (error) {
            return { ...component, status: "unknown", diagnostics: [{ severity: "warning", message: `The check failed: ${(error as Error).message}` }], install: installMethods(check) };
          }
        }),
      );
    },
  },
});
