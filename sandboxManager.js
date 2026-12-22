/**
 * sandboxManager.js — Pengelola Persistent Docker Sandbox Generasi v3 (Unified Browser + Golden Image)
 *
 * Fitur utama:
 * - Golden Base Image (`nroz-sandbox:latest`, label `nroz.image.v=3`):
 *   • Python 3.12 + ekosistem data/PDF/Office/API lengkap, Node.js 22 (npm, pnpm, yarn, tsx, typescript, playwright-core),
 *     ffmpeg, imagemagick, pandoc, tesseract-ocr (eng+ind), sqlite3, ripgrep, fd, jq, Blender 4.2, & `/opt/templates/`.
 *   • Unified Virtual Desktop GUI (`Xvfb :99`, `Fluxbox`, `x11vnc`, `noVNC`, `Chromium` + `browser-cli` + `xdg-open`)
 *     langsung di DALAM container sandbox sehingga sesi web noVNC dan terminal CLI 100% satu `localhost`, satu profil,
 *     dan satu filesystem (`/workspace/Downloads` & `/opt/browser-profile`).
 * - Persistent Home (`sandbox-data/homes/<sessionId>:/root`) & Persistent Browser Profile (`sandbox-data/browser-profiles/<sessionId>:/opt/browser-profile`)
 *   agar auth key CLI (`~/.config`, `~/.codex`, `~/.claude`, dll.) dan sesi login web bertahan permanen lintas update container.
 * - Default tanpa auto-sleep (`SANDBOX_IDLE_MINUTES=0` + `--restart unless-stopped`) agar proses `pm2` & browser hidup 24/7.
 * - Shared Cross-Sandbox Layer (`/opt/shared` <- `sandbox-data/shared` di host) dengan `flock` + `sync-shared-apt`.
 */

