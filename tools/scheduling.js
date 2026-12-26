/**
 * tools/scheduling.js — Tool penjadwalan: create_reminder, create_watchdog, schedule_agent_task.
 */

const scheduler = require("../schedulerManager.js");
const { BlockedUrlError } = require("../lib/netGuard");

/**
 * Tool: create_reminder
 * Mendukung waktu relatif (minutes_from_now) atau absolut (at), plus pengulangan.
 */
async function toolCreateReminder({ message, minutes_from_now, at, repeat, timezone, sessionId, chatId, threadId }) {
  if (!message || !String(message).trim()) return "❌ 'message' wajib diisi.";
  const tz = timezone || scheduler.DEFAULT_TZ;
  const rep = repeat || "none";
  if (!scheduler.REPEATS.includes(rep)) {
    return `❌ 'repeat' harus salah satu dari: ${scheduler.REPEATS.join(", ")}.`;
  }

  let targetTime;
  try {
    if (at) {
      targetTime = scheduler.parseAt(at, tz);
    } else if (minutes_from_now !== undefined && minutes_from_now !== null && minutes_from_now !== "") {
      const mins = Number(minutes_from_now);
      if (Number.isNaN(mins) || mins <= 0) return "❌ 'minutes_from_now' harus berupa angka positif.";
      targetTime = Date.now() + mins * 60 * 1000;
    } else {
      return "❌ Isi salah satu: 'minutes_from_now' atau 'at'.";
    }
    if (targetTime <= Date.now()) {
      return `❌ Waktu ${scheduler.formatInZone(targetTime, tz)} sudah lewat. Pilih waktu yang akan datang.`;
    }

    const r = scheduler.addReminder({
      sessionId: sessionId || "default",
      chatId: chatId ?? scheduler.splitSessionId(sessionId || "default").chatId,
      threadId: threadId ?? null,
      message,
      targetTime,
      repeat: rep,
      timezone: tz
    });

    return (
      `⏰ Pengingat berhasil dijadwalkan!\n` +
      `• ID: ${r.id}\n` +
      `• Pesan: "${r.message}"\n` +
      `• Waktu: ${scheduler.formatInZone(r.targetTime, tz)}\n` +
      `• Pengulangan: ${scheduler.REPEAT_LABEL[rep]}\n` +
      `User bisa melihat dan membatalkannya lewat /tasks.`
    );
  } catch (err) {
    return `❌ Gagal menjadwalkan pengingat: ${err.message}`;
  }
}

/**
 * Tool: create_watchdog
 */
async function toolCreateWatchdog({ url, interval_minutes, auto_heal_task, sessionId, chatId, threadId }) {
  if (!url) return "❌ 'url' wajib diisi.";
  const interval = Number(interval_minutes) || 10;
  let w;
  try {
    w = await scheduler.addWatchdog({
      sessionId: sessionId || "default",
      chatId: chatId ?? scheduler.splitSessionId(sessionId || "default").chatId,
      threadId: threadId ?? null,
      url,
      intervalMinutes: interval,
      autoHealTask: auto_heal_task || null
    });
  } catch (err) {
    if (err instanceof BlockedUrlError) return `⛔ ${err.message}`;
    return `❌ Gagal memasang watchdog: ${err.message}`;
  }
  const healInfo = w.autoHealTask
    ? `\n• Mode Self-Healing: AKTIF — jika down, Agent otomatis bangun & mengeksekusi: "${w.autoHealTask}"`
    : `\n• Mode: Notifikasi peringatan Telegram saat website down/pulih.`;
  return `🚨 Watchdog pemantau server aktif untuk: ${url}\n• Interval pengecekan: Setiap ${interval} menit.${healInfo}`;
}

/**
 * Tool: schedule_agent_task
 * Berbeda dari create_reminder (yang hanya mengirim teks): saat waktunya tiba, agent
 * dibangunkan dengan instruksi ini dan bekerja otonom memakai semua tools, lalu melapor
 * ke chat. Mendukung interval berulang native (`every_minutes` atau `repeat: "hourly"`)
 * serta anti-duplikat (upsert) dan anti-overlap otomatis.
 */
