import type { AgentSettings, SessionInfo, TranscriptItem } from "@common/core";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, onEvent, useQuery } from "../api.ts";
import { Markdown } from "../components/markdown.tsx";
import { Button, Empty, ErrorNote, IconButton, timeOf } from "../components/ui.tsx";
import { attempt, useStore } from "../store.ts";

type Image = { mimeType: string; data: string };

/** The conversation with the AI, next to whatever the human is looking at. */
export function Agent() {
  const sessions = useStore((state) => state.sessions);
  const sessionId = useStore((state) => state.sessionId);
  const set = useStore((state) => state.set);
  const session = sessions.find((item) => item.id === sessionId);
  const remove = async (item: SessionInfo) => {
    if (!confirm(`Delete the conversation "${item.title}"? This cannot be undone. Changes to the game stay.`)) return;
    await attempt(() => api("agent.remove", { id: item.id }));
    set({ sessionId: null });
  };
  return (
    <aside className="agent" aria-label="AI">
      <header className="pane-head">
        <select aria-label="Conversation" value={sessionId ?? ""} onChange={(event) => set({ sessionId: event.target.value || null })}>
          <option value="">New conversation</option>
          {sessions.map((item) => <option key={item.id} value={item.id}>{item.status === "running" ? "● " : ""}{item.title} · {timeOf(item.updatedAt)}</option>)}
        </select>
        <IconButton icon="plus" label="New conversation" onClick={() => set({ sessionId: null })} />
        {session ? <IconButton icon="close" label="Delete conversation" onClick={() => void remove(session)} /> : null}
      </header>
      {session ? <Transcript key={session.id} session={session} /> : <Welcome />}
      <Composer key={session?.id ?? "new"} session={session} />
    </aside>
  );
}

function Welcome() {
  const project = useStore((state) => state.app?.project);
  return (
    <div className="transcript">
      <Empty>{project ? "Describe what you want in the game. The AI builds it, runs it and shows you the result. You can review and undo every change." : "Describe the game you have in mind. The AI helps you choose an engine, install it and create the project."}</Empty>
    </div>
  );
}

