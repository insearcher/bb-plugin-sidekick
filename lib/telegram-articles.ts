import { Lexer, type Token, type MarkedToken, type Tokens } from "marked";
import { Notice } from "../messages.ts";
import { articleText, webLink } from "./telegram-format.ts";

// https://core.telegram.org/bots/api#rich-message-limits
// Telegram counts the rendered Unicode characters, not the Markdown bytes.
export const articleLimit = 32_768;
const blockLimit = 500;
const columnLimit = 20;
type RichText =
  | string
  | RichText[]
  | { type: "bold" | "italic" | "strikethrough" | "code"; text: RichText }
  | { type: "url"; text: RichText; url: string };
type Cell = {
  text: RichText;
  is_header?: true;
  align: "left" | "center" | "right";
  valign: "top";
};
type Item = {
  blocks: Block[];
  type?: "1";
  value?: number;
  has_checkbox?: true;
  is_checked?: true;
};
type Block =
  | { type: "paragraph"; text: RichText }
  | { type: "heading"; size: number; text: RichText }
  | { type: "pre"; language?: string; text: RichText }
  | { type: "divider" }
  | { type: "blockquote"; blocks: Block[] }
  | { type: "list"; items: Item[] }
  | { type: "table"; cells: Cell[][]; is_bordered: true; is_striped: true };
export type Article = { blocks: Block[]; skip_entity_detection?: true };
export const materialFormats = ["article", "reply", "quote"] as const;
export type MaterialFormat = (typeof materialFormats)[number];

const length = (s: string) => Array.from(s).length;
function textOf(value: RichText): string {
  if (typeof value === "string") return value;
  return Array.isArray(value) ? value.map(textOf).join("") : textOf(value.text);
}

// Build only the text subset of InputRichBlock. Raw Markdown/HTML can otherwise
// instruct Telegram to fetch arbitrary media, add buttons or mention users by ID.
function inline(tokens: Token[], depth: number): RichText {
  const values: RichText[] = [];
  for (const token of tokens as MarkedToken[]) {
    if (depth >= 15) {
      values.push(token.raw);
      continue;
    }
    switch (token.type) {
      case "strong":
      case "em":
      case "del":
        values.push({
          type:
            token.type === "strong"
              ? "bold"
              : token.type === "em"
                ? "italic"
                : "strikethrough",
          text: inline(token.tokens, depth + 1),
        });
        break;
      case "codespan":
        values.push({ type: "code", text: token.text });
        break;
      case "link": {
        const url = webLink(token.href);
        values.push(
          url && token.text.trim()
            ? { type: "url", url, text: inline(token.tokens, depth + 1) }
            : token.raw,
        );
        break;
      }
      case "br":
        values.push("\n");
        break;
      case "text":
      case "escape": {
        // Escaped punctuation in a link label is still one plain text run.
        const last = values.at(-1);
        if (typeof last === "string")
          values[values.length - 1] = last + token.text;
        else values.push(token.text);
        break;
      }
      case "checkbox":
        break;
      default:
        values.push(token.raw);
    }
  }
  return values.length === 1 ? values[0] : values.length ? values : "";
}

// Preserve nested styling and links when a single paragraph or code block is
// longer than an entire article. Offsets here are JS indices at safe boundaries.
function sliceText(value: RichText, start: number, end: number): RichText {
  if (typeof value === "string") return value.slice(start, end);
  if (!Array.isArray(value))
    return { ...value, text: sliceText(value.text, start, end) };
  const out: RichText[] = [];
  for (const part of value) {
    if (end <= 0) break;
    const size = textOf(part).length;
    if (start < size) out.push(sliceText(part, Math.max(start, 0), end));
    start -= size;
    end -= size;
  }
  return out.length === 1 ? out[0] : out;
}

function splitText(value: RichText): RichText[] {
  const full = textOf(value);
  if (full.length <= articleLimit) return full.trim() ? [value] : [];
  const chars = Array.from(full);
  const out: RichText[] = [];
  let pos = 0;
  for (let i = 0; i < chars.length;) {
    let end = Math.min(i + articleLimit, chars.length);
    if (end < chars.length) {
      for (let j = end - 1; j > i + articleLimit / 2; j--) {
        if (chars[j] === "\n" || chars[j] === " ") {
          end = j + 1;
          break;
        }
      }
    }
    const chunk = chars.slice(i, end).join("");
    if (chunk.trim()) out.push(sliceText(value, pos, pos + chunk.length));
    pos += chunk.length;
    i = end;
  }
  return out;
}

