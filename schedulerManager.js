/**
 * schedulerManager.js — Pengelola Pengingat (Reminder), Website Watchdog, & Tugas Agent Terjadwal
 *
 * Fitur:
 * - Pengingat sekali jalan atau berulang (harian, hari kerja, mingguan, bulanan) dengan
 *   waktu relatif ("15 menit lagi") atau absolut ("2026-11-02 08:00" WIB).
 * - Watchdog Pemantau URL/Website: cek status tiap N menit, lapor saat down dan pulih.
 * - Tugas Agent Terjadwal: saat waktunya tiba, agent loop dibangunkan dengan instruksi
 *   tugas (bot/agentTrigger.js) dan bekerja otonom sampai tuntas — bukan sekadar kirim teks.
 * - Persisten ke scheduler_data.json dengan penulisan atomik (file sementara + rename).
 * - Pengingat baru dihapus/dijadwalkan ulang SETELAH berhasil terkirim.
 */

const path = require("path");
const { writeJsonAtomic, readJsonSafe } = require("./lib/atomicFile");
const { assertPublicUrl, safeFetch } = require("./lib/netGuard");

const DATA_FILE = process.env.SCHEDULER_DATA_FILE || path.join(__dirname, "scheduler_data.json");
const DEFAULT_TZ = "Asia/Jakarta";
const MAX_SEND_ATTEMPTS = 10;
const REPEATS = ["none", "hourly", "daily", "weekdays", "weekly", "monthly"];

const REPEAT_LABEL = {
  none: "sekali",
  hourly: "setiap jam",
  daily: "setiap hari",
  weekdays: "setiap hari kerja (Sen–Jum)",
  weekly: "setiap minggu",
  monthly: "setiap bulan"
};

const MAX_INTERVAL_MINUTES = 7 * 24 * 60; // maksimal 7 hari (10080 menit)
const MAX_QUEUE_RETRIES = 3;

const TZ_ABBR = { "Asia/Jakarta": "WIB", "Asia/Pontianak": "WIB", "Asia/Makassar": "WITA", "Asia/Jayapura": "WIT" };

const MAX_AGENT_TASKS_PER_SESSION = Number(process.env.AGENT_TASK_MAX_PER_SESSION) || 20;
const MAX_AGENT_TASK_LEN = 4000;

let reminders = [];
let watchdogs = [];
let agentTasks = [];
let botInstance = null;
let reminderTickRunning = false;
let watchdogTickRunning = false;
let agentTickRunning = false;
let agentTaskCounter = 0; // penambah id unik: tidak mungkin dua tugas punya id sama
/** Set ID tugas agent yang sedang berjalan / mengantre di turnQueue (untuk anti-overlap). */
const inFlightAgentTasks = new Set();
/** Set ID tugas yang dibatalkan user saat sudah terlanjur masuk antrean turnQueue. */
const cancelledTaskIds = new Set();

function formatIntervalLabel(intervalMinutes) {
  const mins = Math.floor(Number(intervalMinutes) || 0);
  if (mins <= 0) return "";
  if (mins % 60 === 0) {
    const hrs = mins / 60;
    return hrs === 1 ? "setiap 1 jam" : `setiap ${hrs} jam`;
  }
  return `setiap ${mins} menit`;
}

function formatScheduleRepeat(item) {
  if (!item) return "sekali";
  if (Number(item.intervalMinutes) > 0) return formatIntervalLabel(item.intervalMinutes);
  if (item.repeat && item.repeat !== "none" && REPEAT_LABEL[item.repeat]) return REPEAT_LABEL[item.repeat];
  return "sekali";
}

function isRecurringAgentTask(t) {
  return Boolean(t && ((Number(t.intervalMinutes) > 0) || (t.repeat && t.repeat !== "none")));
}

function isAgentTaskInFlight(id) {
  return inFlightAgentTasks.has(String(id || ""));
}

/**
 * Normalisasi teks instruksi tugas untuk deteksi anti-duplikat cerdas (termasuk pola
 * self-rescheduling yang angkanya/timestamp-nya sedikit berubah antar-ronde).
 */
