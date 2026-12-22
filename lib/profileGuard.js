/**
 * lib/profileGuard.js — Detektor Profil Instalasi (Lite vs Full), Guard Ramah Fitur Full-Only,
 * serta Runner Upgrade Langsung ke Profil Full dari Bot Telegram (`/upgradefull`).
 */

const fs = require("fs");
const path = require("path");
const { execFileSync, spawn } = require("child_process");

const ROOT_DIR = path.join(__dirname, "..");

/** Cek cepat apakah binary tersedia di PATH tanpa spawn shell. */
function hasBinary(cmdName) {
  if (!cmdName) return false;
  if (path.isAbsolute(cmdName)) {
    try {
      fs.accessSync(cmdName, fs.constants.X_OK);
      return true;
    } catch (_) {
      return false;
    }
  }
  const dirs = String(process.env.PATH || "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin").split(":");
  for (const d of dirs) {
    if (!d) continue;
    try {
      fs.accessSync(path.join(d, cmdName), fs.constants.X_OK);
      return true;
    } catch (_) {}
  }
  return false;
}

/**
 * Membaca profil instalasi aktif server (`"lite"` atau `"full"`).
 * Prioritas: `overrideProfile` -> env `NROZ_PROFILE` -> file `.nroz-profile` -> default `"full"`.
 */
function getInstallProfile({ rootDir = ROOT_DIR, overrideProfile = null } = {}) {
  const explicit = String(overrideProfile || process.env.NROZ_PROFILE || "").trim().toLowerCase();
  if (explicit === "lite" || explicit === "full") return explicit;

  try {
    const profFile = path.join(rootDir, ".nroz-profile");
    if (fs.existsSync(profFile)) {
      const val = fs.readFileSync(profFile, "utf-8").trim().toLowerCase();
      if (val === "lite" || val === "full") return val;
    }
  } catch (_) {}

  return "full";
}

function isLiteProfile(opts = {}) {
  return getInstallProfile(opts) === "lite";
}

/**
 * Pesan ramah seragam untuk seluruh fitur yang hanya tersedia pada profil Full.
 */
function formatLiteUpgradeNotice(featureName, { extraHint = "" } = {}) {
  const base =
    `Fitur ${featureName} memerlukan profil Full (server saat ini memakai profil Lite). ` +
    `Jalankan \`nroz upgrade-full\` di server, atau Owner dapat menjalankan \`/upgradefull\` langsung dari bot ini.`;
  return extraHint ? `${base}\n${extraHint}` : base;
}

/**
 * Memeriksa apakah Docker image `nroz-sandbox:latest` saat ini berlabel profil Lite.
 */
function isSandboxImageLite() {
  try {
    const prof = execFileSync(
      "docker",
      ["image", "inspect", "-f", '{{index .Config.Labels "nroz.image.profile"}}', "nroz-sandbox:latest"],
      { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 3000 }
    ).trim().toLowerCase();
    return prof === "lite";
  } catch (_) {
    return false;
  }
}

/**
 * Pemeriksaan kesiapan fitur Full-only.
 * @param {"desktop"|"remotion"|"voice_transcribe"|"voice_tts"|"media_download"} feature
 * @returns {{ ready: boolean, reason?: string }}
 */
function checkFeatureReady(feature, opts = {}) {
  const rootDir = opts.rootDir || ROOT_DIR;
  const lite = isLiteProfile({ rootDir, overrideProfile: opts.overrideProfile });

  if (feature === "desktop") {
    const sandboxLite = opts.sandboxImageLite !== undefined ? opts.sandboxImageLite : isSandboxImageLite();
    if (lite || sandboxLite) {
      return {
        ready: false,
        reason: formatLiteUpgradeNotice("Live Desktop (noVNC & Browser GUI)")
      };
    }
    return { ready: true };
  }

  if (feature === "remotion") {
    const remotionDir = opts.remotionDir || path.join(rootDir, "remotion-engine");
    const cliBin = path.join(remotionDir, "node_modules", ".bin", "remotion");
    const pkgDir = path.join(remotionDir, "node_modules", "remotion");
    if (!fs.existsSync(cliBin) && !fs.existsSync(pkgDir)) {
      return {
        ready: false,
        reason: formatLiteUpgradeNotice("Remotion Video Creator")
      };
    }
    return { ready: true };
  }

  if (feature === "voice_transcribe") {
    const pyBin = opts.voicePythonBin || "/opt/voice-env/bin/python3";
    if (!fs.existsSync(pyBin)) {
      return {
        ready: false,
        reason: formatLiteUpgradeNotice("Voice Note Transcriber (Faster-Whisper)")
      };
    }
    return { ready: true };
  }

  if (feature === "voice_tts") {
    const ttsBin = opts.edgeTtsBin || "/opt/voice-env/bin/edge-tts";
    const ffmpegOk = opts.hasFfmpeg !== undefined ? opts.hasFfmpeg : hasBinary("ffmpeg");
    if ((lite && !fs.existsSync(ttsBin)) || !ffmpegOk) {
      return {
        ready: false,
        reason: formatLiteUpgradeNotice("Voice Note TTS (Edge Neural TTS + FFmpeg)")
      };
    }
    return { ready: true };
  }

  if (feature === "media_download") {
    const ytOk = opts.hasYtDlp !== undefined ? opts.hasYtDlp : hasBinary("yt-dlp");
    if (!ytOk) {
      return {
        ready: false,
        reason: formatLiteUpgradeNotice("Media Downloader (yt-dlp & FFmpeg)")
      };
    }
    return { ready: true };
  }

  return { ready: true };
}

