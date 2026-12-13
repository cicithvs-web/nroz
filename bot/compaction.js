/**
 * bot/compaction.js — Summary buffer: memadatkan obrolan lama jadi ringkasan di background.
 */

const { getMessagesToSummarize, updateChatSummary } = require("../dbHelper.js");
const { listActiveDecisions, invalidateMemorySnapshot } = require("../workspaceMemoryManager.js");
const { buildDecisionExtractionPrompt, parseCompactionOutput, applyAutoDecisions } = require("./autoMemory");
const { getClient, getConfig, createChatCompletionWithRetry } = require("./config");
const { getTurnHistoryBudget } = require("./contextBudget");
const { describeTranscriptSteps } = require("./turnTranscript");

const activeSummaries = new Set();

// Ukuran ringkasan (karakter). Ringkasan ikut dikirim di setiap giliran, jadi harus dibatasi.
// Target diminta ke LLM; jika hasilnya melebihi MAX, LLM diminta memadatkan ulang (bukan dipotong di tengah).
const SUMMARY_TARGET_CHARS = Number(process.env.SUMMARY_TARGET_CHARS) || 3000;
const SUMMARY_MAX_CHARS = Math.max(SUMMARY_TARGET_CHARS, Number(process.env.SUMMARY_MAX_CHARS) || 6000);
// Potongan per pesan yang dikirim ke peringkas (kepala + ekor), dan total input obrolan ke peringkas.
const MESSAGE_SNIPPET_MAX_CHARS = 2500;
const MESSAGE_SNIPPET_MIN_CHARS = 400;
const PROMPT_CONVERSATION_BUDGET = 40_000;

function headTail(text, maxChars) {
  const src = String(text ?? "").trim();
  if (src.length <= maxChars) return src;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head;
  return `${src.slice(0, head)}\n[... ${src.length - maxChars} karakter dilewati ...]\n${src.slice(-tail)}`;
}

/** Format obrolan untuk peringkas: kepala+ekor tiap pesan, plus daftar langkah tool dari transkrip jawaban. */
function formatConversationForSummary(messages, budget = PROMPT_CONVERSATION_BUDGET) {
  const steps = messages.map((m) => (m.role === "assistant" && m.transcript ? describeTranscriptSteps(m.transcript) : ""));
  const fixed = steps.reduce((n, t) => n + t.length, 0);
  const perMessage = Math.max(
    MESSAGE_SNIPPET_MIN_CHARS,
    Math.min(MESSAGE_SNIPPET_MAX_CHARS, Math.floor((budget - fixed) / Math.max(1, messages.length)))
  );
  return messages
    .map((m, i) => {
      const body = `${m.role.toUpperCase()}: ${headTail(m.content, perMessage)}`;
      return steps[i] ? `${body}\n[Langkah tool yang dijalankan Assistant sebelum jawaban ini]:\n${steps[i]}` : body;
    })
    .join("\n\n");
}

/** Potong di batas baris terakhir sebelum maxChars (cadangan terakhir bila pemadatan ulang gagal). */
function cutAtLineBoundary(text, maxChars) {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const lastNl = slice.lastIndexOf("\n");
  return (lastNl > maxChars * 0.6 ? slice.slice(0, lastNl) : slice).trimEnd();
}

async function condenseSummary(summary, chatKey) {
  const prompt =
`Padatkan ringkasan memori percakapan berikut menjadi maksimal ${SUMMARY_TARGET_CHARS} karakter.
Pertahankan struktur bagiannya. Utamakan: preferensi user, tugas yang belum selesai, kesepakatan, dan detail teknis
(path, perintah, port, nama variabel, pesan error) yang masih relevan. Gabungkan butir yang mirip; buang yang sudah selesai dan tidak akan dirujuk lagi.
Tulis hanya ringkasannya, tanpa kata pembuka.

${summary}`;
  const res = await createChatCompletionWithRetry(
    getClient(),
    { model: getConfig().model, messages: [{ role: "user", content: prompt }], temperature: 0.2, stream: false },
    { maxAttempts: 2, baseDelayMs: 1500, label: "Compaction Condense", reqOpts: { sessionId: chatKey, purpose: "compaction" } }
  );
  return String(res?.choices?.[0]?.message?.content || "").trim();
}

