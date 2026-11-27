/**
 * sandboxManager.js — Pengelola Persistent Docker Sandbox Generasi v2 (AntiGPT × Nroz Edition)
 *
 * Fitur utama:
 * - Golden Base Image (`nroz-sandbox:latest`, label `nroz.image.v=2`): sudah dilengkapi langsung dengan
 *   Python 3.12 + paket data/PDF/Office/API lengkap, Node.js 22 (npm, pnpm, yarn, tsx, typescript),
 *   ffmpeg, imagemagick, pandoc, tesseract-ocr (eng+ind), sqlite3, ripgrep, fd, jq, Blender 4.2, & `/opt/templates/`.
 * - Shared Cross-Sandbox Layer (`/opt/shared` <- `sandbox-data/shared` di host): paket tambahan yang di-install
 *   via `pip install`, `npm install -g`, atau `apt-get install` di 1 sesi otomatis tersedia di seluruh sesi lain
 *   secara aman dengan `flock` + `sync-shared-apt`.
 * - Auto-migrasi mulus image & container lama ke skema v2 tanpa menghapus data `/workspace/<sessionId>`.
 * - Tag `:fallback` terpisah (`nroz-sandbox:fallback`) bila build gagal sementara agar tag `:latest` tidak tercemar.
 * - Deduplikasi build/start async non-blocking + Idle Reaper otomatis (menidurkan container menganggur agar hemat RAM VPS).
 */

const { execSync, execFileSync, execFile, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const SANDBOX_IMAGE = (process.env.SANDBOX_IMAGE || "nroz-sandbox:latest").trim();
const FALLBACK_IMAGE = `${SANDBOX_IMAGE.replace(/:[^/:]*$/, "")}:fallback`;
const SANDBOX_SCHEMA_VERSION = "2";
const CONTAINER_PREFIX = "nroz-sandbox-";

const SANDBOX_MEMORY = (process.env.SANDBOX_MEMORY || "2048m").trim();
const SANDBOX_CPUS = (process.env.SANDBOX_CPUS || "2.0").trim();
const SANDBOX_PIDS = (process.env.SANDBOX_PIDS || "512").trim();
const DEFAULT_IDLE_MINUTES =
  process.env.SANDBOX_IDLE_MINUTES !== undefined && process.env.SANDBOX_IDLE_MINUTES !== ""
    ? Number(process.env.SANDBOX_IDLE_MINUTES)
    : 60;

const WORKSPACE_BASE = path.join(__dirname, "workspace");
const SANDBOX_DATA_BASE = path.join(__dirname, "sandbox-data");
const SHARED_PACKAGES_DIR = path.join(SANDBOX_DATA_BASE, "shared");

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

function ensureSharedDirs() {
  for (const sub of SHARED_SUBDIRS) {
    fs.mkdirSync(path.join(SHARED_PACKAGES_DIR, sub), { recursive: true });
  }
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
// MANAJEMEN IMAGE SANDBOX v2 (ASYNC NON-BLOCKING + SYNC COMPAT)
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
    console.log(`[Sandbox Auto-Build] Membangun Golden Image '${SANDBOX_IMAGE}' dari Dockerfile.sandbox...`);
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
// MANAJEMEN CONTAINER PER SESI (DENGAN AUTO-MIGRASI SKEMA v2)
// ============================================================

function dockerRunArgs(containerName, hostWorkspace, imageToUse) {
  return [
    "run",
    "-d",
    "--init",
    "--name",
    containerName,
    "--label",
    `nroz.sandbox.v=${SANDBOX_SCHEMA_VERSION}`,
    "--restart",
    "no",
    "--memory",
    SANDBOX_MEMORY,
    "--cpus",
    SANDBOX_CPUS,
    "--pids-limit",
    SANDBOX_PIDS,
    "-v",
    `${hostWorkspace}:/workspace`,
    "-v",
    `${SHARED_PACKAGES_DIR}:/opt/shared`,
    "-w",
    "/workspace",
    imageToUse,
    "tail",
    "-f",
    "/dev/null"
  ];
}

function ensureSandboxAsync(sessionId) {
  const safe = getSafeSessionId(sessionId);
  touchSandbox(safe);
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
      console.log(`[Sandbox] Migrasi otomatis ${containerName} ke skema v${SANDBOX_SCHEMA_VERSION} (/opt/shared aktif)...`);
      await execFileP("docker", ["rm", "-f", containerName], { stdio: ["pipe", "pipe", "pipe"] });
      throw new Error("recreate-v2");
    }
    if (runningStr !== "true") {
      await execFileP("docker", ["start", containerName], { stdio: ["pipe", "pipe", "pipe"] });
    }
    await syncExtraAptPackagesAsync(containerName);
    return containerName;
  } catch (_) {
    const imageToUse = await ensureSandboxImageAsync();
    syncedAptMtime.delete(containerName);
    await execFileP("docker", dockerRunArgs(containerName, hostWorkspace, imageToUse), {
      stdio: ["pipe", "pipe", "pipe"]
    });
    await syncExtraAptPackagesAsync(containerName);
    return containerName;
  }
}

