/**
 * bot/progressMonitor.js — Pemantau Progres Live 3-Lapis Anti-Ilang untuk Nroz AI Agent
 *
 *   Lapis 1 (0 token) — Heartbeat Draft Otomatis:
 *     Me-refresh `sendRichMessageDraft` setiap ~10 detik saat tool panjang (bash, job_output,
 *     delegate_task, dll.) atau stream lambat agar klien Telegram tidak pernah menghapus bubble
 *     status, lengkap dengan timer live & cuplikan log terakhir job aktif.
 *
 *   Lapis 2 (0 token) — Laporan `/status` Instan:
 *     Menyusun ringkasan langsung dari state RAM (`activeTurnSessions`), background jobs `.bg/`,
 *     todo_list, dan daemon Stateful LSP tanpa memanggil LLM.
 *
 *   Lapis 3 (Read-Only LLM) — AI Progress Narrator:
 *     Panggilan API terpisah, 100% read-only (tanpa tools, tidak menyentuh context window utama),
 *     otomatis memakai kaskade Default -> Fallback Default -> Provider #1 -> Provider #2 -> ...
 *     untuk memberi kabar manusiawi secara berkala pada tugas maraton (> 90 detik) atau on-demand
 *     melalui `/status ai`.
 */

const {
  getClient,
  getConfig,
  formatModelLabel,
  createChatCompletionWithRetry
} = require("./config");
const { getBackgroundJobSnapshots } = require("../tools/shell");
const { pendingAskCount } = require("../tools/ask");
const { formatTodoDetailsForTelegram } = require("../tools/todo");
const { getLspStatus } = require("../lib/lspManager");
const { redactSecrets } = require("../lib/secretRedactor");

const DEFAULT_HEARTBEAT_MS = Number(process.env.PROGRESS_HEARTBEAT_MS) || 10_000;
const DEFAULT_NARRATOR_ENABLED = (process.env.STATUS_NARRATOR || "on").toLowerCase() !== "off";
const DEFAULT_NARRATOR_START_MS = Number(process.env.STATUS_NARRATOR_START_MS) || 90_000;
const DEFAULT_NARRATOR_INTERVAL_MS = Number(process.env.STATUS_NARRATOR_INTERVAL_MS) || 150_000;
const STREAM_QUIET_THRESHOLD_MS = 4_000;

