/**
 * tools/processSession.js — Interactive PTY Process Registry (ala Hermes `process_registry_*.py` & Codex PTY)
 *
 * Memungkinkan AI menjalankan sesi terminal interaktif berbasis Pseudo-Terminal (PTY) asli:
 *   - `start`: jalankan proses di dalam PTY (`pty1`, `pty2`, ...), tangkap output awal, & deteksi otomatis
 *     jika CLI sedang berhenti menunggu input (`awaiting_input`, mis. `[y/N]`, `Password:`, `OTP:`, `? `, `> `).
 *   - `write` (`send_stdin`): ketik balasan teks / tombol kontrol (`ctrl+c`, `ctrl+d`, `enter`, `tab`, `y`) ke stdin PTY!
 *   - `poll`: baca output terbaru tanpa mengirim input.
 *   - `list`: daftar semua sesi PTY milik sesi chat ini.
 *   - `kill`: hentikan proses PTY secara bersih.
 */

const { spawn } = require("child_process");
const { ensureSandboxAsync, toSandboxCwd, getSafeSessionId } = require("../sandboxManager.js");
const { truncateWithSpill, toSandboxPath } = require("./common");

const ptySessions = new Map(); // ptyId -> sessionObj
const MAX_ACTIVE_PTY_PER_SESSION = Number(process.env.MAX_PTY_PER_SESSION) || 5;

function killAllPtySessions() {
  for (const [id, entry] of ptySessions.entries()) {
    try {
      if (!entry.exited && entry.child) {
        try { entry.child.stdin.write("__NROZ_SIGINT__\n"); } catch (_) {}
        try { entry.child.kill("SIGKILL"); } catch (_) {}
      }
    } catch (_) {}
    ptySessions.delete(id);
  }
}
let ptyCounter = 0;
const PTY_IDLE_TTL_MS = 2 * 3600 * 1000; // Bersihkan sesi selesai > 2 jam
const MAX_BUFFER_CHARS = 120_000;

/** Hapus kode warna/kontrol ANSI yang mengganggu pembacaan LLM namun pertahankan baris baru. */
function stripAnsi(str) {
  return String(str || "")
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1B\][^\x07]*(\x07|\x1B\\)/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/**
 * Heuristik pendeteksi prompt interaktif ala Hermes (`process_registry_awaiting.py`):
 * Mendeteksi ketika baris terakhir belum diakhiri newline (atau berupa pertanyaan konfirmasi)
 * dan output sudah diam beberapa ratus milidetik karena proses menunggu stdin.
 */
