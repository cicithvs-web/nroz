/**
 * bot/send.js — Pengiriman pesan ke Telegram menggunakan Native Rich Message & Draft Streaming
 * (`sendRichMessageDraft` + `sendRichMessage`) dengan multi-layer fallback yang aman.
 *
 * - Chat Pribadi: live streaming memakai `sendRichMessageDraft` (animasi mulus + `<tg-thinking>`
 *   + tombol Stop native `can_stop`), lalu disimpan permanen dengan `sendRichMessage`.
 * - Grup / Supergroup: draft tidak dikirim (karena API draft khusus chat pribadi), namun pesan
 *   final tetap dikirim memakai `sendRichMessage` sehingga tabel, heading, LaTeX, `<details>`,
 *   dan pesan hingga ~26.000+ karakter tetap tampil kaya di grup!
 */

const ctx = require("./context");
const { hasPendingAskForChat } = require("../tools/ask");
const {
  cleanAnswer,
  cleanFileTags,
  splitMessage,
  buildRichFinalMarkdown,
  buildFallbackRichBlocks,
  isParseError,
  isTooLongError,
  MESSAGE_LIMIT,
  RICH_MESSAGE_LIMIT
} = require("./text");

function isTransientTelegramNetworkError(err) {
  const msg = String(err?.message || err || "");
  const code = String(err?.code || err?.cause?.code || "");
  if (/429|Too Many Requests|retry after/i.test(msg)) return true;
  if (/ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ESOCKETTIMEDOUT|ECONNREFUSED|socket hang up|network/i.test(msg)) {
    return true;
  }
  if (/ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN|ESOCKETTIMEDOUT|EFATAL/i.test(code)) {
    return true;
  }
  return false;
}

async function callTelegramWithRetry(fn, maxAttempts = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isTransientTelegramNetworkError(err)) {
        throw err;
      }
      const msg = String(err?.message || "");
      const retryMatch = msg.match(/retry after (\d+)/i);
      const delayMs = retryMatch ? (parseInt(retryMatch[1], 10) + 1) * 1000 : 800 * Math.pow(2, attempt - 1);
      console.warn(
        `[Telegram Send Retry] Percobaan ${attempt}/${maxAttempts} gagal (${msg.slice(0, 100)}); ulang dalam ${delayMs}ms...`
      );
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

/** sendMessage klasik dengan fallback: jaringan kedip -> auto-retry; Markdown gagal -> teks biasa; terlalu panjang -> dipecah. */
async function sendMessageSafe(chatId, text, options = {}) {
  try {
    return await callTelegramWithRetry(() => ctx.bot.sendMessage(chatId, text, options));
  } catch (err) {
    if (isParseError(err) && options.parse_mode) {
      console.warn("[Send] Markdown ditolak Telegram, kirim ulang sebagai teks biasa:", err.message);
      const plain = { ...options };
      delete plain.parse_mode;
      return await callTelegramWithRetry(() => ctx.bot.sendMessage(chatId, text, plain));
    }
    if (isTooLongError(err) && text.length > 1000) {
      let last;
      for (const part of splitMessage(text, Math.floor(text.length / 2))) {
        last = await sendMessageSafe(chatId, part, options);
      }
      return last;
    }
    throw err;
  }
}

/**
 * Mengirim pesan kaya native Telegram (`sendRichMessage`, mendukung Chat Pribadi & Grup/Supergroup).
 * `richInput` bisa berupa string Markdown atau objek InputRichMessage (`{ markdown }`, `{ html }`, `{ blocks }`).
 */
async function sendRichMessage(chatId, richInput, options = {}, botOverride = null, maxAttempts = 3) {
  const targetBot = botOverride || ctx.bot;
  const richPayload =
    typeof richInput === "string" ? { markdown: richInput } : richInput || { markdown: "" };

  const form = {
    chat_id: chatId,
    rich_message: JSON.stringify(richPayload)
  };
  if (options.reply_to_message_id) {
    form.reply_parameters = JSON.stringify({
      message_id: options.reply_to_message_id,
      allow_sending_without_reply: true
    });
  }
  if (options.message_thread_id) {
    form.message_thread_id = options.message_thread_id;
  }
  if (options.reply_markup) {
    form.reply_markup =
      typeof options.reply_markup === "string"
        ? options.reply_markup
        : JSON.stringify(options.reply_markup);
  }
  return await callTelegramWithRetry(() => targetBot._request("sendRichMessage", { form }), maxAttempts);
}

/**
 * Mengirim jawaban panjang secara utuh menggunakan `sendRichMessage` (hingga ~26.000 karakter/pesan)
 * lengkap dengan fallback bertingkat:
 *   1) sendRichMessage(markdown) — tabel native, heading, LaTeX, code block, <details>, <footer>
 *   2) sendRichMessage(blocks)   — blok paragraf terstruktur bebas error sintaks
 *   3) sendMessageSafe           — potongan legacy 4.000 karakter
 */