function ensureSandbox(sessionId) {
  const safe = getSafeSessionId(sessionId);
  touchSandbox(safe);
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
      throw new Error("recreate-v2");
    }
    if (runningStr !== "true") {
      execFileSync("docker", ["start", containerName], { stdio: ["pipe", "pipe", "pipe"] });
    }
    syncExtraAptPackagesSync(containerName);
    return containerName;
  } catch (_) {
    const imageToUse = ensureSandboxImage();
    syncedAptMtime.delete(containerName);
    execFileSync("docker", dockerRunArgs(containerName, hostWorkspace, imageToUse), {
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf-8"
    });
    syncExtraAptPackagesSync(containerName);
    return containerName;
  }
}

// ============================================================
// EKSEKUSI PERINTAH & BACKGROUND JOB DI DALAM SANDBOX
// ============================================================

function execInSandbox(sessionId, command, options = {}) {
  const containerName = ensureSandbox(sessionId);
  const timeoutMs = options.timeout || 30_000;
  const maxBuffer = options.maxBuffer || 1024 * 1024;
  const cwd = toSandboxCwd(options.cwd);

  return execFileSync("docker", ["exec", "-i", "-w", cwd, containerName, "bash", "-lc", command], {
    timeout: timeoutMs,
    maxBuffer,
    encoding: "utf-8",
    stdio: ["pipe", "pipe", "pipe"]
  });
}

async function execInSandboxAsync(sessionId, command, options = {}) {
  const containerName = await ensureSandboxAsync(sessionId);
  const timeoutMs = options.timeout || 120_000;
  const maxBuffer = options.maxBuffer || 4 * 1024 * 1024;
  const cwd = toSandboxCwd(options.cwd);
  const niceArgs = options.lowPriority ? ["nice", "-n", "10", "ionice", "-c2", "-n7"] : [];

  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["exec", "-i", "-w", cwd, containerName, ...niceArgs, "bash", "-s"], {
      stdio: ["pipe", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let overflow = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      touchSandbox(sessionId);
      stdout += chunk;
      if (stdout.length > maxBuffer) {
        overflow = true;
        child.kill("SIGKILL");
      }
    });
    child.stderr.on("data", (chunk) => {
      touchSandbox(sessionId);
      stderr += chunk;
    });
    child.stdin.on("error", () => {});
    child.on("error", (err) => {
      clearTimeout(timer);
      err.stdout = stdout;
      err.stderr = stderr;
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      touchSandbox(sessionId);
      if (timedOut) {
        const err = new Error(`Perintah dihentikan setelah ${Math.round(timeoutMs / 1000)} detik`);
        err.killed = true;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (overflow) {
        const err = new Error("Output perintah melebihi batas buffer dan dihentikan");
        err.stdout = stdout;
        err.stderr = stderr;
        err.code = code;
        reject(err);
        return;
      }
      if (code !== 0) {
        const err = new Error(`Perintah selesai dengan kode ${code ?? signal}`);
        err.code = code;
        err.signal = signal;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve(stdout);
    });

    child.stdin.write(command.endsWith("\n") ? command : `${command}\n`);
    child.stdin.end();
  });
}

