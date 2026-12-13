/**
 * whatsapp/botProxy.js — Adapter BotProxy berantarmuka TelegramBot untuk WhatsApp (Baileys v7).
 *
 * Memungkinkan seluruh tool Nroz (`send_photo`, `send_file`, `tts_speak`, `react_message`,
 * `ask_user`, `computer_use`, `fileDelivery`, `renderDelivery`, `schedulerManager`) mengirim
 * pesan, media, voice note, dan reaksi emoji langsung ke chat WhatsApp tanpa duplikasi logika.
 */

const fs = require("fs");
const path = require("path");
const { cleanMarkdownForWhatsApp, splitWhatsAppMessage } = require("./richFormatter");
const { rememberSentMessage } = require("./store");

const MIME_BY_EXT = {
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".css": "text/css",
  ".js": "application/javascript",
  ".ts": "application/typescript",
  ".py": "text/x-python",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg; codecs=opus",
  ".oga": "audio/ogg; codecs=opus",
  ".opus": "audio/ogg; codecs=opus",
  ".wav": "audio/wav"
};

function guessMime(fileName, fallback = "application/octet-stream") {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  return MIME_BY_EXT[ext] || fallback;
}

function toBufferAndName(fileOrBuffer, fileOpts = {}, fallbackName = "file.bin") {
  if (Buffer.isBuffer(fileOrBuffer)) {
    const fileName = fileOpts.filename || fallbackName;
    return {
      buffer: fileOrBuffer,
      fileName,
      mimetype: fileOpts.contentType || guessMime(fileName)
    };
  }
  const filePath = String(fileOrBuffer || "");
  const fileName = fileOpts.filename || path.basename(filePath) || fallbackName;
  const buffer = fs.readFileSync(filePath);
  return {
    buffer,
    fileName,
    mimetype: fileOpts.contentType || guessMime(fileName)
  };
}

/**
 * Ubah `reply_markup.inline_keyboard` (mis. dari tool `ask_user`) menjadi teks pilihan bernomor
 * dan daftar link URL agar ramah dibaca & dibalas di WhatsApp.
 */
function formatInlineKeyboardForWhatsApp(replyMarkup) {
  const rows = replyMarkup?.inline_keyboard;
  if (!Array.isArray(rows) || rows.length === 0) return { text: "", options: [] };

  const urlLines = [];
  const options = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    for (const btn of row) {
      if (!btn || !btn.text) continue;
      if (btn.url) {
        urlLines.push(`🔗 ${btn.text}: ${btn.url}`);
      } else if (btn.callback_data) {
        options.push(String(btn.text).trim());
      }
    }
  }

  const parts = [];
  if (urlLines.length > 0) parts.push(urlLines.join("\n"));
  if (options.length > 0) {
    parts.push(
      `*Pilihan (balas dengan nomor atau ketik jawaban):*\n` +
        options.map((opt, idx) => `${idx + 1}. ${opt}`).join("\n")
    );
  }
  return { text: parts.join("\n\n"), options };
}

// Peta angka urut -> Baileys msg.key untuk mendukung `react_message` yang memvalidasi numeric messageId
const msgKeySeqBySession = new Map(); // tgUserId -> { seq: number, map: Map<number, key> }
const MAX_KEY_MAP_SIZE = 500;

function registerIncomingMessageKey(tgUserId, msgKey) {
  if (!msgKey || !msgKey.id) return 0;
  const id = String(tgUserId);
  let bucket = msgKeySeqBySession.get(id);
  if (!bucket) {
    bucket = { seq: 0, map: new Map() };
    msgKeySeqBySession.set(id, bucket);
  }
  const numId = ++bucket.seq;
  bucket.map.set(numId, msgKey);
  if (bucket.map.size > MAX_KEY_MAP_SIZE) {
    const oldest = bucket.map.keys().next().value;
    bucket.map.delete(oldest);
  }
  return numId;
}

function lookupMessageKey(tgUserId, numericId) {
  const bucket = msgKeySeqBySession.get(String(tgUserId));
  return bucket?.map.get(Number(numericId)) || null;
}

// Simpan opsi ask_user terakhir per sessionId agar user WA cukup membalas "1" / "2"
const activeAskOptions = new Map(); // sessionId -> string[]

function resolveNumericAskOption(sessionId, rawText) {
  const opts = activeAskOptions.get(String(sessionId));
  if (!opts || opts.length === 0) return rawText;
  const m = String(rawText || "").trim().match(/^(\d{1,2})$/);
  if (!m) return rawText;
  const idx = Number(m[1]) - 1;
  if (idx >= 0 && idx < opts.length) {
    return opts[idx];
  }
  return rawText;
}

function clearAskOptions(sessionId) {
  activeAskOptions.delete(String(sessionId));
}

/**
 * Buat instance BotProxy Telegram-compatible yang terikat ke satu socket & JID WhatsApp.
 */
