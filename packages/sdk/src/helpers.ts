import type { ContentPart, ToolResult } from "./types.ts";

export function success(data?: unknown, summary?: string, content?: ContentPart[]): ToolResult {
  return { ok: true, data, summary, content };
}

export function failure(code: string, message: string, hint?: string): ToolResult {
  return { ok: false, error: { code, message, hint } };
}

export function text(value: string): ContentPart {
  return { type: "text", text: value };
}

/** First dotted version in a string, or null. */
export function parseVersion(value: string): string | null {
  return /\d+(?:\.\d+)+/.exec(value)?.[0] ?? null;
}

/** Valve KeyValues: repeated keys are common, so every key maps to a list. */
export type KeyValues = { key: string; value: string | KeyValues }[];

/** Parses the KeyValues text format used by Steam and Source (.vdf, .acf, gameinfo.txt, .vmf). */
export function parseKeyValues(source: string): KeyValues {
  let pos = 0;
  const skip = () => {
    for (;;) {
      while (pos < source.length && /\s/.test(source[pos]!)) pos++;
      if (source.startsWith("//", pos)) {
        const end = source.indexOf("\n", pos);
        pos = end < 0 ? source.length : end + 1;
      } else return;
    }
  };
  const token = (): string => {
    if (source[pos] === '"') {
      let out = "";
      pos++;
      while (pos < source.length && source[pos] !== '"') {
        // Only escaped quotes and backslashes: Windows paths in gameinfo.txt are often unescaped.
        if (source[pos] === "\\" && (source[pos + 1] === '"' || source[pos + 1] === "\\")) pos++;
        out += source[pos++];
      }
      pos++;
      return out;
    }
    const start = pos;
    while (pos < source.length && !/[\s{}"]/.test(source[pos]!)) pos++;
    return source.slice(start, pos);
  };
  const block = (nested: boolean): KeyValues => {
    const entries: KeyValues = [];
    for (;;) {
      skip();
      if (pos >= source.length) return entries;
      if (source[pos] === "}") {
        pos++;
        if (nested) return entries;
        continue;
      }
      if (source[pos] === "{") {
        // A block without a key is malformed: keep its content rather than fail.
        pos++;
        entries.push({ key: "", value: block(true) });
        continue;
      }
      const key = token();
      skip();
      if (source[pos] === "[") {
        // Platform conditional before a block or value.
        pos = source.indexOf("]", pos) + 1 || source.length;
        skip();
      }
      if (source[pos] === "{") {
        pos++;
        entries.push({ key, value: block(true) });
      } else {
        entries.push({ key, value: token() });
        while (source[pos] === " " || source[pos] === "\t") pos++;
        if (source[pos] === "[") pos = source.indexOf("]", pos) + 1 || source.length;
      }
    }
  };
  return block(false);
}

export function stringifyKeyValues(entries: KeyValues, indent = ""): string {
  let out = "";
  for (const { key, value } of entries) {
    if (typeof value === "string") out += `${indent}"${key}" "${value}"\n`;
    else out += `${indent}${key}\n${indent}{\n${stringifyKeyValues(value, indent + "\t")}${indent}}\n`;
  }
  return out;
}
