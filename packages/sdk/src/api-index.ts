/** One documented symbol of an engine API. Names have no namespace: `Rigidbody.AddForce`. */
export interface ApiEntry {
  symbol: string;
  kind: string;
  signature: string;
  description?: string;
}

const KINDS: Record<string, string> = { T: "class", M: "method", P: "property", F: "field", E: "event" };

/** Reads the XML documentation files that ship next to .NET assemblies. */
export function parseXmlDocs(source: string): ApiEntry[] {
  const entries: ApiEntry[] = [];
  for (const [, kind, name, body] of source.matchAll(/<member name="([TMPFE]):([^"]+)"\s*(?:\/>|>([\s\S]*?)<\/member>)/g)) {
    const [full, parameters] = splitOnce(name!, "(");
    const parts = full!.replace(/``?\d+/g, "").replace("#ctor", "constructor").split(".");
    const symbol = parts.slice(kind === "T" ? -1 : -2).join(".");
    const summary = /<summary>([\s\S]*?)<\/summary>/.exec(body ?? "")?.[1];
    entries.push({
      symbol,
      kind: KINDS[kind!]!,
      signature: parameters === undefined ? full! : `${full}(${parameters.replace(/\)$/, "").replace(/(?:\w+\.)+(\w+)/g, "$1")})`,
      description: summary && clean(summary),
    });
  }
  return entries;
}

function splitOnce(value: string, separator: string): [string, string | undefined] {
  const index = value.indexOf(separator);
  return index < 0 ? [value, undefined] : [value.slice(0, index), value.slice(index + 1)];
}

function clean(xml: string): string {
  return xml
    .replace(/<see(?:also)? (?:cref|langword)="(?:\w:)?([^"]+)"\s*\/>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export interface ApiMatches {
  matches: ApiEntry[];
  /** Signatures of the members when the symbol is a class. */
  members: string[];
  exact: boolean;
}

/** Answer for `engine_api_lookup`: exact matches first, otherwise similar names. */
export function searchApi(entries: ApiEntry[], symbol: string, limit = 20): ApiMatches {
  const wanted = symbol.trim().toLowerCase().replace(/\(.*\)$/, "").replaceAll("::", ".");
  const short = wanted.split(".").slice(-2).join(".");
  const equal = (name: string) => entries.filter((entry) => entry.symbol.toLowerCase() === name);
  // Namespaces can be given or left out.
  const candidates = [equal(wanted), equal(short), equal(wanted.split(".").at(-1)!).filter((entry) => entry.kind === "class" && entry.signature.toLowerCase().endsWith(wanted))];
  const exact = candidates.find((list) => list.length) ?? [];
  const shorten = (entry: ApiEntry): ApiEntry => ({ ...entry, description: entry.description?.slice(0, 600) });
  if (exact.length) {
    const owner = exact.find((entry) => entry.kind === "class");
    const members = owner ? entries.filter((entry) => entry.symbol.toLowerCase().startsWith(`${owner.symbol.toLowerCase()}.`)) : [];
    return { matches: exact.slice(0, limit).map(shorten), members: members.slice(0, Math.max(limit, 80)).map((entry) => `${entry.kind} ${entry.signature}`), exact: true };
  }
  const last = wanted.split(".").at(-1)!;
  const similar = entries.filter((entry) => entry.symbol.toLowerCase().includes(last)).sort((a, b) => a.symbol.length - b.symbol.length);
  return { matches: similar.slice(0, limit).map(shorten), members: [], exact: false };
}
