import type { ButtonHTMLAttributes, KeyboardEvent, ReactNode } from "react";
import { useEffect, useRef } from "react";
import type { ApiError } from "../api.ts";

const ICONS = {
  files: "M3 2h5l1 2h4v9H3z",
  search: "M7 2a5 5 0 1 0 3 9l3 3 1-1-3-3a5 5 0 0 0-4-8zm0 1.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z",
  scene: "M6 1h4v3H8.7v2H13v3h1v4h-4V9h1.7V7.3H4.3V9H6v4H2V9h1V6h4.3V4H6z",
  changes: "M4 1h1.500v3H9v1.500H5.500v3H4v-3H1V4h3zM8 11h6v1.500H8zM12.500 2 14 3.5 4.500 14 3 12.500z",
  tasks: "M1.500 3.5 3 5l2.500-3 1 .8L3.100 7 .8 4.600zM8 3h6v1.500H8zM1.500 10.500 3 12l2.500-3 1 .8L3.100 14l-2.300-2.400zM8 10.500h6V12H8z",
  git: "M4 1.500a2 2 0 0 1 .8 3.800v4.200A5 5 0 0 1 8 8.200c1.400 0 2-.5 2.200-1.400a2 2 0 1 1 1.600.1C11.500 8.800 10 9.800 8 9.800c-1.600 0-2.600.5-3 1.100a2 2 0 1 1-1.800-.2V5.300A2 2 0 0 1 4 1.500z",
  play: "M4 2.500v11l9-5.500z",
  stop: "M3.5 3.5h9v9h-9z",
  close: "m4 3 4 4 4-4 1 1-4 4 4 4-1 1-4-4-4 4-1-1 4-4-4-4z",
  plus: "M7.200 2.500h1.600v4.700h4.700v1.600H8.800v4.700H7.200V8.800H2.500V7.200h4.700z",
  gear: "M7 1h2l.4 1.800 1.200.5 1.600-1 1.400 1.400-1 1.600.5 1.200L15 7v2l-1.900.5-.5 1.200 1 1.600-1.400 1.400-1.600-1-1.200.5L9 15H7l-.4-1.800-1.200-.5-1.600 1-1.400-1.400 1-1.600-.5-1.200L1 9V7l1.900-.5.5-1.200-1-1.600 1.400-1.400 1.600 1 1.200-.5zm1 4.500a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5z",
  undo: "M6 2 1.500 6 6 10V7.500h3.5a2.500 2.500 0 0 1 0 5H5V14h4.500a4 4 0 0 0 0-8H6z",
  refresh: "M8 2.500a5.500 5.500 0 0 1 4.3 2.100L14 3v4.500H9.500l1.7-1.7A4 4 0 1 0 12 9h1.500A5.500 5.500 0 1 1 8 2.500z",
  chat: "M2 2.500h12v8H7L3.5 13.5v-3H2z",
  panel: "M1.500 2.500h13v11h-13zM3 4v5h10V4z",
  send: "M2 2.500 14.500 8 2 13.5V9.200L9 8 2 6.800z",
  check: "m2.500 8 3.5 3.5 7.500-8 1 1L6 13.5 1.500 9z",
  chevron: "m5.500 3 5 5-5 5-1-1 4-4-4-4z",
  home: "M8 2 1.500 8H3v5.500h3.5V10h3v3.5H13V8h1.500z",
  camera: "M5.500 3h5l1 1.500H14v8H2v-8h2.500zM8 6a2.500 2.500 0 1 0 0 5 2.500 2.500 0 0 0 0-5z",
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" fillRule="evenodd" aria-hidden="true">
      <path d={ICONS[name]} />
    </svg>
  );
}

export function IconButton({ icon, label, active, className = "", ...rest }: { icon: IconName; label: string; active?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" className={`icon-button ${active ? "active" : ""} ${className}`} aria-label={label} title={label} aria-pressed={active} {...rest}>
      <Icon name={icon} />
    </button>
  );
}

export function Button({ kind = "normal", className = "", ...rest }: { kind?: "normal" | "primary" | "danger" | "link" } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return <button type="button" className={`button ${kind} ${className}`} {...rest} />;
}

/** Tabs that follow the ARIA pattern: arrow keys move, only the active tab is in the tab order. */
export function TabBar<T extends string>({ label, tabs, active, onSelect, children }: { label: string; tabs: { id: T; title: string; badge?: number }[]; active: T | null; onSelect(id: T): void; children?: ReactNode }) {
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    const index = tabs.findIndex((tab) => tab.id === active);
    const next = tabs[(index + step + tabs.length) % tabs.length]!;
    onSelect(next.id);
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${next.id}"]`)?.focus();
  };
  return (
    <div className="tab-bar">
      <div role="tablist" aria-label={label} onKeyDown={move}>
        {tabs.map((tab, index) => (
          <button type="button" role="tab" key={tab.id} data-tab={tab.id} aria-selected={tab.id === active} tabIndex={tab.id === active || (!active && index === 0) ? 0 : -1} onClick={() => onSelect(tab.id)}>
            {tab.title}
            {tab.badge ? <span className="badge">{tab.badge}</span> : null}
          </button>
        ))}
      </div>
      {children}
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint ? <small>{hint}</small> : null}
    </label>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

export function ErrorNote({ error }: { error: ApiError | null | undefined }) {
  if (!error) return null;
  return (
    <div className="note error" role="alert">
      {error.message}
      {error.hint ? <small>{error.hint}</small> : null}
    </div>
  );
}

export function ExternalLink({ url, children }: { url: string; children: ReactNode }) {
  return (
    <a
      href={url}
      onClick={(event) => {
        event.preventDefault();
        void window.common.openExternal(url);
      }}
    >
      {children}
    </a>
  );
}

/** Modal dialog on the native element, which handles focus, Escape and the backdrop. */
export function Dialog({ title, onClose, children, wide }: { title: string; onClose(): void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    if (!dialog.open) dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={wide ? "wide" : ""}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <header>
        <h2>{title}</h2>
        <IconButton icon="close" label="Close" onClick={onClose} />
      </header>
      {children}
    </dialog>
  );
}

export function timeOf(iso: string): string {
  const date = new Date(iso);
  const today = date.toDateString() === new Date().toDateString();
  return today ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString([], { month: "short", day: "numeric" });
}