async function sendRichLongMessage(chatId, rawMarkdown, options = {}, meta = {}) {
  const cleanedRaw = cleanFileTags(String(rawMarkdown || "")).trim();
  const chunks = splitMessage(cleanedRaw || "(AI mengembalikan jawaban kosong)", RICH_MESSAGE_LIMIT);
  let lastSent;

  for (let i = 0; i < chunks.length; i++) {
    const isFirst = i === 0;
    const isLast = i === chunks.length - 1;
    const suffix = isLast ? "" : "\n\n_…bersambung ke bagian berikutnya_";
    const chunkText = chunks[i] + suffix;

    const chunkOptions = { ...options };
    if (!isFirst) delete chunkOptions.reply_to_message_id;

    const chunkMeta = {
      content: chunkText,
      reasoning: isFirst ? meta.reasoning || "" : "",
      steps: isFirst ? meta.steps || [] : [],
      footer: isLast ? meta.footer || "" : "",
      showThinking: meta.showThinking !== false,
      showSteps: meta.showSteps !== false
    };

    try {
      const richMd = buildRichFinalMarkdown(chunkMeta);
      lastSent = await sendRichMessage(chatId, { markdown: richMd }, chunkOptions);
    } catch (err) {
      console.warn("[SendRichMessage Markdown] Fallback ke structured blocks:", err.message);
      try {
        const blocks = buildFallbackRichBlocks(chunkMeta);
        lastSent = await sendRichMessage(chatId, { blocks }, chunkOptions);
      } catch (err2) {
        console.warn("[SendRichMessage Blocks] Fallback ke sendMessageSafe legacy:", err2.message);
        const legacyParts = splitMessage(cleanAnswer(chunkText), MESSAGE_LIMIT);
        for (let j = 0; j < legacyParts.length; j++) {
          const legOpts = { ...chunkOptions };
          if (j > 0) delete legOpts.reply_to_message_id;
          lastSent = await sendMessageSafe(chatId, legacyParts[j], legOpts);
        }
      }
    }

    if (!isLast) await new Promise((r) => setTimeout(r, 400));
  }

  return lastSent;
}

/** Kompatibilitas pemanggil lama: otomatis memakai alur Rich Message dengan fallback penuh. */
async function sendLongMessage(chatId, text, options = {}, meta = {}) {
  if ((process.env.USE_RICH_MESSAGE || "on").toLowerCase() === "off") {
    const chunks = splitMessage(cleanAnswer(text), MESSAGE_LIMIT);
    let lastSent;
    for (let i = 0; i < chunks.length; i++) {
      const chunkOptions = { ...options };
      if (i > 0) delete chunkOptions.reply_to_message_id;
      lastSent = await sendMessageSafe(chatId, chunks[i], chunkOptions);
    }
    return lastSent;
  }
  return await sendRichLongMessage(chatId, text, options, meta);
}

/** Opsi kirim: reply ke pesan user dan message_thread_id (Supergroup Topics). */
function getSendOptions(msg) {
  const options = { parse_mode: "Markdown" };
  if (msg && msg.message_id) {
    const isTopicRoot = msg.message_thread_id && msg.reply_to_message && msg.reply_to_message.message_id === msg.message_thread_id;
    if (msg.chat?.type === "private" || (msg.reply_to_message && !isTopicRoot) || msg.chat?.type === "group" || msg.chat?.type === "supergroup") {
      if (!msg.message_thread_id || msg.message_id !== msg.message_thread_id) {
        options.reply_to_message_id = msg.message_id;
      }
    }
  }
  if (msg && msg.message_thread_id) options.message_thread_id = msg.message_thread_id;
  return options;
}

/** Balasan cepat yang menghormati forum topic. */
async function replyText(msg, text, extraOpts = {}) {
  const options = { parse_mode: "Markdown", ...extraOpts };
  if (msg.message_thread_id) options.message_thread_id = msg.message_thread_id;
  return await sendMessageSafe(msg.chat.id, text, options);
}

