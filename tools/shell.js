/**
 * tools/shell.js — Tool eksekusi di Docker sandbox:
 *   - bash (`dsh-tool-bash` parity: `promoteOnTimeout`, `[stderr]` terpisah, `[exit code: N]`, `workdir`, `timeoutMs`, `description`)
 *   - job_output, job_list, job_kill (`dsh-tool-jobs` parity dengan consuming cursor anti-duplikat)
 *   - run_command, check_command_output, wait_command_output, run_code (kompatibilitas penuh)
 */

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const {
  execInSandboxAsync,
  startBackgroundInSandbox,
  killBackgroundJob,
  getSessionWorkspace
} = require("../sandboxManager.js");
const { getRenderQueueStatus } = require("../remotionManager.js");
const { startTerminalStream } = require("../bot/terminalStream.js");
const { truncate, truncateWithSpill, toSandboxPath, exitCodeOf, toHostPathPreview, tailFile, resolveFilePath } = require("./common");

/** Job shell background: id -> { sessionId, logPath, outPath, errPath, exitPath, startedAt, command, description, cwd, outOffset, errOffset, killed, localPid } */
const backgroundJobs = new Map();
let bgCounter = 0;
const BG_JOB_TTL_MS = 6 * 3600 * 1000;
const DSH_BASH_DEFAULT_TIMEOUT_MS = Number(process.env.DSH_BASH_TIMEOUT_MS) || 120_000;
const DSH_BASH_MAX_TIMEOUT_MS = Number(process.env.DSH_BASH_MAX_TIMEOUT_MS) || 600_000;
const DSH_BASH_STREAM_CAP_CHARS = Number(process.env.DSH_BASH_MAX_OUTPUT_CHARS) || 16_000;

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

