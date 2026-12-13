/**
 * whatsapp/agentBridge.js — Jembatan penuh pesan WhatsApp -> Nroz AI Agent Loop.
 *
 * Fitur:
 *  - Global concurrency semaphore (`WA_MAX_CONCURRENT_TURNS`) agar VPS aman dari lonjakan chat
 *  - Intersep instan `ask_user` (teks / pilihan angka 1..N / voice / foto / dokumen)
 *  - Mid-Turn Live Steering (`canSteerActiveTurn` / `steerActiveTurn` + reaksi 🫡)
 *  - Debounce pesan beruntun (4s / maks 15s) agar teks + multi-foto tergabung dalam 1 giliran
 *  - Eksekusi penuh `executeAICompletionAndReply` (Hermes wire, semua tools, Docker sandbox, memory)
 *  - Factory `resolveBotForChatId` & `createTransportForChatId` untuk scheduler / renderDelivery
 */

const {
  WA_DEBOUNCE_MS,
  WA_MAX_WAIT_MS,
  WA_MAX_CONCURRENT_TURNS,
  WA_TYPING_REFRESH_MS,
  buildWaChatId,
  parseWaChatId
} = require("./config");
const { loadUserState, rememberSentMessage } = require("./store");
const {
  createWhatsAppBotProxy,
  registerIncomingMessageKey,
  resolveNumericAskOption,
  clearAskOptions
} = require("./botProxy");
const { sendWhatsAppFormattedAnswer } = require("./richFormatter");
const { extractIncomingPart, extractPlainText } = require("./mediaHandler");

const { executeAICompletionAndReply, canSteerActiveTurn, steerActiveTurn } = require("../bot/agentLoop");
const { turnQueue, QueueFullError } = require("../bot/turnQueue");
const { buildMessagesWithSystem } = require("../bot/prompt");
const { getTurnHistoryBudget } = require("../bot/contextBudget");
const { getConfig } = require("../bot/config");
const { handleGeneratedFiles } = require("../bot/fileDelivery");
const { saveMemory, getHistoryForAI, isChatPaused } = require("../dbHelper.js");
const { appendRawLog } = require("../workspaceMemoryManager.js");
const { ingestChatMessage } = require("../bot/knowledge");
const { pendingAskCount, takePendingAskAnswer, takePendingAskMedia } = require("../tools/ask");

const WHATSAPP_CHANNEL_HINT =
  "Channel aktif giliran ini: WhatsApp (chat pribadi). " +
  "Gunakan format ramah WhatsApp (*bold*, _italic_, ~strikethrough~), fenced code block lengkap dengan nama bahasa, " +
  "dan tabel Markdown standar bila membantu — JANGAN gunakan tag HTML Telegram seperti <details> atau <tg-thinking>. " +
  "Semua tools Nroz (sandbox Docker, file tools, web, vision, send_photo, send_file, tts_speak, react_message, ask_user, computer_use, subagent, dll.) " +
  "aktif penuh dan otomatis terhubung ke chat WhatsApp ini.";

// ============================================================
// GLOBAL SEMAPHORE (batasi jumlah giliran AI WA paralel lintas semua kontak)
// ============================================================

let activeGlobalTurns = 0;
const globalWaiters = [];

async function withGlobalWaSlot(fn) {
  if (activeGlobalTurns >= WA_MAX_CONCURRENT_TURNS) {
    await new Promise((resolve) => globalWaiters.push(resolve));
  }
  activeGlobalTurns++;
  try {
    return await fn();
  } finally {
    activeGlobalTurns--;
    const next = globalWaiters.shift();
    if (next) next();
  }
}

function getActiveWaTurnCount() {
  return activeGlobalTurns;
}

// ============================================================
// TYPING / COMPOSING INDICATOR HELPER
// ============================================================

function startWaTyping(sock, jid) {
  let stopped = false;
  const ping = async () => {
    if (stopped) return;
    try {
      await sock.sendPresenceUpdate("composing", jid);
    } catch (_) {}
  };
  try {
    if (typeof sock.presenceSubscribe === "function") {
      sock.presenceSubscribe(jid).catch(() => {});
    }
  } catch (_) {}
  ping();
  const timer = setInterval(ping, WA_TYPING_REFRESH_MS);
  if (typeof timer.unref === "function") timer.unref();

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    sock.sendPresenceUpdate("available", jid).catch(() => {});
  };
}