/** Konversi Rich Markdown (tabel/<details>/<footer>) ke Markdown legacy sederhana untuk fallback / WhatsApp. */
function richMarkdownToLegacyFallback(md) {
  return String(md || "")
    .replace(/<details(?:\s+open)?>\s*<summary>([\s\S]*?)<\/summary>/gi, "\n$1\n")
    .replace(/<\/details>/gi, "")
    .replace(/<footer>([\s\S]*?)<\/footer>/gi, "\n_$1_")
    .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
    .replace(/^>\s?/gm, "")
    .replace(/\*\*/g, "*")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Mengirim Native Telegram Rich Message (`sendRichMessage`) dengan fallback otomatis ke
 * Markdown legacy (`sendMessageSafe` / `bot.sendMessage`) bila `USE_RICH_MESSAGE=off`,
 * bot mock tanpa `_request`, atau parser Telegram menolak payload.
 */
async function sendRichSafe(chatId, richMarkdown, extraOpts = {}, { bot = null, maxAttempts = 3 } = {}) {
  const raw = String(richMarkdown || "").trim();
  const targetBot = bot || ctx.bot;
  const sendLegacy = async () => {
    const legacy = richMarkdownToLegacyFallback(raw);
    const legacyOpts = { parse_mode: "Markdown", ...extraOpts };
    if (bot && bot !== ctx.bot) {
      try {
        return await callTelegramWithRetry(() => bot.sendMessage(chatId, legacy, legacyOpts), maxAttempts);
      } catch (err) {
        if (isParseError(err) && legacyOpts.parse_mode) {
          const plainOpts = { ...legacyOpts };
          delete plainOpts.parse_mode;
          return await callTelegramWithRetry(() => bot.sendMessage(chatId, legacy.replace(/[*_`]/g, ""), plainOpts), maxAttempts);
        }
        throw err;
      }
    }
    return await sendMessageSafe(chatId, legacy, legacyOpts);
  };

  if ((process.env.USE_RICH_MESSAGE || "on").toLowerCase() === "off" || !targetBot || typeof targetBot._request !== "function") {
    return await sendLegacy();
  }

  try {
    return await sendRichMessage(chatId, { markdown: raw }, extraOpts, targetBot, maxAttempts);
  } catch (err) {
    console.warn("[SendRichSafe] Fallback ke sendMessageSafe:", err.message);
    return await sendLegacy();
  }
}

/**
 * Balasan perintah dengan Native Telegram Rich Message (`sendRichMessage`: heading, tabel,
 * blockquote, `<details>`, `<footer>`, serta `reply_markup` opsional) + fallback otomatis ke
 * `sendMessageSafe` bila `USE_RICH_MESSAGE=off` atau parser menolak payload.
 */
async function replyRich(msg, richMarkdown, extraOpts = {}) {
  const threadOpt = msg && msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {};
  return await sendRichSafe(msg.chat.id, richMarkdown, { ...threadOpt, ...extraOpts });
}

// === TELEGRAM NATIVE RICH DRAFT STREAMING (`sendRichMessageDraft`) + HERMES AI ACTION BUDGET ===
const draftCooldowns = new Map(); // chatId -> timestamp boleh kirim lagi (fallback 429)
const aiActionHistory = new Map(); // chatId -> number[] timestamps (Hermes `telegram_draft_budget.py`: <=20/5s & <=40/30s per peer)

const AI_ACTION_WINDOWS = [
  { windowMs: 5000, maxCalls: 20 },
  { windowMs: 30000, maxCalls: 40 }
];
const MAX_AI_WINDOW_MS = 30000;

/**
 * Meniru `claim_ai_action` dari `plugins/platforms/telegram/telegram_draft_budget.py` Hermes Agent:
 * Telegram menggabungkan kuota `sendMessageDraft`/`sendRichMessageDraft` dan `sendChatAction` per peer
 * (maks 20 panggilan / 5 dtk dan 40 panggilan / 30 dtk). Jika kuota penuh, frame dilewati secara lokal
 * agar bot tidak pernah terkena FLOOD_WAIT 429 saat hendak mengirim jawaban final.
 */
function claimTelegramAiAction(chatId) {
  const key = String(chatId || "");
  if (!key) return false;
  const now = Date.now();
  let list = aiActionHistory.get(key);
  if (!list) {
    list = [];
    aiActionHistory.set(key, list);
  }
  while (list.length > 0 && now - list[0] >= MAX_AI_WINDOW_MS) {
    list.shift();
  }
  for (const { windowMs, maxCalls } of AI_ACTION_WINDOWS) {
    if (list.length >= maxCalls) {
      const boundaryTs = list[list.length - maxCalls];
      if (now - boundaryTs < windowMs) {
        return false;
      }
    }
  }
  list.push(now);
  if (aiActionHistory.size > 2000) {
    for (const [k, q] of aiActionHistory.entries()) {
      if (!q.length || now - q[q.length - 1] >= MAX_AI_WINDOW_MS) aiActionHistory.delete(k);
    }
  }
  return true;
}

function isGroupChatId(chatId) {
  const num = Number(chatId);
  return Number.isFinite(num) && num < 0;
}

/**
 * Streaming draft kaya (`sendRichMessageDraft`) khusus chat pribadi (chatId > 0).
 * Di grup (chatId < 0) otomatis di-skip tanpa error karena API draft Telegram hanya untuk private chat.
 */
async function sendRichDraft(chatId, draftId, richMarkdown, threadId = null, extra = {}) {
  if (!chatId || !draftId || isGroupChatId(chatId)) return false;
  // Jangan pernah mendorong draft `can_stop: true` saat chat sedang menunggu input user (ask_user / PreToolUse):
  // di Telegram Bot API 10.3+, draft aktif mengunci tombol Kirim menjadi tombol Stop biru sehingga user tak bisa mengetik jawaban!
  if (hasPendingAskForChat(chatId)) return false;

  const key = String(chatId);
  const now = Date.now();
  if (draftCooldowns.has(key) && now < draftCooldowns.get(key)) return false;
  if (!claimTelegramAiAction(key)) return false;
  if (draftCooldowns.size > 5000) draftCooldowns.clear();

  const canStop = extra.can_stop !== undefined ? Boolean(extra.can_stop) : true;
  const keepOnStop = extra.keep_on_stop !== undefined ? Boolean(extra.keep_on_stop) : true;
  const mdTrimmed = String(richMarkdown || "").slice(0, 30000);

  const form = {
    chat_id: chatId,
    draft_id: draftId,
    rich_message: JSON.stringify({ markdown: mdTrimmed }),
    can_stop: canStop,
    keep_on_stop: keepOnStop
  };
  if (threadId) form.message_thread_id = threadId;

  try {
    await ctx.bot._request("sendRichMessageDraft", { form });
    return true;
  } catch (err) {
    const msg = String(err?.message || "");
    if (/429|Too Many Requests/i.test(msg)) {
      const retryMatch = msg.match(/retry after (\d+)/i);
      const waitSec = retryMatch ? parseInt(retryMatch[1], 10) : 5;
      draftCooldowns.set(key, Date.now() + waitSec * 1000);
      return false;
    }
    // Jika chunk Markdown sementara punya sintaks ganjil, fallback ke blok paragraf polos agar animasi tetap lanjut
    if (isParseError(err)) {
      try {
        const plain = mdTrimmed.replace(/<[^>]+>/g, "").trim() || "…";
        form.rich_message = JSON.stringify({ blocks: [{ type: "paragraph", text: plain.slice(0, 28000) }] });
        await ctx.bot._request("sendRichMessageDraft", { form });
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }
}

/**
 * Wrapper kompatibilitas `sendDraft`: kini otomatis mengarahkan ke `sendRichMessageDraft`
 * (kecuali dipaksa `USE_RICH_MESSAGE=off`).
 */
async function sendDraft(chatId, draftId, text, threadId = null, extra = {}) {
  if (!chatId || !draftId || isGroupChatId(chatId)) return false;
  if (hasPendingAskForChat(chatId)) return false;

  if ((process.env.USE_RICH_MESSAGE || "on").toLowerCase() === "off") {
    const key = String(chatId);
    const now = Date.now();
    if (draftCooldowns.has(key) && now < draftCooldowns.get(key)) return false;
    try {
      const form = { chat_id: chatId, draft_id: draftId, text: String(text || "").slice(0, 4096), ...extra };
      if (threadId) form.message_thread_id = threadId;
      await ctx.bot._request("sendMessageDraft", { form });
      return true;
    } catch (err) {
      if (err.message && err.message.includes("429")) {
        const retryMatch = err.message.match(/retry after (\d+)/i);
        const waitSec = retryMatch ? parseInt(retryMatch[1], 10) : 5;
        draftCooldowns.set(key, Date.now() + waitSec * 1000);
      }
      return false;
    }
  }

  return await sendRichDraft(chatId, draftId, text, threadId, extra);
}

/** Indikator "mengetik..." tiap 4 detik (ikut kuota AI action per-peer ala Hermes). Error diabaikan. */
function startTyping(chatId, threadId = null) {
  const opts = threadId ? { message_thread_id: threadId } : undefined;
  const ping = () => {
    if (!claimTelegramAiAction(chatId)) return;
    ctx.bot.sendChatAction(chatId, "typing", opts).catch(() => {});
  };
  ping();
  return setInterval(ping, 4050);
}

function stopTyping(interval) {
  if (interval) clearInterval(interval);
}

module.exports = {
  sendMessageSafe,
  sendRichMessage,
  sendRichSafe,
  sendRichLongMessage,
  sendLongMessage,
  getSendOptions,
  replyText,
  replyRich,
  richMarkdownToLegacyFallback,
  sendRichDraft,
  sendDraft,
  claimTelegramAiAction,
  startTyping,
  stopTyping
};
