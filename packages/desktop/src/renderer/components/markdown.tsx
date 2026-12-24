import type { ReactNode } from "react";
import { ExternalLink } from "./ui.tsx";

/**
 * Renders the Markdown that models write: headings, lists, tables, code, emphasis and links. It
 * builds React elements and never HTML strings, so model output cannot inject markup.
 */
export function Markdown({ text }: { text: string }) {
  return <div className="markdown">{blocks(text)}</div>;
}

function blocks(text: string): ReactNode[] {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const out: ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const key = index;
    const fence = /^\s*(`{3,}|~{3,})\s*(\S*)/.exec(line);
    if (fence) {
      const body: string[] = [];
      for (index++; index < lines.length && !lines[index]!.trim().startsWith(fence[1]!); index++) body.push(lines[index]!);
      index++;
      out.push(<pre key={key}><code>{body.join("\n")}</code></pre>);
      continue;
    }
    if (!line.trim()) {
      index++;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const Tag = `h${Math.min(heading[1]!.length + 2, 6)}` as "h3";
      out.push(<Tag key={key}>{inline(heading[2]!)}</Tag>);
      index++;
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(<hr key={key} />);
      index++;
      continue;
    }
    if (line.includes("|") && /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(lines[index + 1] ?? "")) {
      const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
      const rows: string[][] = [];
      for (index += 2; index < lines.length && lines[index]!.includes("|"); index++) rows.push(cells(lines[index]!));
      out.push(
        <table key={key}>
          <thead><tr>{cells(line).map((cell, column) => <th key={column}>{inline(cell)}</th>)}</tr></thead>
          <tbody>{rows.map((row, number) => <tr key={number}>{row.map((cell, column) => <td key={column}>{inline(cell)}</td>)}</tr>)}</tbody>
        </table>,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      for (; index < lines.length && /^\s*>/.test(lines[index]!); index++) body.push(lines[index]!.replace(/^\s*> ?/, ""));
      out.push(<blockquote key={key}>{blocks(body.join("\n"))}</blockquote>);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+/.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2]!);
      const indent = item[1]!.length;
      const items: string[][] = [];
      for (; index < lines.length; index++) {
        const current = lines[index]!;
        const marker = /^(\s*)([-*+]|\d+[.)])\s+/.exec(current);
        if (marker && marker[1]!.length <= indent) {
          if (/\d/.test(marker[2]!) !== ordered) break;
          items.push([current.slice(marker[0].length)]);
        } else if (/^\s+\S/.test(current)) items.at(-1)!.push(current.replace(new RegExp(`^\\s{0,${indent + item[2]!.length + 1}}`), ""));
        else if (!current.trim() && /^(\s+\S|\s*([-*+]|\d+[.)])\s)/.test(lines[index + 1] ?? "")) items.at(-1)!.push("");
        else break;
      }
      const children = items.map((body, number) => <li key={number}>{body.length === 1 ? inline(body[0]!) : blocks(body.join("\n"))}</li>);
      out.push(ordered ? <ol key={key} start={Number.parseInt(item[2]!, 10)}>{children}</ol> : <ul key={key}>{children}</ul>);
      continue;
    }
    const paragraph: string[] = [];
    for (; index < lines.length && lines[index]!.trim() && (!paragraph.length || !/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|`{3}|~{3})/.test(lines[index]!)); index++) paragraph.push(lines[index]!);
    out.push(<p key={key}>{inline(paragraph.join("\n"))}</p>);
  }
  return out;
}

const INLINE = /(`+)(.+?)\1|\*\*(.+?)\*\*|(?<![\w*])\*([^*\s](?:[^*]*[^*\s])?)\*|(?<!\w)_([^_\s](?:[^_]*[^_\s])?)_(?!\w)|~~(.+?)~~|\[([^\]]+)\]\((\S+?)\)|(https:\/\/[^\s<>)\]]+)/s;

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let rest = text;
  for (let key = 0; rest; key++) {
    const match = INLINE.exec(rest);
    if (!match) {
      out.push(rest);
      break;
    }
    if (match.index) out.push(rest.slice(0, match.index));
    const [whole, , code, strong, star, underscore, deleted, label, target, bare] = match;
    if (code !== undefined) out.push(<code key={key}>{code}</code>);
    else if (strong !== undefined) out.push(<strong key={key}>{inline(strong)}</strong>);
    else if (star !== undefined || underscore !== undefined) out.push(<em key={key}>{inline((star ?? underscore)!)}</em>);
    else if (deleted !== undefined) out.push(<del key={key}>{inline(deleted)}</del>);
    else {
      const url = target ?? bare!;
      const content = label === undefined ? url : inline(label);
      out.push(/^https:\/\//.test(url) ? <ExternalLink key={key} url={url}>{content}</ExternalLink> : <span key={key}>{content}</span>);
    }
    rest = rest.slice(match.index + whole.length);
  }
  return out;
}