function startBackgroundInSandbox(sessionId, command, jobId, options = {}) {
  const hostWorkspace = getSessionWorkspace(sessionId);
  const bgDir = path.join(hostWorkspace, ".bg");
  if (!fs.existsSync(bgDir)) fs.mkdirSync(bgDir, { recursive: true });

  const logPath = path.join(bgDir, `${jobId}.log`);
  const exitPath = path.join(bgDir, `${jobId}.exit`);
  fs.writeFileSync(logPath, "", "utf-8");
  if (fs.existsSync(exitPath)) fs.unlinkSync(exitPath);

  const niceArgs = options.lowPriority ? ["nice", "-n", "10", "ionice", "-c2", "-n7"] : [];
  const script = `: #NROZ_BG:${jobId}\n{ ${command}\n} > /workspace/.bg/${jobId}.log 2>&1; echo $? > /workspace/.bg/${jobId}.exit`;

  ensureSandboxAsync(sessionId)
    .then((containerName) => {
      touchSandbox(sessionId);
      const child = spawn("docker", ["exec", "-i", "-w", "/workspace", containerName, ...niceArgs, "bash", "-lc", script], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore"]
      });
      child.on("error", (err) => {
        console.error(`[Sandbox BG] Job ${jobId} gagal dimulai:`, err.message);
        try {
          fs.appendFileSync(logPath, `\n[Sandbox Error] ${err.message}\n`);
          fs.writeFileSync(exitPath, "1\n", "utf-8");
        } catch (_) {}
      });
      child.unref();
    })
    .catch((err) => {
      console.error(`[Sandbox BG] Gagal menyiapkan container untuk job ${jobId}:`, err.message);
      try {
        fs.appendFileSync(logPath, `\n[Sandbox Error] ${err.message}\n`);
        fs.writeFileSync(exitPath, "1\n", "utf-8");
      } catch (_) {}
    });

  return { logPath, exitPath, jobId };
}

function killBackgroundJob(sessionId, jobId) {
  let containerName;
  try {
    containerName = getSafeContainerName(sessionId);
  } catch (err) {
    console.warn(`[Sandbox BG] kill ${jobId} gagal menyiapkan container:`, err.message);
    return false;
  }

  const killOnce = (signal) =>
    `pids=$(grep -la 'NROZ_BG:${jobId}' /proc/[0-9]*/cmdline 2>/dev/null | sed 's|/proc/||;s|/cmdline||'); ` +
    `for p in $pids; do ` +
    `read -r _ _ _ _ pg _ < /proc/$p/stat 2>/dev/null; ` +
    `[ -n "$pg" ] && kill -${signal} -- -$pg 2>/dev/null; ` +
    `kill -${signal} $p 2>/dev/null; done`;

  const script = `${killOnce("TERM")}; sleep 2; ${killOnce("KILL")}`;
  const child = spawn("docker", ["exec", containerName, "bash", "-c", script], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"]
  });
  child.on("error", (err) => console.warn(`[Sandbox BG] kill ${jobId}:`, err.message));
  child.unref();
  return true;
}

function resetSandbox(sessionId) {
  const safe = getSafeSessionId(sessionId);
  lastUsed.delete(safe);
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
  lastUsed.delete(safe);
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
    return { exists: true, info: raw, containerName, sharedDir: SHARED_PACKAGES_DIR };
  } catch (_) {
    return { exists: false, containerName, sharedDir: SHARED_PACKAGES_DIR };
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
 * Idle Reaper ala AntiGPT (`startIdleReaper`):
 * Menidurkan (`docker stop -t 3`) container sandbox yang menganggur > `idleMinutes` agar RAM VPS hemat.
 * Container otomatis bangun kembali (<0.5 detik) saat `ensureSandbox` dipanggil lagi, dan file `/workspace` + `/opt/shared` utuh.
 */
function startSandboxIdleReaper({ idleMinutes = DEFAULT_IDLE_MINUTES, intervalMs = 5 * 60 * 1000, isBusy } = {}) {
  if (!Number.isFinite(idleMinutes) || idleMinutes <= 0) return null;
  const idleMs = idleMinutes * 60 * 1000;
  const migratedRestartPolicy = new Set();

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
      if (!migratedRestartPolicy.has(name)) {
        migratedRestartPolicy.add(name);
        execFileP("docker", ["update", "--restart", "no", name], { stdio: ["pipe", "pipe", "pipe"] }).catch(() => {});
      }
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

      lastUsed.delete(slug);
      console.log(`[Sandbox Reaper] Menidurkan ${name} (idle > ${idleMinutes} menit, hemat RAM)`);
      execFileP("docker", ["stop", "-t", "3", name], { stdio: ["pipe", "pipe", "pipe"], timeout: 60_000 }).catch(
        () => {}
      );
    }
  };

  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  const warmup = setTimeout(tick, 20_000);
  if (typeof warmup.unref === "function") warmup.unref();
  return timer;
}

module.exports = {
  ensureSandbox,
  ensureSandboxAsync,
  ensureSandboxImage,
  ensureSandboxImageAsync,
  ensureSharedDirs,
  touchSandbox,
  execInSandbox,
  execInSandboxAsync,
  startBackgroundInSandbox,
  killBackgroundJob,
  getSessionWorkspace,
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
  SHARED_PACKAGES_DIR
};