function Transcript({ session }: { session: SessionInfo }) {
  const [items, setItems] = useState<TranscriptItem[]>([]);
  const [live, setLive] = useState({ text: "", thinking: "", tool: "" });
  const scroller = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const loaded = useQuery("agent.get", { id: session.id });

  useEffect(() => {
    // Items that arrived while the session was loading are newer than the loaded ones.
    if (loaded.data) setItems((current) => [...loaded.data!.transcript, ...current.filter((item) => !loaded.data!.transcript.some((other) => other.id === item.id))]);
  }, [loaded.data]);

  useEffect(
    () =>
      onEvent(({ type, payload }) => {
        const data = payload as { sessionId?: string; id?: string; status?: string; item?: TranscriptItem; delta?: { type: string; text?: string; name?: string } };
        if (type === "agent.delta" && data.sessionId === session.id) {
          const { delta } = data;
          setLive((old) => (delta!.type === "text" ? { ...old, text: old.text + delta!.text } : delta!.type === "thinking" ? { ...old, thinking: old.thinking + delta!.text } : { ...old, tool: delta!.name ?? "" }));
        } else if (type === "agent.item" && data.sessionId === session.id) {
          const item = data.item!;
          setItems((old) => (old.some((other) => other.id === item.id) ? old.map((other) => (other.id === item.id ? item : other)) : [...old, item]));
          if (item.type !== "user") setLive({ text: "", thinking: "", tool: "" });
        } else if (type === "agent.status" && data.id === session.id && data.status === "idle") setLive({ text: "", thinking: "", tool: "" });
      }),
    [session.id],
  );

  useLayoutEffect(() => {
    if (follow.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [items, live]);

  const working = session.status !== "idle";
  return (
    <div
      className="transcript"
      ref={scroller}
      role="log"
      aria-label="Conversation"
      tabIndex={0}
      onScroll={({ currentTarget }) => (follow.current = currentTarget.scrollHeight - currentTarget.scrollTop - currentTarget.clientHeight < 60)}
    >
      <ErrorNote error={loaded.error} />
      {items.map((item) => <Item key={item.id} item={item} />)}
      {live.thinking && !live.text ? <details className="thinking" open><summary>Thinking</summary>{live.thinking.slice(-1500)}</details> : null}
      {live.text ? <div className="message assistant"><Markdown text={live.text} /></div> : null}
      {working ? <div className="working" role="status">{session.status === "stopping" ? "Stopping" : live.tool ? `Preparing ${live.tool}` : "Working"}{session.queued ? `, ${session.queued} messages queued` : ""}</div> : null}
      {!working && items.length && items.at(-1)!.type === "notice" ? <Button onClick={() => void attempt(() => api("agent.resume", { id: session.id }))}>Continue</Button> : null}
    </div>
  );
}

const Item = memo(function Item({ item }: { item: TranscriptItem }) {
  const openTab = useStore((state) => state.openTab);
  switch (item.type) {
    case "user":
      return <div className="message user">{item.text}{item.images ? <small>{item.images} images attached</small> : null}</div>;
    case "assistant":
      return (
        <div className="message assistant">
          {item.thinking ? <details className="thinking"><summary>Thinking</summary>{item.thinking}</details> : null}
          <Markdown text={item.text} />
        </div>
      );
    case "notice":
      return <div className={`note ${item.level === "warning" ? "warn" : item.level}`}>{item.text}</div>;
    case "tool":
      return (
        <details className={`tool ${item.status}`}>
          <summary>
            <span className="status" aria-label={item.status} />
            <span>{item.title}</span>
            <small>{item.error ?? item.summary ?? describe(item.input)}</small>
          </summary>
          <pre className="log">{JSON.stringify(item.input, null, 2)}</pre>
          {item.error ? <div className="note error">{item.error}</div> : null}
          {item.checkpoint ? <Button onClick={() => openTab({ kind: "checkpoint", checkpoint: item.checkpoint!, title: item.title })}>Show the change</Button> : null}
          {item.images?.map((image, index) => <img key={index} alt="Result of the tool" src={`data:${image.mimeType};base64,${image.data}`} />)}
          {item.changes?.length ? <ul className="plain">{item.changes.map((change) => <li key={change.path}><button type="button" className="link" onClick={() => openTab({ kind: "file", path: change.path })}>{change.path}</button> <small>{change.kind}</small></li>)}</ul> : null}
        </details>
      );
  }
});

function describe(input: unknown): string {
  const values = Object.values((input as Record<string, unknown> | null) ?? {});
  const first = values.find((value) => typeof value === "string") as string | undefined;
  return first?.split("\n")[0]!.slice(0, 120) ?? "";
}

function Composer({ session }: { session?: SessionInfo }) {
  const defaults = useStore((state) => state.app!.settings.agent);
  const set = useStore((state) => state.set);
  const [text, setText] = useState("");
  const [images, setImages] = useState<Image[]>([]);
  const [draft, setDraft] = useState<Partial<AgentSettings>>({});
  const settings = session?.settings ?? { ...defaults, ...draft };
  const working = session && session.status !== "idle";

  const configure = (change: Partial<AgentSettings>) => {
    if (session) void attempt(() => api("agent.configure", { id: session.id, settings: change }));
    else setDraft({ ...draft, ...change });
  };
  const addFiles = async (files: Iterable<File>) => {
    const pictures = [...files].filter((file) => /^image\/(png|jpeg|gif|webp)$/.test(file.type));
    const read = await Promise.all(
      pictures.map(async (file): Promise<Image> => {
        const url = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        return { mimeType: file.type, data: url.slice(url.indexOf(",") + 1) };
      }),
    );
    setImages((old) => [...old, ...read]);
  };
  const send = async () => {
    if (!text.trim() && !images.length) return;
    const message = { text, images };
    const done = await attempt(async () => {
      let id = session?.id;
      if (!id) {
        const chosen = settings.model ? settings : { ...(await api("agent.suggestModel")), ...draft };
        if (!chosen.model) {
          set({ settings: "ai" });
          throw new Error("Connect an AI provider first");
        }
        id = (await api("agent.create", chosen)).id;
        useStore.setState({ sessions: await api("agent.sessions"), sessionId: id });
      }
      await api("agent.send", { id, ...message });
      return true;
    });
    if (done) {
      setText("");
      setImages([]);
    }
  };
  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        void addFiles(event.dataTransfer.files);
      }}
    >
      {images.length ? (
        <div className="attachments">
          {images.map((image, index) => (
            <button type="button" key={index} title="Remove" onClick={() => setImages(images.filter((_, other) => other !== index))}><img alt={`Attachment ${index + 1}`} src={`data:${image.mimeType};base64,${image.data}`} /></button>
          ))}
        </div>
      ) : null}
      <textarea
        aria-label="Message to the AI"
        placeholder={working ? "Add something while the AI works" : "What should happen next?"}
        rows={3}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onPaste={(event) => event.clipboardData.files.length && void addFiles(event.clipboardData.files)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void send();
        }}
      />
      <div className="composer-bar">
        <ModelPicker settings={settings} onChange={configure} />
        <span className="spacer" />
        {session ? <small className="muted" title={`${session.usage.input.toLocaleString()} tokens in, of which ${session.usage.cached.toLocaleString()} from cache. ${session.usage.output.toLocaleString()} out.`}>{Math.round(session.usage.context / 1000)}k</small> : null}
        {working ? <IconButton icon="stop" label="Stop the AI" className="stop" onClick={() => void attempt(() => api("agent.stop", { id: session.id }))} /> : null}
        <IconButton icon="send" label="Send (Enter)" type="submit" disabled={!text.trim() && !images.length} />
      </div>
    </form>
  );
}

