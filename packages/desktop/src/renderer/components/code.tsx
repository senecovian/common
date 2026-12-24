import { useEffect, useRef, useState } from "react";
import type * as MonacoModule from "../monaco.ts";

let loading: Promise<typeof MonacoModule> | undefined;
const load = () => (loading ??= import("../monaco.ts"));

function useMonaco(): typeof MonacoModule | null {
  const [module, setModule] = useState<typeof MonacoModule | null>(null);
  useEffect(() => {
    let live = true;
    void load().then((loaded) => live && setModule(loaded));
    return () => void (live = false);
  }, []);
  return module;
}

export function CodeEditor({ path, value, line, onChange, onSave }: { path: string; value: string; line?: number; onChange(value: string): void; onSave(): void }) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<MonacoModule.monaco.editor.IStandaloneCodeEditor>(null);
  const handlers = useRef({ onChange, onSave });
  handlers.current = { onChange, onSave };
  const module = useMonaco();

  useEffect(() => {
    if (!module) return;
    const { monaco, EDITOR_OPTIONS } = module;
    const uri = monaco.Uri.from({ scheme: "project", path: `/${path}` });
    const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(value, undefined, uri);
    if (model.getValue() !== value) model.setValue(value);
    const instance = monaco.editor.create(host.current!, { ...EDITOR_OPTIONS, model, automaticLayout: true, ariaLabel: path });
    editor.current = instance;
    instance.onDidChangeModelContent(() => handlers.current.onChange(instance.getValue()));
    instance.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => handlers.current.onSave());
    instance.focus();
    return () => {
      editor.current = null;
      instance.dispose();
      model.dispose();
    };
    // The value is applied below, so that typing does not create a new editor.
  }, [module, path]);

  useEffect(() => {
    const instance = editor.current;
    // Changed on disk, for example by the AI. Keep the position.
    if (instance && instance.getValue() !== value) {
      const state = instance.saveViewState();
      instance.setValue(value);
      instance.restoreViewState(state);
    }
  }, [value]);

  useEffect(() => {
    if (!line || !editor.current) return;
    editor.current.revealLineInCenter(line);
    editor.current.setPosition({ lineNumber: line, column: 1 });
  }, [module, line, path]);

  return <div ref={host} className="code">{module ? null : <div className="empty">Loading editor</div>}</div>;
}

export function DiffView({ path, before, after, compact }: { path: string; before: string | null; after: string | null; compact?: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const module = useMonaco();
  useEffect(() => {
    if (!module) return;
    const { monaco, EDITOR_OPTIONS } = module;
    // The path only selects the language. The query keeps each model unique.
    const model = (text: string | null, side: string) => monaco.editor.createModel(text ?? "", undefined, monaco.Uri.from({ scheme: "diff", path: `/${path}`, query: `${side}-${crypto.randomUUID()}` }));
    const original = model(before, "before");
    const modified = model(after, "after");
    const diff = monaco.editor.createDiffEditor(host.current!, { ...EDITOR_OPTIONS, automaticLayout: true, readOnly: true, originalEditable: false, renderSideBySide: !compact, useInlineViewWhenSpaceIsLimited: true, hideUnchangedRegions: { enabled: true }, lineNumbers: compact ? "off" : "on" });
    diff.setModel({ original, modified });
    return () => {
      diff.dispose();
      original.dispose();
      modified.dispose();
    };
  }, [module, path, before, after, compact]);
  return <div ref={host} className="code">{module ? null : <div className="empty">Loading comparison</div>}</div>;
}