// ============================================================
// TRANSPORT FACTORY (untuk agentLoop & agentTrigger)
// ============================================================

function buildSyntheticWaMsg({ waChatId, contactKey, pushName, numericMsgId }) {
  return {
    chat: { id: waChatId, type: "private" },
    from: { id: contactKey, is_bot: false, first_name: pushName || contactKey },
    message_id: numericMsgId || undefined,
    message_thread_id: undefined,
    _isWhatsApp: true
  };
}

function createWhatsAppTransport({ tgUserId, sock, jid, sessionId, quotedMsg = null }) {
  const waChatId = buildWaChatId(tgUserId, jid);
  const botProxy = createWhatsAppBotProxy({ tgUserId, sock, jid, sessionId, quotedMsg });
  const stopTypingFn = startWaTyping(sock, jid);

  return {
    platform: "whatsapp",
    bot: botProxy,
    stopTyping: stopTypingFn,

    async replyText(text) {
      return await botProxy.sendMessage(waChatId, text);
    },

    async sendFinalAnswer(answer, _meta = {}) {
      const state = loadUserState(tgUserId);
      const model = getConfig()?.model || "";
      const sent = await sendWhatsAppFormattedAnswer(sock, jid, answer, {
        richUi: state.richUi !== false,
        disclaimerText: model ? `Nroz AI · ${model}` : "Nroz AI",
        quoted: quotedMsg,
        rememberSent: (m) => rememberSentMessage(tgUserId, m)
      });
      // `memoryMessageId: null` agar PostgreSQL kolom BIGINT `telegram_message_id` aman
      return {
        message_id: null,
        memoryMessageId: null,
        _waKey: sent?.key || null
      };
    },

    async deliverFiles(rawAnswer, userPrompt, turnMediaSent) {
      const syntheticMsg = buildSyntheticWaMsg({ waChatId, contactKey: sessionId, pushName: "" });
      await handleGeneratedFiles(waChatId, syntheticMsg, rawAnswer, userPrompt, turnMediaSent, {
        bot: botProxy,
        sessionId
      });
    }
  };
}

/**
 * Resolve BotProxy WA dari `chatId` berformat `wa:<tgUserId>:<jid>` (dipakai renderDelivery & schedulerManager).
 * Menggunakan lazy require ke sessionManager untuk menghindari circular require.
 */
function resolveBotForChatId(chatId, sessionId = null) {
  const parsed = parseWaChatId(chatId);
  if (!parsed) return null;
  const { getActiveSocket } = require("./sessionManager");
  const sock = getActiveSocket(parsed.tgUserId);
  if (!sock) return null;
  return createWhatsAppBotProxy({
    tgUserId: parsed.tgUserId,
    sock,
    jid: parsed.jid,
    sessionId
  });
}

/**
 * Buat transport WA dari `chatId` (dipakai `bot/agentTrigger.js` untuk tugas terjadwal dari WA).
 */
function createTransportForChatId(chatId, sessionId = null) {
  const parsed = parseWaChatId(chatId);
  if (!parsed) return null;
  const { getActiveSocket } = require("./sessionManager");
  const sock = getActiveSocket(parsed.tgUserId);
  if (!sock) return null;
  return createWhatsAppTransport({
    tgUserId: parsed.tgUserId,
    sock,
    jid: parsed.jid,
    sessionId
  });
}

// ============================================================
// DEBOUNCE & BATCHING PER SESI KONTAK WA
// ============================================================

const pendingBuffers = new Map(); // sessionId -> { tgUserId, sock, jid, contactKey, pushName, parts[], firstAt, lastAt, lastMsg, timer, processing }

function combinePartsForAgent(parts) {
  const texts = parts.map((p) => p.text).filter((t) => t && t.trim());
  const images = parts.filter((p) => p.image).map((p) => p.image);
  const rawPrompts = parts.map((p) => p.rawPrompt).filter((t) => t && t.trim());

  let combinedText = texts.join("\n\n");
  if (!combinedText && images.length > 0) {
    combinedText = images.length > 1 ? "Apa yang ada di gambar-gambar ini?" : "Apa yang ada di gambar ini?";
  }

  const content =
    images.length > 0
      ? [
          { type: "text", text: combinedText },
          ...images.map((img) => ({
            type: "image_url",
            image_url: { url: `data:${img.mime};base64,${img.base64}` }
          }))
        ]
      : combinedText;

  return {
    content,
    summary: parts.map((p) => p.summary).filter(Boolean).join("\n") || "[media WA]",
    userPromptForFiles: rawPrompts.join("\n") || combinedText
  };
}

