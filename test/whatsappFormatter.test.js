const test = require("node:test");
const assert = require("node:assert/strict");

const {
  cleanMarkdownForWhatsApp,
  parseMarkdownToRichSubmessages,
  splitWhatsAppMessage
} = require("../whatsapp/richFormatter");
const { parseMessageTimestampMs } = require("../whatsapp/messageHandler");

test("cleanMarkdownForWhatsApp mengonversi bold/heading di luar code block tanpa merusak kode", () => {
  const input = [
    "<tg-thinking>berpikir rahasia</tg-thinking>",
    "### Ringkasan",
    "Ini **penting** dan ~~lama~~ lihat [Nroz](https://example.com).",
    "```js",
    "const x = **tetap_utuh**; // ### komentar",
    "```"
  ].join("\n");

  const out = cleanMarkdownForWhatsApp(input);
  assert.equal(out.includes("<tg-thinking>"), false);
  assert.equal(out.includes("*Ringkasan*"), true);
  assert.equal(out.includes("*penting*"), true);
  assert.equal(out.includes("~lama~"), true);
  assert.equal(out.includes("Nroz (https://example.com)"), true);
  assert.equal(out.includes("const x = **tetap_utuh**; // ### komentar"), true);
});

test("parseMarkdownToRichSubmessages mendeteksi code block dan tabel Markdown", () => {
  const md = [
    "Halo, ini tabel hasil:",
    "",
    "| Nama | Nilai |",
    "| --- | --- |",
    "| A | 100 |",
    "| B | 200 |",
    "",
    "```js",
    "const total = 300;",
    "```"
  ].join("\n");

  const { hasRichBlocks, submessages } = parseMarkdownToRichSubmessages(md);
  assert.equal(hasRichBlocks, true);
  assert.equal(submessages.length, 3);
  assert.equal(submessages[0].messageText, "Halo, ini tabel hasil:");
  assert.equal(submessages[1].tableMetadata.rows.length, 3);
  assert.equal(submessages[1].tableMetadata.rows[0].isHeading, true);
  assert.equal(submessages[2].codeMetadata.codeLanguage, "js");
  assert.ok(submessages[2].codeMetadata.codeBlocks.length > 0);
});

test("splitWhatsAppMessage memecah teks panjang dengan menutup dan membuka ulang code fence", () => {
  const codeLines = Array.from({ length: 120 }, (_, i) => `console.log("baris ke-${i + 1}");`).join("\n");
  const big = "Pengantar\n```js\n" + codeLines + "\n```\nPenutup";
  const chunks = splitWhatsAppMessage(big, 600);

  assert.ok(chunks.length >= 3);
  for (const ch of chunks) {
    assert.ok(ch.length <= 650);
    // Setiap chunk harus memiliki jumlah ``` genap agar code block tidak pecah di tampilan WA
    const fenceCount = (ch.match(/```/g) || []).length;
    assert.equal(fenceCount % 2, 0, `Fence tidak seimbang di chunk:\n${ch}`);
  }
});

test("parseMessageTimestampMs menangani number, string, bigint, Long, dan nilai invalid", () => {
  assert.equal(parseMessageTimestampMs(1700000000), 1700000000000);
  assert.equal(parseMessageTimestampMs("1700000000"), 1700000000000);
  assert.equal(parseMessageTimestampMs(1700000000n), 1700000000000);
  assert.equal(parseMessageTimestampMs({ toNumber: () => 1700000000 }), 1700000000000);
  assert.equal(parseMessageTimestampMs({ low: 1700000000 }), 1700000000000);
  assert.equal(parseMessageTimestampMs(1700000000123), 1700000000123);
  assert.equal(parseMessageTimestampMs(0), 0);
  assert.equal(parseMessageTimestampMs(null), 0);
});
