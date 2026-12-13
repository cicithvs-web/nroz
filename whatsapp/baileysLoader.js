/**
 * whatsapp/baileysLoader.js — Jembatan ESM -> CommonJS untuk @whiskeysockets/baileys v7.
 *
 * Baileys v7 adalah paket ESM-only, sementara Nroz menggunakan CommonJS (Node 22 mendukung
 * dynamic `import()` penuh dari modul CJS). Loader ini meng-cache instance modul dan versi
 * protokol WA (TTL 6 jam) supaya reconnect cepat dan stabil.
 */

const pino = require("pino");

const VERSION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let baileysPromise = null;
let cachedVersion = null;
let cachedVersionAt = 0;

const silentLogger = pino({ level: "silent" });

/**
 * Muat modul `@whiskeysockets/baileys` secara malas (lazy) sekali saja.
 */
async function loadBaileys() {
  if (!baileysPromise) {
    baileysPromise = import("@whiskeysockets/baileys").catch((err) => {
      baileysPromise = null;
      throw err;
    });
  }
  return baileysPromise;
}

/**
 * Ambil versi WA Web terbaru dengan cache 6 jam (fallback ke versi default Baileys bila offline).
 */
async function getBaileysVersion() {
  const now = Date.now();
  if (cachedVersion && now - cachedVersionAt < VERSION_CACHE_TTL_MS) {
    return cachedVersion;
  }
  const baileys = await loadBaileys();
  try {
    const { version } = await baileys.fetchLatestBaileysVersion();
    if (Array.isArray(version) && version.length === 3) {
      cachedVersion = version;
      cachedVersionAt = now;
      return version;
    }
  } catch (err) {
    console.warn("[WhatsApp] fetchLatestBaileysVersion gagal, pakai versi bawaan:", err.message);
  }
  return cachedVersion || undefined;
}

module.exports = {
  loadBaileys,
  getBaileysVersion,
  silentLogger
};
