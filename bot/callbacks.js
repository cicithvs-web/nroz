/**
 * bot/callbacks.js — Tombol inline: persetujuan akses (owner) dan pembatalan tugas (/tasks, pengingat berulang).
 */

const ctx = require("./context");
const { OWNER_ID } = require("./config");
const { getUserAccess, setUserAccess } = require("../dbHelper.js");
const { getTask, removeTask } = require("../schedulerManager.js");
const { buildTasksMessage, handleBurnCallback, handleUpgradeFullCallback } = require("./commands");
const { replyRich } = require("./send");
const { handleFallbackCallback } = require("./fallbackUi");
const { getSessionId } = require("./access");
const { handleAskCallback } = require("../tools/ask");
const { handleTerminalCallback } = require("./terminalStream");
const { handleWhatsAppCallback } = require("../whatsapp");

/** Sesi tempat tombol ditekan; aturan sama dengan getSessionId untuk pesan biasa. */
function sessionIdFromQuery(query) {
  return query.message ? getSessionId(query.message) : null;
}

async function handleTaskCancel(query) {
  const bot = ctx.bot;
  const taskId = query.data.slice("task_cancel:".length);
  const sessionId = sessionIdFromQuery(query);
  const task = getTask(taskId);

  // Tugas hanya boleh dibatalkan dari chat/topic pemiliknya.
  if (!task || !sessionId || task.sessionId !== sessionId) {
    return bot.answerCallbackQuery(query.id, { text: "Tugas ini sudah tidak ada atau bukan milik chat ini." });
  }

  removeTask(sessionId, taskId);
  await bot.answerCallbackQuery(query.id, { text: "✅ Tugas dibatalkan." });

  const chat_id = query.message.chat.id;
  const message_id = query.message.message_id;
  const kbRows = query.message.reply_markup?.inline_keyboard || [];
  const hasListButtons = kbRows.some((row) =>
    Array.isArray(row) && row.some((btn) => /^(?:Batalkan (?:tugas|pengingat)|Hentikan pemantau)\s*#/i.test(btn?.text || ""))
  );
  const isTaskList = /Daftar Tugas/.test(query.message.text || "") || hasListButtons;
  try {
    if (isTaskList) {
      // Perbarui daftar /tasks dengan Rich Message baru (ganti pesan lama agar tetap Rich Message rapi)
      const { richText, keyboard } = buildTasksMessage(sessionId);
      try {
        await bot.deleteMessage(chat_id, message_id);
      } catch (_) {
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id, message_id }).catch(() => {});
      }
      await replyRich(
        query.message,
        richText,
        keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {}
      );
    } else {
      // Pesan pengingat berulang: hapus tombolnya dan beri keterangan Rich Message
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id, message_id }).catch(() => {});
      await replyRich(
        query.message,
        `### Pengingat Dihentikan\n\n> Pengingat berulang ini sudah dihentikan.`,
        { reply_to_message_id: message_id }
      );
    }
  } catch (err) {
    console.warn("[Tasks] Gagal memperbarui pesan setelah pembatalan:", err.message);
  }
}

async function handleAccessCallback(query) {
  const senderId = String(query.from.id);
  if (senderId !== OWNER_ID) {
    return ctx.bot.answerCallbackQuery(query.id, {
      text: "⛔ Hanya Owner yang berhak menentukan persetujuan akses.",
      show_alert: true
    });
  }

  if (query.data.startsWith("acc_app_")) {
    const targetUserId = query.data.replace("acc_app_", "");
    const userAccess = await getUserAccess(targetUserId);
    const name = userAccess?.name || targetUserId;

    await setUserAccess(targetUserId, "approved", userAccess || {});
    await ctx.bot.answerCallbackQuery(query.id, { text: "✅ Akses pengguna telah disetujui!" });

    try {
      await ctx.bot.editMessageText(
        `✅ *Akses Disetujui*\n\n` +
        `Pengguna *${name}* (\`${targetUserId}\`) telah diizinkan menggunakan bot.`,
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: "Markdown"
        }
      );
    } catch {}

    try {
      await ctx.bot.sendMessage(
        targetUserId,
        "🎉 *Kabar baik!*\n\nPermintaan akses Anda telah disetujui oleh Owner. Sekarang Anda dapat menggunakan seluruh fitur Nroz AI!\n\nKetik /start atau kirim pesan untuk memulai obrolan.",
        { parse_mode: "Markdown" }
      );
    } catch (e) {
      console.warn(`[Access] Gagal kirim notifikasi persetujuan ke user ${targetUserId}:`, e.message);
    }
  } else if (query.data.startsWith("acc_rej_")) {
    const targetUserId = query.data.replace("acc_rej_", "");
    const userAccess = await getUserAccess(targetUserId);
    const name = userAccess?.name || targetUserId;

    await setUserAccess(targetUserId, "rejected", userAccess || {});
    await ctx.bot.answerCallbackQuery(query.id, { text: "❌ Akses pengguna telah ditolak." });

    try {
      await ctx.bot.editMessageText(
        `❌ *Akses Ditolak*\n\n` +
        `Permintaan dari *${name}* (\`${targetUserId}\`) telah ditolak.`,
        {
          chat_id: query.message.chat.id,
          message_id: query.message.message_id,
          parse_mode: "Markdown"
        }
      );
    } catch {}

    try {
      await ctx.bot.sendMessage(
        targetUserId,
        "⛔ *Pemberitahuan*\n\nMaaf, permintaan akses Anda ke bot ini telah ditolak oleh Owner.",
        { parse_mode: "Markdown" }
      );
    } catch (e) {
      console.warn(`[Access] Gagal kirim notifikasi penolakan ke user ${targetUserId}:`, e.message);
    }
  }
}

function registerCallbacks(bot) {
  bot.on("callback_query", async (query) => {
    if (!query.data) return;
    try {
      if (query.data.startsWith("task_cancel:")) return await handleTaskCancel(query);
      if (query.data.startsWith("burn:")) return await handleBurnCallback(query);
      if (query.data.startsWith("upg:")) return await handleUpgradeFullCallback(query);
      if (query.data.startsWith("fb:")) return await handleFallbackCallback(query);
      if (query.data.startsWith("ask:")) return await handleAskCallback(query);
      if (query.data.startsWith("wa:")) return await handleWhatsAppCallback(query);
      if (query.data.startsWith("term_stop:") || query.data.startsWith("term_log:")) return await handleTerminalCallback(query);
      if (query.data.startsWith("acc_app_") || query.data.startsWith("acc_rej_")) return await handleAccessCallback(query);
      await bot.answerCallbackQuery(query.id);
    } catch (err) {
      console.error("[Callback] Error:", err.message);
      bot.answerCallbackQuery(query.id, { text: "Terjadi kesalahan." }).catch(() => {});
    }
  });
}

module.exports = { registerCallbacks, sessionIdFromQuery };