/** Hapus catatan background job milik satu sesi (dipakai saat /resetsandbox atau /clean). */
function clearBackgroundJobsForSession(sessionId) {
  const sid = String(sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
  let removed = 0;
  for (const [id, job] of [...backgroundJobs.entries()]) {
    const jobSafe = String(job.sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
    if (jobSafe === sid) {
      backgroundJobs.delete(id);
      removed++;
    }
  }
  return removed;
}

/**
 * Snapshot read-only daftar background job milik suatu sesi (TIDAK menggeser cursor `outOffset`/`errOffset`).
 * Dipakai oleh Live Progress Heartbeat, `/status`, dan AI Progress Narrator.
 */
function getBackgroundJobSnapshots(sessionId, { maxTailBytes = 1200, onlyActive = false } = {}) {
  pruneBackgroundJobs();
  const sid = String(sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
  const now = Date.now();
  const list = [];

  for (const [id, job] of backgroundJobs.entries()) {
    const jobSafe = String(job.sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
    if (jobSafe !== sid) continue;
    const finished = fs.existsSync(job.exitPath);
    if (onlyActive && finished) continue;
    const exitCode = finished ? tailFile(job.exitPath, 16).trim() || "0" : null;
    const rawOut =
      job.outPath && fs.existsSync(job.outPath)
        ? tailFile(job.outPath, maxTailBytes)
        : job.logPath && fs.existsSync(job.logPath)
          ? tailFile(job.logPath, maxTailBytes)
          : "";
    const rawErr = job.errPath && fs.existsSync(job.errPath) ? tailFile(job.errPath, Math.floor(maxTailBytes / 2)) : "";
    const combined = [rawOut, rawErr].filter(Boolean).join("\n").replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "");
    const tailLines = combined
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(-4);

    list.push({
      id,
      command: job.command || "",
      description: job.description || "",
      cwd: job.cwd || "/workspace",
      running: !finished,
      killed: Boolean(job.killed),
      exitCode,
      elapsedSec: Math.max(0, Math.round((now - job.startedAt) / 1000)),
      tailLines
    });
  }

  // Urutkan job yang masih berjalan di atas, terbaru lebih dulu
  list.sort((a, b) => Number(b.running) - Number(a.running) || a.elapsedSec - b.elapsedSec);
  return list;
}

/** Perintah yang menyita CPU penuh — diberi prioritas rendah selama video sedang dirender. */
const HEAVY_RENDER_RE = /(npx\s+remotion|remotion\s+render|render\.mjs|moviepy|manim|blender|headless[-_]shell|chrome-headless|ffmpeg\b.*(-c:v|libx264|libx265|--preset)|encod(e|ing))/i;

function lowPriorityFor(command) {
  if (!HEAVY_RENDER_RE.test(command)) return false;
  return getRenderQueueStatus().busy;
}

function readSliceFromOffset(filePath, offset = 0) {
  if (!filePath || !fs.existsSync(filePath)) return { text: "", nextOffset: offset };
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= offset) return { text: "", nextOffset: stat.size };
    const len = stat.size - offset;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(filePath, "r");
    let bytesRead = 0;
    try {
      bytesRead = fs.readSync(fd, buf, 0, len, offset);
    } finally {
      fs.closeSync(fd);
    }
    return {
      text: buf.subarray(0, bytesRead).toString("utf-8"),
      nextOffset: offset + bytesRead
    };
  } catch {
    return { text: "", nextOffset: offset };
  }
}

function writeBashSpillFile(sessionId, jobId, stdoutText, stderrText) {
  try {
    const hostWs = getSessionWorkspace(sessionId);
    const bgDir = path.join(hostWs, ".bg");
    fs.mkdirSync(bgDir, { recursive: true });
    const fileName = `spill_${Date.now()}_${jobId}.log`;
    const combined = [
      stdoutText || "",
      stderrText ? `\n[stderr]\n${stderrText}` : ""
    ]
      .join("")
      .trim();
    fs.writeFileSync(path.join(bgDir, fileName), combined, "utf-8");
    return `/workspace/.bg/${fileName}`;
  } catch {
    return null;
  }
}

function capStreamTail(text, maxChars = DSH_BASH_STREAM_CAP_CHARS) {
  if (!text || text.length <= maxChars) return { text: text || "", truncated: false };
  const headLen = Math.floor(maxChars * 0.35);
  const tailLen = maxChars - headLen;
  return {
    text: `${text.slice(0, headLen)}\n... [${text.length - maxChars} chars omitted] ...\n${text.slice(-tailLen)}`,
    truncated: true
  };
}

function formatDshBashOutput({
  stdout = "",
  stderr = "",
  exitCode = null,
  spillPath = null,
  truncated = false,
  promotedJobId = null,
  timedOutMs = null,
  stoppedReason = null,
  priorityNote = "",
  sessionId = null
}) {
  const parts = [];
  if (priorityNote) parts.push(priorityNote.trimEnd());

  const cleanOut = String(stdout || "").replace(/\r\n/g, "\n").trimEnd();
  const cleanErr = String(stderr || "").replace(/\r\n/g, "\n").trimEnd();

  if (cleanOut) parts.push(cleanOut);
  if (cleanErr) parts.push(`[stderr]\n${cleanErr}`);
  if (!cleanOut && !cleanErr && !promotedJobId && !stoppedReason) {
    parts.push("(no output)");
  }

  if (truncated) {
    parts.push(`[output truncated; full output: ${spillPath || "(unavailable)"}]`);
  }
  if (stoppedReason) {
    parts.push(`[stopped: ${stoppedReason}]`);
  }
  if (promotedJobId) {
    parts.push(`[still running after ${timedOutMs}ms; moved to background job ${promotedJobId}]`);
  } else if (timedOutMs) {
    parts.push(`[timed out after ${timedOutMs}ms]`);
  }
  if (exitCode !== null && exitCode !== undefined && !promotedJobId) {
    parts.push(`[exit code: ${exitCode}]`);
  }

  return sessionId ? toSandboxPath(parts.join("\n"), sessionId) : parts.join("\n");
}

function startLocalJobForTest(sessionId, command, jobId, { cwd } = {}) {
  const hostWs = getSessionWorkspace(sessionId);
  const bgDir = path.join(hostWs, ".bg");
  fs.mkdirSync(bgDir, { recursive: true });

  const outPath = path.join(bgDir, `${jobId}.out`);
  const errPath = path.join(bgDir, `${jobId}.err`);
  const exitPath = path.join(bgDir, `${jobId}.exit`);
  const exitTmpPath = `${exitPath}.tmp`;
  const scriptPath = path.join(bgDir, `${jobId}.sh`);

  for (const p of [outPath, errPath, exitPath, exitTmpPath]) {
    try { fs.unlinkSync(p); } catch (_) {}
  }
  fs.writeFileSync(outPath, "");
  fs.writeFileSync(errPath, "");
  fs.writeFileSync(scriptPath, `#!/usr/bin/env bash\n${command}\n`);

  const guard = resolveFilePath(cwd || "/workspace", sessionId);
  const hostCwd = guard.ok && fs.existsSync(guard.path) ? guard.path : hostWs;

  const wrapper =
    `bash "${scriptPath}" > "${outPath}" 2> "${errPath}"; ` +
    `rc=$?; printf '%s\\n' "$rc" > "${exitTmpPath}" && mv -f "${exitTmpPath}" "${exitPath}"`;

  const child = spawn("bash", ["-c", wrapper], {
    cwd: hostCwd,
    detached: true,
    stdio: "ignore"
  });
  child.unref();

  return { logPath: outPath, outPath, errPath, exitPath, localPid: child.pid };
}

function killJobInternal(sessionId, jobId, job) {
  if (job?.localPid) {
    try {
      process.kill(-job.localPid, "SIGTERM");
    } catch (_) {}
    try {
      process.kill(-job.localPid, "SIGKILL");
    } catch (_) {
      try { process.kill(job.localPid, "SIGKILL"); } catch (_) {}
    }
    try {
      if (job.exitPath && !fs.existsSync(job.exitPath)) {
        const tmp = `${job.exitPath}.tmp`;
        fs.writeFileSync(tmp, "130\n");
        fs.renameSync(tmp, job.exitPath);
      }
    } catch (_) {}
    return true;
  }
  return killBackgroundJob(sessionId, jobId);
}

function cleanupTempJobFiles(sessionId, jobId) {
  try {
    const bgDir = path.join(getSessionWorkspace(sessionId), ".bg");
    for (const ext of ["sh", "pid", "out", "err", "log", "exit", "exit.tmp"]) {
      try { fs.unlinkSync(path.join(bgDir, `${jobId}.${ext}`)); } catch (_) {}
    }
  } catch (_) {}
}

/**
 * Tool: bash (DeepSeek Harness `dsh-tool-bash` parity)
 * - Mendukung `command`, `description`, `workdir` (alias `cwd`), `timeoutMs` (alias `timeout_ms`), `run_in_background` (alias `background`).
 * - Foreground otomatis memakai job-backed runner dengan `promoteOnTimeout: true`:
 *   jika melewati batas waktu, perintah TIDAK dibunuh melainkan lanjut sebagai background job (`bgN`) dan mengembalikan output sejauh ini!
 * - Memisahkan `stdout` dan `[stderr]`, serta melaporkan `[exit code: N]` secara eksplisit.
 */
async function toolBash({
  command,
  description,
  workdir,
  cwd,
  timeoutMs,
  timeout_ms,
  run_in_background,
  background,
  promote_on_timeout,
  sessionId,
  chatId,
  threadId,
  shouldAbort = null,
  _localExecForTest = false
}) {
  if (!command || typeof command !== "string" || !command.trim()) {
    return "❌ Error: invalid arguments: invalid command: expected a non-empty string";
  }

  pruneBackgroundJobs();
  const sid = String(sessionId || "default");
  const rawWorkdir = workdir ?? cwd ?? "/workspace";
  const resolvedWorkdir =
    rawWorkdir.startsWith("/") ? toSandboxPath(rawWorkdir, sid) : path.posix.join("/workspace", rawWorkdir);
  const sandboxCommand = _localExecForTest ? command : toSandboxPath(command, sid);
  const isBg = Boolean(run_in_background ?? background);
  const promoteEnabled =
    promote_on_timeout !== undefined
      ? Boolean(promote_on_timeout)
      : (process.env.DSH_BASH_PROMOTE_ON_TIMEOUT || "on").toLowerCase() !== "off";

  const isInstallCmd = /\b(apt-get|apt|npm|pnpm|yarn|pip|pip3|cargo)\s+install\b/i.test(command);
  const defaultTimeout = isInstallCmd ? Math.max(DSH_BASH_DEFAULT_TIMEOUT_MS, 300_000) : DSH_BASH_DEFAULT_TIMEOUT_MS;
  const reqTimeout = timeoutMs ?? timeout_ms;
  let effectiveTimeoutMs = defaultTimeout;
  if (reqTimeout !== undefined && reqTimeout !== null) {
    const parsed = Number(reqTimeout);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return `❌ Error: invalid arguments: invalid timeoutMs: expected a positive number, got ${reqTimeout}`;
    }
    effectiveTimeoutMs = Math.min(Math.floor(parsed), DSH_BASH_MAX_TIMEOUT_MS);
  }

  const lowPriority = !_localExecForTest && lowPriorityFor(command);
  const catatanPrioritas = lowPriority
    ? (() => {
        const q = getRenderQueueStatus();
        return `[note: video render #${q.jobId} active — running with low CPU priority]`;
      })()
    : "";

  const jobId = `bg${++bgCounter}`;
  let handle;
  try {
    handle = _localExecForTest
      ? startLocalJobForTest(sid, sandboxCommand, jobId, { cwd: resolvedWorkdir })
      : startBackgroundInSandbox(sid, sandboxCommand, jobId, {
          cwd: resolvedWorkdir,
          lowPriority,
          separateStreams: true
        });
  } catch (err) {
    return `❌ Error: failed to launch bash command: ${err.message}`;
  }

  const jobRecord = {
    sessionId: sid,
    logPath: handle.logPath,
    outPath: handle.outPath,
    errPath: handle.errPath,
    exitPath: handle.exitPath,
    startedAt: Date.now(),
    command: toHostPathPreview(command),
    description: description ? String(description).trim().slice(0, 120) : "",
    cwd: resolvedWorkdir,
    outOffset: 0,
    errOffset: 0,
    killed: false,
    localPid: handle.localPid || null
  };

  if (isBg) {
    backgroundJobs.set(jobId, jobRecord);
    if (!_localExecForTest) {
      startTerminalStream(jobId, {
        sessionId: sid,
        chatId,
        threadId,
        logPath: handle.outPath || handle.logPath,
        exitPath: handle.exitPath,
        command: jobRecord.description || jobRecord.command
      });
    }
    return `${catatanPrioritas ? `${catatanPrioritas}\n` : ""}started background job ${jobId}`;
  }

  // Foreground job-backed wait dengan dukungan pembatalan (/stop) & promoteOnTimeout
  const deadline = Date.now() + effectiveTimeoutMs;
  while (!fs.existsSync(handle.exitPath) && Date.now() < deadline) {
    if (typeof shouldAbort === "function" && shouldAbort()) {
      killJobInternal(sid, jobId, jobRecord);
      const outSnap = readSliceFromOffset(handle.outPath, 0).text;
      const errSnap = readSliceFromOffset(handle.errPath, 0).text;
      cleanupTempJobFiles(sid, jobId);
      const outCap = capStreamTail(outSnap);
      const errCap = capStreamTail(errSnap);
      return formatDshBashOutput({
        stdout: outCap.text,
        stderr: errCap.text,
        exitCode: 130,
        stoppedReason: "cancelled by user (/stop)",
        priorityNote: catatanPrioritas
      });
    }
    await new Promise((r) => setTimeout(r, 60));
  }

  // Jika masih jalan saat batas waktu habis -> promote ke background job tanpa membunuh proses!
  if (!fs.existsSync(handle.exitPath)) {
    const outRead = readSliceFromOffset(handle.outPath, 0);
    const errRead = readSliceFromOffset(handle.errPath, 0);

    if (promoteEnabled) {
      jobRecord.outOffset = outRead.nextOffset;
      jobRecord.errOffset = errRead.nextOffset;
      backgroundJobs.set(jobId, jobRecord);
      if (!_localExecForTest) {
        startTerminalStream(jobId, {
          sessionId: sid,
          chatId,
          threadId,
          logPath: handle.outPath || handle.logPath,
          exitPath: handle.exitPath,
          command: jobRecord.description || jobRecord.command
        });
      }
      const outCap = capStreamTail(outRead.text);
      const errCap = capStreamTail(errRead.text);
      const truncated = outCap.truncated || errCap.truncated;
      const spillPath = truncated ? writeBashSpillFile(sid, jobId, outRead.text, errRead.text) : null;
      return formatDshBashOutput({
        stdout: outCap.text,
        stderr: errCap.text,
        truncated,
        spillPath,
        promotedJobId: jobId,
        timedOutMs: effectiveTimeoutMs,
        priorityNote: catatanPrioritas,
        sessionId: sid
      });
    }

    killJobInternal(sid, jobId, jobRecord);
    cleanupTempJobFiles(sid, jobId);
    const outCap = capStreamTail(outRead.text);
    const errCap = capStreamTail(errRead.text);
    return formatDshBashOutput({
      stdout: outCap.text,
      stderr: errCap.text,
      exitCode: "null",
      timedOutMs: effectiveTimeoutMs,
      priorityNote: catatanPrioritas,
      sessionId: sid
    });
  }

  // Selesai tepat waktu di foreground: baca hasil utuh, bersihkan file job sementara
  const rawExit = tailFile(handle.exitPath, 32).trim();
  const exitCode = rawExit !== "" ? rawExit : "0";
  const fullOut = readSliceFromOffset(handle.outPath, 0).text;
  const fullErr = readSliceFromOffset(handle.errPath, 0).text;

  const outCap = capStreamTail(fullOut);
  const errCap = capStreamTail(fullErr);
  const truncated = outCap.truncated || errCap.truncated;
  const spillPath = truncated ? writeBashSpillFile(sid, jobId, fullOut, fullErr) : null;

  cleanupTempJobFiles(sid, jobId);

  return formatDshBashOutput({
    stdout: outCap.text,
    stderr: errCap.text,
    exitCode,
    truncated,
    spillPath,
    priorityNote: catatanPrioritas,
    sessionId: sid
  });
}

