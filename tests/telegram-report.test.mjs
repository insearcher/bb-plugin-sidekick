import assert from "node:assert/strict";
import test from "node:test";
import { articleLimit, articles } from "../lib/telegram-articles.ts";
import { articleText, literalArticle } from "../lib/telegram-format.ts";

test("native rich blocks preserve headings, inline styles, tables, links, lists, quotes and code", () => {
  const [article] = articles(
    [
      "# Plan",
      "",
      "🙂 **Yes** and *no*, ~~yesterday~~, `code`.",
      "",
      "| Choice | Price |",
      "| :--- | ---: |",
      "| [Plan](https://example.test/a_(b)) | **42** |",
      "",
      "- [x] Agreed",
      "- In progress",
      "",
      "3. Ready",
      "4. Check",
      "",
      "> Quote",
      "",
      "---",
      "",
      "```js",
      "if (x < 2) return '**no**';",
      "```",
    ].join("\n"),
  );
  const [heading, text, table, list, ordered, quote, divider, code] =
    article.blocks;
  assert.equal(article.skip_entity_detection, true);
  assert.deepEqual(heading, { type: "heading", size: 1, text: "Plan" });
  assert.deepEqual(
    text.text.filter((x) => typeof x === "object").map((v) => v.type),
    ["bold", "italic", "strikethrough", "code"],
  );
  assert.equal(table.type, "table");
  assert.ok(table.cells[0].every((c) => c.is_header));
  assert.deepEqual(table.cells[1][0].text, {
    type: "url",
    text: "Plan",
    url: "https://example.test/a_(b)",
  });
  assert.equal(table.cells[1][1].align, "right");
  assert.deepEqual(table.cells[1][1].text, { type: "bold", text: "42" });
  assert.equal(list.items[0].is_checked, true);
  assert.equal(list.items[0].blocks[0].text, "Agreed");
  assert.deepEqual(
    ordered.items.map((i) => i.value),
    [3, 4],
  );
  assert.equal(quote.type, "blockquote");
  assert.equal(divider.type, "divider");
  assert.deepEqual(code, {
    type: "pre",
    language: "js",
    text: "if (x < 2) return '**no**';",
  });
  assert.match(
    articleText(article),
    /Choice \| Price\nPlan https:\/\/example.test\/a_\(b\) \| 42/,
  );
});

test("16 KiB, 12000 and 16000 are not limits on a rich reply, including four-byte Unicode", () => {
  assert.equal(articleLimit, 32768);
  for (const sample of [
    "é".repeat(9000),
    "文".repeat(12001),
    "🙂".repeat(articleLimit),
    "a".repeat(32768),
  ]) {
    const parts = articles(sample);
    assert.deepEqual(parts, [literalArticle(sample)]);
  }
  assert.equal(articles("**" + "é".repeat(articleLimit) + "**").length, 1);
});

test("isolated separators, empty fences and long gaps never produce blank articles", () => {
  for (const raw of ["---", "```\n```", "[ref]: https://example.test/"])
    assert.deepEqual(articles(raw), [literalArticle(raw)]);
  const gap = articles("Beginning" + " ".repeat(100000) + "End");
  assert.ok(gap.every((part) => articleText(part).trim()));
  assert.equal(
    gap.map(articleText).join("").replaceAll(" ", ""),
    "BeginningEnd",
  );
});

test("oversized paragraphs keep every character, Unicode, links and nested emphasis", () => {
  const label = "é".repeat(32767) + "🙂" + "ü".repeat(33000);
  const parts = articles("[**" + label + "**](https://example.test/)");
  assert.equal(parts.length, 3);
  const runs = parts.map((p) => p.blocks[0].text);
  for (const run of runs) {
    assert.equal(run.url, "https://example.test/");
    assert.equal(run.text.type, "bold");
    assert.ok(run.text.text.isWellFormed());
    assert.ok(Array.from(run.text.text).length <= articleLimit);
  }
  assert.equal(runs.map((r) => r.text.text).join(""), label);
  const code = "x".repeat(40000);
  const chunks = articles("```ts\n" + code + "\n```");
  assert.deepEqual(
    chunks.map((a) => a.blocks[0].language),
    ["ts", "ts"],
  );
  assert.equal(chunks.map((a) => a.blocks[0].text).join(""), code);
});

test("split between paragraphs and words and count nested blocks", () => {
  const a = "a".repeat(17000),
    b = "ü".repeat(17000);
  assert.deepEqual(articles(a + "\n\n" + b), [
    literalArticle(a),
    literalArticle(b),
  ]);
  assert.deepEqual(articles(a + " " + b), [
    literalArticle(a + " "),
    literalArticle(b),
  ]);
  const paragraphs = Array.from({ length: 501 }, (_, i) => "paragraph " + i);
  const parts = articles(paragraphs.join("\n\n"));
  assert.deepEqual(
    parts.map((p) => p.blocks.length),
    [500, 1],
  );
  assert.deepEqual(
    parts.flatMap((p) => p.blocks.map((b) => b.text)),
    paragraphs,
  );
  const list = articles(paragraphs.map((p) => "- " + p).join("\n"));
  assert.deepEqual(
    list.map((p) => p.blocks[0].items.length),
    [249, 249, 3],
  );
  assert.deepEqual(
    list.flatMap((p) => p.blocks[0].items.map((i) => i.blocks[0].text)),
    paragraphs,
  );
});

test("table pages repeat headers and never drop wide columns or oversize rows", () => {
  const rows = Array.from({ length: 520 }, (_, i) => "| " + i + " | Test |");
  const pages = articles(
    ["| No. | Word |", "| --- | --- |", ...rows].join("\n"),
  );
  assert.equal(pages.length, 2);
  assert.deepEqual(pages[1].blocks[0].cells[0], pages[0].blocks[0].cells[0]);
  assert.deepEqual(
    pages.flatMap((p) => p.blocks[0].cells.slice(1).map((row) => row[0].text)),
    rows.map((_, i) => String(i)),
  );
  const cols = Array.from({ length: 21 }, (_, i) => "C" + i);
  const wide = articles(
    [
      cols.join(" | "),
      cols.map(() => "---").join(" | "),
      cols.join(" | "),
    ].join("\n"),
  );
  assert.deepEqual(
    wide[0].blocks.map((b) => b.cells[0].length),
    [20, 1],
  );
  assert.equal(wide[0].blocks[1].cells[1][0].text, "C20");
  const huge = "| A | B |\n|---|---|\n| C | " + "é".repeat(35000) + " |";
  assert.equal(articles(huge).map(articleText).join(""), huge);
});

test("no active HTML, media, callbacks, unsafe URLs or credentials in the block schema", () => {
  for (const raw of [
    "![pic](https://example.test/image.jpg)",
    "<img src='https://example.test/pixel'>",
    '<tg-button type="callback_data" data="/audit_run 00000000">go</tg-button>',
    "[bad](javascript:alert(1))",
    "[bad](tg://user?id=10)",
    "[bad](https://user:password@example.test/)",
  ]) {
    const [p] = articles(raw);
    assert.equal(p.blocks[0].type, "paragraph");
    assert.equal(articleText(p), raw);
    assert.doesNotMatch(
      JSON.stringify(p),
      /"type":"(?:url|photo|buttons|button|text_mention)"/,
    );
  }
  const raw = "**archive** [private](https://example.test)";
  assert.equal(literalArticle(raw).blocks[0].text, raw);
});