function normalizeTaskLine(line) {
  return String(line || "")
    .toLowerCase()
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[:.]\d{2}(?::\d{2})?\b/g, " ")
    .replace(/\b\d+(?:[.,]\d+)*\b/g, " ")
    .replace(/[^a-z\u00c0-\u024f\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTaskWordSet(text) {
  const norm = normalizeTaskLine(text);
  const set = new Set();
  for (const w of norm.split(" ")) {
    if (w.length >= 3) set.add(w);
  }
  return set;
}

function isDuplicateAgentTaskText(existingText, newText) {
  const aRaw = String(existingText || "").replace(/\s+/g, " ").trim().toLowerCase();
  const bRaw = String(newText || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!aRaw || !bRaw) return false;
  if (aRaw === bRaw) return true;

  // Cek baris pertama / judul template untuk prompt multi-baris atau panjang
  const aFirstRaw = String(existingText || "").split(/\r?\n/).find((l) => l.trim()) || "";
  const bFirstRaw = String(newText || "").split(/\r?\n/).find((l) => l.trim()) || "";
  const aFirst = normalizeTaskLine(aFirstRaw);
  const bFirst = normalizeTaskLine(bFirstRaw);
  if (aFirst.length >= 20 && bFirst.length >= 20) {
    if (aFirst === bFirst) return true;
    const shorter = aFirst.length <= bFirst.length ? aFirst : bFirst;
    const longer = aFirst.length <= bFirst.length ? bFirst : aFirst;
    if (shorter.length >= 25 && longer.startsWith(shorter)) return true;
  }

  // Cek kemiripan kata (Jaccard) untuk template panjang dengan angka/status yang diperbarui
  const setA = extractTaskWordSet(existingText);
  const setB = extractTaskWordSet(newText);
  if (setA.size >= 8 && setB.size >= 8) {
    let intersection = 0;
    for (const w of setA) {
      if (setB.has(w)) intersection++;
    }
    const union = setA.size + setB.size - intersection;
    if (union > 0 && intersection / union >= 0.72) {
      return true;
    }
  }
  return false;
}

// ============================================================
// UTILITAS ZONA WAKTU (tanpa dependensi, memakai Intl)
// ============================================================

function assertTimezone(tz) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz;
  } catch {
    throw new Error(`Zona waktu '${tz}' tidak dikenal. Contoh yang valid: Asia/Jakarta, Asia/Makassar, Asia/Jayapura.`);
  }
}

const partsFormatters = new Map();
function getZonedParts(ms, tz) {
  let fmt = partsFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short"
    });
    partsFormatters.set(tz, fmt);
  }
  const out = {};
  for (const p of fmt.formatToParts(new Date(ms))) out[p.type] = p.value;
  const weekdays = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour),
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: weekdays[out.weekday]
  };
}

/** Selisih (ms) jam dinding zona `tz` terhadap UTC pada saat `ms`. */
function tzOffsetMs(ms, tz) {
  const p = getZonedParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Jam dinding (tahun, bulan 1-12, tanggal, jam, menit) di zona `tz` -> epoch ms. */
function zonedWallTimeToUtc({ year, month, day, hour, minute }, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  let result = guess - tzOffsetMs(guess, tz);
  // Koreksi kedua untuk zona dengan DST (offset bisa berbeda di sekitar `guess`).
  const second = guess - tzOffsetMs(result, tz);
  if (second !== result) result = second;
  return result;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Tambah `n` hari kalender ke tanggal jam dinding, jam/menit tetap. */
function addWallDays(parts, n) {
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + n));
  return { ...parts, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

/**
 * Mengurai waktu absolut.
 *   "YYYY-MM-DD HH:mm" / "YYYY-MM-DDTHH:mm[:ss]" -> jam dinding di zona `tz`
 *   "HH:mm"                                    -> kejadian berikutnya dari jam itu (hari ini/besok)
 *   ISO dengan offset/Z (misal 2026-11-02T08:00:00+07:00) -> dipakai apa adanya
 */
function parseAt(at, tz = DEFAULT_TZ, nowMs = Date.now()) {
  const s = String(at || "").trim();
  if (!s) throw new Error("Parameter 'at' kosong.");

  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) && s.includes("T")) {
    const ms = Date.parse(s);
    if (Number.isNaN(ms)) throw new Error(`Format waktu '${s}' tidak dikenali.`);
    return ms;
  }

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2})[:.](\d{2})(?::\d{2})?$/);
  if (m) {
    const [, y, mo, d, h, mi] = m.map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo) || h > 23 || mi > 59) {
      throw new Error(`Tanggal/jam '${s}' tidak valid.`);
    }
    return zonedWallTimeToUtc({ year: y, month: mo, day: d, hour: h, minute: mi }, tz);
  }

  m = s.match(/^(\d{1,2})[:.](\d{2})$/);
  if (m) {
    const h = Number(m[1]);
    const mi = Number(m[2]);
    if (h > 23 || mi > 59) throw new Error(`Jam '${s}' tidak valid.`);
    const today = getZonedParts(nowMs, tz);
    let target = zonedWallTimeToUtc({ ...today, hour: h, minute: mi }, tz);
    if (target <= nowMs) {
      target = zonedWallTimeToUtc({ ...addWallDays(today, 1), hour: h, minute: mi }, tz);
    }
    return target;
  }

  throw new Error(`Format waktu '${s}' tidak dikenali. Pakai 'YYYY-MM-DD HH:mm' atau 'HH:mm'.`);
}

