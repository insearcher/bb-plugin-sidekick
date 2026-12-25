import type { Article } from "./telegram-articles.ts";

// Keep untrusted excerpts, destination labels or credentials as literal text.
// The MCP archive reader also imports this module, but never needs the lexer.
export function literalArticle(text: string): Article {
  return { blocks: [{ type: "paragraph", text }], skip_entity_detection: true };
}

// For comparing names as people type them: no case, no accents.
export const plainLetters = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFC")
    .toLowerCase();

export function webLink(raw: string) {
  if (!/^https?:\/\//i.test(raw) || /[\s\u0000-\u001f\\]/.test(raw)) return;
  try {
    const url = new URL(raw);
    if (!url.username && !url.password) return url.href;
  } catch {
    /* Leave malformed Markdown visible. */
  }
}

export function clip(s: string, n: number) {
  return s.length <= n
    ? s
    : s.slice(0, n - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export function articleText(value: unknown, depth = 0): string {
  if (depth > 32 || !value) return "";
  if (typeof value === "string") return value;
  const read = (part: unknown) => articleText(part, depth + 1);
  if (Array.isArray(value)) return value.slice(0, 500).map(read).join("");
  if (typeof value !== "object") return "";
  const obj = value as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of [
    "title",
    "summary",
    "expression",
    "alternative_text",
    "text",
    "blocks",
    "items",
    "rows",
    "cells",
    "caption",
    "credit",
  ]) {
    const v = obj[key];
    if (!v) continue;
    if (key === "cells" && Array.isArray(v))
      parts.push(
        v
          .slice(0, 500)
          .map((row) =>
            Array.isArray(row)
              ? row.slice(0, 20).map(read).join(" | ")
              : read(row),
          )
          .join("\n"),
      );
    else if (Array.isArray(v) && key !== "text")
      parts.push(v.slice(0, 500).map(read).join("\n"));
    else parts.push(read(v));
  }
  if (typeof obj.url === "string" && webLink(obj.url)) parts.push(obj.url);
  return parts.filter(Boolean).join(" ");
}

export function linkedText(
  raw: string,
  entities?: { type: string; offset: number; length: number; url?: string }[],
) {
  let result = raw;
  let before = raw.length;
  for (const e of (entities ?? [])
    .slice(0, 100)
    .sort((a, b) => b.offset - a.offset)) {
    const end = e.offset + e.length;
    if (
      e.type !== "text_link" ||
      !e.url ||
      !webLink(e.url) ||
      e.offset < 0 ||
      e.length < 1 ||
      end > before
    )
      continue;
    result = result.slice(0, end) + " (" + e.url + ")" + result.slice(end);
    before = e.offset;
  }
  return result;
}
