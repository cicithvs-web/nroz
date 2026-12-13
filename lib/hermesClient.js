/**
 * lib/hermesClient.js — Shim kompatibilitas tipis yang meneruskan seluruh ekspor ke `lib/dshClient.js`.
 *
 * Seluruh protokol kawat keluar Nroz AI kini 100% menggunakan format DeepSeek Harness (`dsh`).
 * File ini dipertahankan hanya agar skrip/impor lama tidak gagal dengan MODULE_NOT_FOUND.
 */

const dsh = require("./dshClient");

module.exports = {
  ...dsh,
  HERMES_VERSION: dsh.DSH_VERSION,
  HermesClient: dsh.DshClient,
  HermesApiError: dsh.DshApiError,
  createHermesClient: dsh.createDshClient,
  hermesUserAgent: () => dsh.dshUserAgent(),
  resolveHermesApiMode: dsh.resolveDshApiMode,
  buildHermesHeaders: dsh.buildDshHeaders,
  sanitizeMessagesForHermesWire: dsh.sanitizeMessagesForDshWire,
  buildHermesChatPayload: dsh.buildDshChatPayload,
  buildHermesAnthropicPayload: dsh.buildDshAnthropicPayload,
  buildHermesCodexPayload: dsh.buildDshCodexPayload
};