/**
 * Kejadian berikutnya SETELAH `nowMs` untuk pengingat berulang, berdasarkan jam dinding
 * kejadian sebelumnya. Kalau bot sempat mati, jadwal yang terlewat dilompati (tidak dikirim
 * beruntun).
 * @param {number} anchorDay tanggal asli untuk 'monthly' (31 -> akhir bulan di bulan pendek)
 */
function nextOccurrence(prevMs, repeat, tz = DEFAULT_TZ, nowMs = Date.now(), anchorDay = null, intervalMinutes = null) {
  const intMins = Number(intervalMinutes);
  if (Number.isFinite(intMins) && intMins > 0) {
    const stepMs = Math.max(1, Math.floor(intMins)) * 60_000;
    const base = Number(prevMs);
    if (base + stepMs > nowMs) return base + stepMs;
    const missed = Math.floor((nowMs - base) / stepMs) + 1;
    return base + missed * stepMs;
  }
  if (repeat === "hourly") {
    const stepMs = 60 * 60_000;
    const base = Number(prevMs);
    if (base + stepMs > nowMs) return base + stepMs;
    const missed = Math.floor((nowMs - base) / stepMs) + 1;
    return base + missed * stepMs;
  }
  if (!repeat || repeat === "none") return null;
  let parts = getZonedParts(prevMs, tz);
  const day0 = anchorDay || parts.day;

  for (let guard = 0; guard < 5000; guard++) {
    if (repeat === "daily") {
      parts = addWallDays(parts, 1);
    } else if (repeat === "weekly") {
      parts = addWallDays(parts, 7);
    } else if (repeat === "weekdays") {
      do {
        parts = addWallDays(parts, 1);
      } while (parts.weekday === 0 || parts.weekday === 6);
    } else if (repeat === "monthly") {
      let year = parts.year;
      let month = parts.month + 1;
      if (month > 12) {
        month = 1;
        year++;
      }
      parts = { ...parts, year, month, day: Math.min(day0, daysInMonth(year, month)) };
    } else {
      throw new Error(`Jenis pengulangan '${repeat}' tidak dikenal.`);
    }
    const ms = zonedWallTimeToUtc(parts, tz);
    if (ms > nowMs) return ms;
  }
  throw new Error("Gagal menghitung jadwal berikutnya.");
}

function formatInZone(ms, tz = DEFAULT_TZ) {
  const text = new Date(ms).toLocaleString("id-ID", {
    timeZone: tz,
    weekday: "short",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit"
  });
  return `${text} ${TZ_ABBR[tz] || tz}`;
}

// ============================================================
// PERSISTENSI
// ============================================================

/** "-100123_t45" -> { chatId: "-100123", threadId: 45 }; chat biasa -> threadId null. */
function splitSessionId(sessionId) {
  const m = String(sessionId).match(/^(-?\d+)_t(\d+)$/);
  return m ? { chatId: m[1], threadId: Number(m[2]) } : { chatId: String(sessionId), threadId: null };
}

/** Data versi lama hanya punya chatId (yang sebenarnya sessionId). */
function normalizeTarget(item) {
  if (!item.sessionId) {
    item.sessionId = String(item.chatId);
    const { chatId, threadId } = splitSessionId(item.chatId);
    item.chatId = chatId;
    if (item.threadId == null) item.threadId = threadId;
  }
  return item;
}

