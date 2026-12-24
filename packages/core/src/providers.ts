import type { ModelDelta, ModelInfo, ModelRequest, ModelResponse, ProviderDescriptor } from "@common/sdk";
import type { PluginManager } from "./plugins.ts";
import type { Secrets } from "./secrets.ts";
import { CommonError, errorMessage } from "./util.ts";

export interface ProviderInfo extends ProviderDescriptor {
  plugin: string;
  configured: boolean;
}

export class ProviderService {
  #plugins: PluginManager;
  #secrets: Secrets;
  #models = new Map<string, { at: number; models: ModelInfo[] }>();

  constructor(options: { plugins: PluginManager; secrets: Secrets }) {
    this.#plugins = options.plugins;
    this.#secrets = options.secrets;
  }

  list(): ProviderInfo[] {
    return this.#plugins.active().flatMap((plugin) =>
      (plugin.contributions.providers ?? []).map((provider) => ({
        ...provider,
        plugin: plugin.id,
        configured: provider.secretRequired === false || !provider.secret || this.#secrets.has(provider.secret),
      })),
    );
  }

  get(id: string): ProviderInfo {
    const provider = this.list().find((candidate) => candidate.id === id);
    if (!provider) throw new CommonError("unknown_provider", `There is no AI provider ${id}`);
    return provider;
  }

  async models(id: string, refresh = false): Promise<ModelInfo[]> {
    const cached = this.#models.get(id);
    if (cached && !refresh && Date.now() - cached.at < 10 * 60_000) return cached.models;
    const provider = this.get(id);
    const models = await this.#plugins.request<ModelInfo[]>(provider.plugin, "provider/models", { provider: id, context: {} }, { timeoutMs: 30_000 });
    this.#models.set(id, { at: Date.now(), models });
    return models;
  }

  async model(id: string, model: string): Promise<ModelInfo> {
    const known = (await this.models(id).catch(() => [])).find((candidate) => candidate.id === model);
    // A model the list does not mention can still exist. Assume modest limits.
    return known ?? { id: model, name: model, contextWindow: 128_000, maxOutput: 16_000, supportsTools: true, supportsImages: false, reasoning: ["off"] };
  }

  async stream(id: string, request: ModelRequest, onDelta: (delta: ModelDelta) => void, signal: AbortSignal): Promise<ModelResponse> {
    const provider = this.get(id);
    try {
      return await this.#plugins.stream<ModelResponse>(provider.plugin, "provider/stream", { provider: id, request, context: {} }, onDelta, signal);
    } catch (error) {
      if (signal.aborted) throw new CommonError("cancelled", "Stopped");
      const data = (error as { data?: { code?: string; hint?: string } }).data;
      throw new CommonError(data?.code ?? "provider_failed", `${provider.name}: ${errorMessage(error)}`, data?.hint);
    }
  }
}
