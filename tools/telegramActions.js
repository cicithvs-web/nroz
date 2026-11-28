/**
 * tools/telegramActions.js — Tool Interaksi Native Telegram Kelas Hermes (`tts_speak` & `react_message`)
 *
 * Mengadopsi `tts_tool.py` & `react_to_message_tool.py` dari NousResearch/hermes-agent:
 *   1. `tts_speak`: mengubah teks menjadi suara manusia natural (Microsoft Edge Neural TTS) lalu
 *      mengirimkannya langsung sebagai Voice Note Telegram bulat (`.ogg` Opus) atau file Audio (`.mp3`).
 *   2. `react_message`: memberikan reaksi emoji native Telegram (`👍`, `🔥`, `❤`, `🎉`, `👀`, dll.)
 *      pada pesan user tanpa perlu mengirim balasan teks terpisah.
 */

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const ctx = require("../bot/context");
const { generateSpeech, AVAILABLE_VOICES } = require("../ttsManager.js");
const { resolveInWorkspace } = require("../lib/pathGuard");

function convertMp3ToOpusVoice(mp3Path, oggPath) {
  return new Promise((resolve, reject) => {
    execFile(
      "ffmpeg",
      ["-y", "-i", mp3Path, "-vn", "-c:a", "libopus", "-b:a", "48k", "-vbr", "on", "-application", "voip", oggPath],
      { timeout: 60_000 },
      (err, _stdout, stderr) => {
        if (err || !fs.existsSync(oggPath)) {
          reject(new Error((stderr || err?.message || "ffmpeg opus gagal").slice(-300)));
        } else {
          resolve(oggPath);
        }
      }
    );
  });
}

/**
 * Daftar resmi emoji yang diterima Telegram Bot API `ReactionTypeEmoji`
 * (Telegram mewajibkan tanpa karakter U+FE0F pada simbol seperti ❤, ✍, ☃).
 */
const ALLOWED_TELEGRAM_REACTIONS = new Set([
  "👍", "👎", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱", "🤬", "😢",
  "🎉", "🤩", "🤮", "💩", "🙏", "👌", "🕊", "🤡", "🥱", "🥴", "😍", "🐳",
  "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡", "🍌", "🏆", "💔", "🤨", "😐", "🍓",
  "🍾", "💋", "🖕", "😈", "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈",
  "😇", "😨", "🤝", "✍", "🤗", "🫡", "🎅", "🎄", "☃", "💅", "🤪", "🗿",
  "🆒", "💘", "🙉", "🦄", "😘", "💊", "🙊", "😎", "👾", "🤷‍♂", "🤷", "🤷‍♀", "😡"
]);

function normalizeTelegramReactionEmoji(raw) {
  if (!raw) return "";
  const stripped = String(raw).trim().replace(/\uFE0F/g, "");
  if (ALLOWED_TELEGRAM_REACTIONS.has(stripped)) return stripped;
  const fallbacks = {
    "✅": "👍",
    "🚀": "🔥",
    "✨": "🤩",
    "💡": "⚡",
    "😂": "🤣",
    "😊": "🥰",
    "🙌": "👏",
    "❌": "👎"
  };
  return fallbacks[stripped] || fallbacks[String(raw).trim()] || null;
}

/**
 * Tool: tts_speak
 */