function loadData() {
  const data = readJsonSafe(DATA_FILE, {});
  reminders = (data.reminders || []).map((r) => {
    normalizeTarget(r);
    if (!REPEATS.includes(r.repeat)) r.repeat = "none";
    r.timezone = r.timezone || DEFAULT_TZ;
    r.attempts = r.attempts || 0;
    return r;
  });
  watchdogs = (data.watchdogs || []).map(normalizeTarget);
  agentTasks = (data.agentTasks || []).map((t) => {
    normalizeTarget(t);
    if (!REPEATS.includes(t.repeat)) t.repeat = "none";
    t.timezone = t.timezone || DEFAULT_TZ;
    t.intervalMinutes = Number(t.intervalMinutes) > 0 ? Math.floor(Number(t.intervalMinutes)) : null;
    t.queueRetries = Number(t.queueRetries) || 0;
    return t;
  });
}

function saveData() {
  try {
    writeJsonAtomic(DATA_FILE, { reminders, watchdogs, agentTasks });
  } catch (err) {
    console.warn("[Scheduler] Gagal menyimpan scheduler_data.json:", err.message);
  }
}

loadData();

// ============================================================
// PENGIRIMAN
// ============================================================

/** Error Telegram yang tidak akan sembuh kalau dicoba lagi. */
function isPermanentSendError(err) {
  const msg = String(err?.message || "");
  return /\b403\b|chat not found|bot was (blocked|kicked)|user is deactivated|have no rights|thread not found|PEER_ID_INVALID/i.test(msg);
}

function escRichSchedCell(val, maxLen = 140) {
  const s = String(val ?? "").replace(/\s+/g, " ").trim();
  const clipped = s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
  return clipped.replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/`/g, "'");
}

function escRichSchedLine(val, maxLen = 800) {
  const s = String(val ?? "").trim();
  const clipped = s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
  return clipped.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function sendWithFallback(chatId, richMarkdown, opts = {}) {
  const { sendRichSafe, richMarkdownToLegacyFallback } = require("./bot/send");
  if (typeof chatId === "string" && chatId.startsWith("wa:")) {
    const { resolveBotForChatId } = require("./whatsapp");
    const waBot = resolveBotForChatId(chatId);
    if (!waBot) throw new Error("Sesi WhatsApp tujuan sedang tidak terhubung");
    return await waBot.sendMessage(chatId, richMarkdownToLegacyFallback(richMarkdown), opts);
  }
  return await sendRichSafe(chatId, richMarkdown, opts, { bot: botInstance, maxAttempts: 1 });
}

function targetOpts(item, extra = {}) {
  return item.threadId ? { message_thread_id: item.threadId, ...extra } : { ...extra };
}

function initScheduler(bot) {
  botInstance = bot;
  // unref: interval tidak menahan proses tetap hidup (polling bot yang melakukannya).
  setInterval(() => checkReminders().catch((e) => console.warn("[Scheduler] tick reminder error:", e.message)), 30_000).unref();
  setInterval(() => checkWatchdogs().catch((e) => console.warn("[Scheduler] tick watchdog error:", e.message)), 60_000).unref();
  setInterval(() => checkAgentTasks().catch((e) => console.warn("[Scheduler] tick agent task error:", e.message)), 30_000).unref();
  console.log("[Scheduler] Sistem Pengingat, Watchdog, & Tugas Agent Terjadwal aktif.");
}

async function checkReminders(now = Date.now()) {
  if (!botInstance || reminderTickRunning) return;
  reminderTickRunning = true;
  let changed = false;
  try {
    const due = reminders.filter((r) => r.targetTime <= now).sort((a, b) => a.targetTime - b.targetTime);
    for (const r of due) {
      const recurring = r.repeat && r.repeat !== "none";
      let nextMs = null;
      let footerNote = `Pengingat sekali · ${formatInZone(now, r.timezone)}`;
      if (recurring) {
        nextMs = nextOccurrence(r.targetTime, r.repeat, r.timezone, now, r.anchorDay);
        footerNote = `${REPEAT_LABEL[r.repeat]} · berikutnya ${formatInZone(nextMs, r.timezone)}`;
      }
      const msgBody = escRichSchedLine(r.message, 1200)
        .split(/\r?\n/)
        .map((l) => `> ${l}`)
        .join("\n");
      const text = `### Pengingat\n\n${msgBody}\n\n<footer>${footerNote}</footer>`;
      const opts = targetOpts(r, recurring
        ? { reply_markup: { inline_keyboard: [[{ text: "Hentikan pengingat ini", callback_data: `task_cancel:${r.id}` }]] } }
        : {});

      try {
        await sendWithFallback(r.chatId, text, opts);
        if (recurring) {
          r.targetTime = nextMs;
          r.attempts = 0;
          r.lastSentAt = now;
        } else {
          reminders = reminders.filter((x) => x.id !== r.id);
        }
        changed = true;
      } catch (err) {
        r.attempts = (r.attempts || 0) + 1;
        changed = true;
        const permanent = isPermanentSendError(err);
        if (permanent || r.attempts >= MAX_SEND_ATTEMPTS) {
          console.warn(`[Scheduler] Pengingat ${r.id} dihapus setelah gagal kirim (${r.attempts}x): ${err.message}`);
          reminders = reminders.filter((x) => x.id !== r.id);
        } else {
          console.warn(`[Scheduler] Gagal kirim pengingat ${r.id} (percobaan ${r.attempts}/${MAX_SEND_ATTEMPTS}), dicoba lagi: ${err.message}`);
        }
      }
    }
  } finally {
    if (changed) saveData();
    reminderTickRunning = false;
  }
}

