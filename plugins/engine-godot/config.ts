/** Reads Godot's ConfigFile format. Values stay in their text form, because most tools only show them. */
export function readConfig(source: string): Record<string, Record<string, string>> {
  const sections: Record<string, Record<string, string>> = { "": {} };
  let section = sections[""]!;
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const header = /^\[(.+)\]\s*$/.exec(line);
    if (header) {
      section = sections[header[1]!] ??= {};
      continue;
    }
    if (/^\s*(;|$)/.test(line)) continue;
    const split = line.indexOf("=");
    if (split < 0) continue;
    let value = line.slice(split + 1);
    // Dictionaries, arrays and strings can span lines.
    while (open(value) && index + 1 < lines.length) value += `\n${lines[++index]}`;
    section[line.slice(0, split).trim().replace(/^"(.*)"$/, "$1")] = value.trim();
  }
  return sections;
}

function open(value: string): boolean {
  let depth = 0;
  let quoted = false;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quoted) {
      if (char === "\\") index++;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{" || char === "[" || char === "(") depth++;
    else if (char === "}" || char === "]" || char === ")") depth--;
  }
  return quoted || depth > 0;
}

export function unquote(value: string | undefined): string {
  if (!value) return "";
  const match = /^&?"([\s\S]*)"$/.exec(value);
  return match ? match[1]!.replace(/\\(["\\])/g, "$1") : value;
}

/** Input actions with readable bindings. */
export function inputActions(section: Record<string, string>): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(section).map(([name, value]) => [
      name,
      [...value.matchAll(/Object\((InputEvent\w+),(.*?)(?="script":null\)|$)/gs)].map(([, type, body]) => {
        const code = /"(?:physical_)?keycode":([1-9]\d*)/.exec(body!)?.[1];
        if (type === "InputEventKey" && code) return `key ${Number(code) < 0x110000 ? String.fromCodePoint(Number(code)) : code}`;
        const button = /"button_index":(\d+)/.exec(body!)?.[1];
        return button ? `${type === "InputEventMouseButton" ? "mouse" : "gamepad"} button ${button}` : type!.replace("InputEvent", "").toLowerCase();
      }),
    ]),
  );
}