type Cost = { chars: number; blocks: number };
function rowCost(row: Cell[]): Cost {
  return {
    blocks: 1,
    chars: row.reduce((sum, cell) => sum + length(textOf(cell.text)), 0),
  };
}
function itemCost(item: Item): Cost {
  return total(item.blocks, blockCost);
}
function total<T>(rows: T[], cost: (row: T) => Cost): Cost {
  const sum = { blocks: 1, chars: 0 };
  for (const row of rows) {
    const next = cost(row);
    sum.blocks += next.blocks;
    sum.chars += next.chars;
  }
  return sum;
}
function blockCost(block: Block): Cost {
  switch (block.type) {
    case "table":
      return total(block.cells, rowCost);
    case "list":
      return total(block.items, itemCost);
    case "blockquote":
      return total(block.blocks, blockCost);
    case "divider":
      return { blocks: 1, chars: 0 };
    default:
      return { blocks: 1, chars: length(textOf(block.text)) };
  }
}

// Pack whole blocks when possible. A table repeats its header on every page.
function pages<T>(rows: T[], cost: (row: T) => Cost, base: Cost): T[][] {
  const result: T[][] = [];
  let page: T[] = [];
  let { chars, blocks } = base;
  for (const row of rows) {
    const next = cost(row);
    if (
      chars + next.chars > articleLimit ||
      blocks + next.blocks > blockLimit
    ) {
      if (
        base.chars + next.chars > articleLimit ||
        base.blocks + next.blocks > blockLimit
      )
        throw Error("Oversized nested block");
      result.push(page);
      page = [];
      ({ chars, blocks } = base);
    }
    page.push(row);
    chars += next.chars;
    blocks += next.blocks;
  }
  if (page.length) result.push(page);
  return result;
}

function table(token: Tokens.Table, depth: number): Block[] {
  const cell = (c: Tokens.TableCell): Cell => ({
    text: inline(c.tokens, depth + 2),
    ...(c.header && { is_header: true }),
    align: c.align ?? "left",
    valign: "top",
  });
  const result: Block[] = [];
  for (let offset = 0; offset < token.header.length; offset += columnLimit) {
    const columns = (row: Tokens.TableCell[]) =>
      row.slice(offset, offset + columnLimit).map(cell);
    const header = columns(token.header);
    const rows = token.rows.map(columns);
    const base = { chars: rowCost(header).chars, blocks: 2 };
    if (base.chars > articleLimit) throw Error("Oversized header");
    for (const page of rows.length ? pages(rows, rowCost, base) : [[]])
      result.push({
        type: "table",
        cells: [header, ...page],
        is_bordered: true,
        is_striped: true,
      });
  }
  return result;
}

function literalBlocks(text: string): Block[] {
  return splitText(text).map((text) => ({ type: "paragraph", text }));
}
function blocks(tokens: Token[], depth = 1): Block[] {
  const out: Block[] = [];
  const container = { blocks: 1, chars: 0 };
  for (const token of tokens as MarkedToken[]) {
    if (
      token.type === "space" ||
      token.type === "def" ||
      token.type === "checkbox"
    )
      continue;
    if (depth >= 14) {
      out.push(...literalBlocks(token.raw));
      continue;
    }
    try {
      switch (token.type) {
        case "hr":
          out.push({ type: "divider" });
          break;
        case "code":
          for (const text of splitText(token.text))
            out.push({
              type: "pre",
              text,
              language: token.lang?.match(/^[\w+.-]+/)?.[0],
            });
          break;
        case "table":
          out.push(...table(token, depth));
          break;
        case "list": {
          const items = token.items.map((item, index): Item => ({
            blocks: blocks(item.tokens, depth + 2),
            ...(token.ordered && {
              type: "1",
              value: Number(token.start) + index,
            }),
            ...(item.task && { has_checkbox: true }),
            ...(item.checked && { is_checked: true }),
          }));
          if (items.some((item) => !item.blocks.length))
            throw Error("Empty item");
          for (const page of pages(items, itemCost, container))
            out.push({ type: "list", items: page });
          break;
        }
        case "blockquote":
          for (const page of pages(
            blocks(token.tokens, depth + 1),
            blockCost,
            container,
          ))
            out.push({ type: "blockquote", blocks: page });
          break;
        case "heading":
        case "paragraph":
        case "text":
          for (const text of splitText(
            token.tokens ? inline(token.tokens, depth) : token.text,
          ))
            out.push(
              token.type === "heading"
                ? { type: "heading", size: token.depth, text }
                : { type: "paragraph", text },
            );
          break;
        default:
          out.push(...literalBlocks(token.raw));
      }
    } catch {
      // A single row or deeply nested item may exceed Telegram's limits.
      // Keep that source intact as literal text, without losing the rest.
      out.push(...literalBlocks(token.raw));
    }
  }
  return out;
}

// One key for the same page. A trailing slash, a fragment or "www." does not
// make a different source.
export function pageKey(value: string) {
  const link = webLink(value);
  if (!link) return;
  const u = new URL(link);
  u.searchParams.delete("utm_source");
  return (
    u.host.replace(/^www\./, "") + u.pathname.replace(/\/+$/, "") + u.search
  );
}