async function toolTtsSpeak(args = {}) {
  const text = String(args.text || "").trim();
  if (!text) return "❌ Parameter 'text' (kalimat yang ingin diucapkan) wajib diisi.";
  if (text.length > 4500) {
    return "❌ Teks terlalu panjang untuk satu Voice Note (maksimal 4.500 karakter). Ringkas terlebih dahulu.";
  }

  const sessionId = String(args.sessionId || "default");
  const activeBot = args.bot || ctx.bot;
  const chatId = args.chatId;
  const voiceKey = String(args.voice || "id-female").trim();
  const resolvedVoice = AVAILABLE_VOICES[voiceKey] || voiceKey;
  const asVoiceNote = args.as_voice_note !== false;

  const artGuard = resolveInWorkspace("/workspace/artifacts", sessionId);
  if (!artGuard.ok) return `⛔ ${artGuard.error}`;
  fs.mkdirSync(artGuard.path, { recursive: true });

  const stamp = Date.now();
  const mp3Path = path.join(artGuard.path, `tts_${stamp}.mp3`);
  const oggPath = path.join(artGuard.path, `voice_${stamp}.ogg`);

  try {
    const { durationSec } = await generateSpeech(text, {
      voice: resolvedVoice,
      outputPath: mp3Path
    });

    let finalPath = mp3Path;
    let sentAs = "audio MP3";

    if (asVoiceNote) {
      try {
        await convertMp3ToOpusVoice(mp3Path, oggPath);
        finalPath = oggPath;
        sentAs = "Voice Note Telegram (.ogg Opus)";
        try { fs.unlinkSync(mp3Path); } catch (_) {}
      } catch (_) {
        finalPath = mp3Path;
        sentAs = "audio MP3 (fallback)";
      }
    }

    if (activeBot && chatId) {
      const sendOpts = {};
      if (args.threadId) sendOpts.message_thread_id = args.threadId;
      if (args.caption) sendOpts.caption = String(args.caption).slice(0, 1000);

      if (finalPath.endsWith(".ogg") && typeof activeBot.sendVoice === "function") {
        await activeBot.sendVoice(chatId, finalPath, sendOpts, {
          filename: path.basename(finalPath),
          contentType: "audio/ogg"
        });
      } else if (typeof activeBot.sendAudio === "function") {
        await activeBot.sendAudio(chatId, finalPath, sendOpts, {
          filename: path.basename(finalPath),
          contentType: "audio/mpeg"
        });
      }
      if (typeof args.onMediaSent === "function") args.onMediaSent("file");
    }

    const sbPath = `/workspace/artifacts/${path.basename(finalPath)}`;
    return (
      `🎙️ Suara berhasil dibuat dan dikirim sebagai ${sentAs}!\n` +
      `• Suara: ${resolvedVoice} (~${durationSec} detik)\n` +
      `• File: ${sbPath}`
    );
  } catch (err) {
    return `❌ Gagal membuat/mengirim suara TTS: ${err.message}`;
  }
}

/**
 * Tool: react_message
 */
async function toolReactMessage(args = {}) {
  const activeBot = args.bot || ctx.bot;
  const chatId = args.chatId;
  const targetMsgId = Number(args.message_id || args.messageId);

  if (!activeBot || !chatId) {
    return "❌ react_message hanya bisa digunakan di dalam konteks obrolan Telegram aktif.";
  }
  if (!Number.isFinite(targetMsgId) || targetMsgId <= 0) {
    return "❌ ID pesan target tidak ditemukan untuk diberi reaksi.";
  }

  const clear = args.clear === true || args.emoji === "";
  let reactionPayload = [];
  let chosenEmoji = "";

  if (!clear) {
    chosenEmoji = normalizeTelegramReactionEmoji(args.emoji || "👍");
    if (!chosenEmoji) {
      return (
        `❌ Emoji '${args.emoji}' tidak termasuk daftar reaksi resmi Telegram. ` +
        `Gunakan salah satu seperti: 👍, ❤, 🔥, 🎉, 👏, 🤩, 🤔, 👀, 💯, ⚡, 🙏, 🫡, 🤝, 🥰, 🤣, 😎.`
      );
    }
    reactionPayload = [{ type: "emoji", emoji: chosenEmoji }];
  }

  try {
    if (typeof activeBot.setMessageReaction === "function") {
      await activeBot.setMessageReaction(chatId, targetMsgId, {
        reaction: JSON.stringify(reactionPayload),
        ...(args.is_big ? { is_big: true } : {})
      });
    } else if (typeof activeBot._request === "function") {
      await activeBot._request("setMessageReaction", {
        form: {
          chat_id: chatId,
          message_id: targetMsgId,
          reaction: JSON.stringify(reactionPayload),
          ...(args.is_big ? { is_big: true } : {})
        }
      });
    } else {
      return "❌ Instance bot tidak mendukung pemanggilan setMessageReaction.";
    }

    return clear
      ? `✅ Reaksi pada pesan #${targetMsgId} berhasil dihapus.`
      : `✅ Berhasil memberi reaksi ${chosenEmoji} pada pesan #${targetMsgId}.`;
  } catch (err) {
    return `❌ Gagal memasang reaksi emoji di Telegram: ${err.message}`;
  }
}

module.exports = {
  toolTtsSpeak,
  toolReactMessage,
  normalizeTelegramReactionEmoji,
  ALLOWED_TELEGRAM_REACTIONS
};