async function toolScheduleAgentTask({
  task,
  minutes_from_now,
  at,
  repeat,
  every_minutes,
  timezone,
  allow_duplicate,
  sessionId,
  chatId,
  threadId
}) {
  if (!task || !String(task).trim()) return "❌ Parameter 'task' (instruksi tugas) wajib diisi.";
  const tz = timezone || scheduler.DEFAULT_TZ;
  const rep = repeat || "none";
  if (!scheduler.REPEATS.includes(rep)) {
    return `❌ 'repeat' harus salah satu dari: ${scheduler.REPEATS.join(", ")}.`;
  }

  let cleanEveryMins = null;
  if (every_minutes !== undefined && every_minutes !== null && every_minutes !== "") {
    const em = Number(every_minutes);
    if (!Number.isFinite(em) || em < 1 || em > scheduler.MAX_INTERVAL_MINUTES) {
      return `❌ 'every_minutes' harus berupa angka antara 1 sampai ${scheduler.MAX_INTERVAL_MINUTES} menit.`;
    }
    cleanEveryMins = Math.floor(em);
  }

  let targetTime;
  try {
    if (at) {
      targetTime = scheduler.parseAt(at, tz);
    } else if (minutes_from_now !== undefined && minutes_from_now !== null && minutes_from_now !== "") {
      const mins = Number(minutes_from_now);
      if (Number.isNaN(mins) || mins <= 0) return "❌ 'minutes_from_now' harus berupa angka positif.";
      targetTime = Date.now() + mins * 60_000;
    } else if (cleanEveryMins) {
      targetTime = Date.now() + cleanEveryMins * 60_000;
    } else if (rep === "hourly") {
      targetTime = Date.now() + 60 * 60_000;
    } else {
      return "❌ Isi salah satu: 'minutes_from_now', 'at', atau 'every_minutes'.";
    }
    if (targetTime <= Date.now()) {
      return `❌ Waktu ${scheduler.formatInZone(targetTime, tz)} sudah lewat. Pilih waktu yang akan datang.`;
    }

    const t = scheduler.addAgentTask({
      sessionId: sessionId || "default",
      chatId: chatId ?? scheduler.splitSessionId(sessionId || "default").chatId,
      threadId: threadId ?? null,
      task,
      targetTime,
      repeat: rep,
      intervalMinutes: cleanEveryMins,
      timezone: tz,
      allowDuplicate: Boolean(allow_duplicate)
    });

    const taskPreview = String(task).trim();
    const repeatDesc = scheduler.formatScheduleRepeat(t);
    const header = t.updatedExisting
      ? "🔄 Tugas agent terjadwal serupa sudah ada di sesi ini — jadwal diperbarui (anti-duplikat)!"
      : "🤖 Tugas agent terjadwal berhasil didaftarkan!";
    return (
      `${header}\n` +
      `• ID: ${t.id}\n` +
      `• Tugas: "${taskPreview.slice(0, 150)}${taskPreview.length > 150 ? "…" : ""}"\n` +
      `• Eksekusi berikutnya: ${scheduler.formatInZone(t.targetTime, tz)}\n` +
      `• Pengulangan: ${repeatDesc}\n` +
      (cleanEveryMins || rep !== "none"
        ? `Interval berulang berjalan otomatis & dilindungi anti-overlap (tidak perlu menjadwalkan ulang diri sendiri). `
        : "") +
      `Gunakan \`list_tasks\` / \`cancel_task\` atau /tasks untuk memeriksa & membatalkan.`
    );
  } catch (err) {
    return `❌ Gagal menjadwalkan tugas agent: ${err.message}`;
  }
}

/**
 * Tool: list_tasks
 * Memungkinkan AI memeriksa seluruh tugas terjadwal, pengingat, & watchdog aktif di sesi ini.
 */
async function toolListTasks({ sessionId } = {}) {
  const sid = String(sessionId || "default");
  const { reminders, watchdogs, agentTasks } = scheduler.listTasks(sid);
  if (reminders.length === 0 && watchdogs.length === 0 && agentTasks.length === 0) {
    return "📋 Tidak ada tugas terjadwal, pengingat, atau watchdog yang aktif pada sesi ini.";
  }

  const clip = (s, n = 120) => {
    const clean = String(s || "").replace(/\s+/g, " ").trim();
    return clean.length > n ? `${clean.slice(0, n - 1)}…` : clean;
  };
  const sections = [];

  if (agentTasks.length > 0) {
    const lines = agentTasks.map((t, i) => {
      const rep = scheduler.formatScheduleRepeat(t);
      const when = scheduler.formatInZone(t.targetTime, t.timezone);
      const liveTag = scheduler.isAgentTaskInFlight(t.id) ? " [sedang berjalan/antre]" : "";
      return `${i + 1}. \`${t.id}\`${liveTag} — ${when} (${rep})\n   Tugas: "${clip(t.task, 140)}"`;
    });
    sections.push(`🤖 **Tugas Agent Terjadwal (${agentTasks.length}):**\n${lines.join("\n")}`);
  }

  if (reminders.length > 0) {
    const lines = reminders.map((r, i) => {
      const rep = scheduler.formatScheduleRepeat(r);
      const when = scheduler.formatInZone(r.targetTime, r.timezone);
      return `${i + 1}. \`${r.id}\` — ${when} (${rep})\n   Pesan: "${clip(r.message, 120)}"`;
    });
    sections.push(`⏰ **Pengingat (${reminders.length}):**\n${lines.join("\n")}`);
  }

  if (watchdogs.length > 0) {
    const lines = watchdogs.map((w, i) => {
      const status = w.isCurrentlyDown ? "DOWN" : w.lastChecked ? "Normal" : "Belum dicek";
      return `${i + 1}. \`${w.id}\` — ${w.url} (tiap ${w.intervalMinutes} menit · ${status}${w.autoHealTask ? " · self-healing" : ""})`;
    });
    sections.push(`🚨 **Watchdog (${watchdogs.length}):**\n${lines.join("\n")}`);
  }

  return `${sections.join("\n\n")}\n\nGunakan \`cancel_task({ task_id: "<id>" })\` untuk membatalkan item tertentu.`;
}

/**
 * Tool: cancel_task
 * Membatalkan tugas terjadwal, pengingat, atau watchdog di sesi ini berdasarkan ID.
 */
async function toolCancelTask({ task_id, sessionId } = {}) {
  const cleanId = String(task_id || "").trim();
  if (!cleanId) return "❌ Parameter 'task_id' wajib diisi. Panggil `list_tasks` terlebih dahulu untuk melihat daftar ID.";
  const sid = String(sessionId || "default");
  const removed = scheduler.removeTask(sid, cleanId);
  if (!removed) {
    return `❌ Tugas dengan ID '${cleanId}' tidak ditemukan di sesi ini. Panggil \`list_tasks\` untuk melihat ID yang aktif.`;
  }
  return `🛑 Tugas \`${cleanId}\` berhasil dibatalkan dan dihapus dari jadwal sesi ini.`;
}

module.exports = {
  toolCreateReminder,
  toolCreateWatchdog,
  toolScheduleAgentTask,
  toolListTasks,
  toolCancelTask
};