async function processAgentTurn({ tgUserId, sock, jid, contactKey, pushName, sessionId, parts, lastMsg }) {
  const waChatId = buildWaChatId(tgUserId, jid);
  const numericMsgId = registerIncomingMessageKey(tgUserId, lastMsg?.key);
  const syntheticMsg = buildSyntheticWaMsg({ waChatId, contactKey, pushName, numericMsgId });
  const { content, summary, userPromptForFiles } = combinePartsForAgent(parts);

  try {
    await turnQueue.run(sessionId, async () => {
      await withGlobalWaSlot(async () => {
        // Cek ulang status pause sebelum mulai eksekusi
        if (await isChatPaused(sessionId)) return;

        const transport = createWhatsAppTransport({
          tgUserId,
          sock,
          jid,
          sessionId,
          quotedMsg: lastMsg
        });

        try {
          await saveMemory(sessionId, "user", summary, null);
          appendRawLog(sessionId, "user", summary);
          ingestChatMessage(sessionId, "user", summary).catch((e) =>
            console.warn("[WhatsApp Knowledge] ingest pesan gagal:", e.message)
          );

          const history = await getHistoryForAI(sessionId, getTurnHistoryBudget());
          const messages = buildMessagesWithSystem(
            [
              { role: "system", content: WHATSAPP_CHANNEL_HINT },
              ...history,
              { role: "user", content }
            ],
            sessionId
          );

          await executeAICompletionAndReply({
            msg: syntheticMsg,
            sessionId,
            messages,
            userPromptForFiles,
            typing: null,
            transport
          });
        } catch (err) {
          console.error(`[WhatsApp Agent] Error pada sesi ${sessionId}:`, err.message);
          transport.stopTyping();
          await transport.replyText(`⚠️ Terjadi kesalahan saat memproses pesan: ${err.message}`).catch(() => {});
        } finally {
          transport.stopTyping();
        }
      });
    });
  } catch (err) {
    if (err instanceof QueueFullError) {
      const botProxy = createWhatsAppBotProxy({ tgUserId, sock, jid, sessionId, quotedMsg: lastMsg });
      await botProxy
        .sendMessage(waChatId, `⏳ Antrean pesan di chat ini sedang penuh (${err.limit}). Tunggu giliran sebelumnya selesai ya.`)
        .catch(() => {});
    } else {
      console.error(`[WhatsApp Queue] Error sesi ${sessionId}:`, err.message);
    }
  }
}

function scheduleBufferFlush(sessionId) {
  const buf = pendingBuffers.get(sessionId);
  if (!buf || buf.processing) return;
  if (buf.timer) clearTimeout(buf.timer);
  const due = Math.min(buf.lastAt + WA_DEBOUNCE_MS, buf.firstAt + WA_MAX_WAIT_MS);
  buf.timer = setTimeout(() => {
    flushContactBuffer(sessionId).catch((err) =>
      console.error(`[WhatsApp Bridge] flush error (${sessionId}):`, err.message)
    );
  }, Math.max(0, due - Date.now()));
  if (typeof buf.timer.unref === "function") buf.timer.unref();
}

async function flushContactBuffer(sessionId) {
  const buf = pendingBuffers.get(sessionId);
  if (!buf || buf.processing || buf.parts.length === 0) return;

  if (buf.timer) {
    clearTimeout(buf.timer);
    buf.timer = null;
  }

  const pendingPromises = buf.parts;
  const snapshot = {
    tgUserId: buf.tgUserId,
    sock: buf.sock,
    jid: buf.jid,
    contactKey: buf.contactKey,
    pushName: buf.pushName,
    lastMsg: buf.lastMsg
  };
  buf.parts = [];
  buf.processing = true;

  try {
    const parts = (await Promise.all(pendingPromises)).filter(Boolean);
    if (parts.length > 0) {
      await processAgentTurn({ ...snapshot, sessionId, parts });
    }
  } finally {
    buf.processing = false;
    if (buf.parts.length > 0) scheduleBufferFlush(sessionId);
    else pendingBuffers.delete(sessionId);
  }
}

