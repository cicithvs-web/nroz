/**
 * tools/ask.js — Tool ask_user: agent boleh bertanya / meminta input (OTP, 2FA, login, file, konfirmasi)
 * ke user di tengah tugas TANPA mematikan sesi/loop AI.
 *
 * Pertanyaan tampil sebagai pesan Telegram dengan tombol inline (kalau diberi opsi atau include_desktop).
 * Jawaban masuk lewat tiga jalur:
 *   1. Klik tombol inline (bot/callbacks.js)
 *   2. Pesan teks / voice berikutnya (diintersep di bot/handlers.js SEBELUM masuk turnQueue)
 *   3. Kiriman Foto / Dokumen berikutnya (diintersep di bot/handlers.js SEBELUM masuk turnQueue,
 *      otomatis disimpan ke /workspace/uploads/... dan path-nya diserahkan ke agent yang sedang menunggu)
 */

const crypto = require("crypto");
const ctx = require("../bot/context");
const { sanitizeRichMarkdown } = require("../bot/text");
const { startDesktopTunnel, captureDesktopScreenshot } = require("../desktopManager.js");

const DEFAULT_TIMEOUT_MIN = Number(process.env.ASK_USER_DEFAULT_MINUTES) || 10;
const MAX_TIMEOUT_MIN = 60;
const MAX_OPTIONS = 8;
const MAX_OPTION_LEN = 64;
const MAX_QUESTION_LEN = 1500;

/** sessionId -> FIFO antrian pertanyaan yang sedang menunggu jawaban. */
const pendingAsks = new Map();
/** chatId -> jumlah ask_user yang sedang dalam proses pengiriman (mencegah race draft stream). */
const sendingAskChats = new Map();

function clampTimeout(minutes) {
  const n = Number(minutes);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MIN;
  return Math.min(Math.round(n), MAX_TIMEOUT_MIN);
}

function entryCount(sessionId) {
  return (pendingAsks.get(String(sessionId)) || []).length;
}

/** True bila ada pertanyaan `ask_user` / konfirmasi `PreToolUse` yang sedang dikirim atau menunggu di chat ini. */
function hasPendingAskForChat(chatId) {
  if (chatId === undefined || chatId === null) return false;
  const target = String(chatId);
  if ((sendingAskChats.get(target) || 0) > 0) return true;
  for (const list of pendingAsks.values()) {
    if (list.some((e) => e.chatId === target)) return true;
  }
  return false;
}

/**
 * Tool: ask_user
 * @returns {Promise<string>} hasil untuk model: jawaban user (teks/tombol/file) atau status timeout.
 */