function createWhatsAppBotProxy({ tgUserId, sock, jid, sessionId = null, quotedMsg = null }) {
  const sendSafe = async (payload, opts = {}) => {
    const sendOpts = { ...opts };
    if (quotedMsg && !sendOpts.quoted && !payload.react) {
      sendOpts.quoted = quotedMsg;
    }
    const res = await sock.sendMessage(jid, payload, sendOpts);
    if (res) rememberSentMessage(tgUserId, res);
    return res;
  };

  return {
    _isWhatsAppProxy: true,
    _tgUserId: tgUserId,
    _jid: jid,

    async sendMessage(_chatId, text, opts = {}) {
      let body = cleanMarkdownForWhatsApp(String(text || ""));
      const kb = formatInlineKeyboardForWhatsApp(opts.reply_markup);
      if (kb.text) {
        body = `${body}\n\n${kb.text}`.trim();
        if (sessionId && kb.options.length > 0) {
          activeAskOptions.set(String(sessionId), kb.options);
        }
      }
      const chunks = splitWhatsAppMessage(body);
      let lastRes = null;
      for (let i = 0; i < chunks.length; i++) {
        const suffix = i < chunks.length - 1 ? "\n\n_...bersambung_" : "";
        lastRes = await sendSafe({ text: chunks[i] + suffix }, i === 0 ? {} : { quoted: undefined });
        if (i < chunks.length - 1) await new Promise((r) => setTimeout(r, 400));
      }
      const numId = lastRes?.key ? registerIncomingMessageKey(tgUserId, lastRes.key) : null;
      return { message_id: numId, _waKey: lastRes?.key || null };
    },

    async sendPhoto(_chatId, fileOrBuffer, opts = {}, fileOpts = {}) {
      const { buffer } = toBufferAndName(fileOrBuffer, fileOpts, "image.png");
      const caption = opts.caption ? cleanMarkdownForWhatsApp(opts.caption) : undefined;
      const res = await sendSafe({ image: buffer, ...(caption ? { caption } : {}) });
      return { message_id: res?.key ? registerIncomingMessageKey(tgUserId, res.key) : null };
    },

    async sendDocument(_chatId, fileOrBuffer, opts = {}, fileOpts = {}) {
      const { buffer, fileName, mimetype } = toBufferAndName(fileOrBuffer, fileOpts, "document.bin");
      const caption = opts.caption ? cleanMarkdownForWhatsApp(opts.caption) : undefined;
      const res = await sendSafe({
        document: buffer,
        fileName,
        mimetype,
        ...(caption ? { caption } : {})
      });
      return { message_id: res?.key ? registerIncomingMessageKey(tgUserId, res.key) : null };
    },

    async sendVideo(_chatId, fileOrBuffer, opts = {}, fileOpts = {}) {
      const { buffer, mimetype } = toBufferAndName(fileOrBuffer, fileOpts, "video.mp4");
      const caption = opts.caption ? cleanMarkdownForWhatsApp(opts.caption) : undefined;
      const res = await sendSafe({
        video: buffer,
        mimetype: mimetype.startsWith("video/") ? mimetype : "video/mp4",
        ...(caption ? { caption } : {})
      });
      return { message_id: res?.key ? registerIncomingMessageKey(tgUserId, res.key) : null };
    },

    async sendVoice(_chatId, fileOrBuffer, _opts = {}, fileOpts = {}) {
      const { buffer } = toBufferAndName(fileOrBuffer, fileOpts, "voice.ogg");
      const res = await sendSafe({
        audio: buffer,
        mimetype: "audio/ogg; codecs=opus",
        ptt: true
      });
      return { message_id: res?.key ? registerIncomingMessageKey(tgUserId, res.key) : null };
    },

    async sendAudio(_chatId, fileOrBuffer, _opts = {}, fileOpts = {}) {
      const { buffer, fileName, mimetype } = toBufferAndName(fileOrBuffer, fileOpts, "audio.mp3");
      const res = await sendSafe({
        audio: buffer,
        mimetype: mimetype.startsWith("audio/") ? mimetype : "audio/mpeg",
        fileName,
        ptt: false
      });
      return { message_id: res?.key ? registerIncomingMessageKey(tgUserId, res.key) : null };
    },

    async setMessageReaction(_chatId, numericMessageId, opts = {}) {
      const key = lookupMessageKey(tgUserId, numericMessageId) || quotedMsg?.key;
      if (!key) throw new Error("Kunci pesan WhatsApp tidak ditemukan untuk diberi reaksi.");
      let emoji = "";
      try {
        const parsed = typeof opts.reaction === "string" ? JSON.parse(opts.reaction) : opts.reaction;
        if (Array.isArray(parsed) && parsed[0]?.emoji) {
          emoji = String(parsed[0].emoji);
        }
      } catch (_) {}
      const res = await sock.sendMessage(jid, { react: { text: emoji, key } });
      if (res) rememberSentMessage(tgUserId, res);
      return true;
    },

    async editMessageText(_text, opts = {}) {
      // Edit pesan pertanyaan / progres di WA bersifat opsional — bila gagal tidak fatal
      const key = opts.message_id ? lookupMessageKey(tgUserId, opts.message_id) : null;
      if (!key) return null;
      try {
        const res = await sock.sendMessage(jid, { text: cleanMarkdownForWhatsApp(_text), edit: key });
        if (res) rememberSentMessage(tgUserId, res);
        return res;
      } catch (_) {
        return null;
      }
    },

    async deleteMessage(_chatId, numericMessageId) {
      const key = lookupMessageKey(tgUserId, numericMessageId);
      if (!key) return false;
      try {
        await sock.sendMessage(jid, { delete: key });
        return true;
      } catch (_) {
        return false;
      }
    }
  };
}

module.exports = {
  createWhatsAppBotProxy,
  registerIncomingMessageKey,
  lookupMessageKey,
  formatInlineKeyboardForWhatsApp,
  resolveNumericAskOption,
  clearAskOptions
};
