/**
 * bot/midTurnCompressor.js — Kompresi Konteks Tengah-Giliran (Mid-Turn Context Compressor) ala Hermes Agent.
 *
 * Saat AI menjalankan tugas coding/riset maraton panjang (puluhan langkah tool dalam 1 giliran) dan ukuran
 * `currentMessages` melewati ambang batas (dihitung agentLoop dari context window model lewat bot/contextBudget.js;
 * default fungsi ini 90.000 karakter bila thresholdChars tidak diberikan), modul ini:
 * 1. Mempertahankan pesan `[0]` (`role: "system"`) utuh 100% agar prefix-cache tetap hangat.
 * 2. Mempertahankan pesan permintaan `user` awal pada giliran tersebut.
 * 3. Mempertahankan `keepRecentGroups` grup `assistant (tool_calls) + tool` terbaru secara utuh tanpa pernah
 *    memutus pasangan `tool_call_id`.
 * 4. Memadatkan grup langkah-langkah lama di tengah menjadi satu ringkasan progres teknis padat (menggunakan LLM
 *    dengan fallback deterministik instan bila API sibuk) + menyuntikkan kembali `todo_list` aktif!
 *
 * Output tool lama di `messages` biasanya sudah dipangkas oleh sliding window agentLoop. Supaya peringkas
 * tetap melihat isi aslinya (temuan bug, isi file, pesan error), agentLoop mengirim `originalToolOutputs`
 * (Map tool_call_id -> output utuh). Ringkasan kompresi sebelumnya juga digabung ke ringkasan baru,
 * bukan ditumpuk sebagai pesan terpisah.
 */

const { formatTodoForInjection } = require("../tools/todo");
const { getTranscriptTurnId } = require("./turnTranscript");

const DEFAULT_COMPRESS_THRESHOLD_CHARS = Number(process.env.MID_TURN_COMPRESS_CHARS) || 90_000;
/** Batas jumlah pesan maksimum sebelum kompresi dipicu agar tidak terkena error gateway `400 Too many messages (max 100)`. */
const DEFAULT_MAX_API_MESSAGES =
  process.env.MID_TURN_MAX_MESSAGES !== undefined && process.env.MID_TURN_MAX_MESSAGES !== ""
    ? Number(process.env.MID_TURN_MAX_MESSAGES)
    : 80;
const KEEP_RECENT_GROUPS = 6;
const MIN_KEEP_GROUPS = 2;
// Minimal grup langkah yang dipadatkan sekali jalan, agar LLM peringkas tidak dipanggil untuk 1-2 langkah saja.
const MIN_COMPRESS_GROUPS = 4;
const COMPRESSION_MARKER = "[KOMPRESI KONTEKS TENGAH-GILIRAN";
// Potongan output per langkah yang dikirim ke LLM peringkas (kepala + ekor, agar error di akhir output ikut terbawa).
const LLM_STEP_SNIPPET_CHARS = 1500;
const LLM_STEP_MIN_SNIPPET_CHARS = 300;
// Total input digest ke LLM peringkas.
const LLM_DIGEST_MAX_CHARS = 40_000;
const SUMMARY_MAX_CHARS = 4000;
// Pesan sintetis hasil kompresi -> teks ringkasannya saja (tanpa header/todo), untuk digabung di kompresi berikutnya.
// WeakMap, jadi tidak ada field tambahan yang ikut terkirim ke API.
const compressionSummaries = new WeakMap();
// Gambar dihitung setara sekian karakter (token gambar jauh lebih kecil dari panjang base64-nya).
const IMAGE_PART_CHARS = 3000;

function estimateMessagesChars(messages) {
  let total = 0;
  for (const m of messages || []) {
    if (!m) continue;
    if (typeof m.content === "string") total += m.content.length;
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (typeof part === "string") total += part.length;
        else if (part?.type === "text") total += String(part.text || "").length;
        else if (part?.type === "image_url" || part?.type === "image") total += IMAGE_PART_CHARS;
        else total += JSON.stringify(part || "").length;
      }
    }
    if (Array.isArray(m.tool_calls)) total += JSON.stringify(m.tool_calls).length;
    if (typeof m.reasoning_content === "string") total += m.reasoning_content.length;
  }
  return total;
}

