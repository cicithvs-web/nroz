/**
 * bot/turnTranscript.js — Transkrip tool per giliran: disimpan bersama jawaban final, dimuat ulang ke riwayat.
 *
 * chat_memory hanya berisi teks user & jawaban final. Modul ini menyimpan pesan-pesan di antara keduanya
 * (assistant tool_calls + hasil tool + catatan sistem tengah-giliran) ke kolom `chat_memory.transcript`,
 * lalu saat giliran baru dibangun, transkrip giliran-giliran terbaru disisipkan kembali sebelum jawaban final
 * masing-masing, selama muat dalam anggaran (`transcriptMaxChars`):
 *   1. utuh (output tool sampai TOOL_OUTPUT_STORE_CHARS),
 *   2. ringkas (output tool dipotong kepala+ekor COMPACT_TOOL_OUTPUT_CHARS),
 *   3. tidak disertakan (jejak ringkas di .memory/turn_traces.json tetap ada).
 *
 * Pesan yang berasal dari transkrip ditandai (WeakMap) dengan turnId, supaya:
 *   - prompt.js tidak menyisipkan jejak .memory/turn_traces.json untuk giliran yang transkripnya sudah ada,
 *   - midTurnCompressor bisa membuang transkrip riwayat lebih dulu saat konteks mendekati penuh.
 */

const TRANSCRIPT_VERSION = 1;
const TOOL_OUTPUT_STORE_CHARS = Number(process.env.TRANSCRIPT_TOOL_OUTPUT_CHARS) || 8000;
const TRANSCRIPT_STORE_MAX_CHARS = Number(process.env.TRANSCRIPT_STORE_MAX_CHARS) || 120_000;
const COMPACT_TOOL_OUTPUT_CHARS = 400;
const TEXT_MESSAGE_STORE_CHARS = 6000;
const CANCELLED_TOOL_RESULT = "⛔ (langkah tidak selesai: giliran dihentikan sebelum tool ini mengembalikan hasil)";

/** message object -> turnId, hanya untuk pesan hasil ekspansi transkrip riwayat. */
const transcriptTags = new WeakMap();

function getTranscriptTurnId(message) {
  return message && typeof message === "object" ? transcriptTags.get(message) || null : null;
}

function tagTranscriptMessage(message, turnId) {
  if (message && typeof message === "object" && turnId) transcriptTags.set(message, String(turnId));
  return message;
}

function isTranscriptMessage(message) {
  return getTranscriptTurnId(message) !== null;
}

function headTail(text, maxChars) {
  const src = String(text ?? "");
  if (src.length <= maxChars) return src;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  return `${src.slice(0, head)}\n[... ${src.length - maxChars} karakter dilewati ...]\n${src.slice(-tail)}`;
}

/** Konten array (teks + gambar) -> teks saja; gambar diganti penanda agar tidak menyimpan base64. */
function flattenContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content == null ? "" : String(content);
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part?.type === "text") return part.text || "";
      if (part?.type === "image_url" || part?.type === "image") return "[gambar dilampirkan saat itu]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function cleanToolCall(tc) {
  const out = {
    id: String(tc?.id || ""),
    type: "function",
    function: { name: String(tc?.function?.name || ""), arguments: String(tc?.function?.arguments || "{}") }
  };
  if (tc?.extra_content) out.extra_content = tc.extra_content;
  if (tc?.function?.thought_signature) out.function.thought_signature = tc.function.thought_signature;
  return out;
}

/**
 * Normalisasi pesan giliran: buang reasoning, ratakan konten, pastikan setiap tool_call punya hasil tool
 * (giliran yang dihentikan bisa meninggalkan tool_call tanpa hasil — API menolak riwayat seperti itu).
 */