/**
 * Tool: job_output (`dsh-tool-jobs` parity)
 * Membaca output inkremental (hanya byte baru sejak pembacaan terakhir) dari job background,
 * dengan opsi `wait: true` untuk menunggu hingga selesai atau timeout.
 */
async function toolJobOutput({
  job_id,
  wait = false,
  timeoutMs,
  timeout_ms,
  timeout_seconds,
  sessionId,
  shouldAbort = null
}) {
  pruneBackgroundJobs();
  const sid = String(sessionId || "default");
  const cleanId = String(job_id || "").trim();
  if (!cleanId) {
    return "❌ Error: invalid arguments: job_id must be a non-empty string";
  }

  const sessionJobs = [...backgroundJobs.entries()].filter(([, j]) => j.sessionId === sid);
  const job = backgroundJobs.get(cleanId);
  if (!job || job.sessionId !== sid) {
    return `❌ Error: unknown job "${cleanId}". Known jobs in this session: ${sessionJobs.map(([id]) => id).join(", ") || "(none)"}`;
  }

  if (wait && !fs.existsSync(job.exitPath)) {
    const rawWaitMs =
      timeoutMs !== undefined
        ? Number(timeoutMs)
        : timeout_ms !== undefined
          ? Number(timeout_ms)
          : timeout_seconds !== undefined
            ? Number(timeout_seconds) * 1000
            : 60_000;
    const boundedWaitMs = Math.min(Math.max(Number.isFinite(rawWaitMs) ? rawWaitMs : 60_000, 200), DSH_BASH_MAX_TIMEOUT_MS);
    const start = Date.now();
    while (!fs.existsSync(job.exitPath) && Date.now() - start < boundedWaitMs) {
      if (typeof shouldAbort === "function" && shouldAbort()) {
        return `[stopped: waiting for ${cleanId} cancelled by user (/stop)]\n[status: running]`;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  const finished = fs.existsSync(job.exitPath);
  const exitCode = finished ? tailFile(job.exitPath, 32).trim() || "0" : null;

  let newStdout = "";
  let newStderr = "";

  if (job.outPath && fs.existsSync(job.outPath)) {
    const outSlice = readSliceFromOffset(job.outPath, job.outOffset || 0);
    job.outOffset = outSlice.nextOffset;
    newStdout = outSlice.text;
  } else if (job.logPath && fs.existsSync(job.logPath)) {
    const logSlice = readSliceFromOffset(job.logPath, job.outOffset || 0);
    job.outOffset = logSlice.nextOffset;
    newStdout = logSlice.text;
  }

  if (job.errPath && fs.existsSync(job.errPath)) {
    const errSlice = readSliceFromOffset(job.errPath, job.errOffset || 0);
    job.errOffset = errSlice.nextOffset;
    newStderr = errSlice.text;
  }

  const outCap = capStreamTail(newStdout);
  const errCap = capStreamTail(newStderr);
  const truncated = outCap.truncated || errCap.truncated;
  const spillPath = truncated ? writeBashSpillFile(sid, `${cleanId}_chunk`, newStdout, newStderr) : null;

  const lines = [];
  if (outCap.text.trimEnd()) lines.push(outCap.text.trimEnd());
  if (errCap.text.trimEnd()) lines.push(`[stderr]\n${errCap.text.trimEnd()}`);
  if (lines.length === 0) lines.push("(no new output)");
  if (truncated) lines.push(`[output truncated; full output: ${spillPath || "(unavailable)"}]`);

  const elapsedSec = ((Date.now() - job.startedAt) / 1000).toFixed(1);
  if (!finished) {
    lines.push(`[status: running | elapsed: ${elapsedSec}s]`);
  } else if (job.killed) {
    lines.push(`[status: killed | exit code: ${exitCode}]`);
  } else {
    lines.push(`[status: ${exitCode === "0" ? "completed" : "failed"} | exit code: ${exitCode}]`);
  }

  return toSandboxPath(lines.join("\n"), sid);
}

/**
 * Tool: job_list (`dsh-tool-jobs` parity)
 */
async function toolJobList({ sessionId }) {
  pruneBackgroundJobs();
  const sid = String(sessionId || "default");
  const sessionJobs = [...backgroundJobs.entries()].filter(([, j]) => j.sessionId === sid);
  if (sessionJobs.length === 0) {
    return "No background jobs in this session.";
  }

  const rows = sessionJobs.map(([id, job]) => {
    const done = fs.existsSync(job.exitPath);
    const code = done ? tailFile(job.exitPath, 16).trim() || "0" : null;
    const status = !done ? "running" : job.killed ? `killed (exit ${code})` : code === "0" ? "completed (exit 0)" : `failed (exit ${code})`;
    const elapsed = `${Math.round((Date.now() - job.startedAt) / 1000)}s`;
    const label = job.description ? `${job.description} — ${job.command}` : job.command;
    return `- ${id} [${status}, ${elapsed}, cwd=${job.cwd || "/workspace"}]: ${label}`;
  });

  return `Background jobs (${rows.length}):\n${rows.join("\n")}`;
}

/**
 * Tool: job_kill (`dsh-tool-jobs` parity)
 */
async function toolJobKill({ job_id, sessionId }) {
  pruneBackgroundJobs();
  const sid = String(sessionId || "default");
  const cleanId = String(job_id || "").trim();
  if (!cleanId) {
    return "❌ Error: invalid arguments: job_id must be a non-empty string";
  }

  const job = backgroundJobs.get(cleanId);
  if (!job || job.sessionId !== sid) {
    return `❌ Error: unknown job "${cleanId}".`;
  }

  if (fs.existsSync(job.exitPath)) {
    const code = tailFile(job.exitPath, 16).trim() || "0";
    return `job ${cleanId} already finished (exit code: ${code})`;
  }

  job.killed = true;
  killJobInternal(sid, cleanId, job);
  return `stopped background job ${cleanId}`;
}

/**
 * Tool: run_command (kompatibilitas skema lama)
 */
async function toolRunCommand({ command, cwd, workdir, sessionId, background, run_in_background, chatId, threadId, shouldAbort = null }) {
  if (!command || typeof command !== "string") {
    return "❌ Parameter 'command' wajib berupa string.";
  }

  const sandboxCommand = toSandboxPath(command, sessionId);
  const effectiveCwd = workdir || cwd || "/workspace";
  const isBg = Boolean(background ?? run_in_background);
  const lowPriority = lowPriorityFor(command);
  const catatanPrioritas = lowPriority
    ? (() => {
        const q = getRenderQueueStatus();
        return `⚡ Render video #${q.jobId} masih berjalan (sisa ±${Math.max(1, Math.round(q.remainingSec / 60))} menit) — perintah berat ini kujalankan dengan prioritas CPU rendah.\n`;
      })()
    : "";

  if (isBg) {
    pruneBackgroundJobs();
    const sid = String(sessionId || "default");
    const jobId = `bg${++bgCounter}`;
    try {
      const { logPath, exitPath } = startBackgroundInSandbox(sid, sandboxCommand, jobId, {
        cwd: effectiveCwd,
        lowPriority
      });
      backgroundJobs.set(jobId, {
        sessionId: sid,
        logPath,
        outPath: null,
        errPath: null,
        exitPath,
        startedAt: Date.now(),
        command: toHostPathPreview(command),
        description: "",
        cwd: effectiveCwd,
        outOffset: 0,
        errOffset: 0,
        killed: false,
        localPid: null
      });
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
        `• Cek hasil dengan job_output / check_command_output, atau tunggu sekali jalan dengan wait_command_output({"job_id":"${jobId}"})\n` +
        `• Log: /workspace/.bg/${jobId}.log\n` +
        `Lanjutkan pekerjaan lain, jangan tidur dengan sleep.`
      );
    } catch (err) {
      return `❌ Gagal memulai job background: ${err.message}`;
    }
  }

  const isInstallCmd = /\b(apt-get|apt|npm|pnpm|yarn|pip|pip3|cargo)\s+install\b/i.test(command);
  const timeoutMs = isInstallCmd ? 300_000 : 120_000;

  try {
    const sid = sessionId || "default";
    const output = await execInSandboxAsync(sid, sandboxCommand, {
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      cwd: effectiveCwd,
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
        `Tips: Gunakan tool 'bash' (otomatis promote ke background saat timeout tanpa memutus proses) atau set {"background": true}.`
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
  const outTail = job.outPath && fs.existsSync(job.outPath) ? tailFile(job.outPath).trim() : tailFile(job.logPath).trim();
  const errTail = job.errPath && fs.existsSync(job.errPath) ? tailFile(job.errPath, 4096).trim() : "";
  const combinedTail = [outTail, errTail ? `[stderr]\n${errTail}` : ""].filter(Boolean).join("\n");
  const header = !finished
    ? `🌙 Job ${job_id} MASIH BERJALAN (${Math.round((Date.now() - job.startedAt) / 1000)} detik)`
    : exitCode === "0"
      ? `✅ Job ${job_id} selesai (exit 0)`
      : `❌ Job ${job_id} selesai dengan error (exit ${exitCode})`;

  return truncate(
    `${header}\n• Perintah: ${job.command}\n` +
      `• Output terakhir:\n${combinedTail || "(belum ada output)"}\n` +
      (finished ? "" : "\nJangan cek berulang — lanjutkan pekerjaan lain atau gunakan job_output({\"job_id\":\"" + job_id + "\",\"wait\":true}).")
  );
}

/**
 * Tool: wait_command_output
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
      `Panggil lagi wait_command_output / job_output dengan timeout lebih panjang.`
    );
  }
  return toolCheckCommandOutput({ job_id, sessionId: sid });
}

/**
 * Tool: run_code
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
        "Untuk pekerjaan panjang, simpan skrip ke file lalu jalankan bash dengan {\"run_in_background\": true}."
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
  toolBash,
  toolJobOutput,
  toolJobList,
  toolJobKill,
  toolRunCommand,
  toolCheckCommandOutput,
  toolWaitCommandOutput,
  toolRunCode,
  hasActiveBackgroundJobs,
  clearBackgroundJobsForSession,
  getBackgroundJobSnapshots
};