async function toolAskUser({
  question,
  options,
  include_desktop,
  timeout_minutes,
  sessionId,
  chatId,
  threadId,
  bot,
  onMediaSent
}) {
  const activeBot = bot || ctx.bot;
  if (!question || typeof question !== "string" || !question.trim()) {
    return "❌ Parameter 'question' wajib berupa string pertanyaan.";
  }
  if (!chatId || !activeBot) {
    return "❌ ask_user tidak punya chat tujuan (dipanggil di luar konteks chat aktif).";
  }

  let cleanOptions = [];
  if (options !== undefined && options !== null) {
    if (!Array.isArray(options)) {
      return "❌ Parameter 'options' harus berupa array string pilihan.";
    }
    cleanOptions = options
      .map((o) => String(o ?? "").trim())
      .filter(Boolean)
      .slice(0, MAX_OPTIONS);
    if (cleanOptions.some((o) => o.length > MAX_OPTION_LEN)) {
      return `❌ Setiap opsi maksimal ${MAX_OPTION_LEN} karakter.`;
    }
  }

  const chatIdStr = String(chatId);
  const sendOpts = threadId ? { message_thread_id: threadId } : {};

  // Jika include_desktop aktif, kirim screenshot layar terkini & siapkan link Live Desktop (noVNC) milik sesi
  const activeSid = String(sessionId || chatIdStr);
  let desktopUrl = null;
  if (include_desktop) {
    try {
      const shot = await captureDesktopScreenshot({ withGrid: false, sessionId: activeSid });
      if (activeBot.sendPhoto) {
        await activeBot.sendPhoto(
          chatIdStr,
          shot.rawBuffer,
          {
            ...sendOpts,
            caption: "🖥️ Tampilan layar komputer sandbox saat ini (menunggu input/tindakanmu)"
          },
          { filename: "desktop_prompt.png", contentType: "image/png" }
        );
        if (typeof onMediaSent === "function") onMediaSent("photo");
      }
    } catch (err) {
      console.warn("[AskUser] Gagal mengirim screenshot desktop:", err.message);
    }

    try {
      const tunnel = await startDesktopTunnel(120, { sessionId: activeSid });
      desktopUrl = tunnel?.url || null;
    } catch (err) {
      console.warn("[AskUser] Gagal membuka tunnel desktop:", err.message);
    }

    if (cleanOptions.length === 0) {
      cleanOptions = ["✅ Sudah selesai, lanjutkan", "🛑 Batalkan"];
    }
  }

  const q = question.trim().slice(0, MAX_QUESTION_LEN);
  const timeoutMin = clampTimeout(timeout_minutes);
  const token = crypto.randomBytes(6).toString("hex");
  const isQueuedAsk = entryCount(sessionId) > 0;

  const header = `Pertanyaan Agent${isQueuedAsk ? " (antrean)" : ""}`;
  const desktopLine = desktopUrl
    ? `\n\nLive Komputer (Klik untuk buka layar):\n${desktopUrl}`
    : "";
  const hintText = cleanOptions.length
    ? "Ketuk tombol di bawah, atau langsung balas dengan teks / kode OTP / foto / file di chat."
    : "Balas langsung dengan mengetik jawaban / kode OTP, atau kirim foto/file di chat.";

  const inlineRows = [];
  if (desktopUrl) {
    inlineRows.push([{ text: "Buka Layar Komputer (Live)", url: desktopUrl }]);
  }
  for (let i = 0; i < cleanOptions.length; i++) {
    inlineRows.push([{ text: cleanOptions[i], callback_data: `ask:${token}:${i}` }]);
  }

  // Kunci sementara draft stream untuk chat ini SEBELUM mengirim pesan pertanyaan
  // agar progressMonitor / terminalStream tidak bisa me-respawn draft `can_stop: true` di saat bersamaan.
  sendingAskChats.set(chatIdStr, (sendingAskChats.get(chatIdStr) || 0) + 1);

  let sent;
  let sentAsRich = false;
  try {
    const canUseRich =
      typeof activeBot._request === "function" &&
      (process.env.USE_RICH_MESSAGE || "on").toLowerCase() !== "off";

    if (canUseRich) {
      const richParts = [
        `### ${header}`,
        sanitizeRichMarkdown(q)
      ];
      if (desktopUrl) {
        richParts.push(`> **Live Komputer:** ${desktopUrl}`);
      }
      richParts.push(`<footer>${hintText}</footer>`);
      const form = {
        chat_id: chatIdStr,
        rich_message: JSON.stringify({ markdown: richParts.join("\n\n") })
      };
      if (threadId) form.message_thread_id = threadId;
      if (inlineRows.length) {
        form.reply_markup = JSON.stringify({ inline_keyboard: inlineRows });
      }
      try {
        sent = await activeBot._request("sendRichMessage", { form });
        sentAsRich = true;
      } catch (richErr) {
        console.warn("[AskUser] Fallback ke sendMessage:", richErr.message);
      }
    }

    if (!sent) {
      try {
        sent = await activeBot.sendMessage(
          chatIdStr,
          `*${header}*\n\n${q}${desktopLine}\n\n_${hintText}_`,
          {
            ...sendOpts,
            parse_mode: "Markdown",
            ...(inlineRows.length ? { reply_markup: { inline_keyboard: inlineRows } } : {})
          }
        );
      } catch (err) {
        // Markdown bisa ditolak karena karakter aneh di pertanyaan (mis. underscore) — coba tanpa format.
        try {
          sent = await activeBot.sendMessage(
            chatIdStr,
            `${header}\n\n${q}${desktopLine}\n\n${hintText}`,
            {
              ...sendOpts,
              ...(inlineRows.length ? { reply_markup: { inline_keyboard: inlineRows } } : {})
            }
          );
        } catch (err2) {
          return `❌ Gagal mengirim pertanyaan ke user: ${err2.message}`;
        }
      }
    }
  } finally {
    const rem = (sendingAskChats.get(chatIdStr) || 1) - 1;
    if (rem <= 0) sendingAskChats.delete(chatIdStr);
    else sendingAskChats.set(chatIdStr, rem);
  }

  return await new Promise((resolve) => {
    const entry = {
      token,
      sessionId: String(sessionId || chatIdStr),
      chatId: chatIdStr,
      threadId: threadId || null,
      bot: activeBot,
      question: q,
      options: cleanOptions,
      includeDesktop: Boolean(include_desktop),
      sentAsRich,
      resolve,
      messageId: sent?.message_id || null,
      timer: null
    };

    entry.timer = setTimeout(async () => {
      removeEntry(entry);
      await markQuestionClosed(
        entry,
        `\n\n⏱️ _Tidak dijawab dalam ${timeoutMin} menit — kedaluwarsa._`,
        "Tidak ada jawaban (kedaluwarsa)"
      );
      resolve(
        `⏱️ User tidak menjawab dalam ${timeoutMin} menit. ` +
          `Lanjutkan tugas dengan asumsi terbaikmu dan sebutkan asumsi itu secara eksplisit di jawaban akhir.`
      );
    }, timeoutMin * 60_000);

    const list = pendingAsks.get(entry.sessionId) || [];
    list.push(entry);
    pendingAsks.set(entry.sessionId, list);
  });
}