const { execSync, execFileSync, execFile, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const SANDBOX_IMAGE = (process.env.SANDBOX_IMAGE || "nroz-sandbox:latest").trim();
const FALLBACK_IMAGE = `${SANDBOX_IMAGE.replace(/:[^/:]*$/, "")}:fallback`;
const SANDBOX_SCHEMA_VERSION = "3";
const CONTAINER_PREFIX = "nroz-sandbox-";

const SANDBOX_MEMORY = (process.env.SANDBOX_MEMORY || "2048m").trim();
const SANDBOX_CPUS = (process.env.SANDBOX_CPUS || "2.0").trim();
const SANDBOX_PIDS = (process.env.SANDBOX_PIDS || "512").trim();
const SANDBOX_SHM_SIZE = (process.env.SANDBOX_SHM_SIZE || "1g").trim();
const DEFAULT_IDLE_MINUTES =
  process.env.SANDBOX_IDLE_MINUTES !== undefined && process.env.SANDBOX_IDLE_MINUTES !== ""
    ? Number(process.env.SANDBOX_IDLE_MINUTES)
    : 0;

const WORKSPACE_BASE = path.join(__dirname, "workspace");
const LEGACY_HOST_BROWSER_PROFILE = path.join(WORKSPACE_BASE, ".browser-profile");
const SANDBOX_DATA_BASE = path.join(__dirname, "sandbox-data");
const SHARED_PACKAGES_DIR = path.join(SANDBOX_DATA_BASE, "shared");
const BROWSER_PROFILES_BASE = path.join(SANDBOX_DATA_BASE, "browser-profiles");
const HOMES_BASE = path.join(SANDBOX_DATA_BASE, "homes");
const HOST_PLAYWRIGHT_CACHE = "/root/.cache/ms-playwright";

const SHARED_SUBDIRS = [
  ".locks",
  "bin",
  "pyuser",
  "npm",
  "cache/pip",
  "cache/npm",
  "cache/uv",
  "apt/deb-pool"
];

let sharedDirsInitialized = false;
function ensureSharedDirs() {
  if (sharedDirsInitialized && fs.existsSync(SHARED_PACKAGES_DIR)) return;
  for (const sub of SHARED_SUBDIRS) {
    fs.mkdirSync(path.join(SHARED_PACKAGES_DIR, sub), { recursive: true });
  }
  fs.mkdirSync(BROWSER_PROFILES_BASE, { recursive: true });
  fs.mkdirSync(HOMES_BASE, { recursive: true });
  sharedDirsInitialized = true;
}

function execFileP(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: "utf-8", ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function getSafeSessionId(sessionId) {
  return String(sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_") || "default";
}

function getSessionWorkspace(sessionId) {
  const dir = path.join(WORKSPACE_BASE, getSafeSessionId(sessionId));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Direktori profil Chromium permanen per sesi (`sandbox-data/browser-profiles/<sessionId>`).
 * Jika sesi ini baru pertama kali dibuat dan ada profil lama di `workspace/.browser-profile` (legacy Host),
 * salin otomatis cookies/localStorage/login tanpa file lock/cache besar agar user tidak perlu login ulang!
 */
function getSessionBrowserProfileDir(sessionId) {
  const safe = getSafeSessionId(sessionId);
  const dir = path.join(BROWSER_PROFILES_BASE, safe);
  const defaultSub = path.join(dir, "Default");
  if (!fs.existsSync(defaultSub)) {
    fs.mkdirSync(dir, { recursive: true });
    if (fs.existsSync(path.join(LEGACY_HOST_BROWSER_PROFILE, "Default"))) {
      try {
        const skipNames = new Set([
          "SingletonLock",
          "SingletonCookie",
          "SingletonSocket",
          "Cache",
          "Code Cache",
          "GPUCache",
          "ShaderCache",
          "GrShaderCache",
          "Crashpad"
        ]);
        fs.cpSync(LEGACY_HOST_BROWSER_PROFILE, dir, {
          recursive: true,
          force: false,
          errorOnExist: false,
          filter: (src) => !skipNames.has(path.basename(src))
        });
        console.log(`[Sandbox] Profil browser lama berhasil dimigrasikan otomatis ke sesi '${safe}'.`);
      } catch (err) {
        console.warn(`[Sandbox] Lewati migrasi profil browser lama (${err.message})`);
      }
    }
    fs.mkdirSync(defaultSub, { recursive: true });
  }
  return dir;
}

/**
 * Direktori `/root` permanen per sesi (`sandbox-data/homes/<sessionId>`) agar konfigurasi & auth key CLI
 * (`~/.config`, `~/.codex`, `~/.claude`, `~/.wrangler`, `~/.ssh`, `~/.npmrc`, `~/.gitconfig`) awet lintas update.
 */
function getSessionHomeDir(sessionId) {
  const safe = getSafeSessionId(sessionId);
  const dir = path.join(HOMES_BASE, safe);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function toSandboxCwd(cwd) {
  if (!cwd) return "/workspace";
  if (cwd.includes(WORKSPACE_BASE)) {
    const parts = cwd.split(WORKSPACE_BASE);
    const sub = parts[1] ? parts[1].replace(/^\/[^\/]+/, "") : "";
    return path.posix.join("/workspace", sub || "/");
  }
  return cwd;
}

function getSafeContainerName(sessionId) {
  return `${CONTAINER_PREFIX}${getSafeSessionId(sessionId)}`;
}

// ============================================================
// PELACAK AKTIVITAS & SINKRONISASI PAKET BERSAMA (/opt/shared)
// ============================================================

const lastUsed = new Map(); // safeSessionId -> timestamp ms
const sandboxPending = new Map(); // safeSessionId -> Promise<containerName>
const syncedAptMtime = new Map(); // containerName -> mtimeMs
let imageBuildPromise = null;
/** TTL cache status container running agar setiap tool `bash` tidak memicu `docker inspect` ulang (default 5 menit). */
const SANDBOX_VERIFY_TTL_MS = Math.max(
  0,
  process.env.SANDBOX_VERIFY_TTL_MS !== undefined && process.env.SANDBOX_VERIFY_TTL_MS !== ""
    ? Number(process.env.SANDBOX_VERIFY_TTL_MS)
    : 300_000
);
const SANDBOX_PATH_EXPORT =
  'export PATH="/root/.local/bin:/opt/shared/bin:/opt/shared/pyuser/bin:/opt/shared/npm/bin:$PATH"';
const verifiedContainers = new Map(); // safeSessionId -> { containerName, verifiedAt }

function invalidateSandboxCache(sessionId) {
  verifiedContainers.delete(getSafeSessionId(sessionId));
}

function getCachedVerifiedContainer(safeSessionId) {
  if (SANDBOX_VERIFY_TTL_MS <= 0) return null;
  const entry = verifiedContainers.get(safeSessionId);
  if (!entry) return null;
  if (Date.now() - entry.verifiedAt < SANDBOX_VERIFY_TTL_MS) {
    return entry.containerName;
  }
  verifiedContainers.delete(safeSessionId);
  return null;
}

function markContainerVerified(safeSessionId, containerName) {
  verifiedContainers.set(safeSessionId, { containerName, verifiedAt: Date.now() });
}

function isContainerGoneError(err) {
  const txt = `${err?.stderr || ""}\n${err?.message || ""}`;
  return /no such container|is not running|is restarting|cannot exec in a stopped state|container .* is dead/i.test(txt);
}

function touchSandbox(sessionId) {
  lastUsed.set(getSafeSessionId(sessionId), Date.now());
}

async function syncExtraAptPackagesAsync(containerName) {
  const extraFile = path.join(SHARED_PACKAGES_DIR, "apt", "extra-packages.txt");
  let st;
  try {
    st = fs.statSync(extraFile);
  } catch {
    return;
  }
  if (!st.size || syncedAptMtime.get(containerName) === st.mtimeMs) return;
  try {
    await execFileP("docker", ["exec", containerName, "/usr/local/bin/sync-shared-apt"], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 3 * 60 * 1000
    });
    syncedAptMtime.set(containerName, st.mtimeMs);
  } catch (_) {}
}

function syncExtraAptPackagesSync(containerName) {
  const extraFile = path.join(SHARED_PACKAGES_DIR, "apt", "extra-packages.txt");
  let st;
  try {
    st = fs.statSync(extraFile);
  } catch {
    return;
  }
  if (!st.size || syncedAptMtime.get(containerName) === st.mtimeMs) return;
  try {
    execFileSync("docker", ["exec", containerName, "/usr/local/bin/sync-shared-apt"], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 3 * 60 * 1000
    });
    syncedAptMtime.set(containerName, st.mtimeMs);
  } catch (_) {}
}

// ============================================================
// MANAJEMEN IMAGE SANDBOX v3 (ASYNC NON-BLOCKING + SYNC COMPAT)
// ============================================================

function ensureSandboxImageAsync() {
  if (!imageBuildPromise) {
    imageBuildPromise = buildImageIfNeededAsync().finally(() => {
      imageBuildPromise = null;
    });
  }
  return imageBuildPromise;
}

async function buildImageIfNeededAsync() {
  const quiet = { stdio: ["pipe", "pipe", "pipe"] };
  try {
    const { stdout } = await execFileP(
      "docker",
      ["image", "inspect", "-f", '{{index .Config.Labels "nroz.image.v"}}', SANDBOX_IMAGE],
      quiet
    );
    if (stdout.trim() === SANDBOX_SCHEMA_VERSION) return SANDBOX_IMAGE;
    console.log(
      `[Sandbox Auto-Build] Image '${SANDBOX_IMAGE}' masih skema lama (${stdout.trim() || "v1"}), mem-build ulang ke v${SANDBOX_SCHEMA_VERSION}...`
    );
  } catch (_) {
    console.log(`[Sandbox Auto-Build] Image '${SANDBOX_IMAGE}' belum tersedia di VPS ini.`);
  }

  const dockerfilePath = path.join(__dirname, "Dockerfile.sandbox");
  if (fs.existsSync(dockerfilePath)) {
    console.log(`[Sandbox Auto-Build] Membangun Golden Image '${SANDBOX_IMAGE}' (v${SANDBOX_SCHEMA_VERSION}) dari Dockerfile.sandbox...`);
    const ok = await new Promise((resolve) => {
      const child = spawn("docker", ["build", "-f", dockerfilePath, "-t", SANDBOX_IMAGE, __dirname], {
        stdio: "inherit"
      });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
    if (ok) {
      console.log(`[Sandbox Auto-Build] ✅ Golden Image '${SANDBOX_IMAGE}' (v${SANDBOX_SCHEMA_VERSION}) siap!`);
      return SANDBOX_IMAGE;
    }
    console.error(`[Sandbox Auto-Build] Build gagal sementara; beralih ke fallback '${FALLBACK_IMAGE}' tanpa mencemari '${SANDBOX_IMAGE}'...`);
  }

  try {
    await execFileP("docker", ["image", "inspect", FALLBACK_IMAGE], quiet);
  } catch {
    await execFileP("docker", ["pull", "ubuntu:24.04"], { stdio: "inherit" });
    await execFileP("docker", ["tag", "ubuntu:24.04", FALLBACK_IMAGE], quiet);
  }
  return FALLBACK_IMAGE;
}

function ensureSandboxImage() {
  try {
    const label = execFileSync(
      "docker",
      ["image", "inspect", "-f", '{{index .Config.Labels "nroz.image.v"}}', SANDBOX_IMAGE],
      { stdio: ["pipe", "pipe", "pipe"], encoding: "utf-8" }
    ).trim();
    if (label === SANDBOX_SCHEMA_VERSION) return SANDBOX_IMAGE;
  } catch (_) {}

  const dockerfilePath = path.join(__dirname, "Dockerfile.sandbox");
  if (fs.existsSync(dockerfilePath)) {
    try {
      execFileSync("docker", ["build", "-f", dockerfilePath, "-t", SANDBOX_IMAGE, __dirname], { stdio: "inherit" });
      return SANDBOX_IMAGE;
    } catch (err) {
      console.error(`[Sandbox Auto-Build] Gagal build Dockerfile: ${err.message}. Memakai '${FALLBACK_IMAGE}'...`);
    }
  }

  try {
    execFileSync("docker", ["image", "inspect", FALLBACK_IMAGE], { stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    execSync(`docker pull ubuntu:24.04 && docker tag ubuntu:24.04 ${FALLBACK_IMAGE}`, { stdio: "inherit" });
  }
  return FALLBACK_IMAGE;
}

// ============================================================
// MANAJEMEN CONTAINER PER SESI (DENGAN AUTO-MIGRASI SKEMA v3)
// ============================================================

function dockerRunArgs(safeSessionId, containerName, hostWorkspace, imageToUse) {
  const browserProfileDir = getSessionBrowserProfileDir(safeSessionId);
  const homeDir = getSessionHomeDir(safeSessionId);
  const restartPolicy = DEFAULT_IDLE_MINUTES > 0 ? "no" : "unless-stopped";

  const args = [
    "run",
    "-d",
    "--init",
    "--name",
    containerName,
    "--label",
    `nroz.sandbox.v=${SANDBOX_SCHEMA_VERSION}`,
    "--restart",
    restartPolicy,
    "--memory",
    SANDBOX_MEMORY,
    "--cpus",
    SANDBOX_CPUS,
    "--pids-limit",
    SANDBOX_PIDS,
    "--shm-size",
    SANDBOX_SHM_SIZE,
    "-e",
    `HOST_WORKSPACE=${hostWorkspace}`,
    "-e",
    "DISPLAY=:99",
    "-e",
    "BROWSER=/usr/local/bin/xdg-open",
    "-v",
    `${hostWorkspace}:/workspace`,
    "-v",
    `${SHARED_PACKAGES_DIR}:/opt/shared`,
    "-v",
    `${browserProfileDir}:/opt/browser-profile`,
    "-v",
    `${homeDir}:/root`
  ];

  if (fs.existsSync(HOST_PLAYWRIGHT_CACHE)) {
    args.push("-v", `${HOST_PLAYWRIGHT_CACHE}:/opt/host-playwright:ro`);
  }
  if (fs.existsSync("/opt/hermes-browser")) {
    args.push("-v", "/opt/hermes-browser:/opt/hermes-browser:ro");
  }
  const hostMounts = [
    [path.join(__dirname, "sandbox-scripts", "nroz-chromium"), "/usr/local/bin/nroz-chromium:ro"],
    [path.join(__dirname, "sandbox-scripts", "start-sandbox-desktop"), "/usr/local/bin/start-sandbox-desktop:ro"],
    [path.join(__dirname, "sandbox-scripts", "nroz-scrollbar-ext"), "/opt/nroz-scrollbar-ext:ro"]
  ];
  for (const [srcPath, dstMount] of hostMounts) {
    if (fs.existsSync(srcPath)) {
      args.push("-v", `${srcPath}:${dstMount}`);
    }
  }
  if (process.env.DESKTOP_VNC_PASSWORD) {
    args.push("-e", `DESKTOP_VNC_PASSWORD=${process.env.DESKTOP_VNC_PASSWORD.trim()}`);
  }

  args.push("-w", "/workspace", imageToUse, "tail", "-f", "/dev/null");
  return args;
}

function ensureSandboxAsync(sessionId, { forceVerify = false } = {}) {
  const safe = getSafeSessionId(sessionId);
  touchSandbox(safe);
  if (!forceVerify) {
    const cached = getCachedVerifiedContainer(safe);
    if (cached) return Promise.resolve(cached);
  } else {
    verifiedContainers.delete(safe);
  }
  if (!sandboxPending.has(safe)) {
    sandboxPending.set(
      safe,
      ensureSandboxOnceAsync(safe).finally(() => {
        sandboxPending.delete(safe);
      })
    );
  }
  return sandboxPending.get(safe);
}

async function ensureSandboxOnceAsync(safeSessionId) {
  const containerName = getSafeContainerName(safeSessionId);
  const hostWorkspace = getSessionWorkspace(safeSessionId);
  ensureSharedDirs();

  try {
    const { stdout } = await execFileP(
      "docker",
      ["inspect", "-f", '{{.State.Running}}\t{{index .Config.Labels "nroz.sandbox.v"}}', containerName],
      { stdio: ["pipe", "pipe", "pipe"] }
    );
    const [runningStr, schemaVer] = stdout.trim().split("\t");
    if (schemaVer !== SANDBOX_SCHEMA_VERSION) {
      console.log(
        `[Sandbox] Migrasi otomatis ${containerName} ke skema v${SANDBOX_SCHEMA_VERSION} (Unified Browser + /opt/shared)...`
      );
      await execFileP("docker", ["rm", "-f", containerName], { stdio: ["pipe", "pipe", "pipe"] });
      throw new Error("recreate-v3");
    }
    if (runningStr !== "true") {
      await execFileP("docker", ["start", containerName], { stdio: ["pipe", "pipe", "pipe"] });
    }
    await syncExtraAptPackagesAsync(containerName);
    markContainerVerified(safeSessionId, containerName);
    return containerName;
  } catch (_) {
    const imageToUse = await ensureSandboxImageAsync();
    syncedAptMtime.delete(containerName);
    await execFileP("docker", dockerRunArgs(safeSessionId, containerName, hostWorkspace, imageToUse), {
      stdio: ["pipe", "pipe", "pipe"]
    });
    await syncExtraAptPackagesAsync(containerName);
    markContainerVerified(safeSessionId, containerName);
    return containerName;
  }
}

function ensureSandbox(sessionId, { forceVerify = false } = {}) {
  const safe = getSafeSessionId(sessionId);
  touchSandbox(safe);
  if (!forceVerify) {
    const cached = getCachedVerifiedContainer(safe);
    if (cached) return cached;
  } else {
    verifiedContainers.delete(safe);
  }
  const containerName = getSafeContainerName(safe);
  const hostWorkspace = getSessionWorkspace(safe);
  ensureSharedDirs();

  try {
    const inspect = execFileSync(
      "docker",
      ["inspect", "-f", '{{.State.Running}}\t{{index .Config.Labels "nroz.sandbox.v"}}', containerName],
      { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    ).trim();
    const [runningStr, schemaVer] = inspect.split("\t");
    if (schemaVer !== SANDBOX_SCHEMA_VERSION) {
      console.log(`[Sandbox] Migrasi otomatis ${containerName} ke skema v${SANDBOX_SCHEMA_VERSION}...`);
      execFileSync("docker", ["rm", "-f", containerName], { stdio: ["pipe", "pipe", "pipe"] });
      throw new Error("recreate-v3");
    }
    if (runningStr !== "true") {
      execFileSync("docker", ["start", containerName], { stdio: ["pipe", "pipe", "pipe"] });
    }
    syncExtraAptPackagesSync(containerName);
    markContainerVerified(safe, containerName);
    return containerName;
  } catch (_) {
    const imageToUse = ensureSandboxImage();
    syncedAptMtime.delete(containerName);
    execFileSync("docker", dockerRunArgs(safe, containerName, hostWorkspace, imageToUse), {
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf-8"
    });
    syncExtraAptPackagesSync(containerName);
    markContainerVerified(safe, containerName);
    return containerName;
  }
}

// ============================================================
// EKSEKUSI PERINTAH & BACKGROUND JOB DI DALAM SANDBOX
// ============================================================

function execInSandbox(sessionId, command, options = {}) {
  const containerName = ensureSandbox(sessionId, { forceVerify: Boolean(options._retriedAfterCacheMiss) });
  const timeoutMs = options.timeout || 30_000;
  const maxBuffer = options.maxBuffer || 1024 * 1024;
  const cwd = toSandboxCwd(options.cwd);

  try {
    const out = execFileSync(
      "docker",
      ["exec", "-i", "-w", cwd, containerName, "bash", "-c", `${SANDBOX_PATH_EXPORT}\n${command}`],
      {
        timeout: timeoutMs,
        maxBuffer,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"]
      }
    );
    markContainerVerified(getSafeSessionId(sessionId), containerName);
    return out;
  } catch (err) {
    if (!options._retriedAfterCacheMiss && isContainerGoneError(err)) {
      invalidateSandboxCache(sessionId);
      return execInSandbox(sessionId, command, { ...options, _retriedAfterCacheMiss: true });
    }
    throw err;
  }
}

async function execInSandboxAsync(sessionId, command, options = {}) {
  const containerName = await ensureSandboxAsync(sessionId, { forceVerify: Boolean(options._retriedAfterCacheMiss) });
  const timeoutMs = options.timeout || 120_000;
  const timeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000));
  const maxBuffer = options.maxBuffer || 4 * 1024 * 1024;
  const cwd = toSandboxCwd(options.cwd);
  const niceArgs = options.lowPriority ? ["nice", "-n", "10", "ionice", "-c2", "-n7"] : [];
  const shouldAbort = typeof options.shouldAbort === "function" ? options.shouldAbort : null;

  try {
    const out = await new Promise((resolve, reject) => {
      // Bungkus dengan `timeout --kill-after=5` di dalam container agar proses child di dalam Docker
      // benar-benar ikut mati saat timeout (bukan hanya memutus client `docker exec` di host).
      const child = spawn(
        "docker",
        ["exec", "-i", "-w", cwd, containerName, ...niceArgs, "timeout", "--kill-after=5", String(timeoutSec), "bash", "-s"],
        { stdio: ["pipe", "pipe", "pipe"] }
      );

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let aborted = false;
      let overflow = false;

      // Timer host diberi margin +3 detik setelah timeout di dalam container agar exit code 124 sempat kembali rapi.
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill("SIGKILL"); } catch (_) {}
      }, timeoutMs + 3000);

      const abortPoller = shouldAbort
        ? setInterval(() => {
            if (shouldAbort()) {
              aborted = true;
              try { child.kill("SIGKILL"); } catch (_) {}
            }
          }, 250)
        : null;

      const cleanupTimers = () => {
        clearTimeout(timer);
        if (abortPoller) clearInterval(abortPoller);
      };

      const checkOverflow = () => {
        if (stdout.length + stderr.length > maxBuffer) {
          overflow = true;
          try { child.kill("SIGKILL"); } catch (_) {}
        }
      };

      child.stdout.on("data", (chunk) => {
        touchSandbox(sessionId);
        stdout += chunk;
        checkOverflow();
      });
      child.stderr.on("data", (chunk) => {
        touchSandbox(sessionId);
        stderr += chunk;
        checkOverflow();
      });
      child.stdin.on("error", () => {});
      child.on("error", (err) => {
        cleanupTimers();
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      });
      child.on("close", (code, signal) => {
        cleanupTimers();
        touchSandbox(sessionId);
        if (aborted) {
          const err = new Error("Perintah dibatalkan oleh pengguna (/stop)");
          err.aborted = true;
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        if (timedOut || code === 124) {
          const err = new Error(`Perintah dihentikan setelah ${timeoutSec} detik`);
          err.killed = true;
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        if (overflow) {
          const err = new Error("Output perintah (stdout/stderr) melebihi batas buffer dan dihentikan");
          err.stdout = stdout;
          err.stderr = stderr;
          err.code = code;
          reject(err);
          return;
        }
        if (code !== 0) {
          const err = new Error(`Perintah selesai dengan kode ${code ?? signal}`);
          err.code = code;
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve(stdout);
      });

      child.stdin.end(`${SANDBOX_PATH_EXPORT}\n${command}\n`);
    });
    markContainerVerified(getSafeSessionId(sessionId), containerName);
    return out;
  } catch (err) {
    if (!options._retriedAfterCacheMiss && isContainerGoneError(err)) {
      invalidateSandboxCache(sessionId);
      return execInSandboxAsync(sessionId, command, { ...options, _retriedAfterCacheMiss: true });
    }
    throw err;
  }
}

function startBackgroundInSandbox(sessionId, command, jobId, options = {}) {
  const containerName = ensureSandbox(sessionId);
  const hostWorkspace = getSessionWorkspace(sessionId);
  const bgDir = path.join(hostWorkspace, ".bg");
  fs.mkdirSync(bgDir, { recursive: true });

  const logPath = path.join(bgDir, `${jobId}.log`);
  const outPath = path.join(bgDir, `${jobId}.out`);
  const errPath = path.join(bgDir, `${jobId}.err`);
  const exitPath = path.join(bgDir, `${jobId}.exit`);
  const exitTmpPath = `${exitPath}.tmp`;
  const scriptPath = path.join(bgDir, `${jobId}.sh`);
  for (const p of [exitPath, exitTmpPath, outPath, errPath]) {
    try { fs.unlinkSync(p); } catch (_) {}
  }
  fs.writeFileSync(logPath, "");
  fs.writeFileSync(outPath, "");
  fs.writeFileSync(errPath, "");
  fs.writeFileSync(
    scriptPath,
    `#!/usr/bin/env bash\n` +
      `export PATH="/root/.local/bin:/opt/shared/bin:/opt/shared/pyuser/bin:/opt/shared/npm/bin:$PATH"\n` +
      `${command}\n`
  );

  const finishExit = `rc=$?; printf '%s\\n' "$rc" > /workspace/.bg/${jobId}.exit.tmp && mv -f /workspace/.bg/${jobId}.exit.tmp /workspace/.bg/${jobId}.exit`;
  const wrapper = options.separateStreams
    ? `echo $$ > /workspace/.bg/${jobId}.pid; ` +
      `bash /workspace/.bg/${jobId}.sh > /workspace/.bg/${jobId}.out 2> /workspace/.bg/${jobId}.err; ` +
      finishExit
    : `echo $$ > /workspace/.bg/${jobId}.pid; ` +
      `bash /workspace/.bg/${jobId}.sh > /workspace/.bg/${jobId}.log 2>&1; ` +
      finishExit;

  const sandboxCwd = toSandboxCwd(options.cwd || "/workspace");
  const nicePrefix = options.lowPriority ? ["nice", "-n", "10", "ionice", "-c2", "-n7"] : [];
  try {
    execFileSync("docker", ["exec", "-d", "-w", sandboxCwd, containerName, ...nicePrefix, "bash", "-c", wrapper], {
      stdio: ["pipe", "pipe", "pipe"]
    });
  } catch (err) {
    if (!options._retriedAfterCacheMiss && isContainerGoneError(err)) {
      invalidateSandboxCache(sessionId);
      const freshContainer = ensureSandbox(sessionId, { forceVerify: true });
      execFileSync("docker", ["exec", "-d", "-w", sandboxCwd, freshContainer, ...nicePrefix, "bash", "-c", wrapper], {
        stdio: ["pipe", "pipe", "pipe"]
      });
      return { logPath: options.separateStreams ? outPath : logPath, outPath, errPath, exitPath };
    }
    for (const p of [logPath, outPath, errPath, scriptPath, exitPath, exitTmpPath]) {
      try { fs.unlinkSync(p); } catch (_) {}
    }
    throw err;
  }

  return { logPath: options.separateStreams ? outPath : logPath, outPath, errPath, exitPath };
}

function isSandboxRunning(sessionId) {
  const containerName = getSafeContainerName(sessionId);
  try {
    const out = execFileSync("docker", ["inspect", "-f", "{{.State.Running}}", containerName], {
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 3000
    }).trim();
    return out === "true";
  } catch (_) {
    return false;
  }
}

function killBackgroundJob(sessionId, jobId) {
  const containerName = getSafeContainerName(sessionId);
  const hostWorkspace = getSessionWorkspace(sessionId);
  const pidFile = path.join(hostWorkspace, ".bg", `${jobId}.pid`);
  const exitPath = path.join(hostWorkspace, ".bg", `${jobId}.exit`);
  if (fs.existsSync(exitPath)) return false;

  let pid = null;
  try {
    pid = fs.readFileSync(pidFile, "utf-8").trim();
  } catch (_) {}

  try {
    if (pid && /^\d+$/.test(pid)) {
      execFileSync(
        "docker",
        [
          "exec",
          containerName,
          "bash",
          "-c",
          `kill -TERM -- -${pid} 2>/dev/null; pkill -TERM -g ${pid} 2>/dev/null; pkill -TERM -P ${pid} 2>/dev/null; kill -TERM ${pid} 2>/dev/null; ` +
            `sleep 0.25; ` +
            `kill -KILL -- -${pid} 2>/dev/null; pkill -KILL -g ${pid} 2>/dev/null; pkill -KILL -P ${pid} 2>/dev/null; kill -KILL ${pid} 2>/dev/null; true`
        ],
        { stdio: ["pipe", "pipe", "pipe"], timeout: 5000 }
      );
    } else {
      execFileSync("docker", ["exec", containerName, "pkill", "-KILL", "-f", `/workspace/.bg/${jobId}.sh`], {
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 5000
      });
    }
    try {
      if (!fs.existsSync(exitPath)) {
        const tmp = `${exitPath}.tmp`;
        fs.writeFileSync(tmp, "130\n");
        fs.renameSync(tmp, exitPath);
      }
    } catch (_) {}
    return true;
  } catch (_) {
    return false;
  }
}

function cleanupSessionLspSafe(sessionId) {
  try {
    const lsp = require("./lib/lspManager.js");
    lsp.shutdownSessionLsp(sessionId).catch(() => {});
  } catch (_) {}
}

function cleanupSessionRuntimeSafe(sessionId) {
  cleanupSessionLspSafe(sessionId);
  try {
    const ts = require("./bot/terminalStream.js");
    if (typeof ts.clearTerminalStreamsForSession === "function") {
      ts.clearTerminalStreamsForSession(sessionId);
    }
  } catch (_) {}
  try {
    const sh = require("./tools/shell.js");
    if (typeof sh.clearBackgroundJobsForSession === "function") {
      sh.clearBackgroundJobsForSession(sessionId);
    }
  } catch (_) {}
}

function resetSandbox(sessionId) {
  const safe = getSafeSessionId(sessionId);
  cleanupSessionRuntimeSafe(safe);
  lastUsed.delete(safe);
  verifiedContainers.delete(safe);
  const containerName = getSafeContainerName(safe);
  syncedAptMtime.delete(containerName);
  try {
    execFileSync("docker", ["rm", "-f", containerName], { stdio: ["pipe", "pipe", "pipe"] });
    return true;
  } catch (_) {
    return false;
  }
}

function stopSandbox(sessionId) {
  const safe = getSafeSessionId(sessionId);
  cleanupSessionRuntimeSafe(safe);
  lastUsed.delete(safe);
  verifiedContainers.delete(safe);
  try {
    execFileSync("docker", ["stop", "-t", "3", getSafeContainerName(safe)], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 30_000
    });
    return true;
  } catch (_) {
    return false;
  }
}

function getSandboxInfo(sessionId) {
  const containerName = getSafeContainerName(sessionId);
  try {
    const raw = execFileSync(
      "docker",
      [
        "inspect",
        "-f",
        'Status: {{.State.Status}} | Schema: v{{index .Config.Labels "nroz.sandbox.v"}} | Started: {{.State.StartedAt}}',
        containerName
      ],
      { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    ).trim();
    return {
      exists: true,
      info: raw,
      containerName,
      sharedDir: SHARED_PACKAGES_DIR,
      browserProfileDir: getSessionBrowserProfileDir(sessionId),
      homeDir: getSessionHomeDir(sessionId)
    };
  } catch (_) {
    return {
      exists: false,
      containerName,
      sharedDir: SHARED_PACKAGES_DIR,
      browserProfileDir: getSessionBrowserProfileDir(sessionId),
      homeDir: getSessionHomeDir(sessionId)
    };
  }
}

function getSandboxIP(sessionId) {
  const containerName = getSafeContainerName(sessionId);
  try {
    const ip = execFileSync(
      "docker",
      ["inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", containerName],
      { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] }
    ).trim();
    return ip || null;
  } catch (_) {
    return null;
  }
}

/**
 * Mengecek apakah di dalam container terdapat proses daemon user yang aktif (seperti pm2, node, python, server, dll.)
 * di luar proses dasar idle (`docker-init`, `tail`, `Xvfb`, `fluxbox`, `x11vnc`, `websockify`, `socat`).
 */
async function hasActiveContainerDaemons(containerName) {
  try {
    const { stdout } = await execFileP("docker", ["top", containerName, "-eo", "comm"], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000
    });
    const baseProcs = new Set([
      "COMMAND",
      "docker-init",
      "tini",
      "tail",
      "Xvfb",
      "fluxbox",
      "x11vnc",
      "websockify",
      "python3", // cek lebih lanjut jika bukan websockify
      "socat",
      "ps"
    ]);
    const lines = stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const comm of lines) {
      if (comm === "PM2" || comm.startsWith("PM2 ") || comm === "node" || comm === "uvicorn" || comm === "gunicorn") {
        return true;
      }
      if (!baseProcs.has(comm) && !comm.startsWith("chrome") && !comm.startsWith("chromium")) {
        return true;
      }
    }
  } catch (_) {}
  return false;
}

/**
 * Idle Reaper opsional (`SANDBOX_IDLE_MINUTES`, default `0` = NONAKTIF agar hidup permanen 24/7 seperti Nroz klasik).
 * Jika diaktifkan manual (> 0), tetap melindungi proses `pm2`/server/background/tunnel agar tidak pernah terbunuh.
 */
function startSandboxIdleReaper({ idleMinutes = DEFAULT_IDLE_MINUTES, intervalMs = 5 * 60 * 1000, isBusy } = {}) {
  if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) return null;
  const idleMs = idleMinutes * 60 * 1000;

  const tick = async () => {
    let stdout = "";
    try {
      ({ stdout } = await execFileP(
        "docker",
        ["ps", "--filter", `name=^${CONTAINER_PREFIX}`, "--format", "{{.Names}}"],
        { stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 }
      ));
    } catch {
      return;
    }

    const now = Date.now();
    const names = stdout
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.startsWith(CONTAINER_PREFIX));

    for (const name of names) {
      const slug = name.slice(CONTAINER_PREFIX.length);
      if (!lastUsed.has(slug)) {
        lastUsed.set(slug, now);
        continue;
      }
      if (typeof isBusy === "function" && isBusy(slug)) {
        lastUsed.set(slug, now);
        continue;
      }
      if (now - lastUsed.get(slug) < idleMs) continue;
      if (sandboxPending.has(slug)) continue;
      if (await hasActiveContainerDaemons(name)) {
        lastUsed.set(slug, now);
        continue;
      }

      lastUsed.delete(slug);
      verifiedContainers.delete(slug);
      console.log(`[Sandbox Reaper] Menidurkan ${name} (idle > ${idleMinutes} menit)`);
      execFileP("docker", ["stop", "-t", "3", name], { stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 }).catch(
        () => {}
      );
    }
  };

  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return timer;
}

module.exports = {
  ensureSandbox,
  ensureSandboxAsync,
  ensureSandboxImage,
  ensureSandboxImageAsync,
  ensureSharedDirs,
  touchSandbox,
  invalidateSandboxCache,
  isContainerGoneError,
  SANDBOX_VERIFY_TTL_MS,
  execInSandbox,
  execInSandboxAsync,
  startBackgroundInSandbox,
  killBackgroundJob,
  isSandboxRunning,
  getSafeSessionId,
  getSessionWorkspace,
  getSessionBrowserProfileDir,
  getSessionHomeDir,
  toSandboxCwd,
  resetSandbox,
  stopSandbox,
  getSandboxInfo,
  getSafeContainerName,
  getSandboxIP,
  startSandboxIdleReaper,
  SANDBOX_IMAGE,
  FALLBACK_IMAGE,
  SANDBOX_SCHEMA_VERSION,
  SHARED_PACKAGES_DIR,
  BROWSER_PROFILES_BASE,
  HOMES_BASE
};