function formatDuration(totalSec) {
  const s = Math.max(0, Math.floor(Number(totalSec) || 0));
  if (s < 60) return `${s}d`;
  const m = Math.floor(s / 60);
  const remS = s % 60;
  if (m < 60) return remS > 0 ? `${m}m ${remS}d` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}j ${remM}m` : `${h}j`;
}

function cleanOneLine(text, maxLen = 120) {
  const clean = redactSecrets(String(text || ""))
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return "";
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/**
 * Mengambil snapshot read-only lengkap untuk satu sesi (dipakai Lapis 1, 2, & 3).
 */
function collectSessionProgressSnapshot(sessionId, turnState = null, { getJobsFn = getBackgroundJobSnapshots } = {}) {
  const now = Date.now();
  const jobs = typeof getJobsFn === "function" ? getJobsFn(sessionId, { maxTailBytes: 1200 }) : [];
  const activeJobs = jobs.filter((j) => j.running);
  const todoSummary = formatTodoDetailsForTelegram(sessionId);
  let lspActive = [];
  try {
    lspActive = getLspStatus(sessionId);
  } catch (_) {}

  if (!turnState) {
    return {
      active: false,
      sessionId,
      now,
      jobs,
      activeJobs,
      todoSummary,
      lspActive
    };
  }

  const totalElapsedSec = Math.max(0, Math.round((now - (turnState.startedAt || now)) / 1000));
  const phaseElapsedSec = Math.max(0, Math.round((now - (turnState.phaseStartedAt || turnState.startedAt || now)) / 1000));
  const steps = Array.isArray(turnState.steps) ? turnState.steps : [];

  return {
    active: true,
    sessionId,
    now,
    model: turnState.model || getConfig().model || "",
    round: turnState.round || 1,
    phase: turnState.phase || "working",
    phaseLabel: turnState.phaseLabel || "Memproses permintaan",
    activeToolName: turnState.activeToolName || null,
    activeToolJobId: turnState.activeToolJobId || null,
    totalElapsedSec,
    phaseElapsedSec,
    userRequest: cleanOneLine(turnState.userRequest || "", 220),
    stepsCount: steps.length,
    recentSteps: steps.slice(-5).map((s) => ({
      n: s.n,
      ok: s.ok !== false,
      desc: cleanOneLine(s.desc || "", 100),
      result: cleanOneLine(s.result || "", 90)
    })),
    lastNarratorSummary: turnState.lastNarratorSummary || "",
    lastNarratorAt: turnState.lastNarratorAt || 0,
    jobs,
    activeJobs,
    todoSummary,
    lspActive
  };
}

/**
 * Lapis 1 (0 token): menyusun teks status pendek yang segar untuk `<tg-thinking>` di draft live.
 */
function buildLiveHeartbeatStatus(snapshot) {
  if (!snapshot || !snapshot.active) return "";

  const totalStr = formatDuration(snapshot.totalElapsedSec);
  const phaseStr = formatDuration(snapshot.phaseElapsedSec);
  const baseLabel = cleanOneLine(snapshot.phaseLabel || "Sedang bekerja", 90);

  // Cari background job yang sedang ditunggu (atau job aktif terbaru) untuk info detik & tail log
  const focusJob =
    (snapshot.activeToolJobId && snapshot.activeJobs.find((j) => j.id === snapshot.activeToolJobId)) ||
    snapshot.activeJobs[0] ||
    null;

  const metaParts = [`⏱️ ${totalStr}`];
  if (snapshot.stepsCount > 0) metaParts.push(`Langkah #${snapshot.stepsCount}`);
  if (snapshot.todoSummary && snapshot.todoSummary.totalCount > 0) {
    metaParts.push(`Todo ${snapshot.todoSummary.doneCount}/${snapshot.todoSummary.totalCount}`);
  }
  if (focusJob) {
    metaParts.push(`${focusJob.id} ${formatDuration(focusJob.elapsedSec)}`);
  }

  let headline = `⚡ ${baseLabel}`;
  if (snapshot.phaseElapsedSec >= 8) {
    headline += ` (${phaseStr})`;
  }
  headline += ` · ${metaParts.join(" · ")}`;

  const extraLines = [];
  if (snapshot.lastNarratorSummary) {
    extraLines.push(`💬 ${cleanOneLine(snapshot.lastNarratorSummary, 170)}`);
  }
  if (focusJob && focusJob.tailLines && focusJob.tailLines.length > 0) {
    const lastLog = cleanOneLine(focusJob.tailLines[focusJob.tailLines.length - 1], 110);
    if (lastLog) extraLines.push(`📟 ${focusJob.id}: ${lastLog}`);
  }

  return extraLines.length > 0 ? `${headline}\n${extraLines.join("\n")}` : headline;
}