async function checkWatchdogs(now = Date.now()) {
  if (!botInstance || watchdogTickRunning) return;
  watchdogTickRunning = true;
  let changed = false;
  try {
    for (const w of watchdogs) {
      const intervalMs = (w.intervalMinutes || 10) * 60 * 1000;
      if (now - (w.lastChecked || 0) < intervalMs) continue;

      w.lastChecked = now;
      changed = true;
      let isDown = false;
      let errorDetail = "";

      try {
        const res = await safeFetch(w.url, { method: "GET", signal: AbortSignal.timeout(10_000) });
        if (res.status >= 400) {
          isDown = true;
          errorDetail = `Status code: ${res.status} ${res.statusText}`;
        }
      } catch (err) {
        isDown = true;
        errorDetail = err.message;
      }

      if (isDown && !w.isCurrentlyDown) {
        w.isCurrentlyDown = true;
        const rows = [
          `| Target | \`${escRichSchedCell(w.url, 120)}\` |`,
          `| Masalah | \`${escRichSchedCell(errorDetail, 140)}\` |`,
          `| Terdeteksi | ${formatInZone(now)} |`
        ];
        if (w.autoHealTask) {
          rows.push(`| Self-Healing | Aktif — Agent sedang mendiagnosis & memperbaiki otomatis |`);
        }
        const footerNote = w.autoHealTask
          ? "Laporan perbaikan akan dikirim otomatis setelah selesai"
          : "Notifikasi akan dikirim kembali saat layanan sudah normal";
        try {
          await sendWithFallback(
            w.chatId,
            `### Peringatan Layanan Down\n\n` +
              `> Target pemantauan tidak merespons normal.\n\n` +
              `| Detail | Informasi |\n` +
              `| :--- | :--- |\n` +
              `${rows.join("\n")}\n\n` +
              `<footer>${footerNote}</footer>`,
            targetOpts(w)
          );
        } catch (_) {}

        if (w.autoHealTask) {
          try {
            const { runAgentTask } = require("./bot/agentTrigger.js");
            const healPrompt =
              `[SELF-HEALING WATCHDOG ALERT]\n` +
              `URL yang dipantau mengalami DOWN/ERROR!\n` +
              `• URL Target: ${w.url}\n` +
              `• Error/Status: ${errorDetail}\n` +
              `• Waktu Terdeteksi: ${formatInZone(now)}\n\n` +
              `Instruksi Perbaikan Otomatis (Self-Healing):\n${w.autoHealTask}\n\n` +
              `Segera periksa kondisi layanan/server terkait, jalankan langkah perbaikan yang diinstruksikan, verifikasi kembali apakah URL sudah merespons normal, lalu laporkan hasil perbaikannya ke user.`;
            runAgentTask({
              sessionId: w.sessionId,
              chatId: w.chatId,
              threadId: w.threadId,
              sourceLabel: "Self-Healing Watchdog",
              prompt: healPrompt,
              notify: false
            }).catch((err) => console.error(`[Watchdog Auto-Heal] Gagal menjalankan self-healing ${w.id}:`, err.message));
          } catch (err) {
            console.error(`[Watchdog Auto-Heal] Error pemicu self-healing:`, err.message);
          }
        }
      } else if (!isDown && w.isCurrentlyDown) {
        w.isCurrentlyDown = false;
        try {
          await sendWithFallback(
            w.chatId,
            `### Layanan Kembali Normal\n\n` +
              `> Target pemantauan sudah merespons normal kembali.\n\n` +
              `| Detail | Informasi |\n` +
              `| :--- | :--- |\n` +
              `| Target | \`${escRichSchedCell(w.url, 120)}\` |\n` +
              `| Waktu Pulih | ${formatInZone(now)} |`,
            targetOpts(w)
          );
        } catch (_) {}
      }
    }
  } finally {
    if (changed) saveData();
    watchdogTickRunning = false;
  }
}