// Only clickable links are checked. A URL inside code or plain text is part
// of the answer. An unconfirmed link loses its target, never its words.
function checkLinks(content: Block[], known: ReadonlySet<string>) {
  let removed = 0;
  function review(value: RichText): RichText {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(review);
    if (value.type !== "url") return { ...value, text: review(value.text) };
    if (known.has(pageKey(value.url) ?? "")) return value;
    removed++;
    return /^https?:\/\//i.test(textOf(value.text))
      ? new URL(value.url).host
      : value.text;
  }
  function visit(blocks: Block[]) {
    for (const block of blocks) {
      if (block.type === "table") {
        for (const row of block.cells)
          for (const cell of row) cell.text = review(cell.text);
      } else if (block.type === "list") {
        for (const item of block.items) visit(item.blocks);
      } else if (block.type === "blockquote") visit(block.blocks);
      else if ("text" in block) block.text = review(block.text);
    }
  }
  visit(content);
  if (removed)
    content.push({
      type: "paragraph",
      text: {
        type: "italic",
        text: "Removed links I had not opened · " + removed,
      },
    });
}

export function articles(
  answer: string,
  known?: ReadonlySet<string>,
): Article[] {
  const raw = answer.replace(/\r\n?/g, "\n").trim() || "There is no answer.";
  let content: Block[];
  try {
    content = blocks(Lexer.lex(raw, { gfm: true }));
  } catch {
    content = [];
  }
  if (known) checkLinks(content, known);
  const packed = pages(content, blockCost, { chars: 0, blocks: 0 }).filter(
    (page) => page.some((block) => blockCost(block).chars > 0),
  );
  // A standalone Markdown separator, empty fence or reference definition
  // is still a reply. Avoid submitting an empty message to Telegram.
  return (packed.length ? packed : literalBlocks(raw).map((b) => [b])).map(
    (blocks) => ({
      blocks,
      skip_entity_detection: true,
    }),
  );
}

// A review is a single protected article. Prefix the exact blocks that will
// replace the status, with a private destination and a clear visual boundary.
export function previewArticle(
  answer: Article,
  destination: string,
  link?: string,
  note = "Only the text below the line goes to the chat.",
): Article | undefined {
  const blocks: Block[] = [
    { type: "paragraph", text: { type: "bold", text: destination } },
    {
      type: "paragraph",
      text: [
        ...(link
          ? [
              { type: "url" as const, url: link, text: "Original message" },
              " · ",
            ]
          : []),
        note,
      ],
    },
    { type: "divider" },
    ...answer.blocks,
  ];
  const cost = total(blocks, blockCost);
  if (cost.chars > articleLimit || cost.blocks - 1 > blockLimit) return;
  return { blocks, skip_entity_detection: true };
}

// Only prepared copy from BB has an editorial contract. Never add a guessed
// title, alter a confirmed post or impose article structure on ordinary replies.
export function materialArticles(
  text: string,
  format: MaterialFormat = "article",
) {
  const parts = articles(text);
  const first = parts[0]?.blocks[0];
  if (
    format !== "reply" &&
    format !== "quote" &&
    (first?.type !== "heading" || !textOf(first.text).trim())
  )
    throw new Notice(
      "The article has no title. Start with “# Title” instead of a bold paragraph. Give the material a structure that fits it and propose it again. Nothing was sent.",
    );
  return parts;
}

export function materialSummary(parts: Article[], format: MaterialFormat) {
  if (format === "reply") return "An ordinary remark.";
  if (format === "quote") return "Word-for-word forwarding.";
  const blocks = parts.flatMap((part) => part.blocks);
  const structure = [
    ["heading", "headings"],
    ["list", "lists"],
    ["table", "tables"],
    ["blockquote", "quotes"],
  ].flatMap(([type, label]) => {
    const count = blocks.filter((b) => b.type === type).length;
    return count ? [label + ": " + count] : [];
  });
  return "Article · " + structure.join(", ") + ".";
}

// Guest queries have one editable inline answer and no safe destination for
// follow-ups. Fit the largest possible prefix and make the omission visible.
export function guestExcerpt(first: Article, next: Article): Article {
  const notice =
    "This is the beginning of the answer. Guest mode allows one article. Ask about the question in parts.";
  let room = articleLimit - length(notice);
  let available = blockLimit - 1;
  const kept: Block[] = [];
  for (const block of [...first.blocks, ...next.blocks]) {
    const cost = blockCost(block);
    if (cost.chars <= room && cost.blocks <= available) {
      kept.push(block);
      room -= cost.chars;
      available -= cost.blocks;
      continue;
    }
    if (room && available) {
      const value = "text" in block ? block.text : articleText(block);
      const prefix = Array.from(textOf(value))
        .slice(0, room)
        .join("")
        .trimEnd();
      if (prefix)
        kept.push({
          type: "paragraph",
          text: sliceText(value, 0, prefix.length),
        });
    }
    break;
  }
  return { ...first, blocks: [...kept, { type: "paragraph", text: notice }] };
}