/**
 * Mengelompokkan pesan setelah `startIdx` menjadi unit-unit atomik agar pasangan `assistant(tool_calls)`
 * dan `role:"tool"`-nya tidak pernah terbelah.
 */
function groupAtomicTurnUnits(messages, startIdx) {
  const units = [];
  let i = startIdx;
  while (i < messages.length) {
    const msg = messages[i];
    if (msg?.role === "assistant" && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const unit = [msg];
      i++;
      while (i < messages.length && messages[i]?.role === "tool") {
        unit.push(messages[i]);
        i++;
      }
      units.push(unit);
    } else {
      units.push([msg]);
      i++;
    }
  }
  return units;
}

/** Output asli sebuah tool call: dari Map originalToolOutputs bila ada, selain itu isi pesan tool saat ini. */
function resolveToolOutput(unit, toolCall, originalToolOutputs) {
  if (originalToolOutputs && toolCall?.id && originalToolOutputs.has(toolCall.id)) {
    return String(originalToolOutputs.get(toolCall.id) ?? "");
  }
  const toolReply = unit.find((m) => m.role === "tool" && m.tool_call_id === toolCall?.id);
  return String(toolReply?.content || "");
}

function isFailedOutput(text) {
  const t = String(text || "").trimStart();
  return t.startsWith("❌") || t.startsWith("⛔") || t.startsWith("⏱");
}

/** Potongan kepala + ekor. Ekor penting karena stack trace / exit code biasanya ada di akhir output. */
function headTailExcerpt(text, maxChars) {
  const src = String(text || "").trim();
  if (src.length <= maxChars) return src;
  const headLen = Math.floor(maxChars * 0.65);
  const tailLen = maxChars - headLen;
  return `${src.slice(0, headLen)}\n[... ${src.length - maxChars} karakter dilewati ...]\n${src.slice(-tailLen)}`;
}

/** Ringkasan deterministik singkat (fallback bila LLM gagal). */
function buildDeterministicFallbackSummary(units, originalToolOutputs = null) {
  const lines = [];
  let stepCounter = 0;
  for (const unit of units) {
    const head = unit[0];
    if (!head) continue;
    if (head.role === "assistant" && Array.isArray(head.tool_calls)) {
      for (let idx = 0; idx < head.tool_calls.length; idx++) {
        stepCounter++;
        const tc = head.tool_calls[idx];
        const fn = tc?.function?.name || "tool";
        const argsPreview = String(tc?.function?.arguments || "{}").replace(/\s+/g, " ").slice(0, 120);
        const output = resolveToolOutput(unit, tc, originalToolOutputs);
        const replyLine = (output.split("\n").find((l) => l.trim()) || "selesai").trim().slice(0, 140);
        let line = `- Langkah #${stepCounter}: ${fn}(${argsPreview}) -> ${replyLine}`;
        if (isFailedOutput(output)) {
          const tail = output.trim().slice(-220).replace(/\s+/g, " ");
          if (tail && !replyLine.includes(tail)) line += ` | error: ${tail}`;
        }
        lines.push(line);
      }
    } else if (head.role === "user" && typeof head.content === "string") {
      lines.push(`- Catatan User/Konteks: ${head.content.replace(/\s+/g, " ").slice(0, 160)}`);
    } else if (head.role === "assistant" && typeof head.content === "string" && head.content.trim()) {
      lines.push(`- Catatan AI: ${head.content.replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  return lines.slice(-35).join("\n");
}

/** Digest detail untuk LLM peringkas: argumen + potongan output asli per langkah, dibatasi total karakter. */
function buildLlmDigest(units, originalToolOutputs = null, maxChars = LLM_DIGEST_MAX_CHARS) {
  const entries = [];
  let stepCounter = 0;
  for (const unit of units) {
    const head = unit[0];
    if (!head) continue;
    if (head.role === "assistant" && Array.isArray(head.tool_calls)) {
      if (typeof head.content === "string" && head.content.trim()) {
        entries.push({ text: `Catatan AI: ${head.content.trim().slice(0, 400)}` });
      }
      for (const tc of head.tool_calls) {
        stepCounter++;
        const fn = tc?.function?.name || "tool";
        const args = String(tc?.function?.arguments || "{}").replace(/\s+/g, " ").slice(0, 300);
        const output = resolveToolOutput(unit, tc, originalToolOutputs);
        entries.push({
          header: `### Langkah #${stepCounter}${isFailedOutput(output) ? " (GAGAL)" : ""}: ${fn}(${args})`,
          output
        });
      }
    } else if (typeof head.content === "string" && head.content.trim()) {
      entries.push({ text: `Catatan ${head.role === "user" ? "User/Konteks" : "AI"}: ${head.content.trim().slice(0, 400)}` });
    }
  }

  const outputCount = entries.filter((e) => e.output !== undefined).length || 1;
  const fixedChars = entries.reduce((n, e) => n + (e.text || e.header || "").length + 2, 0);
  const perStep = Math.max(
    LLM_STEP_MIN_SNIPPET_CHARS,
    Math.min(LLM_STEP_SNIPPET_CHARS, Math.floor((maxChars - fixedChars) / outputCount))
  );

  const blocks = entries.map((e) =>
    e.output !== undefined ? `${e.header}\n${headTailExcerpt(e.output, perStep) || "(output kosong)"}` : e.text
  );
  let digest = blocks.join("\n\n");
  // Batas keras: kalau masih kebanyakan langkah, buang langkah paling awal (yang terbaru lebih relevan).
  if (digest.length > maxChars) digest = `[... langkah paling awal dilewati ...]\n${digest.slice(-maxChars)}`;
  return digest;
}

