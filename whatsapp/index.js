/**
 * whatsapp/index.js — Pintu masuk tunggal untuk seluruh fitur Konektor WhatsApp Nroz.
 *
 * File inti Nroz cukup berinteraksi melalui entrypoint ini agar seluruh kode WhatsApp
 * tetap rapi dan terisolasi di folder `whatsapp/`.
 */

const { isWhatsAppChatId, parseWaChatId, buildWaChatId, buildWaSessionId } = require("./config");
const { restoreSavedSessions, shutdownAllSessions, setTelegramBot } = require("./sessionManager");
const { resolveBotForChatId, createTransportForChatId } = require("./agentBridge");
const {
  registerWhatsAppCommands,
  handleWhatsAppCallback,
  handlePendingWhatsAppInput
} = require("./telegramUi");

/**
 * Inisialisasi konektor WhatsApp & auto-restore sesi tersimpan di latar belakang
 * (tidak memblokir startup bot Telegram).
 */
function initWhatsApp(tgBot) {
  setTelegramBot(tgBot);
  restoreSavedSessions(tgBot).catch((err) => {
    console.warn("[WhatsApp Init Warning]:", err.message);
  });
}

async function shutdownWhatsApp() {
  await shutdownAllSessions();
}

module.exports = {
  initWhatsApp,
  shutdownWhatsApp,
  registerWhatsAppCommands,
  handleWhatsAppCallback,
  handlePendingWhatsAppInput,
  isWhatsAppChatId,
  parseWaChatId,
  buildWaChatId,
  buildWaSessionId,
  resolveBotForChatId,
  createTransportForChatId
};