/**
 * Terima 1 pesan WA yang sudah lolos filter handler -> tangani ask_user / Live Steering / debounce.
 */
async function enqueueWhatsAppMessage({ tgUserId, sock, msg, contactKey, replyJid, sessionId }) {
  // 1. Jika ada pertanyaan `ask_user` yang sedang menunggu di sesi ini -> intersep LANGSUNG tanpa debounce!
  if (pendingAskCount(sessionId) > 0) {
    try {
      const part = await extractIncomingPart(sock, msg, sessionId);
      if (!part) return false;

      if (part.kind === "text" || part.kind === "voice") {
        const rawAns = part.kind === "voice" ? part.transcript : part.rawPrompt;
        const resolvedAns = resolveNumericAskOption(sessionId, rawAns);
        if (resolvedAns && takePendingAskAnswer(sessionId, resolvedAns)) {
          clearAskOptions(sessionId);
          return true;
        }
      } else if (part.kind === "photo" || part.kind === "document") {
        const ok = takePendingAskMedia(sessionId, {
          type: part.kind === "photo" ? "photo" : "document",
          fileName: part.fileName,
          savedFilePath: part.savedFilePath,
          sandboxPath: part.sandboxPath,
          caption: part.caption || ""
        });
        if (ok) {
          clearAskOptions(sessionId);
          return true;
        }
      }
    } catch (err) {
      console.warn(`[WhatsApp AskIntercept] Gagal proses jawaban ask_user (${sessionId}):`, err.message);
    }
  }

  // 2. Live Steering: jika loop AI sedang berjalan & masuk pesan teks susulan -> suntikkan ke ronde berikutnya!
  const quickText = extractPlainText(msg);
  const hasMedia = Boolean(
    msg.message?.imageMessage ||
      msg.message?.documentMessage ||
      msg.message?.audioMessage ||
      msg.message?.videoMessage
  );
  if (quickText && !hasMedia && canSteerActiveTurn(sessionId)) {
    const accepted = steerActiveTurn(sessionId, {
      text: quickText,
      messageId: null,
      persistFn: () => {
        appendRawLog(sessionId, "user", quickText, { steered: true });
        ingestChatMessage(sessionId, "user", quickText).catch(() => {});
        return saveMemory(sessionId, "user", quickText, null);
      }
    });
    if (accepted) {
      try {
        const res = await sock.sendMessage(replyJid, { react: { text: "🫡", key: msg.key } });
        if (res) rememberSentMessage(tgUserId, res);
      } catch (_) {}
      return true;
    }
  }

  // 3. Masukkan ke buffer debounce per kontak WA
  let buf = pendingBuffers.get(sessionId);
  if (!buf) {
    buf = {
      tgUserId,
      sock,
      jid: replyJid,
      contactKey,
      pushName: msg.pushName || "",
      parts: [],
      firstAt: 0,
      lastAt: 0,
      lastMsg: null,
      timer: null,
      processing: false
    };
    pendingBuffers.set(sessionId, buf);
  }

  const now = Date.now();
  if (buf.parts.length === 0) buf.firstAt = now;
  buf.lastAt = now;
  buf.lastMsg = msg;
  buf.sock = sock;
  buf.jid = replyJid;
  if (msg.pushName) buf.pushName = msg.pushName;

  buf.parts.push(
    extractIncomingPart(sock, msg, sessionId).catch((err) => {
      console.error(`[WhatsApp Media] Gagal ekstrak pesan di ${sessionId}:`, err.message);
      return null;
    })
  );

  scheduleBufferFlush(sessionId);
  return true;
}

function clearPendingBuffersForUser(tgUserId) {
  const prefix = `wa_${String(tgUserId).replace(/[^a-zA-Z0-9]/g, "")}_`;
  for (const [sid, buf] of pendingBuffers.entries()) {
    if (sid.startsWith(prefix)) {
      if (buf.timer) clearTimeout(buf.timer);
      pendingBuffers.delete(sid);
    }
  }
}

module.exports = {
  WHATSAPP_CHANNEL_HINT,
  createWhatsAppTransport,
  resolveBotForChatId,
  createTransportForChatId,
  enqueueWhatsAppMessage,
  clearPendingBuffersForUser,
  getActiveWaTurnCount,
  combinePartsForAgent
};