function escMdCell(val, maxLen = 140) {
  return cleanOneLine(val, maxLen)
    .replace(/\|/g, "\\|")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escMdInline(val, maxLen = 260) {
  return cleanOneLine(val, maxLen)
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Lapis 2 (0 token): menyusun laporan Rich Markdown bersih untuk perintah `/status` (dan `/status ai`).
 */
function formatInstantStatusReport(snapshot, { aiSummary = null, aiModel = null } = {}) {
  const sections = [];

  if (snapshot.active) {
    const modelLabel = formatModelLabel(snapshot.model || getConfig().model || "");
    sections.push(
      `### Nroz Agent AKTIF\n\n` +
        `| Status | Detail |\n` +
        `| :--- | :--- |\n` +
        `| Fase | **${escMdCell(snapshot.phaseLabel, 110)}** (${formatDuration(snapshot.phaseElapsedSec)}) |\n` +
        `| Durasi Total | ${formatDuration(snapshot.totalElapsedSec)} |\n` +
        `| Model | \`${escMdCell(modelLabel, 80)}\` |\n` +
        `| Progres | Putaran #${snapshot.round} · ${snapshot.stepsCount} langkah |`
    );
    if (snapshot.userRequest) {
      sections.push(`> **Tugas:** _${escMdInline(snapshot.userRequest, 160)}_`);
    }
  } else {
    sections.push(
      `### Status Sesi\n\n` +
        `> **Nroz Agent sedang idle** — tidak ada giliran AI yang sedang berjalan di chat ini.`
    );
  }

  const narratorText = aiSummary || snapshot.lastNarratorSummary;
  if (narratorText) {
    const badge = aiModel ? ` (${escMdInline(formatModelLabel(aiModel), 60)})` : "";
    sections.push(`> **Kabar Progres AI${badge}**\n> ${escMdInline(narratorText, 260)}`);
  }

  if (snapshot.todoSummary && snapshot.todoSummary.totalCount > 0) {
    const todoBody = snapshot.todoSummary.lines
      .slice(0, 8)
      .map((l) => `- ${escMdInline(l, 140)}`)
      .join("\n");
    sections.push(
      `**Rencana Tugas (${snapshot.todoSummary.doneCount}/${snapshot.todoSummary.totalCount} selesai)**\n\n${todoBody}`
    );
  }

  if (snapshot.active && snapshot.recentSteps.length > 0) {
    const stepRows = snapshot.recentSteps.map((s) => {
      const st = s.ok ? "OK" : "Gagal";
      const detail = escMdCell(s.desc, 85) + (s.result ? ` — _${escMdCell(s.result, 60)}_` : "");
      return `| #${s.n} | ${st} | ${detail} |`;
    });
    sections.push(
      `**Langkah Terakhir**\n\n` +
        `| # | Status | Aktivitas |\n` +
        `| :--- | :--- | :--- |\n` +
        stepRows.join("\n")
    );
  }

  if (snapshot.activeJobs.length > 0) {
    const jobRows = snapshot.activeJobs.slice(0, 4).map((j) => {
      const label = escMdCell(j.description || j.command, 70);
      const tail = j.tailLines.length
        ? ` — \`${escMdCell(j.tailLines[j.tailLines.length - 1], 80).replace(/`/g, "'")}\``
        : "";
      return `| \`${j.id}\` | ${formatDuration(j.elapsedSec)} | ${label}${tail} |`;
    });
    sections.push(
      `**Background Job Aktif (${snapshot.activeJobs.length})**\n\n` +
        `| ID | Durasi | Perintah & Log Terakhir |\n` +
        `| :--- | :--- | :--- |\n` +
        jobRows.join("\n")
    );
  } else if (snapshot.jobs.length > 0 && !snapshot.active) {
    const lastJob = snapshot.jobs[0];
    const exitTxt = lastJob.killed ? "dihentikan" : `exit ${lastJob.exitCode}`;
    sections.push(
      `**Job Terakhir:** \`${lastJob.id}\` (${exitTxt}, ${formatDuration(lastJob.elapsedSec)} lalu)`
    );
  }

  if (snapshot.lspActive && snapshot.lspActive.length > 0) {
    const lspTxt = snapshot.lspActive.map((l) => `\`${l.language}\` (${l.openDocs} doc)`).join(", ");
    sections.push(`**Stateful LSP Aktif:** ${lspTxt}`);
  }

  if (snapshot.active && !aiSummary) {
    sections.push(`<footer>Gunakan /status ai untuk ringkasan bahasa natural · /stop untuk menghentikan</footer>`);
  } else if (!snapshot.active) {
    sections.push(`<footer>Gunakan /sandbox untuk cek container · /start untuk melihat daftar perintah</footer>`);
  }

  return sections.join("\n\n");
}

