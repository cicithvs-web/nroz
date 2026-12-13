/**
 * bot/agentTrigger.js — Membangunkan agent loop tanpa pesan Telegram masuk.
 *
 * Dipakai oleh tugas terjadwal (schedule_agent_task) dan webhook masuk. Alurnya sama
 * dengan pesan user biasa: lewat antrean giliran per sesi, memakai riwayat obrolan,
 * dan jawaban final dikirim ke chat — hanya sumber prompt-nya bukan pesan Telegram.
 */

const { saveMemory, isChatPaused, getHistoryForAI } = require("../dbHelper.js");
const { appendRawLog } = require("../workspaceMemoryManager.js");
const { buildMessagesWithSystem } = require("./prompt");
const { getTurnHistoryBudget } = require("./contextBudget");
const { executeAICompletionAndReply } = require("./agentLoop");
const { turnQueue, QueueFullError } = require("./turnQueue");
const { startTyping, stopTyping, sendMessageSafe } = require("./send");
const ctx = require("./context");
const { isWhatsAppChatId, resolveBotForChatId, createTransportForChatId } = require("../whatsapp");

/** Batas antrean tugas terpicu per sesi mengikuti antrean giliran biasa. */
const MAX_PENDING = Number(process.env.TURN_QUEUE_MAX) || 5;

/**
 * Pesan sintetis: cukup untuk send.js/getSendOptions/getSessionId — tanpa reply target.
 * chatId negatif berarti grup/supergroup.
 */
function syntheticMsg(chatId, threadId) {
  const id = Number(chatId);
  return {
    chat: { id, type: id > 0 ? "private" : "supergroup" },
    from: { id: 777000, is_bot: true, first_name: "Nroz Scheduler" },
    message_thread_id: threadId || undefined
  };
}

/**
 * Menjalankan satu tugas agent yang dipicu sistem (bukan pesan user).
 * @param {object} o
 * @param {string} o.sessionId
 * @param {string|number} o.chatId
 * @param {number|null} [o.threadId]
 * @param {string} o.sourceLabel  label sumber untuk memori & chat, mis. "Tugas Terjadwal" / "Webhook: nama"
 * @param {string} o.prompt       instruksi pemicu
 * @param {boolean} [o.notify=true] kirim pesan "mulai mengerjakan" ke chat
 * @returns {Promise<{ started: boolean, reason?: string }>}
 */
async function runAgentTask({ sessionId, chatId, threadId = null, sourceLabel, prompt, notify = true }) {
  const sid = String(sessionId);
  const chatIdStr = String(chatId);
  const triggerText = `⏰ [${sourceLabel}]\n\n${String(prompt || "").trim()}`;

  if (await isChatPaused(sid)) {
    return { started: false, reason: "chat dijeda (/resume untuk mengaktifkan kembali)" };
  }

  const isWa = isWhatsAppChatId(chatIdStr);

  if (notify) {
    const startText =
      `🤖 *Tugas Agent Terpicu* (${sourceLabel})\n\n${String(prompt || "").trim().slice(0, 800)}` +
      `\n\n_Aku mulai kerjakan sekarang — hasilnya akan dilaporkan di chat ini._`;
    if (isWa) {
      const waBot = resolveBotForChatId(chatIdStr, sid);
      if (waBot) {
        await waBot.sendMessage(chatIdStr, startText).catch((err) =>
          console.warn(`[AgentTrigger] Gagal kirim notif mulai WA: ${err.message}`)
        );
      }
    } else {
      await sendMessageSafe(
        chatIdStr,
        startText,
        threadId ? { message_thread_id: threadId } : {}
      ).catch((err) => console.warn(`[AgentTrigger] Gagal kirim notif mulai: ${err.message}`));
    }
  }

  try {
    await turnQueue.run(sid, async () => {
      let typing;
      let waTransport = null;
      try {
        if (isWa) {
          waTransport = createTransportForChatId(chatIdStr, sid);
          if (!waTransport) throw new Error("Sesi WhatsApp tujuan sedang tidak terhubung");
        } else {
          typing = startTyping(chatIdStr, threadId);
        }

        const history = await getHistoryForAI(sid, getTurnHistoryBudget());
        await saveMemory(sid, "user", triggerText);
        appendRawLog(sid, "user", triggerText);

        const messages = buildMessagesWithSystem([...history, { role: "user", content: triggerText }], sid);

        await executeAICompletionAndReply({
          msg: isWa
            ? { chat: { id: chatIdStr, type: "private" }, from: { id: 777000, is_bot: true, first_name: "Nroz Scheduler" } }
            : syntheticMsg(chatIdStr, threadId),
          sessionId: sid,
          messages,
          userPromptForFiles: triggerText,
          typing,
          transport: waTransport
        });
      } catch (err) {
        console.error(`[AgentTrigger] Gagal menjalankan tugas "${sourceLabel}":`, err.message);
        const errText = `⚠️ Tugas terpicu (${sourceLabel}) gagal dijalankan: ${err.message}`;
        if (waTransport) {
          await waTransport.replyText(errText).catch(() => {});
        } else if (!isWa) {
          await sendMessageSafe(
            chatIdStr,
            errText,
            threadId ? { message_thread_id: threadId } : {}
          ).catch(() => {});
        }
      } finally {
        if (waTransport) waTransport.stopTyping();
        else stopTyping(typing);
      }
    });
    return { started: true };
  } catch (err) {
    if (err instanceof QueueFullError) {
      return { started: false, reason: `antrean sesi penuh (${err.limit})` };
    }
    return { started: false, reason: err.message };
  }
}

module.exports = { runAgentTask, syntheticMsg };
