/**
 * bot/midTurnCompressor.js — Kompresi Konteks Tengah-Giliran (Mid-Turn Context Compressor) ala Hermes Agent.
 *
 * Saat AI menjalankan tugas coding/riset maraton panjang (puluhan langkah tool dalam 1 giliran) dan ukuran
 * `currentMessages` melewati ambang batas (`MID_TURN_COMPRESS_CHARS`, default 90.000 karakter), modul ini:
 * 1. Mempertahankan pesan `[0]` (`role: "system"`) utuh 100% agar prefix-cache tetap hangat.
 * 2. Mempertahankan pesan permintaan `user` awal pada giliran tersebut.
 * 3. Mempertahankan `keepRecentGroups` grup `assistant (tool_calls) + tool` terbaru secara utuh tanpa pernah
 *    memutus pasangan `tool_call_id`.
 * 4. Memadatkan grup langkah-langkah lama di tengah menjadi satu ringkasan progres teknis padat (menggunakan LLM
 *    dengan fallback deterministik instan bila API sibuk) + menyuntikkan kembali `todo_list` aktif!
 */

const { formatTodoForInjection } = require("../tools/todo");

const DEFAULT_COMPRESS_THRESHOLD_CHARS = Number(process.env.MID_TURN_COMPRESS_CHARS) || 90_000;
const KEEP_RECENT_GROUPS = 6;

function estimateMessagesChars(messages) {
  let total = 0;
  for (const m of messages || []) {
    if (!m) continue;
    if (typeof m.content === "string") total += m.content.length;
    else if (Array.isArray(m.content)) total += JSON.stringify(m.content).length;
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

function buildDeterministicFallbackSummary(units) {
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
        const argsPreview = String(tc?.function?.arguments || "{}").replace(/\s+/g, " ").slice(0, 90);
        const toolReply = unit.find((m) => m.role === "tool" && m.tool_call_id === tc.id);
        const replyLine = String(toolReply?.content || "")
          .split("\n")
          .find((l) => l.trim()) || "selesai";
        lines.push(`- Langkah #${stepCounter}: ${fn}(${argsPreview}) -> ${replyLine.trim().slice(0, 110)}`);
      }
    } else if (head.role === "user" && typeof head.content === "string") {
      lines.push(`- Catatan User/Konteks: ${head.content.replace(/\s+/g, " ").slice(0, 160)}`);
    } else if (head.role === "assistant" && typeof head.content === "string" && head.content.trim()) {
      lines.push(`- Catatan AI: ${head.content.replace(/\s+/g, " ").slice(0, 160)}`);
    }
  }
  return lines.slice(-35).join("\n");
}

async function maybeCompressMidTurnMessages(
  messages,
  {
    client = null,
    model = "",
    sessionId = "default",
    thresholdChars = DEFAULT_COMPRESS_THRESHOLD_CHARS,
    keepRecentGroups = KEEP_RECENT_GROUPS
  } = {}
) {
  if (!Array.isArray(messages) || messages.length < 10) {
    return { compressed: false, beforeChars: 0, afterChars: 0 };
  }

  const beforeChars = estimateMessagesChars(messages);
  if (beforeChars < thresholdChars) {
    return { compressed: false, beforeChars, afterChars: beforeChars };
  }

  // Temukan pesan user terakhir yang menjadi pemicu giliran saat ini (atau user pertama setelah system)
  let anchorIdx = 0;
  if (messages[0]?.role === "system") anchorIdx = 1;
  // Pertahankan riwayat obrolan tipis hingga pesan user pemicu giliran (sebelum rangkaian assistant tool_calls dimulai)
  let firstToolTurnIdx = -1;
  for (let i = anchorIdx; i < messages.length; i++) {
    if (messages[i]?.role === "assistant" && Array.isArray(messages[i].tool_calls) && messages[i].tool_calls.length > 0) {
      firstToolTurnIdx = i;
      break;
    }
  }
  if (firstToolTurnIdx === -1) {
    return { compressed: false, beforeChars, afterChars: beforeChars };
  }

  const units = groupAtomicTurnUnits(messages, firstToolTurnIdx);
  if (units.length <= keepRecentGroups + 1) {
    return { compressed: false, beforeChars, afterChars: beforeChars };
  }

  const unitsToCompress = units.slice(0, units.length - keepRecentGroups);
  const unitsToKeep = units.slice(units.length - keepRecentGroups);
  const deterministicDigest = buildDeterministicFallbackSummary(unitsToCompress);

  let summaryText = deterministicDigest;
  if (client && client.chat?.completions?.create && model) {
    try {
      const prompt = [
        "Ringkas langkah-langkah eksekusi tool AI berikut menjadi catatan progres teknis yang padat dalam Bahasa Indonesia (maksimal 1200 karakter).",
        "WAJIB pertahankan: path file yang dibuat/diubah, temuan kode/bug penting, port/proses background yang aktif, dan error yang sudah teratasi.",
        "Tulis langsung dalam poin-poin singkat tanpa kata pengantar:",
        "",
        deterministicDigest.slice(0, 12000)
      ].join("\n");

      const res = await client.chat.completions.create(
        {
          model,
          messages: [{ role: "user", content: prompt }],
          stream: false
        },
        { sessionId, timeout: 25_000 }
      );
      const llmSummary = String(res?.choices?.[0]?.message?.content || "").trim();
      if (llmSummary.length >= 30) {
        summaryText = llmSummary.slice(0, 2500);
      }
    } catch (_) {
      // Fallback ke ringkasan deterministik bila API timeout/sibuk
    }
  }

  const todoBlock = formatTodoForInjection(sessionId);
  const syntheticCheckpointMsg = {
    role: "user",
    content: [
      `<memory-context>[KOMPRESI KONTEKS TENGAH-GILIRAN — ${unitsToCompress.length} grup langkah awal telah dipadatkan agar hemat konteks]`,
      summaryText,
      todoBlock || "",
      `Lanjutkan pekerjaan dari langkah terakhir di bawah tanpa mengulangi pekerjaan yang sudah selesai.</memory-context>`
    ]
      .filter(Boolean)
      .join("\n\n")
  };

  const headMessages = messages.slice(0, firstToolTurnIdx);
  const tailMessages = unitsToKeep.flat();
  const rebuilt = [...headMessages, syntheticCheckpointMsg, ...tailMessages];

  // Mutasi in-place agar referensi array di agentLoop tetap sinkron
  messages.splice(0, messages.length, ...rebuilt);
  const afterChars = estimateMessagesChars(messages);
  console.log(
    `[Mid-Turn Compression] Sesi ${sessionId}: memadatkan ${unitsToCompress.length} grup langkah (${beforeChars} -> ${afterChars} chars)`
  );

  return { compressed: true, beforeChars, afterChars, compressedUnits: unitsToCompress.length };
}

module.exports = {
  estimateMessagesChars,
  maybeCompressMidTurnMessages,
  DEFAULT_COMPRESS_THRESHOLD_CHARS
};