export function ModelPicker({ settings, onChange }: { settings: AgentSettings; onChange(change: Partial<AgentSettings>): void }) {
  const providers = useQuery("providers.list", {}, ["plugins.changed", "settings.changed"]);
  const provider = providers.data?.find((item) => item.id === settings.provider);
  const models = useQuery("providers.models", provider ? { provider: provider.id } : null);
  const model = models.data?.find((item) => item.id === settings.model);
  const known = models.data ?? [];
  return (
    <>
      <select
        aria-label="AI provider"
        value={settings.provider}
        onChange={async (event) => {
          const next = providers.data!.find((item) => item.id === event.target.value)!;
          const list = await attempt(() => api("providers.models", { provider: next.id }));
          const choice = list?.find((item) => item.id === next.defaultModel) ?? list?.[0];
          if (choice) onChange({ provider: next.id, model: choice.id });
        }}
      >
        {settings.provider ? null : <option value="">Provider</option>}
        {providers.data?.map((item) => <option key={item.id} value={item.id} disabled={!item.configured}>{item.name}{item.configured ? "" : " (needs key)"}</option>)}
      </select>
      {settings.provider ? (
        <select aria-label="Model" title={models.error?.message} value={settings.model} onChange={(event) => onChange({ model: event.target.value })}>
          {model ? null : <option value={settings.model}>{settings.model || "Model"}</option>}
          {known.map((item) => <option key={item.id} value={item.id} disabled={!item.supportsTools}>{item.name}{item.supportsTools ? "" : " (no tools)"}</option>)}
        </select>
      ) : null}
      {model && model.reasoning.length > 1 ? (
        <select aria-label="Reasoning" value={model.reasoning.includes(settings.reasoning) ? settings.reasoning : model.reasoning[0]} onChange={(event) => onChange({ reasoning: event.target.value as AgentSettings["reasoning"] })}>
          {model.reasoning.map((level) => <option key={level} value={level}>{level === "off" ? "No reasoning" : `Reasoning: ${level}`}</option>)}
        </select>
      ) : null}
    </>
  );
}