async function triggerBackgroundCompaction(chatId) {
  const key = String(chatId);
  if (activeSummaries.has(key)) return;

  activeSummaries.add(key);
  try {
    // Ringkas hanya pesan yang keluar dari anggaran riwayat mentah (sama dengan yang dipakai getHistoryForAI).
    const data = await getMessagesToSummarize(chatId, getTurnHistoryBudget());
    if (!data) return;

    const { currentSummary, messagesToSummarize, upToTs } = data;

    const formatted = formatConversationForSummary(messagesToSummarize);

    const prompt =
`Kamu adalah asisten pengelola memori percakapan AI. Tugasmu memperbarui ringkasan terstruktur obrolan antara User dan Assistant agar konteks jangka panjang tidak hilang.

${currentSummary ? `[Ringkasan Sebelumnya]:\n${currentSummary}\n\n` : ""}[Potongan Obrolan Baru yang Perlu Dirangkum]:
${formatted}

Instruksi:
1. Gabungkan ringkasan sebelumnya dengan obrolan baru. PERTAHANKAN detail lama yang masih relevan; hapus hanya yang jelas sudah usang, selesai, atau dibantah info baru.
2. Tulis dalam bahasa Indonesia, tanpa basa-basi atau kata pembuka, persis dengan bagian berikut (lewati bagian yang kosong):
Profil & preferensi user:
- (nama, bahasa/gaya jawaban yang diminta, kebiasaan, preferensi)
Topik & tugas berjalan:
- (apa yang sedang dikerjakan, sampai tahap mana, apa yang belum selesai)
Fakta & detail teknis:
- (path file, nama proyek, port, URL, perintah, versi, nama variabel/tabel, angka penting; tulis persis seperti aslinya)
Kesepakatan & pertanyaan terbuka:
- (hal yang sudah disetujui, hal yang masih menunggu jawaban user)
3. Satu butir = satu fakta singkat. Jangan mengarang. Total ringkasan maksimal sekitar ${SUMMARY_TARGET_CHARS} karakter, kecuali butuh lebih untuk menjaga detail teknis.
${buildDecisionExtractionPrompt(listActiveDecisions(chatId))}`;

    const res = await createChatCompletionWithRetry(
      getClient(),
      {
        model: getConfig().model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.3,
        stream: false
      },
      { maxAttempts: 2, baseDelayMs: 1500, label: "Compaction", reqOpts: { sessionId: key, purpose: "compaction" } }
    );

    const { summary, decisions } = parseCompactionOutput(res.choices[0]?.message?.content);
    let newSummary = summary;
    if (newSummary && newSummary.length > 0) {
      if (newSummary.length > SUMMARY_MAX_CHARS) {
        try {
          const condensed = await condenseSummary(newSummary, key);
          if (condensed.length >= 50 && condensed.length < newSummary.length) newSummary = condensed;
        } catch (e) {
          console.warn(`[Summary Compaction] Pemadatan ulang ringkasan chat ${chatId} gagal: ${e.message}`);
        }
        if (newSummary.length > SUMMARY_MAX_CHARS) {
          console.warn(`[Summary Compaction] Ringkasan chat ${chatId} masih ${newSummary.length} karakter; dipotong di batas baris.`);
          newSummary = cutAtLineBoundary(newSummary, SUMMARY_MAX_CHARS);
        }
      }
      const result = await updateChatSummary(chatId, newSummary, upToTs);
      if (!result.saved) {
        console.warn(`[Summary Compaction] Ringkasan chat ${chatId} TIDAK tersimpan: ${result.reason}`);
        return;
      }
      console.log(`[Summary Compaction] Berhasil memadatkan memori chat ${chatId} (${messagesToSummarize.length} pesan, sampai ts ${upToTs})`);

      // Keputusan otomatis hanya ditulis jika ringkasan benar-benar tersimpan.
      if (decisions.length > 0) {
        const written = applyAutoDecisions(chatId, decisions);
        if (written > 0) {
          invalidateMemorySnapshot(chatId);
          console.log(`[Auto Memory] ${written} keputusan otomatis dicatat untuk chat ${chatId}`);
        }
      }
    }
  } catch (err) {
    console.warn(`[Summary Compaction] Gagal memadatkan chat ${chatId}:`, err.message);
  } finally {
    activeSummaries.delete(key);
  }
}

module.exports = { triggerBackgroundCompaction, formatConversationForSummary, cutAtLineBoundary };