/**
 * Lapis 3 (Read-Only LLM): memanggil API LLM terpisah (tanpa tools, tanpa memodifikasi riwayat utama)
 * untuk merangkum kabar progres singkat yang manusiawi bagi user.
 * Otomatis mengikuti rantai Default -> Fallback Default -> Provider #1 -> Provider #2 -> ...
 */
async function generateReadOnlyProgressSummary(snapshot, { client = null, model = null } = {}) {
  const activeClient = client || getClient();
  const activeModel = model || snapshot?.model || getConfig().model || "";
  if (!activeClient || !activeModel) {
    return { ok: false, error: "Client atau model LLM belum dikonfigurasi." };
  }

  const contextLines = [
    `Status: ${snapshot.active ? "AKTIF" : "IDLE"}`,
    snapshot.active ? `Total durasi: ${formatDuration(snapshot.totalElapsedSec)}` : null,
    snapshot.active ? `Fase sekarang: ${snapshot.phaseLabel} (berjalan ${formatDuration(snapshot.phaseElapsedSec)})` : null,
    snapshot.userRequest ? `Permintaan user: ${snapshot.userRequest}` : null
  ].filter(Boolean);

  if (snapshot.todoSummary && snapshot.todoSummary.totalCount > 0) {
    contextLines.push(
      `Todo (${snapshot.todoSummary.doneCount}/${snapshot.todoSummary.totalCount}): ${snapshot.todoSummary.lines.slice(0, 6).join(" | ")}`
    );
  }
  if (snapshot.recentSteps && snapshot.recentSteps.length > 0) {
    contextLines.push(
      "Langkah terakhir:\n" +
        snapshot.recentSteps.map((s) => `- #${s.n} [${s.ok ? "ok" : "err"}] ${s.desc} -> ${s.result}`).join("\n")
    );
  }
  if (snapshot.activeJobs && snapshot.activeJobs.length > 0) {
    contextLines.push(
      "Background jobs berjalan:\n" +
        snapshot.activeJobs
          .slice(0, 3)
          .map(
            (j) =>
              `- ${j.id} (${j.elapsedSec} detik): ${cleanOneLine(j.description || j.command, 90)}` +
              (j.tailLines.length ? ` | log terakhir: ${cleanOneLine(j.tailLines.slice(-2).join(" / "), 160)}` : "")
          )
          .join("\n")
    );
  }

  try {
    const res = await createChatCompletionWithRetry(
      activeClient,
      {
        model: activeModel,
        messages: [
          {
            role: "system",
            content:
              "Kamu adalah narrator progres read-only untuk Nroz AI Agent. " +
              "Tugasmu hanya memberi kabar singkat 1-2 kalimat santai bahasa Indonesia (maks 220 karakter) " +
              "tentang apa yang sedang dikerjakan agent sekarang (sebutkan nama file, job bgN, atau durasi bila relevan) " +
              "agar user tahu agent masih aktif bekerja. Tanpa heading, tanpa bullet list, tanpa basa-basi."
          },
          {
            role: "user",
            content: contextLines.join("\n")
          }
        ],
        max_tokens: 140,
        temperature: 0.2,
        stream: false
      },
      {
        maxAttempts: 2,
        baseDelayMs: 800,
        label: "StatusNarrator",
        reqOpts: { sessionId: snapshot.sessionId, purpose: "status_narrator" }
      }
    );

    const rawText = String(res?.choices?.[0]?.message?.content || "").trim();
    const cleanSummary = cleanOneLine(rawText, 240);
    if (!cleanSummary) {
      return { ok: false, error: "Respon narrator kosong." };
    }
    return {
      ok: true,
      summary: cleanSummary,
      usedModel: res?._usedModel || activeModel,
      usedProvider: res?._usedProvider || "default"
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

/**
 * Controller lifecycle untuk 1 giliran agent:
 * - Menjalankan Lapis 1 (Heartbeat Draft setiap ~10 detik, 0 token)
 * - Menjalankan Lapis 3 (Read-Only AI Narrator otomatis bila tugas >= 90 detik, tiap ~2,5 menit)
 */
function createTurnProgressMonitor({
  sessionId,
  turnState,
  isPrivate = false,
  onHeartbeatDraft = null,
  onGroupStatus = null,
  getJobsFn = getBackgroundJobSnapshots,
  client = null,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  narratorEnabled = DEFAULT_NARRATOR_ENABLED,
  narratorStartMs = DEFAULT_NARRATOR_START_MS,
  narratorIntervalMs = DEFAULT_NARRATOR_INTERVAL_MS
}) {
  let stopped = false;
  let narratorInFlight = false;
  let lastNarratorAttemptAt = 0;

  const tick = async () => {
    if (stopped || !turnState || turnState.cancelled || turnState.finishing) return;

    // Saat agent sedang menunggu jawaban user (`ask_user` atau konfirmasi `PreToolUse`),
    // JANGAN push draft heartbeat maupun panggil narrator agar tombol Kirim Telegram user tetap terbuka!
    if (pendingAskCount(sessionId) > 0 || turnState.activeToolName === "ask_user") return;

    const now = Date.now();
    const snapshot = collectSessionProgressSnapshot(sessionId, turnState, { getJobsFn });

    // Lapis 1: refresh draft bila sedang tidak aktif menerima chunk streaming cepat
    const isActivelyStreaming =
      turnState.phase === "streaming" &&
      turnState.lastStreamChunkAt > 0 &&
      now - turnState.lastStreamChunkAt < STREAM_QUIET_THRESHOLD_MS;

    if (isPrivate && typeof onHeartbeatDraft === "function" && !isActivelyStreaming) {
      const statusText = buildLiveHeartbeatStatus(snapshot);
      if (statusText) {
        onHeartbeatDraft(statusText).catch(() => {});
      }
    }

    // Lapis 3: trigger Read-Only AI Narrator secara hemat pada tugas maraton panjang
    const elapsedMs = now - (turnState.startedAt || now);
    if (
      narratorEnabled &&
      !narratorInFlight &&
      elapsedMs >= narratorStartMs &&
      now - lastNarratorAttemptAt >= narratorIntervalMs
    ) {
      narratorInFlight = true;
      lastNarratorAttemptAt = now;
      try {
        const res = await generateReadOnlyProgressSummary(snapshot, {
          client: client || getClient(),
          model: turnState.model || getConfig().model
        });
        if (!stopped && !turnState.cancelled && !turnState.finishing && res.ok && res.summary) {
          turnState.lastNarratorSummary = res.summary;
          turnState.lastNarratorAt = Date.now();
          const refreshedSnap = collectSessionProgressSnapshot(sessionId, turnState, { getJobsFn });
          if (isPrivate && typeof onHeartbeatDraft === "function") {
            const nextStatus = buildLiveHeartbeatStatus(refreshedSnap);
            if (nextStatus) onHeartbeatDraft(nextStatus).catch(() => {});
          } else if (!isPrivate && typeof onGroupStatus === "function") {
            const groupRich =
              `### Kabar Progres (${formatDuration(refreshedSnap.totalElapsedSec)})\n\n` +
              `> ${escMdInline(res.summary, 400)}\n\n` +
              `<footer>Tugas masih aktif berjalan · ketik /status untuk rincian lengkap</footer>`;
            onGroupStatus(groupRich).catch(() => {});
          }
        }
      } catch (_) {
        // Kegagalan narrator read-only tidak boleh pernah mengganggu loop agent utama!
      } finally {
        narratorInFlight = false;
      }
    }
  };

  const timer = setInterval(() => {
    tick().catch(() => {});
  }, Math.max(50, Number(heartbeatMs) || DEFAULT_HEARTBEAT_MS));
  if (timer.unref) timer.unref();

  return {
    tick,
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    }
  };
}

module.exports = {
  formatDuration,
  cleanOneLine,
  collectSessionProgressSnapshot,
  buildLiveHeartbeatStatus,
  formatInstantStatusReport,
  generateReadOnlyProgressSummary,
  createTurnProgressMonitor
};
