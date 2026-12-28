import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { attachment } from "../lib/telegram-media.ts";
import { fileMedia } from "../lib/telegram-file.ts";
import { materialReader, prepareMaterial } from "../lib/telegram-material.ts";
import { limit } from "../lib/voice.ts";

const signal = new AbortController().signal;
const document = { kind: "document", file_id: "abc" };
const python = fileURLToPath(new URL("../.venv/bin/python", import.meta.url));
const pythonTest = {
  skip:
    !existsSync(python) &&
    "Install skills/sidekick-documents/scripts/requirements.txt in the plugin venv",
};
const pack = (files) =>
  execFileSync(
    python,
    [
      "-I",
      "-B",
      "-c",
      `
import sys, io, json, zipfile
data=io.BytesIO()
with zipfile.ZipFile(data,"w") as archive:
    for name,value in json.load(sys.stdin).items():
        archive.writestr(name,value)
sys.stdout.buffer.write(data.getvalue())
`,
    ],
    { input: JSON.stringify(files) },
  );

test("only the chosen file is downloaded and no filename or link is sent to BB", async (t) => {
  let active = true;
  const calls = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(
      url,
      "https://api.telegram.org/file/bottest/documents/file_2.txt",
    );
    assert.equal(options.redirect, "error");
    return new Response("é".repeat(65000) + "SECRET_SUFFIX");
  });
  const reader = materialReader(
    async (method, body) => {
      calls.push([method, body]);
      return { file_path: "documents/file_2.txt" };
    },
    "test",
    undefined,
    () => active,
  );
  const ref = attachment({
    document: {
      file_id: "abc",
      mime_type: "application/octet-stream",
      file_name: "PRIVATE_NAME.txt",
    },
  });
  assert.deepEqual(ref, {
    kind: "document",
    file_id: "abc",
    mime_type: "text/plain",
  });
  const data = await reader(ref, -101, signal);
  assert.deepEqual(calls, [["getFile", { file_id: "abc" }]]);
  assert.equal(data.kind, "document");
  assert.match(data.text, /is cut/);
  assert.doesNotMatch(JSON.stringify(data), /SECRET_|PRIVATE_|telegram\.org/);
  await assert.rejects(
    reader({ ...ref, file_size: limit + 1 }, -101, signal),
    /20 MB/,
  );
  active = false;
  await assert.rejects(reader(ref, -101, signal), /turned off/);
  assert.equal(calls.length, 1);
  assert.equal(fetch.mock.callCount(), 1);
});

test("unexpected download paths and binary content are rejected", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw Error("unexpected network");
  });
  const reader = materialReader(
    async () => ({ file_path: "https://example.org/a.txt" }),
    "test",
    undefined,
    () => true,
  );
  await assert.rejects(reader(document, 42, signal), /download the file/);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(
    prepareMaterial(
      { ...document, mime_type: "text/plain" },
      Buffer.from("x\0y"),
      signal,
    ),
    /UTF-8/,
  );
});

test(
  "Cyrillic text makes a PDF that can be read back with page references",
  pythonTest,
  async () => {
    const doc = {
      name: "document.pdf",
      mime_type: "application/pdf",
      bytes: execFileSync(
        python,
        ["-I", "-B", "skills/sidekick-documents/scripts/document.py", "render"],
        {
          input:
            "# Test\nDelivery 550 Kč, žluťoučký kůň\n" +
            "New line\n".repeat(58) +
            "The end",
        },
      ),
    };
    assert.equal(fileMedia(doc).media.type, "document");
    assert.equal(doc.name, "document.pdf");
    const parsed = await prepareMaterial(document, doc.bytes, signal);
    assert.match(
      parsed.text,
      /Page 1[\s\S]*Delivery 550 Kč, žluťoučký kůň[\s\S]*Page 2[\s\S]*The end/,
    );
    assert.deepEqual(parsed.images, []);
    await assert.rejects(
      prepareMaterial(document, Buffer.from("%PDF-broken"), signal),
      /Could not read/,
    );
  },
);

test(
  "scanned PDF pages are rendered locally with a visible limit",
  pythonTest,
  async () => {
    const bytes = execFileSync(python, [
      "-I",
      "-B",
      "-c",
      `
from reportlab.pdfgen.canvas import Canvas
import sys
doc=Canvas(sys.stdout.buffer,pagesize=(100,100))
for i in range(7):
    doc.circle(40,40,20,fill=1)
    doc.showPage()
doc.save()
`,
    ]);
    const data = await prepareMaterial(document, bytes, signal);
    assert.match(data.text, /Only a part of the document.*7/);
    assert.match(data.text, /picture 6/);
    assert.equal(data.images.length, 6);
    assert.ok(
      data.images.every((s) => s.startsWith("data:image/jpeg;base64,")),
    );
  },
);

test(
  "office input only extracts text and stored cell values, never macros or links",
  pythonTest,
  async () => {
    const word = pack({
      "word/document.xml":
        '<w:document xmlns:w="test"><w:body><w:p><w:r><w:t>Invoice</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:t>Item</w:t></w:tc><w:tc><w:t>120</w:t></w:tc></w:tr></w:tbl></w:body></w:document>',
      "word/vbaProject.bin": "PRIVATE",
    });
    const parsed = await prepareMaterial(document, word, signal);
    assert.equal(parsed.text, "Invoice\nItem\t120");
    const sheet = pack({
      "xl/workbook.xml": "<workbook/>",
      "xl/sharedStrings.xml": "<sst><si><t>Total</t></si></sst>",
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><f>PRIVATE()</f><v>120</v></c></row></sheetData></worksheet>',
    });
    const cells = await prepareMaterial(document, sheet, signal);
    assert.match(cells.text, /A1 Total\tB1 120/);
    assert.doesNotMatch(cells.text, /PRIVATE/);
    const invalid = pack({
      "word/document.xml":
        '<!DOCTYPE x [<!ENTITY file SYSTEM "file:///example">]><x><body><p><t>&file;</t></p></body></x>',
    });
    await assert.rejects(
      prepareMaterial(document, invalid, signal),
      /Could not read/,
    );
  },
);
