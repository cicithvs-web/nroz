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
const { startTyping, stopTyping, sendRichSafe, richMarkdownToLegacyFallback } = require("./send");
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

function escRichText(val, maxLen = 200) {
  const clean = String(val ?? "")
    .replace(/\s+/g, " ")
    .replace(/[*_`~#<>|]/g, "")
    .trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function summarizeTriggerPrompt(prompt, maxSummaryLen = 140) {
  const firstLine =
    String(prompt || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "";
  return escRichText(firstLine || prompt, maxSummaryLen);
}

function safeCodeFenceBody(text, maxChars = 3200) {
  const raw = String(text || "").trim();
  const clipped = raw.length > maxChars ? `${raw.slice(0, maxChars)}\n…(dipotong)` : raw;
  return clipped.replace(/```/g, "``'");
}

function buildTriggerStartRich({ sourceLabel, prompt }) {
  const label = escRichText(sourceLabel, 80) || "Tugas Terjadwal";
  const summary = summarizeTriggerPrompt(prompt, 150);
  const full = String(prompt || "").trim();
  const isLong = full.length > 180 || full.includes("\n");
  const bodyBlock = isLong
    ? `**Ringkasan:** ${summary}\n\n` +
      `<details><summary>Lihat detail instruksi</summary>\n\n` +
      `\`\`\`text\n${safeCodeFenceBody(full, 3000)}\n\`\`\`\n\n` +
      `</details>`
    : `${escRichText(full, 240)}`;
  return (
    `### Tugas Agent Mulai Dikerjakan\n\n` +
    `> Sumber: **${label}** · Sedang dieksekusi otomatis\n\n` +
    `${bodyBlock}\n\n` +
    `<footer>Hasilnya akan dilaporkan di chat ini setelah selesai</footer>`
  );
}

function buildTriggerQueuedRich({ sourceLabel, prompt, position }) {
  const label = escRichText(sourceLabel, 80) || "Tugas Terjadwal";
  const summary = summarizeTriggerPrompt(prompt, 150);
  return (
    `### Tugas Agent Masuk Antrean\n\n` +
    `> Sumber: **${label}** · urutan #${position}\n\n` +
    `**Ringkasan:** ${summary}\n\n` +
    `<footer>Sesi sedang mengerjakan tugas sebelumnya — otomatis dimulai tepat setelah selesai</footer>`
  );
}

function buildTriggerQueueFullRich({ sourceLabel, limit }) {
  const label = escRichText(sourceLabel, 80) || "Tugas Terjadwal";
  return (
    `### Tugas Terjadwal Tertunda\n\n` +
    `> Sumber: **${label}** · Antrean sesi penuh (${limit} tugas menunggu)\n\n` +
    `Tugas sekali-jalan akan dicoba ulang otomatis **2 menit lagi**.\n\n` +
    `<footer>Gunakan /status untuk memantau progres atau /stop untuk menghentikan giliran aktif</footer>`
  );
}

function buildTriggerErrorRich({ sourceLabel, message }) {
  const label = escRichText(sourceLabel, 80) || "Tugas Terjadwal";
  const errBody = safeCodeFenceBody(message || "Terjadi kesalahan", 600);
  return (
    `### Tugas Terpicu Gagal Dijalankan\n\n` +
    `> Sumber: **${label}**\n\n` +
    `\`\`\`text\n${errBody}\n\`\`\``
  );
}

/**
 * Menjalankan satu tugas agent yang dipicu sistem (bukan pesan user).
 * @param {object} o
 * @param {string} o.sessionId
 * @param {string|number} o.chatId
 * @param {number|null} [o.threadId]
 * @param {string} o.sourceLabel  label sumber untuk memori & chat, mis. "Tugas Terjadwal" / "Webhook: nama"
 * @param {string} o.prompt       instruksi pemicu
 * @param {boolean} [o.notify=true] kirim pesan status antrean/mulai ke chat
 * @param {string|null} [o.taskId=null] ID tugas terjadwal opsional
 * @param {(() => boolean)|null} [o.shouldSkip=null] jika mengembalikan true saat giliran tiba, eksekusi dilewati
 * @returns {Promise<{ started: boolean, queued?: boolean, skipped?: boolean, code?: string, reason?: string }>}
 */
async function runAgentTask({
  sessionId,
  chatId,
  threadId = null,
  sourceLabel,
  prompt,
  notify = true,
  taskId = null,
  shouldSkip = null
}) {
  const sid = String(sessionId);
  const chatIdStr = String(chatId);
  const cleanPrompt = String(prompt || "").trim();
  const triggerText = `⏰ [${sourceLabel}]\n\n${cleanPrompt}`;

  if (await isChatPaused(sid)) {
    return { started: false, code: "PAUSED", reason: "chat dijeda (/resume untuk mengaktifkan kembali)" };
  }

  const isWa = isWhatsAppChatId(chatIdStr);

  const sendNotice = async (richMarkdown) => {
    if (isWa) {
      const waBot = resolveBotForChatId(chatIdStr, sid);
      if (waBot) {
        await waBot.sendMessage(chatIdStr, richMarkdownToLegacyFallback(richMarkdown)).catch((err) =>
          console.warn(`[AgentTrigger] Gagal kirim notif WA: ${err.message}`)
        );
      }
      return;
    }
    await sendRichSafe(chatIdStr, richMarkdown, threadId ? { message_thread_id: threadId } : {}).catch((err) =>
      console.warn(`[AgentTrigger] Gagal kirim notif: ${err.message}`)
    );
  };

  let wasQueued = false;
  let skippedByCancel = false;

  try {
    await turnQueue.run(
      sid,
      async () => {
        if (typeof shouldSkip === "function" && shouldSkip()) {
          skippedByCancel = true;
          console.log(`[AgentTrigger] Tugas "${sourceLabel}"${taskId ? ` (${taskId})` : ""} dibatalkan saat menunggu di antrean.`);
          return;
        }
        if (await isChatPaused(sid)) {
          skippedByCancel = true;
          return;
        }

        if (notify) {
          await sendNotice(buildTriggerStartRich({ sourceLabel, prompt: cleanPrompt }));
        }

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
          const errRich = buildTriggerErrorRich({ sourceLabel, message: err.message });
          if (waTransport) {
            await waTransport.replyText(richMarkdownToLegacyFallback(errRich)).catch(() => {});
          } else if (!isWa) {
            await sendNotice(errRich);
          }
        } finally {
          if (waTransport) waTransport.stopTyping();
          else stopTyping(typing);
        }
      },
      {
        onQueued: (position) => {
          wasQueued = true;
          if (notify) {
            sendNotice(buildTriggerQueuedRich({ sourceLabel, prompt: cleanPrompt, position })).catch(() => {});
          }
        }
      }
    );

    if (skippedByCancel) {
      return { started: false, skipped: true, code: "CANCELLED", reason: "dibatalkan saat menunggu di antrean" };
    }
    return { started: true, queued: wasQueued };
  } catch (err) {
    if (err instanceof QueueFullError) {
      if (notify) {
        await sendNotice(buildTriggerQueueFullRich({ sourceLabel, limit: err.limit }));
      }
      return { started: false, code: "QUEUE_FULL", reason: `antrean sesi penuh (${err.limit})` };
    }
    return { started: false, code: "ERROR", reason: err.message };
  }
}

module.exports = {
  runAgentTask,
  syntheticMsg,
  buildTriggerStartRich,
  buildTriggerQueuedRich,
  buildTriggerQueueFullRich,
  buildTriggerErrorRich
};