function normalizeTurnMessages(messages) {
  const out = [];
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || typeof m !== "object") continue;

    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const calls = m.tool_calls.map(cleanToolCall).filter((tc) => tc.id && tc.function.name);
      if (calls.length === 0) continue;
      const results = new Map();
      let j = i + 1;
      while (j < list.length && list[j]?.role === "tool") {
        results.set(list[j].tool_call_id, list[j]);
        j++;
      }
      const text = flattenContent(m.content).trim();
      out.push({ role: "assistant", content: text ? headTail(text, TEXT_MESSAGE_STORE_CHARS) : null, tool_calls: calls });
      for (const tc of calls) {
        const r = results.get(tc.id);
        out.push({
          role: "tool",
          tool_call_id: tc.id,
          content: r ? headTail(flattenContent(r.content), TOOL_OUTPUT_STORE_CHARS) : CANCELLED_TOOL_RESULT
        });
      }
      i = j - 1;
      continue;
    }

    if (m.role === "tool") continue; // tool tanpa assistant tool_calls di depannya: yatim, buang
    if (m.role === "user" || m.role === "assistant") {
      const text = flattenContent(m.content).trim();
      if (text) out.push({ role: m.role, content: headTail(text, TEXT_MESSAGE_STORE_CHARS) });
    }
  }
  return out;
}

function messagesChars(messages) {
  let n = 0;
  for (const m of messages) {
    if (typeof m.content === "string") n += m.content.length;
    if (Array.isArray(m.tool_calls)) n += JSON.stringify(m.tool_calls).length;
  }
  return n;
}

/** Salinan dengan output tool dipotong ke `maxChars` (kepala+ekor). */
function shrinkToolOutputs(messages, maxChars, { fromIndex = 0, toIndex = messages.length } = {}) {
  return messages.map((m, idx) =>
    m.role === "tool" && idx >= fromIndex && idx < toIndex && m.content.length > maxChars
      ? { ...m, content: headTail(m.content, maxChars) }
      : m
  );
}

/**
 * Membuat string JSON transkrip untuk disimpan, atau null bila giliran tidak memakai tool
 * maupun arahan tengah-giliran (live steering).
 * @param {Array} turnMessages - pesan setelah pesan user pemicu giliran (tanpa jawaban final)
 * @param {{ turnId?: string, steeredCount?: number }} [opts]
 */
function serializeTurnTranscript(turnMessages, { turnId = "", steeredCount = 0 } = {}) {
  let msgs = normalizeTurnMessages(turnMessages);
  const cleanSteered = Math.max(0, Math.floor(Number(steeredCount) || 0));
  if (!msgs.some((m) => m.role === "tool") && !(cleanSteered > 0 && msgs.length > 0)) return null;

  // Batas simpan: perkecil output tool dari yang paling lama sampai muat.
  for (const limit of [3000, 1200, COMPACT_TOOL_OUTPUT_CHARS, 150]) {
    if (messagesChars(msgs) <= TRANSCRIPT_STORE_MAX_CHARS) break;
    const half = Math.floor(msgs.length / 2);
    msgs = shrinkToolOutputs(msgs, limit, { toIndex: half });
    if (messagesChars(msgs) <= TRANSCRIPT_STORE_MAX_CHARS) break;
    msgs = shrinkToolOutputs(msgs, limit);
  }
  return JSON.stringify({
    v: TRANSCRIPT_VERSION,
    turnId: String(turnId || ""),
    ...(cleanSteered > 0 ? { steeredCount: cleanSteered } : {}),
    messages: msgs
  });
}

function parseTranscript(raw) {
  if (!raw) return null;
  try {
    const data = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!data || !Array.isArray(data.messages) || data.messages.length === 0) return null;
    return {
      turnId: String(data.turnId || ""),
      steeredCount: Math.max(0, Math.floor(Number(data.steeredCount) || 0)),
      messages: normalizeTurnMessages(data.messages)
    };
  } catch (_) {
    return null;
  }
}