/**
 * Tick tugas agent terjadwal. Eksekusi agent TIDAK di-await di sini (bisa berjalan
 * ber-menit) — cukup dipicu sekali; antrean giliran per sesi di bot/turnQueue.js yang
 * mencegah dua tugas bertabrakan, dan `inFlightAgentTasks` mencegah tugas berulang
 * yang sama menumpuk (anti-overlap) ketika eksekusi sebelumnya masih berjalan.
 */
async function checkAgentTasks(now = Date.now()) {
  if (!botInstance || agentTickRunning) return;
  agentTickRunning = true;
  let changed = false;
  try {
    const due = agentTasks.filter((t) => t.targetTime <= now).sort((a, b) => a.targetTime - b.targetTime);
    if (due.length === 0) return;

    // Lazy require: memutus lingkaran require (agentTrigger -> agentLoop -> ... -> scheduler).
    const { runAgentTask } = require("./bot/agentTrigger.js");

    for (const t of due) {
      const recurring = isRecurringAgentTask(t);
      const alreadyRunning = inFlightAgentTasks.has(t.id);

      if (recurring) {
        const nextMs = nextOccurrence(t.targetTime, t.repeat, t.timezone, now, t.anchorDay, t.intervalMinutes);
        t.targetTime = nextMs;
        if (alreadyRunning) {
          console.log(
            `[Scheduler] Anti-overlap: lewati tick tugas ${t.id} karena eksekusi sebelumnya masih berjalan/antre; jadwal berikutnya ${formatInZone(nextMs, t.timezone)}.`
          );
          changed = true;
          continue;
        }
        t.lastFiredAt = now;
      } else {
        if (alreadyRunning) continue;
        agentTasks = agentTasks.filter((x) => x.id !== t.id);
      }
      changed = true;

      cancelledTaskIds.delete(t.id);
      inFlightAgentTasks.add(t.id);

      runAgentTask({
        taskId: t.id,
        sessionId: t.sessionId,
        chatId: t.chatId,
        threadId: t.threadId,
        sourceLabel: "Tugas Terjadwal",
        prompt: t.task,
        notify: true,
        shouldSkip: () => cancelledTaskIds.has(t.id)
      })
        .then((res) => {
          if (!res.started) {
            console.warn(`[Scheduler] Tugas agent ${t.id} tidak jalan: ${res.reason}`);
            // Jika tugas sekali-jalan gagal masuk karena antrean sedang penuh, tunda otomatis +2 menit (maks 3x) agar tidak hilang diam-diam!
            if (
              !recurring &&
              res.code === "QUEUE_FULL" &&
              !cancelledTaskIds.has(t.id) &&
              (Number(t.queueRetries) || 0) < MAX_QUEUE_RETRIES
            ) {
              const retryItem = {
                ...t,
                targetTime: Date.now() + 2 * 60_000,
                queueRetries: (Number(t.queueRetries) || 0) + 1
              };
              const hasSimilar = agentTasks.some(
                (existing) => existing.sessionId === retryItem.sessionId && isDuplicateAgentTaskText(existing.task, retryItem.task)
              );
              if (!hasSimilar) {
                agentTasks.push(retryItem);
                saveData();
              }
            }
          }
        })
        .catch((err) => console.error(`[Scheduler] Tugas agent ${t.id} error:`, err.message))
        .finally(() => {
          inFlightAgentTasks.delete(t.id);
          cancelledTaskIds.delete(t.id);
        });
    }
  } finally {
    if (changed) saveData();
    agentTickRunning = false;
  }
}

// ============================================================
// API
// ============================================================

