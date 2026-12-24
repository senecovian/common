import path from "node:path";
import { exec } from "./process.ts";
import { CommonError, JsonStore } from "./util.ts";

/**
 * Credentials, kept by the operating system: DPAPI on Windows, Keychain on macOS and the Secret
 * Service on Linux. Common never writes a secret to disk in clear text. An environment variable
 * COMMON_SECRET_<NAME> overrides the store, for servers and CI. The usual <NAME>_API_KEY variables
 * work too, but a stored secret wins over them.
 */
interface Backend {
  read(name: string): Promise<string | null>;
  write(name: string, value: string): Promise<void>;
  remove(name: string): Promise<void>;
}

const SERVICE = "Common Harness";
const POWERSHELL = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];

function windowsBackend(store: JsonStore<Record<string, string>>): Backend {
  // The value travels through stdin, so it never appears in a command line.
  const run = async (script: string, input: string) => {
    const result = await exec("powershell.exe", [...POWERSHELL, `Add-Type -AssemblyName System.Security; $v=[Console]::In.ReadToEnd().Trim(); ${script}`], { input, timeoutMs: 30_000 });
    if (result.code !== 0) throw new CommonError("secret_store_failed", `Windows data protection failed: ${result.stderr.trim()}`);
    return result.stdout.trim();
  };
  return {
    async read(name) {
      const encrypted = store.value[name];
      if (!encrypted) return null;
      const encoded = await run("[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($v),$null,'CurrentUser'))", encrypted);
      return Buffer.from(encoded, "base64").toString("utf8");
    },
    async write(name, value) {
      const encrypted = await run("[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String($v),$null,'CurrentUser'))", Buffer.from(value, "utf8").toString("base64"));
      await store.update((values) => void (values[name] = encrypted));
    },
    async remove(name) {
      await store.update((values) => void delete values[name]);
    },
  };
}

const macBackend: Backend = {
  async read(name) {
    const result = await exec("security", ["find-generic-password", "-s", SERVICE, "-a", name, "-w"]);
    return result.code === 0 ? Buffer.from(result.stdout.trim(), "base64").toString("utf8") : null;
  },
  async write(name, value) {
    // Interactive mode reads the command from stdin and keeps the value out of the process list.
    const encoded = Buffer.from(value, "utf8").toString("base64");
    const result = await exec("security", ["-i"], { input: `add-generic-password -U -s "${SERVICE}" -a "${name}" -w "${encoded}"\n` });
    if (result.code !== 0 || result.stderr.trim()) throw new CommonError("secret_store_failed", `Keychain refused the secret: ${result.stderr.trim()}`);
  },
  async remove(name) {
    await exec("security", ["delete-generic-password", "-s", SERVICE, "-a", name]);
  },
};

const linuxBackend: Backend = {
  async read(name) {
    const result = await exec("secret-tool", ["lookup", "service", SERVICE, "account", name]);
    return result.code === 0 && result.stdout ? result.stdout : null;
  },
  async write(name, value) {
    const result = await exec("secret-tool", ["store", "--label", `${SERVICE}: ${name}`, "service", SERVICE, "account", name], { input: value });
    if (result.code !== 0) throw new CommonError("secret_store_failed", `The Secret Service refused the secret: ${result.stderr.trim()}`);
  },
  async remove(name) {
    await exec("secret-tool", ["clear", "service", SERVICE, "account", name]);
  },
};

export class Secrets {
  #backend: Backend;
  #names: JsonStore<string[]>;
  #cache = new Map<string, string | null>();

  private constructor(backend: Backend, names: JsonStore<string[]>) {
    this.#backend = backend;
    this.#names = names;
  }

  static async open(home: string): Promise<Secrets> {
    const names = await JsonStore.open<string[]>(path.join(home, "secrets.json"), []);
    if (process.platform === "win32") return new Secrets(windowsBackend(await JsonStore.open(path.join(home, "secrets.dpapi.json"), {})), names);
    return new Secrets(process.platform === "darwin" ? macBackend : linuxBackend, names);
  }

  #check(name: string): void {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new CommonError("invalid_input", `Invalid secret name: ${name}`);
  }

  static variable(name: string): string {
    return `COMMON_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  }

  static keyVariable(name: string): string {
    return `${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
  }

  async get(name: string): Promise<string | null> {
    this.#check(name);
    const override = process.env[Secrets.variable(name)];
    if (override) return override;
    if (!this.#names.value.includes(name)) return process.env[Secrets.keyVariable(name)] || null;
    if (!this.#cache.has(name)) {
      try {
        this.#cache.set(name, await this.#backend.read(name));
      } catch (error) {
        if ((error as CommonError).code === "command_not_found") return null;
        throw error;
      }
    }
    return this.#cache.get(name) ?? null;
  }

  async set(name: string, value: string): Promise<void> {
    this.#check(name);
    if (!value.trim()) throw new CommonError("invalid_input", "The secret is empty");
    try {
      await this.#backend.write(name, value.trim());
    } catch (error) {
      if ((error as CommonError).code === "command_not_found") {
        throw new CommonError("secret_store_missing", "No credential store was found on this system", `Install libsecret-tools, or set the environment variable ${Secrets.variable(name)}.`);
      }
      throw error;
    }
    this.#cache.set(name, value.trim());
    if (!this.#names.value.includes(name)) await this.#names.update((names) => void names.push(name));
  }

  async remove(name: string): Promise<void> {
    this.#check(name);
    await this.#backend.remove(name);
    this.#cache.delete(name);
    await this.#names.update((names) => names.filter((other) => other !== name));
  }

  /** Names only. Values never leave the core except to a plugin that declared the secret. */
  list(): string[] {
    return [...this.#names.value];
  }

  has(name: string): boolean {
    return Boolean(process.env[Secrets.variable(name)] || process.env[Secrets.keyVariable(name)]) || this.#names.value.includes(name);
  }
}
