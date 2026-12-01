/**
 * Uji integrasi memori di PostgreSQL sungguhan. Dilewati bila DATABASE_URL tidak diisi.
 * Contoh: DATABASE_URL=postgres://user:pass@localhost:5432/nroz_test node --test test/memoryDb.test.js
 * PERINGATAN: memakai chat id acak "test_mem_*" dan menghapusnya lagi, tapi tetap jangan diarahkan ke DB produksi.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const hasDb = Boolean((process.env.DATABASE_URL || "").trim());
const opts = { skip: hasDb ? false : "DATABASE_URL tidak diisi" };

const db = hasDb ? require("../dbHelper") : null;
const { serializeTurnTranscript, getTranscriptTurnId } = require("../bot/turnTranscript");

const chatId = `test_mem_${process.pid}_${Date.now()}`;

test.after(async () => {
  if (!hasDb) return;
  await db.query("DELETE FROM chat_memory WHERE chat_id = $1", [chatId]);
  await db.query("DELETE FROM chat_state WHERE id = $1", [chatId]);
  await db.closeDb();
});

function toolTurn(id) {
  return serializeTurnTranscript(
    [
      { role: "assistant", content: null, tool_calls: [{ id: `${id}_c`, type: "function", function: { name: "run_command", arguments: '{"command":"npm test"}' } }] },
      { role: "tool", tool_call_id: `${id}_c`, content: `❌ exit 1\nError giliran ${id}` }
    ],
    { turnId: id }
  );
}

test("transkrip tersimpan di chat_memory dan dimuat ulang ke riwayat", opts, async () => {
  await db.saveMemory(chatId, "user", "jalankan test");
  await db.saveMemory(chatId, "assistant", "Test gagal: error giliran T1.", null, { transcript: toolTurn("T1") });
  await db.saveMemory(chatId, "user", "benerin error tadi");

  const history = await db.getHistoryForAI(chatId, { maxChars: 10_000, maxMessages: 40, minMessages: 4, transcriptMaxChars: 10_000 });
  assert.deepEqual(history.map((m) => m.role), ["user", "assistant", "tool", "assistant", "user"]);
  assert.match(history[2].content, /Error giliran T1/);
  assert.equal(getTranscriptTurnId(history[1]), "T1");

  // Mode lama (angka) tidak menyertakan transkrip
  const legacy = await db.getHistoryForAI(chatId, 12);
  assert.deepEqual(legacy.map((m) => m.role), ["user", "assistant", "user"]);
});

test("peringkasan hanya mengambil pesan yang keluar dari anggaran, lalu riwayat tidak memuat pesan yang sudah diringkas", opts, async () => {
  const budget = { maxChars: 1000, maxMessages: 40, minMessages: 2, transcriptMaxChars: 0 };
  assert.equal(await db.getMessagesToSummarize(chatId, budget), null, "masih muat anggaran -> tidak diringkas");

  for (let i = 1; i <= 10; i++) {
    await db.saveMemory(chatId, "user", `pertanyaan ${i} ` + "q".repeat(90));
    await db.saveMemory(chatId, "assistant", `jawaban ${i} ` + "a".repeat(90));
  }
  // ~23 pesan x ~100 karakter > 1000
  const data = await db.getMessagesToSummarize(chatId, budget);
  assert.ok(data, "melebihi anggaran -> ada yang diringkas");
  const before = await db.getHistoryForAI(chatId, budget);
  const beforeTexts = before.filter((m) => m.role !== "system").map((m) => m.content);

  // Sisa setelah diringkas muat 70% anggaran
  const all = (await db.query("SELECT content, ts FROM chat_memory WHERE chat_id = $1 ORDER BY ts", [chatId])).rows;
  const remaining = all.filter((r) => Number(r.ts) > data.upToTs);
  assert.ok(remaining.reduce((n, r) => n + r.content.length, 0) <= 700);
  assert.equal(data.messagesToSummarize[0].content, "jalankan test", "mulai dari pesan terlama");
  assert.ok(data.messagesToSummarize.some((m) => m.transcript), "transkrip ikut dikirim ke peringkas");

  const saved = await db.updateChatSummary(chatId, "Ringkasan: user menjalankan test, error T1.", data.upToTs);
  assert.equal(saved.saved, true);

  const after = await db.getHistoryForAI(chatId, budget);
  assert.equal(after[0].role, "system");
  const afterTexts = after.slice(1).map((m) => m.content);
  const summarized = new Set(data.messagesToSummarize.map((m) => m.content));
  assert.ok(afterTexts.every((t) => !summarized.has(t)), "tidak ada pesan yang muncul dua kali (ringkasan + mentah)");
  assert.deepEqual(afterTexts, remaining.map((r) => r.content), "tidak ada pesan yang hilang di antara ringkasan dan riwayat");
  assert.ok(beforeTexts.length > afterTexts.length);
});

test("batch peringkasan besar tidak berakhir di pesan user (jawabannya tidak boleh hilang)", opts, async () => {
  const cid = `${chatId}_batch`;
  try {
    // 60 pesan user beruntun lalu jawaban: batch 60 berhenti tepat sebelum JAWABAN_PENTING
    for (let i = 1; i <= 60; i++) await db.saveMemory(cid, "user", `u${i}`);
    await db.saveMemory(cid, "assistant", "JAWABAN_PENTING");
    for (let i = 1; i <= 5; i++) {
      await db.saveMemory(cid, "user", "q".repeat(100));
      await db.saveMemory(cid, "assistant", "a".repeat(100));
    }
    const budget = { maxChars: 600, maxMessages: 40, minMessages: 2, transcriptMaxChars: 0 };
    const data = await db.getMessagesToSummarize(cid, budget);
    assert.ok(data);
    // Baris pertama sesudah batch tidak boleh jawaban assistant (itu yang akan terbuang dari riwayat)
    const firstAfter = (
      await db.query("SELECT role FROM chat_memory WHERE chat_id = $1 AND ts > $2 ORDER BY ts LIMIT 1", [cid, data.upToTs])
    ).rows[0];
    assert.notEqual(firstAfter?.role, "assistant");
    await db.updateChatSummary(cid, "ringkasan batch 1", data.upToTs);

    // JAWABAN_PENTING harus ada di batch ini, di riwayat mentah, atau di batch berikutnya
    const history = await db.getHistoryForAI(cid, budget);
    const next = await db.getMessagesToSummarize(cid, budget);
    const inHistory = history.some((m) => m.content === "JAWABAN_PENTING");
    const inNextBatch = Boolean(next && next.messagesToSummarize.some((m) => m.content === "JAWABAN_PENTING"));
    const inThisBatch = data.messagesToSummarize.some((m) => m.content === "JAWABAN_PENTING");
    assert.ok(inThisBatch || inHistory || inNextBatch, "jawaban tidak hilang di antara ringkasan dan riwayat");
  } finally {
    await db.query("DELETE FROM chat_memory WHERE chat_id = $1", [cid]);
    await db.query("DELETE FROM chat_state WHERE id = $1", [cid]);
  }
});
