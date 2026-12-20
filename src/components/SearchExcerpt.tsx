import type { ReactNode } from "react";
import { searchTerms } from "../../shared/search";

export function highlight(text: string, query: string, caseSensitive: boolean): ReactNode {
  const terms = searchTerms(query).sort((a, b) => b.length - a.length).map((term) => term.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  if (!terms.length) return text;
  const pattern = new RegExp(terms.join("|"), caseSensitive ? "gu" : "giu");
  const parts: ReactNode[] = [];
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > start) parts.push(text.slice(start, match.index));
    parts.push(<mark key={match.index}>{match[0]}</mark>);
    start = match.index + match[0].length;
  }
  parts.push(text.slice(start));
  return parts;
}

export function searchExcerpts(matches: string[], title: string, query: string) {
  // Keep identifiers visible when the reader explicitly searches for one.
  const literal = /[a-f0-9]{6,}|zhiye:\/\//i.test(query);
  const cleaned = matches.map(match => {
    if (literal) return match;
    const text = match.replace(/!\[([^\]\n]*)\]\(zhiye:\/\/asset\/[a-f0-9]{64}\)/gi, "$1")
      .replace(/zhiye:\/\/asset\/[a-f0-9]+|^(?:…\s*)?[a-f0-9]{12,64}\)/gi, "")
      .replace(/zhiye:\/\/(?:article|paper)\/[a-z0-9-]+/gi, "")
      .replace(/(^|\n)\s*#{1,6}\s+/g, "$1")
      .replace(/\s+/g, " ").trim();
    return /^#{1,6}\s/.test(match) && text.startsWith(title + " ") ? text.slice(title.length).trim() : text;
  });
  return [...new Set(cleaned)].filter(text => text && text !== title && text !== "…");
}