/**
 * Menambahkan pengingat.
 * @param {object} o
 * @param {string} o.sessionId  sesi pemilik (dipakai /tasks dan pembatalan)
 * @param {string|number} o.chatId  chat tujuan
 * @param {number} [o.threadId]  topic forum tujuan
 * @param {string} o.message
 * @param {number} o.targetTime  epoch ms
 * @param {string} [o.repeat="none"]
 * @param {string} [o.timezone="Asia/Jakarta"]
 */
function addReminder({ sessionId, chatId, threadId = null, message, targetTime, repeat = "none", timezone = DEFAULT_TZ }) {
  if (!REPEATS.includes(repeat)) throw new Error(`repeat harus salah satu dari: ${REPEATS.join(", ")}`);
  assertTimezone(timezone);
  const reminder = {
    id: `rem_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    sessionId: String(sessionId ?? chatId),
    chatId: String(chatId ?? splitSessionId(sessionId).chatId),
    threadId: threadId ?? null,
    message: String(message).trim(),
    targetTime: Number(targetTime),
    repeat,
    timezone,
    anchorDay: repeat === "monthly" ? getZonedParts(Number(targetTime), timezone).day : null,
    attempts: 0,
    createdAt: Date.now()
  };
  reminders.push(reminder);
  saveData();
  return reminder;
}

/**
 * Menambahkan watchdog. URL ke alamat internal (localhost, IP privat, metadata cloud) ditolak.
 */
async function addWatchdog({ sessionId, chatId, threadId = null, url, intervalMinutes = 10, autoHealTask = null }) {
  const cleanUrl = String(url).trim();
  await assertPublicUrl(cleanUrl);
  const sid = String(sessionId ?? chatId);
  const interval = Math.max(1, Number(intervalMinutes) || 10);
  const cleanHeal =
    autoHealTask && String(autoHealTask).trim()
      ? String(autoHealTask).trim().slice(0, MAX_AGENT_TASK_LEN)
      : null;

  const existing = watchdogs.find((w) => w.sessionId === sid && w.url === cleanUrl);
  if (existing) {
    existing.intervalMinutes = interval;
    if (autoHealTask !== undefined) existing.autoHealTask = cleanHeal;
    saveData();
    return existing;
  }

  const watchdog = {
    id: `wd_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
    sessionId: sid,
    chatId: String(chatId ?? splitSessionId(sid).chatId),
    threadId: threadId ?? null,
    url: cleanUrl,
    intervalMinutes: interval,
    autoHealTask: cleanHeal,
    lastChecked: 0,
    isCurrentlyDown: false,
    createdAt: Date.now()
  };
  watchdogs.push(watchdog);
  saveData();
  return watchdog;
}

/**
 * Menambahkan tugas agent terjadwal (dengan anti-duplikat/upsert cerdas per sesi dan dukungan
 * `intervalMinutes` untuk interval fleksibel seperti tiap 30/60 menit tanpa self-reschedule).
 */
