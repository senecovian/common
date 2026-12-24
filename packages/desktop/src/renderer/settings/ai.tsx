import type { AgentSettings, ProviderInfo } from "@common/core";
import { useState } from "react";
import { api, useQuery } from "../api.ts";
import { Button, ErrorNote, ExternalLink, Field } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";
import { ModelPicker } from "../views/agent.tsx";

export function AiSettings() {
  const settings = useStore((state) => state.app!.settings);
  const providers = useQuery("providers.list", {}, ["plugins.changed"]);
  const update = (change: Partial<AgentSettings>) => void attempt(() => api("settings.update", { agent: { ...settings.agent, ...change } }));
  return (
    <>
      <section>
        <h2>Model for new conversations</h2>
        <div className="checks"><ModelPicker settings={settings.agent} onChange={update} /></div>
        <div className="columns">
          <Field label="Pause after this many steps" hint="0 never pauses."><input type="number" min={0} defaultValue={settings.agent.maxSteps} onBlur={(event) => update({ maxSteps: event.target.valueAsNumber || 0 })} /></Field>
          <Field label="Summarize the conversation at" hint="Tokens. Lower costs less, higher remembers more."><input type="number" min={20_000} step={10_000} defaultValue={settings.agent.compactAt} onBlur={(event) => update({ compactAt: event.target.valueAsNumber || 200_000 })} /></Field>
        </div>
      </section>
      <section>
        <h2>Providers</h2>
        <p className="muted">What you write, and the project files the AI reads, go to the provider you choose. Local providers keep them on this computer. Keys are kept in the credential store of your system.</p>
        <ErrorNote error={providers.error} />
        <ul className="cards">{providers.data?.map((provider) => <Provider key={provider.id} provider={provider} onChange={() => void providers.reload()} />)}</ul>
      </section>
    </>
  );
}

function Provider({ provider, onChange }: { provider: ProviderInfo; onChange(): void }) {
  const secrets = useQuery("secrets.list", {});
  const [key, setKey] = useState("");
  const [status, setStatus] = useState("");
  const stored = provider.secret ? secrets.data?.includes(provider.secret) : false;
  const refresh = () => {
    void secrets.reload();
    onChange();
  };
  const test = async () => {
    setStatus("Checking");
    try {
      const models = await api("providers.models", { provider: provider.id, refresh: true });
      setStatus(`Works, ${models.length} models`);
    } catch (error) {
      setStatus(`${(error as Error).message} ${(error as { hint?: string }).hint ?? ""}`);
    }
  };
  return (
    <li className="card">
      <header>
        <strong>{provider.name}</strong>
        {provider.docsUrl ? <ExternalLink url={provider.docsUrl}>Documentation</ExternalLink> : null}
        <span className="spacer" />
        <Button onClick={() => void test()}>Check</Button>
      </header>
      {provider.id === "anthropic" && !stored ? <p>Sign in once with <code>ant auth login</code> in a terminal, or enter an API key.</p> : null}
      {provider.secret ? (
        <form
          className="with-button"
          onSubmit={async (event) => {
            event.preventDefault();
            await attempt(() => api("secrets.set", { name: provider.secret!, value: key }), "Key stored");
            setKey("");
            refresh();
          }}
        >
          <input type="password" autoComplete="off" aria-label={`API key for ${provider.name}`} placeholder={stored ? "A key is stored" : provider.secretRequired === false ? "API key (optional)" : "API key"} value={key} onChange={(event) => setKey(event.target.value)} />
          <Button type="submit" disabled={!key.trim()}>Store</Button>
          {stored ? <Button kind="danger" onClick={async () => { await attempt(() => api("secrets.remove", { name: provider.secret! }), "Key removed"); refresh(); }}>Remove</Button> : null}
        </form>
      ) : null}
      {status ? <small role="status">{status}</small> : null}
    </li>
  );
}