async function maybeCompressMidTurnMessages(
  messages,
  {
    client = null,
    model = "",
    sessionId = "default",
    thresholdChars = DEFAULT_COMPRESS_THRESHOLD_CHARS,
    maxMessages = DEFAULT_MAX_API_MESSAGES,
    keepRecentGroups = KEEP_RECENT_GROUPS,
    minCompressGroups = MIN_COMPRESS_GROUPS,
    originalToolOutputs = null,
    turnStartIdx = null,
    sessionType = "",
    parentSessionId = ""
  } = {}
) {
  if (!Array.isArray(messages) || messages.length < 10) {
    return { compressed: false, beforeChars: 0, afterChars: 0 };
  }

  const msgCap = Number.isFinite(Number(maxMessages)) && Number(maxMessages) > 0 ? Math.floor(Number(maxMessages)) : 0;
  const beforeChars = estimateMessagesChars(messages);
  const beforeCount = messages.length;
  const isOverLimit = () =>
    estimateMessagesChars(messages) >= thresholdChars || (msgCap > 0 && messages.length > msgCap);

  if (!isOverLimit()) {
    return { compressed: false, beforeChars, afterChars: beforeChars, beforeCount, afterCount: beforeCount };
  }

  // Batas awal giliran aktif: dari pemanggil, atau setelah pesan transkrip riwayat terakhir.
  let anchorIdx = 0;
  if (messages[0]?.role === "system") anchorIdx = 1;
  let turnStart = Number.isInteger(turnStartIdx) && turnStartIdx >= anchorIdx ? turnStartIdx : -1;
  if (turnStart === -1) {
    let lastTagged = -1;
    messages.forEach((m, i) => {
      if (getTranscriptTurnId(m)) lastTagged = i;
    });
    turnStart = lastTagged >= 0 ? lastTagged + 1 : anchorIdx;
  }

  // Tahap 1: buang transkrip tool giliran-giliran LALU (paling lama dulu). Jawaban final giliran itu tetap ada,
  // dan jejak ringkasnya tersimpan di .memory/turn_traces.json. Lebih murah daripada meringkas giliran aktif.
  let droppedHistoryMessages = 0;
  const historyTurnIds = [];
  for (let i = 0; i < turnStart; i++) {
    const id = getTranscriptTurnId(messages[i]);
    if (id && !historyTurnIds.includes(id)) historyTurnIds.push(id);
  }
  for (const id of historyTurnIds) {
    if (!isOverLimit()) break;
    let removedBeforeStart = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (getTranscriptTurnId(messages[i]) === id) {
        if (i < turnStart) removedBeforeStart++;
        messages.splice(i, 1);
      }
    }
    turnStart -= removedBeforeStart;
    droppedHistoryMessages += removedBeforeStart;
  }
  if (droppedHistoryMessages > 0) {
    const afterDrop = estimateMessagesChars(messages);
    console.log(
      `[Mid-Turn Compression] Sesi ${sessionId}: membuang ${droppedHistoryMessages} pesan transkrip riwayat (${beforeChars} -> ${afterDrop} chars, ${beforeCount} -> ${messages.length} msgs)`
    );
    if (!isOverLimit()) {
      return {
        compressed: true,
        beforeChars,
        afterChars: afterDrop,
        beforeCount,
        afterCount: messages.length,
        droppedHistoryMessages,
        compressedUnits: 0
      };
    }
  }

  // Tahap 2: ringkas grup langkah lama di giliran aktif.
  let firstToolTurnIdx = -1;
  for (let i = turnStart; i < messages.length; i++) {
    if (messages[i]?.role === "assistant" && Array.isArray(messages[i].tool_calls) && messages[i].tool_calls.length > 0) {
      firstToolTurnIdx = i;
      break;
    }
  }
  const noStage2 = (extra = {}) => {
    const afterChars = estimateMessagesChars(messages);
    return {
      compressed: droppedHistoryMessages > 0,
      beforeChars,
      afterChars,
      beforeCount,
      afterCount: messages.length,
      droppedHistoryMessages,
      ...extra
    };
  };
  if (firstToolTurnIdx === -1) {
    return noStage2();
  }

  const units = groupAtomicTurnUnits(messages, firstToolTurnIdx);

  // Kalau grup terbaru yang disisakan sendiri sudah memakan sebagian besar ambang (karakter maupun jumlah pesan),
  // sisakan lebih sedikit (minimal MIN_KEEP_GROUPS). Tanpa ini kompresi terpicu lagi tiap ronde / tetap > maxMessages.
  let keep = Math.min(keepRecentGroups, units.length);
  while (
    keep > MIN_KEEP_GROUPS &&
    (estimateMessagesChars(units.slice(units.length - keep).flat()) > thresholdChars * 0.4 ||
      (msgCap > 0 && firstToolTurnIdx + 1 + units.slice(units.length - keep).flat().length > msgCap))
  ) {
    keep--;
  }
  const triggeredByCount = msgCap > 0 && messages.length > msgCap;
  const minCompress = triggeredByCount ? 1 : Math.min(minCompressGroups, Math.max(1, units.length - keep));
  if (units.length - keep < (triggeredByCount ? 1 : Math.max(minCompress, 2))) {
    return noStage2();
  }
  keepRecentGroups = keep;

  const unitsToCompress = units.slice(0, units.length - keepRecentGroups);
  const unitsToKeep = units.slice(units.length - keepRecentGroups);

  // Ringkasan kompresi sebelumnya (pesan sintetis di head) digabung ke ringkasan baru, lalu dibuang dari head.
  const headMessages = [];
  const previousSummaries = [];
  for (const m of messages.slice(0, firstToolTurnIdx)) {
    if (m?.role === "user" && typeof m.content === "string" && m.content.includes(COMPRESSION_MARKER)) {
      previousSummaries.push(String(compressionSummaries.get(m) ?? m.content).trim());
    } else {
      headMessages.push(m);
    }
  }
  const previousSummary = previousSummaries.join("\n");

  const deterministicDigest = buildDeterministicFallbackSummary(unitsToCompress, originalToolOutputs);
  let summaryText = previousSummary
    ? `${previousSummary}\n${deterministicDigest}`.slice(-SUMMARY_MAX_CHARS)
    : deterministicDigest;

  if (client && client.chat?.completions?.create && model) {
    try {
      const llmDigest = buildLlmDigest(unitsToCompress, originalToolOutputs);
      const prompt = [
        "Ringkas langkah-langkah eksekusi tool AI berikut menjadi catatan progres teknis yang padat dalam Bahasa Indonesia (maksimal 2500 karakter).",
        "WAJIB pertahankan persis seperti aslinya: path file yang dibaca/dibuat/diubah, isi atau temuan kode penting (nama fungsi, baris, nilai konfigurasi), bug yang ditemukan, pesan error beserta penyebab dan apakah sudah teratasi, perintah yang dijalankan beserta hasilnya, port/proses background yang aktif.",
        "Jika ada ringkasan sebelumnya, gabungkan: pertahankan detail lama yang masih relevan.",
        "Tulis langsung dalam poin-poin singkat tanpa kata pengantar. Jangan mengarang.",
        "",
        previousSummary ? `[Ringkasan Sebelumnya]:\n${previousSummary}\n` : "",
        "[Langkah yang Perlu Diringkas]:",
        llmDigest
      ].join("\n");

      const res = await client.chat.completions.create(
        {
          model,
          messages: [{ role: "user", content: prompt }],
          stream: false
        },
        {
          sessionId,
          purpose: "compaction",
          ...(sessionType ? { sessionType } : {}),
          ...(parentSessionId ? { parentSessionId } : {}),
          timeout: 45_000
        }
      );
      const llmSummary = String(res?.choices?.[0]?.message?.content || "").trim();
      if (llmSummary.length >= 30) {
        summaryText = llmSummary.slice(0, SUMMARY_MAX_CHARS);
      }
    } catch (_) {
      // Fallback ke ringkasan deterministik bila API timeout/sibuk
    }
  }

  const todoBlock = formatTodoForInjection(sessionId);
  const syntheticCheckpointMsg = {
    role: "user",
    content: [
      `<memory-context>${COMPRESSION_MARKER} — ${unitsToCompress.length} grup langkah awal telah dipadatkan agar hemat konteks]`,
      summaryText,
      todoBlock || "",
      `Lanjutkan pekerjaan dari langkah terakhir di bawah tanpa mengulangi pekerjaan yang sudah selesai.</memory-context>`
    ]
      .filter(Boolean)
      .join("\n\n")
  };

  compressionSummaries.set(syntheticCheckpointMsg, summaryText);

  const tailMessages = unitsToKeep.flat();
  const rebuilt = [...headMessages, syntheticCheckpointMsg, ...tailMessages];

  // Mutasi in-place agar referensi array di agentLoop tetap sinkron
  messages.splice(0, messages.length, ...rebuilt);

  // Output asli langkah yang sudah diringkas tidak dibutuhkan lagi; bebaskan memorinya.
  if (originalToolOutputs) {
    for (const unit of unitsToCompress) {
      for (const tc of unit[0]?.tool_calls || []) originalToolOutputs.delete(tc?.id);
    }
  }
  const afterChars = estimateMessagesChars(messages);
  console.log(
    `[Mid-Turn Compression] Sesi ${sessionId}: memadatkan ${unitsToCompress.length} grup langkah (${beforeChars} -> ${afterChars} chars, ${beforeCount} -> ${messages.length} msgs)`
  );

  return {
    compressed: true,
    beforeChars,
    afterChars,
    beforeCount,
    afterCount: messages.length,
    compressedByCount: triggeredByCount,
    compressedUnits: unitsToCompress.length,
    droppedHistoryMessages
  };
}

module.exports = {
  estimateMessagesChars,
  buildLlmDigest,
  buildDeterministicFallbackSummary,
  maybeCompressMidTurnMessages,
  DEFAULT_COMPRESS_THRESHOLD_CHARS,
  DEFAULT_MAX_API_MESSAGES
};