function addAgentTask({
  sessionId,
  chatId,
  threadId = null,
  task,
  targetTime,
  repeat = "none",
  intervalMinutes = null,
  timezone = DEFAULT_TZ,
  allowDuplicate = false
}) {
  if (!REPEATS.includes(repeat)) throw new Error(`repeat harus salah satu dari: ${REPEATS.join(", ")}`);
  assertTimezone(timezone);
  const prompt = String(task || "").trim();
  if (!prompt) throw new Error("Instruksi tugas (task) tidak boleh kosong.");
  if (prompt.length > MAX_AGENT_TASK_LEN) throw new Error(`Instruksi tugas maksimal ${MAX_AGENT_TASK_LEN} karakter.`);

  let cleanInterval = null;
  if (intervalMinutes !== undefined && intervalMinutes !== null && intervalMinutes !== "") {
    const mins = Number(intervalMinutes);
    if (!Number.isFinite(mins) || mins < 1 || mins > MAX_INTERVAL_MINUTES) {
      throw new Error(`every_minutes harus berupa angka antara 1 sampai ${MAX_INTERVAL_MINUTES} menit.`);
    }
    cleanInterval = Math.floor(mins);
  }
  const effectiveRepeat = cleanInterval ? "none" : repeat;
  const sid = String(sessionId ?? chatId);

  // Anti-duplikat (upsert): jika sudah ada jadwal dengan template/instruksi sama di sesi ini,
  // perbarui di tempat agar tugas self-reschedule tidak pernah membelah diri menjadi 2 kembar!
  if (!allowDuplicate) {
    const existing = agentTasks.find((t) => t.sessionId === sid && isDuplicateAgentTaskText(t.task, prompt));
    if (existing) {
      existing.task = prompt;
      existing.targetTime = Number(targetTime);
      existing.repeat = effectiveRepeat;
      existing.intervalMinutes = cleanInterval;
      existing.timezone = timezone;
      existing.anchorDay = effectiveRepeat === "monthly" ? getZonedParts(Number(targetTime), timezone).day : null;
      existing.queueRetries = 0;
      existing.updatedAt = Date.now();
      saveData();
      Object.defineProperty(existing, "updatedExisting", {
        value: true,
        enumerable: false,
        configurable: true,
        writable: true
      });
      return existing;
    }
  }

  const perSession = agentTasks.filter((t) => t.sessionId === sid).length;
  if (perSession >= MAX_AGENT_TASKS_PER_SESSION) {
    throw new Error(`Batas ${MAX_AGENT_TASKS_PER_SESSION} tugas agent per sesi tercapai. Hapus yang tidak dipakai lewat /tasks.`);
  }

  const agentTask = {
    id: `agt_${Date.now()}_${++agentTaskCounter}`,
    sessionId: sid,
    chatId: String(chatId ?? splitSessionId(sid).chatId),
    threadId: threadId ?? null,
    task: prompt,
    targetTime: Number(targetTime),
    repeat: effectiveRepeat,
    intervalMinutes: cleanInterval,
    timezone,
    anchorDay: effectiveRepeat === "monthly" ? getZonedParts(Number(targetTime), timezone).day : null,
    lastFiredAt: 0,
    queueRetries: 0,
    createdAt: Date.now()
  };
  agentTasks.push(agentTask);
  saveData();
  return agentTask;
}

function listTasks(sessionId) {
  const sid = String(sessionId);
  return {
    reminders: reminders.filter((r) => r.sessionId === sid).sort((a, b) => a.targetTime - b.targetTime),
    watchdogs: watchdogs.filter((w) => w.sessionId === sid),
    agentTasks: agentTasks.filter((t) => t.sessionId === sid).sort((a, b) => a.targetTime - b.targetTime)
  };
}

function getTask(id) {
  return (
    reminders.find((r) => r.id === id) ||
    watchdogs.find((w) => w.id === id) ||
    agentTasks.find((t) => t.id === id) ||
    null
  );
}

function removeTask(sessionId, id) {
  const sid = String(sessionId);
  const cleanId = String(id || "").trim();
  const beforeR = reminders.length;
  const beforeW = watchdogs.length;
  const beforeA = agentTasks.length;

  reminders = reminders.filter((r) => !(r.sessionId === sid && r.id === cleanId));
  watchdogs = watchdogs.filter((w) => !(w.sessionId === sid && w.id === cleanId));
  agentTasks = agentTasks.filter((t) => !(t.sessionId === sid && t.id === cleanId));

  const removed = beforeR !== reminders.length || beforeW !== watchdogs.length || beforeA !== agentTasks.length;
  if (removed) saveData();
  // Jika tugas baru saja terpicu dan masih duduk mengantre di turnQueue, tandai batal agar dilewati saat gilirannya tiba
  if (inFlightAgentTasks.has(cleanId)) {
    cancelledTaskIds.add(cleanId);
    return true;
  }
  return removed;
}

module.exports = {
  initScheduler,
  addReminder,
  addWatchdog,
  addAgentTask,
  checkAgentTasks,
  listTasks,
  getTask,
  removeTask,
  isAgentTaskInFlight,
  isDuplicateAgentTaskText,
  formatIntervalLabel,
  formatScheduleRepeat,
  // diekspor untuk tool, tampilan /tasks, dan unit test
  DEFAULT_TZ,
  REPEATS,
  REPEAT_LABEL,
  MAX_INTERVAL_MINUTES,
  parseAt,
  nextOccurrence,
  formatInZone,
  zonedWallTimeToUtc,
  getZonedParts,
  splitSessionId,
  checkReminders,
  checkWatchdogs,
  _reloadForTests: () => {
    inFlightAgentTasks.clear();
    cancelledTaskIds.clear();
    loadData();
  }
};