const AWAITING_PROMPT_RE =
  /(\[[yY]\/[nN]\]|\[[nN]\/[yY]\]|\(yes\/no(?:\/\[fingerprint\])?\)|password\s*:|passphrase.*:|enter\s+(?:code|otp|token|key|choice|selection|number|email|username).*[:?]|continue\s*\?|proceed\s*\?|overwrite\s*\?|select\s+an?\s+option|[?>:$#%]\s*)$/i;

function detectAwaitingInput(cleanBuf, exited, lastChunkAt) {
  if (exited) return false;
  if (!cleanBuf) return false;
  const tail = cleanBuf.slice(-300);
  const lastLine = tail.split("\n").pop() || "";
  if (!lastLine.trim()) return false;
  const quietMs = Date.now() - lastChunkAt;
  if (AWAITING_PROMPT_RE.test(lastLine.trim()) && quietMs >= 200) return true;
  if (!cleanBuf.endsWith("\n") && quietMs >= 450 && lastLine.trim().length <= 120) return true;
  return false;
}

/** Script Python minimalis untuk membungkus command di dalam PTY Linux asli (80x24 -> 120x36). */
const PYTHON_PTY_BRIDGE = `
import os, pty, sys, select, signal, struct, fcntl, termios

cmd = sys.argv[1]
pid, master_fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp("bash", ["bash", "-lc", cmd])

try:
    winsize = struct.pack("HHHH", 36, 120, 0, 0)
    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, winsize)
except Exception:
    pass

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
open_stdin = True

while True:
    watch = [master_fd] + ([stdin_fd] if open_stdin else [])
    try:
        r, _, _ = select.select(watch, [], [], 0.2)
    except Exception:
        break
    if master_fd in r:
        try:
            data = os.read(master_fd, 4096)
            if not data:
                break
            os.write(stdout_fd, data)
        except OSError:
            break
    if open_stdin and stdin_fd in r:
        try:
            inp = os.read(stdin_fd, 4096)
            if not inp:
                open_stdin = False
            else:
                if inp == b"__NROZ_SIGINT__\\n":
                    os.kill(pid, signal.SIGINT)
                elif inp == b"__NROZ_EOF__\\n":
                    os.write(master_fd, b"\\x04")
                else:
                    os.write(master_fd, inp)
        except OSError:
            open_stdin = False

_, status = os.waitpid(pid, 0)
code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 1
sys.exit(code)
`.trim();

function pruneOldPtySessions() {
  const now = Date.now();
  for (const [id, s] of ptySessions.entries()) {
    if (s.exited && now - (s.endedAt || s.startedAt) > PTY_IDLE_TTL_MS) {
      ptySessions.delete(id);
    }
  }
}

function hasActivePtySessions(sessionId) {
  const safe = getSafeSessionId(sessionId);
  for (const s of ptySessions.values()) {
    if (s.safeSessionId === safe && !s.exited) return true;
  }
  return false;
}

function waitForOutputWindow(entry, yieldMs = 1500) {
  const maxWait = Math.min(Math.max(Number(yieldMs) || 1500, 150), 30_000);
  const start = Date.now();
  return new Promise((resolve) => {
    const check = () => {
      const elapsed = Date.now() - start;
      const clean = stripAnsi(entry.unreadBuffer || entry.fullBuffer);
      if (entry.exited) return resolve();
      if (elapsed >= maxWait) return resolve();
      if (elapsed >= 350 && detectAwaitingInput(clean, entry.exited, entry.lastChunkAt)) {
        return resolve();
      }
      setTimeout(check, 100);
    };
    setTimeout(check, Math.min(180, maxWait));
  });
}

function drainFormattedStatus(entry, sessionId) {
  const rawChunk = stripAnsi(entry.unreadBuffer);
  entry.unreadBuffer = "";
  const fullClean = stripAnsi(entry.fullBuffer);
  const awaiting = detectAwaitingInput(fullClean, entry.exited, entry.lastChunkAt);

  const stateLabel = entry.exited
    ? `⏹️ Selesai (exit code ${entry.exitCode ?? 0})`
    : awaiting
    ? `⌨️ MENUNGGU INPUT STDIN (proses berhenti pada prompt — kirim balasan via action='write')`
    : `🟢 Berjalan`;

  const displayBody = rawChunk || "(Tidak ada output baru sejak pembacaan terakhir)";
  const body = truncateWithSpill(displayBody, { sessionId, label: entry.id, limit: 5000 });

  return (
    `🖥️ [PTY ${entry.id}] Status: ${stateLabel}\n` +
    `• Perintah: ${entry.commandPreview}\n\n` +
    `${body}`
  );
}

const SPECIAL_KEYS = {
  "ctrl+c": "__NROZ_SIGINT__\n",
  "sigint": "__NROZ_SIGINT__\n",
  "ctrl+d": "__NROZ_EOF__\n",
  "eof": "__NROZ_EOF__\n",
  "enter": "\n",
  "return": "\n",
  "tab": "\t",
  "escape": "\x1b",
  "esc": "\x1b",
  "up": "\x1b[A",
  "down": "\x1b[B",
  "right": "\x1b[C",
  "left": "\x1b[D"
};

async function toolProcessSession(args = {}) {
  pruneOldPtySessions();
  const action = String(args.action || "").trim().toLowerCase();
  const sessionId = String(args.sessionId || "default");
  const safeSid = getSafeSessionId(sessionId);

  if (!action) {
    return "❌ Parameter 'action' wajib diisi: 'start', 'write', 'poll', 'list', atau 'kill'.";
  }

  if (action === "list") {
    const list = Array.from(ptySessions.values()).filter((s) => s.safeSessionId === safeSid);
    if (list.length === 0) return "ℹ️ Tidak ada sesi terminal interaktif (PTY) pada sesi ini.";
    return (
      `🖥️ Daftar Sesi PTY (${list.length}):\n` +
      list
        .map((s) => {
          const st = s.exited ? `exited (${s.exitCode ?? 0})` : "running";
          return `• ${s.id} [${st}] — ${s.commandPreview}`;
        })
        .join("\n")
    );
  }

  if (action === "start") {
    const command = String(args.command || "").trim();
    if (!command) return "❌ Parameter 'command' wajib diisi untuk action='start'.";

    const activeCount = Array.from(ptySessions.values()).filter(
      (s) => s.safeSessionId === safeSid && !s.exited
    ).length;
    if (activeCount >= MAX_ACTIVE_PTY_PER_SESSION) {
      return `⛔ Batas maksimal ${MAX_ACTIVE_PTY_PER_SESSION} sesi PTY aktif per sesi tercapai. Hentikan salah satu sesi lama lewat process_session(action='kill', pty_id='...') terlebih dahulu.`;
    }

    const id = `pty${++ptyCounter}`;
    let child;

    if (args._localExecForTest) {
      // Mode uji unit lokal tanpa daemon Docker
      child = spawn("python3", ["-u", "-c", PYTHON_PTY_BRIDGE, command], {
        cwd: args.cwd || process.cwd(),
        stdio: ["pipe", "pipe", "pipe"]
      });
    } else {
      const containerName = await ensureSandboxAsync(sessionId);
      const sbCwd = toSandboxCwd(args.cwd || "/workspace");
      const sbCmd = toSandboxPath(command, sessionId);
      child = spawn(
        "docker",
        [
          "exec",
          "-i",
          "-w",
          sbCwd,
          "-e",
          "PATH=/root/.local/bin:/opt/shared/bin:/opt/shared/pyuser/bin:/opt/shared/npm/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
          containerName,
          "python3",
          "-u",
          "-c",
          PYTHON_PTY_BRIDGE,
          sbCmd
        ],
        { stdio: ["pipe", "pipe", "pipe"] }
      );
    }

    const entry = {
      id,
      sessionId,
      safeSessionId: safeSid,
      commandPreview: command.slice(0, 120),
      child,
      fullBuffer: "",
      unreadBuffer: "",
      startedAt: Date.now(),
      lastChunkAt: Date.now(),
      endedAt: null,
      exited: false,
      exitCode: null
    };

    const appendChunk = (chunk) => {
      const txt = chunk.toString("utf-8");
      entry.lastChunkAt = Date.now();
      entry.unreadBuffer += txt;
      entry.fullBuffer += txt;
      if (entry.fullBuffer.length > MAX_BUFFER_CHARS) {
        entry.fullBuffer = entry.fullBuffer.slice(-MAX_BUFFER_CHARS);
      }
    };

    child.stdout.on("data", appendChunk);
    child.stderr.on("data", appendChunk);
    child.stdin.on("error", () => {});
    child.on("close", (code) => {
      entry.exited = true;
      entry.exitCode = code ?? 0;
      entry.endedAt = Date.now();
    });
    child.on("error", (err) => {
      appendChunk(`\n[PTY Error: ${err.message}]\n`);
      entry.exited = true;
      entry.exitCode = 1;
      entry.endedAt = Date.now();
    });

    ptySessions.set(id, entry);
    await waitForOutputWindow(entry, args.yield_ms ?? 1500);
    return drainFormattedStatus(entry, sessionId);
  }

  const ptyId = String(args.pty_id || args.id || "").trim();
  if (!ptyId) return "❌ Parameter 'pty_id' (misal 'pty1') wajib diisi.";
  const entry = ptySessions.get(ptyId);
  if (!entry || entry.safeSessionId !== safeSid) {
    return `❌ Sesi PTY '${ptyId}' tidak ditemukan di sesi ini.`;
  }

  if (action === "poll" || action === "read") {
    if (!entry.exited) {
      await waitForOutputWindow(entry, args.yield_ms ?? 2000);
    }
    return drainFormattedStatus(entry, sessionId);
  }

  if (action === "write" || action === "send_stdin") {
    if (entry.exited) {
      return `⚠️ Sesi PTY '${ptyId}' sudah berhenti (exit code ${entry.exitCode ?? 0}).\n` + drainFormattedStatus(entry, sessionId);
    }
    const specialKey = args.key ? SPECIAL_KEYS[String(args.key).toLowerCase().trim()] : null;
    let payload = "";
    if (specialKey) {
      payload = specialKey;
    } else {
      const rawInput = args.input !== undefined ? String(args.input) : "";
      const pressEnter = args.press_enter !== false;
      payload = pressEnter && !rawInput.endsWith("\n") ? `${rawInput}\n` : rawInput;
    }

    try {
      entry.child.stdin.write(payload);
    } catch (err) {
      return `❌ Gagal mengirim input ke ${ptyId}: ${err.message}`;
    }

    await waitForOutputWindow(entry, args.yield_ms ?? 1500);
    return drainFormattedStatus(entry, sessionId);
  }

  if (action === "kill" || action === "stop") {
    if (!entry.exited) {
      try {
        entry.child.stdin.write("__NROZ_SIGINT__\n");
      } catch (_) {}
      setTimeout(() => {
        try {
          if (!entry.exited) entry.child.kill("SIGKILL");
        } catch (_) {}
      }, 400);
      await waitForOutputWindow(entry, 600);
    }
    ptySessions.delete(ptyId);
    return `🛑 Sesi PTY '${ptyId}' (${entry.commandPreview}) telah dihentikan.`;
  }

  return `❌ Action '${action}' tidak dikenal. Gunakan: start, write, poll, list, atau kill.`;
}

module.exports = {
  toolProcessSession,
  hasActivePtySessions,
  killAllPtySessions,
  stripAnsi,
  detectAwaitingInput
};
