const test = require("node:test");
const assert = require("node:assert/strict");

const ctx = require("../bot/context");
const {
  sanitizeRichMarkdown,
  closeUnbalancedFences,
  buildRichDraftMarkdown,
  buildRichFinalMarkdown,
  buildFallbackRichBlocks
} = require("../bot/text");
const { sendRichDraft, sendRichLongMessage } = require("../bot/send");

test("closeUnbalancedFences menutup code block ganjil saat streaming", () => {
  const unclosed = "Contoh:\n```js\nconst x = 1;";
  const closed = closeUnbalancedFences(unclosed);
  assert.ok(closed.endsWith("\n```"));

  const balanced = "```py\nprint(1)\n```";
  assert.equal(closeUnbalancedFences(balanced), balanced);
});

test("sanitizeRichMarkdown menjaga tabel, generic <T>, URL '&', LaTeX, dan blockquote", () => {
  const raw = [
    "### Judul **Penting**",
    "Tipe C++: std::vector<int> di luar backtick dan `Map<String, Int>` di dalam backtick.",
    "Link: [Cari](https://example.com/?a=1&b=2) serta rumus $x < y & z$ dan $$E = mc^2$$.",
    "> Kutipan baris pertama",
    ">> Kutipan bersarang",
    "",
    "| Kolom | Nilai |",
    "|:---|---:|",
    "| Speed | **10ms** |",
    "",
    "```cpp",
    "std::vector<double> v;",
    "```"
  ].join("\n");

  const out = sanitizeRichMarkdown(raw, { isDraft: false });
  assert.ok(out.includes("### Judul **Penting**"), "heading & bold tetap utuh");
  assert.ok(out.includes("std::vector&lt;int&gt;"), "angle bracket liar di-escape");
  assert.ok(out.includes("`Map<String, Int>`"), "inline code tetap utuh");
  assert.ok(out.includes("https://example.com/?a=1&b=2"), "query URL '&' tidak rusak");
  assert.ok(out.includes("$x < y & z$"), "inline LaTeX tetap utuh");
  assert.ok(out.includes("> Kutipan baris pertama"), "blockquote tetap utuh");
  assert.ok(out.includes(">> Kutipan bersarang"), "nested blockquote tetap utuh");
  assert.ok(out.includes("| Kolom | Nilai |"), "tabel Markdown tetap utuh");
  assert.ok(out.includes("std::vector<double> v;"), "isi fenced code block tidak berubah");
});

test("buildRichDraftMarkdown menyusun <tg-thinking> dan <details> saat reasoning & streaming", () => {
  const waiting = buildRichDraftMarkdown({ statusText: "Menghubungi model..." });
  assert.equal(waiting, "<tg-thinking>Menghubungi model...</tg-thinking>");

  const thinking = buildRichDraftMarkdown({
    reasoning: "Langkah 1: cek tipe Vec<i32>",
    steps: [{ n: 1, desc: "membaca file bot.js", ok: true, result: "120 baris" }]
  });
  assert.ok(thinking.includes("<tg-thinking>"));
  assert.ok(thinking.includes("Langkah Agent (1 tool)"));
  assert.ok(thinking.includes("<details open><summary>💭 **Proses Berpikir**</summary>"));
  assert.ok(thinking.includes("Vec&lt;i32&gt;"));

  const streaming = buildRichDraftMarkdown({
    reasoning: "Selesai berpikir",
    content: "Hasil akhir:\n```python\ndef f():"
  });
  assert.ok(!streaming.includes("<details open>"), "saat konten mulai mengalir, reasoning otomatis tertutup");
  assert.ok(streaming.endsWith("\n```"), "code fence terbuka otomatis ditutup di draft");
});

test("buildRichFinalMarkdown dan buildFallbackRichBlocks menyertakan <details> dan <footer>", () => {
  const finalMd = buildRichFinalMarkdown({
    content: "| A | B |\n|---|---|\n| 1 | 2 |",
    reasoning: "Analisis singkat",
    steps: [{ n: 1, desc: "web_search", ok: true, result: "OK" }],
    footer: "🤖 glm-5.3 • 🔧 1 tool • ⏱ 2.3s"
  });
  assert.ok(finalMd.includes("<details><summary>🔧 **Langkah Agent (1 tool)**</summary>"));
  assert.ok(finalMd.includes("<details><summary>💭 **Reasoning"));
  assert.ok(finalMd.includes("<footer>🤖 glm-5.3 • 🔧 1 tool • ⏱ 2.3s</footer>"));

  const blocks = buildFallbackRichBlocks({
    content: "Jawaban aman",
    reasoning: "Pikiran",
    steps: [{ n: 1, desc: "file_read", ok: true, result: "ok" }],
    footer: "Footer aman"
  });
  assert.equal(blocks[0].type, "details");
  assert.equal(blocks[1].type, "details");
  assert.equal(blocks[2].type, "paragraph");
  assert.equal(blocks[3].type, "footer");
});

test("sendRichDraft skip otomatis untuk chat grup (chatId negatif) dan jalan di private chat", async () => {
  const calls = [];
  const prevBot = ctx.bot;
  ctx.bot = {
    _request: async (method, payload) => {
      calls.push({ method, payload });
      return true;
    }
  };
  try {
    const skippedGroup = await sendRichDraft(-100123456789, 10, "<tg-thinking>Test</tg-thinking>");
    assert.equal(skippedGroup, false);
    assert.equal(calls.length, 0, "grup tidak boleh memanggil sendRichMessageDraft");

    const okPrivate = await sendRichDraft(7368157605, 10, "<tg-thinking>Test</tg-thinking>");
    assert.equal(okPrivate, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "sendRichMessageDraft");
    assert.equal(calls[0].payload.form.can_stop, true);
  } finally {
    ctx.bot = prevBot;
  }
});

test("sendRichLongMessage fallback dari markdown -> blocks -> sendMessageSafe bila ditolak", async () => {
  const calls = [];
  const prevBot = ctx.bot;
  ctx.bot = {
    _request: async (method, payload) => {
      calls.push({ method, rich: JSON.parse(payload.form.rich_message) });
      if (calls.length === 1) {
        throw new Error("ETELEGRAM: 400 Bad Request: can't parse entities");
      }
      return { message_id: 777 };
    },
    sendMessage: async () => ({ message_id: 888 })
  };
  try {
    const res = await sendRichLongMessage(-100999888, "Halo **Grup**!", {}, { footer: "🤖 Nroz" });
    assert.equal(res.message_id, 777);
    assert.equal(calls.length, 2);
    assert.ok(calls[0].rich.markdown, "percobaan pertama memakai markdown");
    assert.ok(Array.isArray(calls[1].rich.blocks), "percobaan kedua fallback ke structured blocks");
  } finally {
    ctx.bot = prevBot;
  }
});