function removeEntry(entry) {
  if (entry.timer) clearTimeout(entry.timer);
  const list = pendingAsks.get(entry.sessionId);
  if (!list) return;
  const idx = list.indexOf(entry);
  if (idx >= 0) list.splice(idx, 1);
  if (list.length === 0) pendingAsks.delete(entry.sessionId);
}

/** Edit pesan pertanyaan: hapus tombolnya (dan tambahkan baris status bila bukan Rich Message). */
async function markQuestionClosed(entry, suffix, fallbackNote) {
  const targetBot = entry.bot || ctx.bot;
  if (!entry.messageId || !targetBot) return;
  if (entry.sentAsRich && typeof targetBot.editMessageReplyMarkup === "function") {
    try {
      await targetBot.editMessageReplyMarkup(
        { inline_keyboard: [] },
        { chat_id: entry.chatId, message_id: entry.messageId }
      );
      return;
    } catch (_) {}
  }
  if (typeof targetBot.editMessageText === "function") {
    try {
      await targetBot.editMessageText(`${entry.question}${suffix}`, {
        chat_id: entry.chatId,
        message_id: entry.messageId,
        ...(entry.threadId ? { message_thread_id: entry.threadId } : {}),
        reply_markup: { inline_keyboard: [] }
      });
      return;
    } catch (_) {}
  }
  if (typeof targetBot.editMessageReplyMarkup === "function") {
    try {
      await targetBot.editMessageReplyMarkup(
        { inline_keyboard: [] },
        { chat_id: entry.chatId, message_id: entry.messageId }
      );
    } catch (_) {}
  }
  void fallbackNote;
}

/** Jawaban lewat klik tombol inline. Dipanggil dari bot/callbacks.js. */
async function handleAskCallback(query) {
  const bot = ctx.bot;
  const [, token, idxRaw] = String(query.data).split(":");
  const idx = Number(idxRaw);

  let hit = null;
  for (const list of pendingAsks.values()) {
    const found = list.find((e) => e.token === token);
    if (found) {
      hit = found;
      break;
    }
  }

  if (!hit || !Number.isInteger(idx) || idx < 0 || idx >= hit.options.length) {
    return bot.answerCallbackQuery(query.id, { text: "Pertanyaan ini sudah tidak menunggu jawaban." });
  }

  const answer = hit.options[idx];
  removeEntry(hit);
  await markQuestionClosed(hit, `\n\n✅ _Jawaban tercatat: ${answer}_`, answer);
  try {
    await bot.answerCallbackQuery(query.id, { text: `✅ Jawaban terkirim ke agent.` });
  } catch (_) {}
  hit.resolve(`✅ User menjawab: "${answer}"`);
}

/**
 * Jawaban lewat pesan teks berikutnya. Dipanggil dari bot/handlers.js sebelum pesan
 * masuk antrean AI. @returns {boolean} true jika teks dipakai sebagai jawaban.
 */
