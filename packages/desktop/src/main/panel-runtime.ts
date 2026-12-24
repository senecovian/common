/** Script that plugin panels load from /__common/panel.js. It defines `window.common`. */
export const PANEL_SCRIPT = `(() => {
  const waiting = new Map();
  const listeners = new Map();
  let next = 1;
  addEventListener("message", ({ source, data }) => {
    if (source !== parent || !data || data.common !== 1) return;
    if (data.type === "result") {
      const call = waiting.get(data.id);
      waiting.delete(data.id);
      if (call) data.error ? call.reject(new Error(data.error)) : call.resolve(data.result);
    } else if (data.type === "event") {
      for (const [listener, prefix] of listeners) if (data.event.type.startsWith(prefix)) listener(data.event);
    } else if (data.type === "theme") document.documentElement.style.colorScheme = data.theme;
  });
  window.common = {
    /** Calls a tool of this plugin and resolves with its result. */
    callTool: (tool, input = {}) => new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      parent.postMessage({ common: 1, type: "tool", id, tool, input }, "*");
    }),
    /** Receives the events this plugin emits, by name prefix. Returns a function that stops it. */
    onEvent: (prefix, listener) => {
      listeners.set(listener, prefix);
      return () => listeners.delete(listener);
    },
  };
  parent.postMessage({ common: 1, type: "ready" }, "*");
})();
`;

/** Optional base styles that match the application. */
export const PANEL_STYLE = `:root { color-scheme: light dark; --bg: light-dark(#f6f7f9, #17191d); --surface: light-dark(#fff, #1e2126); --line: light-dark(#d9dde3, #30343b); --text: light-dark(#1b1f24, #dfe3e8); --muted: light-dark(#5b6470, #98a1ad); --accent: light-dark(#0b66d0, #5aa9ff); }
* { box-sizing: border-box; }
body { margin: 0; padding: 8px; background: var(--bg); color: var(--text); font: 13px/1.45 system-ui, sans-serif; }
button, input, select, textarea { font: inherit; color: inherit; background: var(--surface); border: 1px solid var(--line); border-radius: 4px; padding: 3px 8px; }
button:hover { border-color: var(--accent); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
table { border-collapse: collapse; width: 100%; } td, th { text-align: left; padding: 3px 6px; border-bottom: 1px solid var(--line); }
`;