/** Cek apakah proses bot punya hak akses root/sudo non-interaktif untuk menjalankan setup-vps.sh --full. */
function canRunUpgradeFromBot() {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    return { allowed: true, useSudo: false };
  }
  try {
    execFileSync("sudo", ["-n", "true"], { stdio: "ignore", timeout: 2500 });
    return { allowed: true, useSudo: true };
  } catch (_) {
    return {
      allowed: false,
      useSudo: false,
      reason:
        "Proses bot tidak berjalan sebagai root/sudo non-interaktif. Jalankan `nroz upgrade-full` langsung di terminal server."
    };
  }
}

let activeUpgrade = null; // { startedAt, stage, logPath, pid }

function getActiveUpgradeState() {
  return activeUpgrade ? { ...activeUpgrade } : null;
}

/**
 * Menjalankan `scripts/setup-vps.sh --full --skip-start` di latar belakang dan melaporkan tiap tahap `==>`.
 * `pm2 reload` TIDAK dijalankan oleh setup-vps.sh melainkan dijadwalkan detached setelah pesan selesai terkirim.
 */
function startFullUpgradeJob({ rootDir = ROOT_DIR, onStage = null, onDone = null } = {}) {
  if (activeUpgrade) {
    return { started: false, reason: "Proses upgrade ke profil Full sedang berjalan." };
  }
  const setupScript = path.join(rootDir, "scripts", "setup-vps.sh");
  if (!fs.existsSync(setupScript)) {
    return { started: false, reason: "Skrip scripts/setup-vps.sh tidak ditemukan di server." };
  }
  const perm = canRunUpgradeFromBot();
  if (!perm.allowed) {
    return { started: false, reason: perm.reason };
  }

  const logPath = path.join(rootDir, "upgrade-full.log");
  const logStream = fs.createWriteStream(logPath, { flags: "w" });
  const cmd = perm.useSudo ? "sudo" : "bash";
  const args = perm.useSudo
    ? ["-n", "bash", setupScript, "--full", "--skip-start"]
    : [setupScript, "--full", "--skip-start"];

  const child = spawn(cmd, args, {
    cwd: rootDir,
    env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" },
    stdio: ["ignore", "pipe", "pipe"]
  });

  activeUpgrade = {
    startedAt: Date.now(),
    stage: "Memulai setup-vps.sh --full",
    logPath,
    pid: child.pid
  };

  let tailLines = [];
  let buf = "";
  const pushText = (chunk) => {
    const str = String(chunk || "");
    logStream.write(str);
    buf += str;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const rawLine of lines) {
      const clean = rawLine.replace(/\x1b\[[0-9;]*m/g, "").trim();
      if (!clean) continue;
      tailLines.push(clean);
      if (tailLines.length > 25) tailLines = tailLines.slice(-25);
      if (clean.startsWith("==>")) {
        const stageText = clean.replace(/^==>\s*/, "").trim();
        if (activeUpgrade) activeUpgrade.stage = stageText;
        if (typeof onStage === "function") {
          try {
            onStage(stageText);
          } catch (_) {}
        }
      }
    }
  };

  child.stdout.on("data", pushText);
  child.stderr.on("data", pushText);

  child.on("error", (err) => {
    const elapsedSec = activeUpgrade ? Math.round((Date.now() - activeUpgrade.startedAt) / 1000) : 0;
    activeUpgrade = null;
    try { logStream.end(); } catch (_) {}
    if (typeof onDone === "function") {
      onDone({ ok: false, code: -1, elapsedSec, logPath, error: err.message, tail: tailLines.slice(-8) });
    }
  });

  child.on("close", (code) => {
    const elapsedSec = activeUpgrade ? Math.round((Date.now() - activeUpgrade.startedAt) / 1000) : 0;
    activeUpgrade = null;
    try { logStream.end(); } catch (_) {}
    if (typeof onDone === "function") {
      onDone({
        ok: code === 0,
        code,
        elapsedSec,
        logPath,
        tail: tailLines.slice(-10)
      });
    }
  });

  return { started: true, pid: child.pid, logPath };
}

/**
 * Menjadwalkan `pm2 reload` secara detached 2 detik setelah pesan selesai dikirim ke Telegram
 * agar bot memuat ulang profil Full baru tanpa memutus pengiriman pesan laporan.
 */
function scheduleDetachedPm2Reload() {
  try {
    const script =
      'sleep 2; for app in nroz nroz-bot; do if pm2 describe "$app" >/dev/null 2>&1; then pm2 reload "$app" --update-env >/dev/null 2>&1; exit 0; fi; done';
    const child = spawn("bash", ["-c", script], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  hasBinary,
  getInstallProfile,
  isLiteProfile,
  isSandboxImageLite,
  formatLiteUpgradeNotice,
  checkFeatureReady,
  canRunUpgradeFromBot,
  getActiveUpgradeState,
  startFullUpgradeJob,
  scheduleDetachedPm2Reload
};