function takePendingAskAnswer(sessionId, text) {
  // Hanya pesan teks yang boleh menjawab lewat fungsi ini. Event "message" di bot/handlers.js
  // juga menyala untuk foto/video/dokumen yang tidak punya .text; kiriman foto/dokumen ditangani
  // secara khusus oleh takePendingAskMedia setelah filenya disimpan ke /workspace/uploads/.
  if (typeof text !== "string" || !text.trim()) return false;

  const list = pendingAsks.get(String(sessionId));
  if (!list || list.length === 0) return false;
  const entry = list.shift();
  if (list.length === 0) pendingAsks.delete(entry.sessionId);

  if (entry.timer) clearTimeout(entry.timer);
  const answer = String(text || "").trim().slice(0, 2000);
  markQuestionClosed(
    entry,
    `\n\n✅ _Jawaban tercatat (teks): ${answer.slice(0, 120)}${answer.length > 120 ? "…" : ""}_`,
    answer
  );
  entry.resolve(`✅ User menjawab lewat teks: "${answer}"`);
  return true;
}

/**
 * Jawaban lewat kiriman Foto atau Dokumen/File (tunggal maupun batch multi-file) saat ask_user sedang menunggu.
 * Dipanggil dari bot/handlers.js setelah file disimpan ke /workspace/uploads/ (tanpa masuk turnQueue).
 * @param {string} sessionId
 * @param {{ type: string, fileName: string, savedFilePath: string, sandboxPath: string, caption?: string } | Array<{ type: string, fileName: string, savedFilePath: string, sandboxPath: string, caption?: string }>} mediaOrList
 * @returns {boolean}
 */
function takePendingAskMedia(sessionId, mediaOrList = {}) {
  const list = pendingAsks.get(String(sessionId));
  if (!list || list.length === 0) return false;
  const items = Array.isArray(mediaOrList) ? mediaOrList.filter(Boolean) : [mediaOrList].filter(Boolean);
  if (items.length === 0) return false;

  const entry = list.shift();
  if (list.length === 0) pendingAsks.delete(entry.sessionId);
  if (entry.timer) clearTimeout(entry.timer);

  if (items.length === 1) {
    const media = items[0];
    const label = media.type === "photo" ? "Foto" : "File/Dokumen";
    const cap = String(media.caption || "").trim();
    markQuestionClosed(
      entry,
      `\n\n✅ _Jawaban tercatat (${label}): ${media.fileName}${cap ? ` — "${cap.slice(0, 80)}"` : ""}_`,
      media.fileName
    );
    entry.resolve(
      `✅ User menjawab dengan mengirim ${label}: "${media.fileName}"\n` +
        `• Path Host: ${media.savedFilePath}\n` +
        `• Path Sandbox: ${media.sandboxPath}` +
        (cap ? `\n• Pesan/Caption User: "${cap}"` : "")
    );
    return true;
  }

  const combinedCaption = items
    .map((m) => String(m.caption || "").trim())
    .filter(Boolean)
    .join("\n")
    .trim();
  const namesSummary = items.map((m) => m.fileName).join(", ");
  markQuestionClosed(
    entry,
    `\n\n✅ _Jawaban tercatat (${items.length} file): ${namesSummary.slice(0, 100)}${namesSummary.length > 100 ? "…" : ""}_`,
    namesSummary
  );

  const lines = items.map((m, idx) => {
    const label = m.type === "photo" ? "Foto" : "File/Dokumen";
    return `${idx + 1}. [${label}] "${m.fileName}" -> Sandbox: ${m.sandboxPath} (Host: ${m.savedFilePath})`;
  });

  entry.resolve(
    `✅ User menjawab dengan mengirim ${items.length} file sekaligus:\n` +
      lines.join("\n") +
      (combinedCaption ? `\n• Pesan/Caption User: "${combinedCaption}"` : "")
  );
  return true;
}

/** Batalkan semua pertanyaan tertunda pada sesi (dipakai /stop). */
function cancelPendingAsks(sessionId, reason = "dibatalkan") {
  const list = pendingAsks.get(String(sessionId));
  if (!list) return 0;
  const entries = list.splice(0);
  pendingAsks.delete(String(sessionId));
  for (const entry of entries) {
    if (entry.timer) clearTimeout(entry.timer);
    markQuestionClosed(entry, `\n\n🛑 _${reason}._`, reason);
    entry.resolve(`❌ Pertanyaan ke user dibatalkan (${reason}). Lanjutkan tanpa jawaban user.`);
  }
  return entries.length;
}

module.exports = {
  toolAskUser,
  handleAskCallback,
  takePendingAskAnswer,
  takePendingAskMedia,
  cancelPendingAsks,
  pendingAskCount: entryCount,
  hasPendingAskForChat,
  _resetForTests: () => {
    pendingAsks.clear();
    sendingAskChats.clear();
  }
};
