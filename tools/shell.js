/**
 * tools/shell.js — Tool eksekusi di Docker sandbox: run_command, check_command_output, run_code.
 */

const fs = require("fs");
const { execInSandboxAsync, startBackgroundInSandbox } = require("../sandboxManager.js");
const { getRenderQueueStatus } = require("../remotionManager.js");
const { startTerminalStream } = require("../bot/terminalStream.js");
const { truncate, truncateWithSpill, toSandboxPath, exitCodeOf, toHostPathPreview, tailFile } = require("./common");

/** Job run_command yang jalan di latar belakang: id -> { sessionId, logPath, exitPath, startedAt, command } */
const backgroundJobs = new Map();
let bgCounter = 0;
const BG_JOB_TTL_MS = 6 * 3600 * 1000; // Bersihkan job selesai yang lebih tua dari 6 jam

function pruneBackgroundJobs() {
  const now = Date.now();
  for (const [id, job] of backgroundJobs.entries()) {
    if (now - job.startedAt > BG_JOB_TTL_MS && fs.existsSync(job.exitPath)) {
      backgroundJobs.delete(id);
    }
  }
}

/** True jika sesi masih memiliki job background yang belum menulis file .exit (masih aktif berjalan). */
function hasActiveBackgroundJobs(sessionId) {
  const sid = String(sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
  for (const job of backgroundJobs.values()) {
    const jobSafe = String(job.sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
    if (jobSafe === sid && !fs.existsSync(job.exitPath)) return true;
  }
  return false;
}

/** Perintah yang menyita CPU penuh — diberi prioritas rendah selama video sedang dirender. */
const HEAVY_RENDER_RE = /(npx\s+remotion|remotion\s+render|render\.mjs|moviepy|manim|blender|headless[-_]shell|chrome-headless|ffmpeg\b.*(-c:v|libx264|libx265|--preset)|encod(e|ing))/i;

/** Prioritas rendah kalau berat DAN antrean video sedang merender. */
function lowPriorityFor(command) {
  if (!HEAVY_RENDER_RE.test(command)) return false;
  return getRenderQueueStatus().busy;
}


/**
 * Tool: run_command
 * Menjalankan perintah shell di dalam Persistent Docker Sandbox user terisolasi.
 * Bebas tanpa larangan perintah karena terisolasi 100% di dalam container Docker.
 * background=true -> perintah dijalankan tanpa menunggu, cek hasil pakai check_command_output.
 */
async function toolRunCommand({ command, cwd, sessionId, background, chatId, threadId, shouldAbort = null }) {
  if (!command || typeof command !== "string") {
    return "❌ Parameter 'command' wajib berupa string.";
  }

  const sandboxCommand = toSandboxPath(command, sessionId);
  const lowPriority = lowPriorityFor(command);
  const catatanPrioritas = lowPriority
    ? (() => {
        const q = getRenderQueueStatus();
        return `⚡ Render video #${q.jobId} masih berjalan (sisa ±${Math.max(1, Math.round(q.remainingSec / 60))} menit) — perintah berat ini kujalankan dengan prioritas CPU rendah.\n`;
      })()
    : "";

  if (background) {
    pruneBackgroundJobs();
    const sid = String(sessionId || "default");
    const jobId = `bg${++bgCounter}`;
    try {
      const { logPath, exitPath } = startBackgroundInSandbox(sid, sandboxCommand, jobId, { lowPriority });
      backgroundJobs.set(jobId, { sessionId: sid, logPath, exitPath, startedAt: Date.now(), command: toHostPathPreview(command) });
      // Live tail: chat pribadi = draft streaming native, grup = pesan yang diedit berkala.
      startTerminalStream(jobId, {
        sessionId: sid,
        chatId,
        threadId,
        logPath,
        exitPath,
        command: toHostPathPreview(command)
      });
      return (
        `${catatanPrioritas}🌙 Job ${jobId} dijalankan di latar belakang.\n` +
        `• Cek hasil dengan check_command_output, atau tunggu sekali jalan dengan wait_command_output({"job_id":"${jobId}"})\n` +
        `• Log: /workspace/.bg/${jobId}.log\n` +
        `Lanjutkan pekerjaan lain, jangan tidur dengan sleep.`
      );
    } catch (err) {
      return `❌ Gagal memulai job background: ${err.message}`;
    }
  }

  // Perintah instalasi package dan batch TTS butuh waktu lama; jangan dipotong 30 detik.
  const isInstallCmd = /\b(apt-get|apt|npm|pip|pip3|cargo)\s+install\b/i.test(command);
  const timeoutMs = isInstallCmd ? 300_000 : 120_000;

  try {
    const sid = sessionId || "default";
    const output = await execInSandboxAsync(sid, sandboxCommand, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      cwd: cwd || "/workspace",
      lowPriority,
      shouldAbort
    });
    return `${catatanPrioritas}${truncateWithSpill(output || "(Perintah berhasil, tidak ada output)", { sessionId: sid, label: "cmd" })}`;
  } catch (err) {
    if (err.aborted) {
      return "🛑 Eksekusi perintah dibatalkan karena tugas dihentikan pengguna (/stop).";
    }
    if (err.killed) {
      return (
        `⏱️ Perintah dihentikan karena melebihi timeout ${Math.round(timeoutMs / 1000)} detik.\n` +
        `Untuk pekerjaan yang lebih lama, jalankan lagi dengan {"background": true} lalu cek lewat check_command_output, atau gunakan 'process_session' jika CLI menunggu input interaktif.`
      );
    }
    const stderr = err.stderr ? err.stderr.toString() : "";
    const stdout = err.stdout ? err.stdout.toString() : "";
    const combined = (stdout + "\n" + stderr).trim();
    return truncateWithSpill(`❌ Perintah gagal (exit code ${exitCodeOf(err)})\n${combined || err.message}`, {
      sessionId: sessionId || "default",
      label: "cmd_err"
    });
  }
}

/**
 * Tool: check_command_output
 * Membaca status/output job run_command yang jalan di latar belakang.
 */
async function toolCheckCommandOutput({ job_id, sessionId }) {
  pruneBackgroundJobs();
  const sid = String(sessionId || "default");
  const sessionJobs = [...backgroundJobs.entries()].filter(([, j]) => j.sessionId === sid);

  const summarize = (id, job) => {
    const done = fs.existsSync(job.exitPath);
    const code = done ? tailFile(job.exitPath, 16).trim() : null;
    const state = !done ? "🌙 jalan" : code === "0" ? "✅ selesai" : `❌ exit ${code}`;
    return `- ${id}: ${state} selama ${Math.round((Date.now() - job.startedAt) / 1000)}s | ${job.command}`;
  };

  if (!job_id) {
    if (sessionJobs.length === 0) return "Tidak ada job background yang pernah dijalankan di sesi ini.";
    return `Job background aktif:\n${sessionJobs.map(([id, j]) => summarize(id, j)).join("\n")}`;
  }

  const job = backgroundJobs.get(String(job_id));
  if (!job || job.sessionId !== sid) {
    return `❌ Job '${job_id}' tidak ditemukan. Job yang dikenal: ${sessionJobs.map(([id]) => id).join(", ") || "(kosong)"}`;
  }

  const finished = fs.existsSync(job.exitPath);
  const exitCode = finished ? tailFile(job.exitPath, 16).trim() : null;
  const log = tailFile(job.logPath).trim();
  const header = !finished
    ? `🌙 Job ${job_id} MASIH BERJALAN (${Math.round((Date.now() - job.startedAt) / 1000)} detik)`
    : exitCode === "0"
      ? `✅ Job ${job_id} selesai (exit 0)`
      : `❌ Job ${job_id} selesai dengan error (exit ${exitCode})`;

  return truncate(
    `${header}\n• Perintah: ${job.command}\n` +
    `• Output terakhir:\n${log || "(belum ada output)"}\n` +
    (finished ? "" : "\nJangan cek berulang — lanjutkan pekerjaan lain dan cek lagi saat user bertanya.")
  );
}

/**
 * Tool: wait_command_output
 * MENUNGGU job background selesai (maks 10 menit) lalu mengembalikan status akhirnya.
 * Satu panggilan menggantikan poling check_command_output berulang-ulang yang memakan
 * ronde tool dan token. Selagi menunggu, user melihat live tail terminal di chat.
 */
async function toolWaitCommandOutput({ job_id, timeout_seconds, sessionId, shouldAbort = null }) {
  pruneBackgroundJobs();
  const sid = String(sessionId || "default");
  const sessionJobs = [...backgroundJobs.entries()].filter(([, j]) => j.sessionId === sid);
  const job = backgroundJobs.get(String(job_id));
  if (!job || job.sessionId !== sid) {
    return `❌ Job '${job_id}' tidak ditemukan. Job yang dikenal: ${sessionJobs.map(([id]) => id).join(", ") || "(kosong)"}`;
  }

  const timeoutMs = Math.min(Math.max(Number(timeout_seconds) || 600, 5), 600) * 1000;
  const start = Date.now();
  while (!fs.existsSync(job.exitPath) && Date.now() - start < timeoutMs) {
    if (typeof shouldAbort === "function" && shouldAbort()) {
      return `🛑 Menunggu job '${job_id}' dibatalkan karena tugas dihentikan pengguna (/stop).`;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }

  if (!fs.existsSync(job.exitPath)) {
    return (
      `⏱️ Job ${job_id} masih berjalan setelah ${Math.round(timeoutMs / 1000)} detik — menunggu dihentikan.\n` +
      `Panggil lagi wait_command_output dengan timeout lebih panjang, atau cek sekilas lewat check_command_output.`
    );
  }
  return toolCheckCommandOutput({ job_id, sessionId: sid });
}

/**
 * Tool: run_code
 * Menjalankan kode dalam bahasa yang didukung (JavaScript, Python, Bash)
 * di dalam Persistent Docker Sandbox user.
 */
async function toolRunCode({ language, code, sessionId, shouldAbort = null }) {
  if (!language || !code) {
    return "❌ Parameter 'language' dan 'code' wajib diisi.";
  }

  const lang = language.toLowerCase();
  const b64 = Buffer.from(code, "utf-8").toString("base64");
  let cmd = "";

  if (lang === "javascript" || lang === "js" || lang === "node") {
    cmd = `echo "${b64}" | base64 -d | node -`;
  } else if (lang === "python" || lang === "py" || lang === "python3") {
    cmd = `echo "${b64}" | base64 -d | python3 -`;
  } else if (lang === "bash" || lang === "sh") {
    cmd = `echo "${b64}" | base64 -d | bash`;
  } else {
    return `❌ Bahasa '${language}' tidak didukung. Pilih: javascript, python, bash.`;
  }

  const sandboxCommand = toSandboxPath(cmd, sessionId);
  try {
    const output = await execInSandboxAsync(sessionId || "default", sandboxCommand, {
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
      cwd: "/workspace",
      shouldAbort
    });
    return truncate(output || "(Kode berhasil dijalankan, tidak ada output)");
  } catch (err) {
    if (err.aborted) {
      return "🛑 Eksekusi kode dibatalkan karena tugas dihentikan pengguna (/stop).";
    }
    if (err.killed) {
      return (
        "⏱️ Eksekusi kode dihentikan karena melebihi timeout 90 detik.\n" +
        "Untuk pekerjaan panjang, simpan skrip ke file lalu jalankan run_command dengan {\"background\": true}."
      );
    }
    const stderr = err.stderr ? err.stderr.toString() : "";
    const stdout = err.stdout ? err.stdout.toString() : "";
    return truncate(
      `❌ Error saat menjalankan ${language} (exit ${exitCodeOf(err)}):\n${(stdout + "\n" + stderr).trim() || err.message}`
    );
  }
}

module.exports = {
  toolRunCommand,
  toolCheckCommandOutput,
  toolWaitCommandOutput,
  toolRunCode,
  hasActiveBackgroundJobs
};