/** Ringkasan langkah tool dari transkrip (untuk prompt peringkas antar giliran). */
function describeTranscriptSteps(raw, { maxSteps = 15 } = {}) {
  const t = parseTranscript(raw);
  if (!t) return "";
  const lines = [];
  const results = new Map(t.messages.filter((m) => m.role === "tool").map((m) => [m.tool_call_id, m.content]));
  for (const m of t.messages) {
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls)) continue;
    for (const tc of m.tool_calls) {
      const out = String(results.get(tc.id) || "");
      const failed = /^\s*(❌|⛔|⏱)/.test(out);
      const first = (out.split("\n").find((l) => l.trim()) || "").trim().slice(0, 140);
      let line = `  - ${failed ? "GAGAL " : ""}${tc.function.name}(${tc.function.arguments.replace(/\s+/g, " ").slice(0, 160)}) -> ${first}`;
      if (failed) line += ` | ekor: ${out.trim().slice(-200).replace(/\s+/g, " ")}`;
      lines.push(line);
    }
  }
  const hidden = lines.length - maxSteps;
  const shown = hidden > 0 ? lines.slice(-maxSteps) : lines;
  return [hidden > 0 ? `  (${hidden} langkah awal tidak ditampilkan)` : "", ...shown].filter(Boolean).join("\n");
}

/**
 * Menyusun pesan riwayat dari baris chat_memory kronologis ({ role, content, transcript }).
 * Transkrip disertakan dari giliran terbaru mundur selama muat `transcriptMaxChars`.
 * @returns {Array} pesan siap kirim (pesan transkrip ditandai turnId)
 */
function expandHistoryWithTranscripts(rows, { transcriptMaxChars = 0 } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const chosen = new Map(); // index baris -> { turnId, steeredCount, messages }
  const absorbedUserIndices = new Set(); // baris user mid-turn steering yang sudah terwakili di dalam t.messages
  let remaining = Math.max(0, Number(transcriptMaxChars) || 0);

  for (let i = list.length - 1; i >= 0 && remaining > 0; i--) {
    const row = list[i];
    if (row.role !== "assistant" || !row.transcript) continue;
    // Transkrip hanya valid jika didahului pesan user (urutan user -> tool_calls -> tool -> jawaban).
    if (i === 0 || list[i - 1]?.role !== "user") continue;
    const t = parseTranscript(row.transcript);
    if (!t) continue;

    let msgs = t.messages;
    let size = messagesChars(msgs);
    if (size > remaining) {
      msgs = shrinkToolOutputs(msgs, COMPACT_TOOL_OUTPUT_CHARS);
      size = messagesChars(msgs);
    }
    if (size > remaining) continue; // terlalu besar; giliran yang lebih lama mungkin masih muat
    chosen.set(i, { turnId: t.turnId || `row${i}`, steeredCount: t.steeredCount || 0, messages: msgs });
    remaining -= size;

    if (t.steeredCount > 0) {
      let consecutiveUsers = 0;
      for (let k = i - 1; k >= 0 && list[k]?.role === "user"; k--) {
        consecutiveUsers++;
      }
      // Sisakan minimal 1 pesan user pembuka giliran sebelum transkrip; sisanya sudah ada kronologis di t.messages.
      const toAbsorb = Math.min(t.steeredCount, Math.max(0, consecutiveUsers - 1));
      for (let offset = 1; offset <= toAbsorb; offset++) {
        absorbedUserIndices.add(i - offset);
      }
    }
  }

  const out = [];
  list.forEach((row, i) => {
    if (absorbedUserIndices.has(i)) return;
    const t = chosen.get(i);
    if (t) {
      for (const m of t.messages) {
        const copy = { ...m, ...(m.tool_calls ? { tool_calls: m.tool_calls.map((tc) => ({ ...tc, function: { ...tc.function } })) } : {}) };
        transcriptTags.set(copy, t.turnId);
        out.push(copy);
      }
    }
    out.push({ role: row.role, content: row.content });
  });
  return out;
}

module.exports = {
  serializeTurnTranscript,
  parseTranscript,
  normalizeTurnMessages,
  expandHistoryWithTranscripts,
  describeTranscriptSteps,
  getTranscriptTurnId,
  tagTranscriptMessage,
  isTranscriptMessage,
  CANCELLED_TOOL_RESULT
};
