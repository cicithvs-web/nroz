/**
 * subagentManager.js — Sistem Orchestrasi Subagent Mandiri Generasi v3 (DeepSeek Harness `dsh-subagent` × Hermes)
 *
 * Fitur:
 * - Dynamic Live Capacity (`MAX_ACTIVE_SUBAGENTS`, default 8, 0 = unlimited) dengan penolakan eksplisit `ACTIVATION_LIMIT_REACHED`.
 * - Async / Non-Blocking Background Spawn (`background: true`) + 4 Tool Kontrol Hidup ala `tool-subagent-control`:
 *   `list_agents`, `send_message` (direct mid-turn `<direct-message>` + auto-wake idle), `wait_agent` (`any`|`all`), `interrupt_agent`.
 * - Live Swarm Message Bus (`swarm_post`/`swarm_read` + auto-injection `<swarm-updates>`) & Self-Verification Gate (`verify_command`).
 * - Resumable Subagent (`agent_id` / `resume_id`), Full Coding/LSP Tools, Model Routing, & Isolated Git Worktree Swarm.
 */

const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { createDshClient } = require("./lib/dshClient");
const { createChatCompletionWithRetry, getClient, getConfig, resolveModelTarget } = require("./bot/config");
const { resolveInWorkspace, isInside } = require("./lib/pathGuard");
const { createDoomLoopTracker } = require("./lib/doomLoopGuard");
const { pruneToolOutputsBatchCacheSafe } = require("./lib/toolOutputPruner");
const { createContextTracker } = require("./bot/contextBudget");
const { maybeCompressMidTurnMessages, estimateMessagesChars } = require("./bot/midTurnCompressor");
const { discoverRepoInstructions } = require("./workspaceMemoryManager");
const { writeTextAtomic } = require("./lib/atomicFile");
const {
  MAX_PARALLEL_TOOL_CALLS,
  partitionToolCallBatches,
  runWithConcurrencyPool
} = require("./lib/toolScheduler");
const {
  registerSwarmMember,
  updateSwarmMember,
  finishSwarmMember,
  getLatestSwarmSeq,
  formatSwarmDeltaForAgent
} = require("./lib/swarmBoard");

const SUBAGENT_ALLOWED_TOOL_NAMES = new Set([
  // DeepSeek Harness Coding Tools
  "read",
  "write",
  "edit",
  "apply_patch",
  "glob",
  "grep",
  "lsp",
  "bash",
  "job_output",
  "job_list",
  "job_kill",
  "todo_write",
  "tool_search",
  // Live Swarm Message Bus & Direct Agent Messaging (komunikasi antar-subagent & Lead)
  "swarm_post",
  "swarm_read",
  "list_agents",
  "send_message",
  // Backward-compatible & Specialist Subagent Tools
  "run_command",
  "check_command_output",
  "wait_command_output",
  "process_session",
  "run_code",
  "file_read",
  "file_write",
  "file_edit",
  "file_list",
  "code_search",
  "code_intel",
  "workspace_undo",
  "todo_list",
  "vision_analyze",
  "extract_document",
  "web_search",
  "read_url",
  "http_request",
  "search_knowledge",
  "save_knowledge",
  "read_skill",
  "save_skill",
  "browser_navigate",
  "browser_click",
  "browser_type",
  "browser_fill_form",
  "browser_take_screenshot",
  "browser_snapshot",
  "browser_wait_for",
  "browser_close",
  "sequentialthinking",
  "sequential_thinking"
]);

const SUBAGENT_PARALLEL_SAFE_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "lsp",
  "job_list",
  "tool_search",
  "swarm_read",
  "list_agents",
  "file_read",
  "file_list",
  "code_search",
  "code_intel",
  "web_search",
  "read_url",
  "http_request",
  "search_knowledge",
  "read_skill",
  "check_command_output",
  "extract_document",
  "vision_analyze"
]);

/** Penyimpanan riwayat subagent yang bisa di-resume: agentId -> state */
const resumableSubagents = new Map();
/** Registry live handle subagent ala DeepSeek Harness (`dsh-subagent`): agentId -> handle */
const liveSubagents = new Map();
/** Kunci konkurensi agar resume_id yang sama tidak dieksekusi paralel bersamaan. */
const activeSubagentIds = new Set();
const MAX_STORED_SUBAGENTS = 40;
const SUBAGENT_TTL_MS = 6 * 3600 * 1000;
const DEFAULT_MAX_ACTIVE_SUBAGENTS = 8;
const DEFAULT_SUBAGENT_TIMEOUT_MS = Number(process.env.SUBAGENT_TIMEOUT_MS) || 15 * 60 * 1000;
const DEFAULT_SUBAGENT_MAX_ROUNDS =
  process.env.SUBAGENT_MAX_ROUNDS !== undefined && process.env.SUBAGENT_MAX_ROUNDS !== ""
    ? Number(process.env.SUBAGENT_MAX_ROUNDS)
    : 0; // 0 = unlimited adaptif (dikendalikan Doom-Loop Guard + timeout)
const MAX_VERIFY_RETRIES = 3;

/**
 * Kapasitas maksimal subagent aktif bersamaan per sesi (ala DeepSeek Harness `maxActiveSubagents: 8`).
 * Dapat dikonfigurasi lewat env `MAX_ACTIVE_SUBAGENTS` (`0` / `unlimited` = tanpa batas).
 */
function getMaxActiveSubagents() {
  const raw = process.env.MAX_ACTIVE_SUBAGENTS;
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return DEFAULT_MAX_ACTIVE_SUBAGENTS;
  }
  const lower = String(raw).trim().toLowerCase();
  if (lower === "0" || lower === "unlimited" || lower === "infinity" || lower === "inf") {
    return Infinity;
  }
  const n = Number(lower);
  if (!Number.isFinite(n)) return DEFAULT_MAX_ACTIVE_SUBAGENTS;
  if (n <= 0) return Infinity;
  return Math.max(1, Math.floor(n));
}

function formatMaxActiveLabel(maxActive = getMaxActiveSubagents()) {
  return Number.isFinite(maxActive) ? String(maxActive) : "unlimited";
}

function pruneLiveSubagents() {
  const now = Date.now();
  for (const [id, h] of liveSubagents.entries()) {
    if (h.status !== "running" && now - (h.finishedAt || h.updatedAt || h.startedAt) > SUBAGENT_TTL_MS) {
      liveSubagents.delete(id);
    }
  }
  const maxEntries = MAX_STORED_SUBAGENTS * 2;
  if (liveSubagents.size > maxEntries) {
    for (const [id, h] of liveSubagents.entries()) {
      if (liveSubagents.size <= maxEntries) break;
      if (h.status !== "running") liveSubagents.delete(id);
    }
  }
}

function countActiveSubagents(sessionId) {
  const sid = String(sessionId || "default");
  let count = 0;
  for (const h of liveSubagents.values()) {
    if (String(h.sessionId) === sid && h.status === "running" && !h.interruptedByLead) {
      count++;
    }
  }
  return count;
}

function formatDurationShort(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m${s ? `${s}s` : ""}`;
}

function formatDirectInboxBlock(inboxItems = []) {
  if (!Array.isArray(inboxItems) || inboxItems.length === 0) return "";
  const lines = inboxItems.map((item) => {
    const sender = item.fromRole && item.fromId && item.fromId !== item.fromRole
      ? `${item.fromRole} (${item.fromId})`
      : item.fromRole || item.fromId || "lead";
    return `- [dari ${sender}]: ${item.message}`;
  });
  return (
    `<direct-message>\n` +
    `[Pesan langsung masuk saat kamu sedang bekerja — perhatikan dan ikuti instruksi ini pada langkahmu sekarang:]\n` +
    `${lines.join("\n")}\n` +
    `</direct-message>`
  );
}

function getSubagentDiskPath(sessionId, agentId) {
  const g = resolveInWorkspace(`/workspace/.memory/subagents/${agentId}.json`, sessionId);
  return g.ok ? g.path : null;
}

function saveSubagentStateToDisk(state) {
  try {
    const file = getSubagentDiskPath(state.sessionId, state.agentId);
    if (!file) return;
    const payload = {
      agentId: state.agentId,
      sessionId: state.sessionId,
      role: state.role,
      roleDescription: state.roleDescription || null,
      messages: Array.isArray(state.messages) ? state.messages.slice(-40) : [],
      worktreeInfo: state.worktreeInfo || null,
      updatedAt: state.updatedAt
    };
    writeTextAtomic(file, JSON.stringify(payload));
  } catch (_) {}
}

function loadSubagentStateFromDisk(sessionId, agentId) {
  try {
    const cleanId = String(agentId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!cleanId) return null;
    const file = getSubagentDiskPath(sessionId, cleanId);
    if (!file || !fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (!parsed || String(parsed.sessionId) !== String(sessionId)) return null;
    if (Date.now() - Number(parsed.updatedAt || 0) > SUBAGENT_TTL_MS) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Mengarahkan path tool file/patch/search ke dalam folder worktree terisolasi agar subagent
 * tidak pernah menimpa file di repo utama secara tidak sengaja.
 */
function scopePathToWorktree(rawPath, worktreeInfo) {
  if (!worktreeInfo || typeof rawPath !== "string" || !rawPath.trim()) return rawPath;
  const p = rawPath.trim().replace(/\\/g, "/");
  const wtRoot = worktreeInfo.sandboxWorktreePath.replace(/\/+$/, "");
  const repoRoot = worktreeInfo.sandboxRepoPath.replace(/\/+$/, "");

  if (p === wtRoot || p.startsWith(wtRoot + "/")) return p;
  if (p === repoRoot) return wtRoot;
  if (p.startsWith(repoRoot + "/")) return wtRoot + p.slice(repoRoot.length);
  if (!p.startsWith("/")) return `${wtRoot}/${p.replace(/^\.\//, "")}`;
  return p;
}

function rewritePatchPathsToWorktree(patchText, worktreeInfo) {
  return patchText
    .replace(
      /^(\*\*\*\s*(?:Update|Add|Delete)\s+File:\s*)(.+)$/gm,
      (_, prefix, fp) => `${prefix}${scopePathToWorktree(fp, worktreeInfo)}`
    )
    .replace(
      /^(\*\*\*\s*Move\s+File:\s*)(.+?)(\s*->\s*)(.+)$/gm,
      (_, p1, src, arrow, dst) =>
        `${p1}${scopePathToWorktree(src, worktreeInfo)}${arrow}${scopePathToWorktree(dst, worktreeInfo)}`
    )
    .replace(
      /^(\*\*\*\s*Move\s+to:\s*)(.+)$/gim,
      (_, prefix, dst) => `${prefix}${scopePathToWorktree(dst, worktreeInfo)}`
    );
}

function scopeToolArgsToWorktree(fnName, fnArgs, worktreeInfo) {
  if (!worktreeInfo || !fnArgs || typeof fnArgs !== "object") return fnArgs;
  const out = { ...fnArgs };
  if (fnName === "bash") {
    if (out.workdir) out.workdir = scopePathToWorktree(out.workdir, worktreeInfo);
    else if (out.cwd) out.cwd = scopePathToWorktree(out.cwd, worktreeInfo);
    else out.workdir = worktreeInfo.sandboxWorktreePath;
    return out;
  }
  if (fnName === "run_command" || fnName === "process_session") {
    out.cwd = out.cwd ? scopePathToWorktree(out.cwd, worktreeInfo) : worktreeInfo.sandboxWorktreePath;
    return out;
  }
  if (
    [
      "read",
      "write",
      "edit",
      "glob",
      "grep",
      "lsp",
      "file_read",
      "file_write",
      "file_edit",
      "file_list",
      "code_search",
      "code_intel",
      "workspace_undo"
    ].includes(fnName)
  ) {
    if (out.file_path) out.file_path = scopePathToWorktree(out.file_path, worktreeInfo);
    if (out.filePath) out.filePath = scopePathToWorktree(out.filePath, worktreeInfo);
    if (out.path) out.path = scopePathToWorktree(out.path, worktreeInfo);
    else if (
      !out.file_path &&
      !out.filePath &&
      ["glob", "grep", "file_list", "code_search", "code_intel", "lsp"].includes(fnName)
    ) {
      out.path = worktreeInfo.sandboxWorktreePath;
    }
    if (out.dir) out.dir = scopePathToWorktree(out.dir, worktreeInfo);
    return out;
  }
  if (fnName === "apply_patch") {
    if (typeof out.input === "string") {
      out.input = rewritePatchPathsToWorktree(out.input, worktreeInfo);
    }
    if (typeof out.patch === "string") {
      out.patch = rewritePatchPathsToWorktree(out.patch, worktreeInfo);
    }
  }
  return out;
}

function isSubagentFailedResult(result) {
  const t = String(result || "").trimStart();
  return t.startsWith("❌") || t.startsWith("⛔") || t.startsWith("⏱️");
}

function pruneResumableSubagents() {
  const now = Date.now();
  for (const [id, st] of resumableSubagents.entries()) {
    if (now - st.updatedAt > SUBAGENT_TTL_MS) {
      resumableSubagents.delete(id);
    }
  }
  while (resumableSubagents.size > MAX_STORED_SUBAGENTS) {
    const oldestKey = resumableSubagents.keys().next().value;
    if (!oldestKey) break;
    resumableSubagents.delete(oldestKey);
  }
}

/**
 * Membuat Git Worktree terisolasi di `/workspace/.worktrees/<agentId>` dengan path `.git` relatif
 * sehingga git berfungsi identik baik di Host maupun di dalam Container Docker (`/workspace`).
 */
function prepareIsolatedWorktree(sessionId, agentId, repoPath = "/workspace/work") {
  const repoGuard = resolveInWorkspace(repoPath || "/workspace/work", sessionId);
  if (!repoGuard.ok) throw new Error(repoGuard.error);
  const hostRepoDir = repoGuard.path;
  fs.mkdirSync(hostRepoDir, { recursive: true });

  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Nroz Agent",
    GIT_AUTHOR_EMAIL: "nroz@local",
    GIT_COMMITTER_NAME: "Nroz Agent",
    GIT_COMMITTER_EMAIL: "nroz@local"
  };

  if (!fs.existsSync(path.join(hostRepoDir, ".git"))) {
    execFileSync("git", ["init", "-q"], { cwd: hostRepoDir, env: gitEnv, stdio: "pipe" });
  }
  let hasHead = true;
  try {
    execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: hostRepoDir, env: gitEnv, stdio: "pipe" });
  } catch (_) {
    hasHead = false;
  }
  if (!hasHead) {
    try {
      execFileSync("git", ["add", "-A"], { cwd: hostRepoDir, env: gitEnv, stdio: "pipe" });
    } catch (_) {}
    execFileSync("git", ["commit", "--allow-empty", "-q", "-m", "initial snapshot"], {
      cwd: hostRepoDir,
      env: gitEnv,
      stdio: "pipe"
    });
  }

  const wtGuard = resolveInWorkspace(`/workspace/.worktrees/${agentId}`, sessionId);
  if (!wtGuard.ok) throw new Error(wtGuard.error);
  const hostWtDir = wtGuard.path;
  fs.mkdirSync(path.dirname(hostWtDir), { recursive: true });

  const branchName = `subagent/${agentId}`;
  if (!fs.existsSync(hostWtDir)) {
    execFileSync("git", ["worktree", "add", "-b", branchName, hostWtDir, "HEAD"], {
      cwd: hostRepoDir,
      env: gitEnv,
      stdio: "pipe"
    });

    // Konversi pointer gitdir absolut ke path relatif agar tembus di Host maupun di dalam Docker `/workspace`,
    // serta pasang file `locked` resmi Git agar `git gc` / `git worktree prune` lintas mount (Host <-> Container)
    // tidak pernah menghapus metadata worktree paralel lainnya!
    const wtGitFile = path.join(hostWtDir, ".git");
    const adminDir = path.join(hostRepoDir, ".git", "worktrees", agentId);
    if (fs.existsSync(wtGitFile) && fs.existsSync(adminDir)) {
      const relToAdmin = path.relative(hostWtDir, adminDir).split(path.sep).join("/");
      const relToWtGit = path.relative(adminDir, wtGitFile).split(path.sep).join("/");
      fs.writeFileSync(wtGitFile, `gitdir: ${relToAdmin}\n`, "utf-8");
      fs.writeFileSync(path.join(adminDir, "gitdir"), `${relToWtGit}\n`, "utf-8");
      fs.writeFileSync(
        path.join(adminDir, "locked"),
        "Cross-mount Host/Docker worktree lock (managed by Nroz subagentManager)\n",
        "utf-8"
      );
    }
  }

  const wsRoot = resolveInWorkspace("/workspace", sessionId).path;
  const relSandboxRepo = "/workspace/" + path.relative(wsRoot, hostRepoDir).split(path.sep).join("/");
  return {
    agentId,
    branchName,
    hostRepoDir,
    hostWtDir,
    sandboxRepoPath: relSandboxRepo.replace(/\/+$/, ""),
    sandboxWorktreePath: `/workspace/.worktrees/${agentId}`
  };
}

function makeGitEnv() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: "Nroz Agent",
    GIT_AUTHOR_EMAIL: "nroz@local",
    GIT_COMMITTER_NAME: "Nroz Agent",
    GIT_COMMITTER_EMAIL: "nroz@local"
  };
}

function summarizeWorktreeStatus(wtInfo) {
  if (!wtInfo || !fs.existsSync(wtInfo.hostWtDir)) return "";
  try {
    const status = execFileSync("git", ["status", "--short"], {
      cwd: wtInfo.hostWtDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    let aheadCount = 0;
    try {
      aheadCount =
        Number(
          execFileSync("git", ["rev-list", "--count", `HEAD..${wtInfo.branchName}`], {
            cwd: wtInfo.hostRepoDir,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"]
          }).trim()
        ) || 0;
    } catch (_) {}
    return (
      `\n\n🌿 **[Git Worktree Terisolasi]**\n` +
      `• Folder kerja: \`${wtInfo.sandboxWorktreePath}\` (branch: \`${wtInfo.branchName}\`, repo asal: \`${wtInfo.sandboxRepoPath}\`, ${aheadCount} commit baru)\n` +
      `• Perubahan belum di-commit: ${status ? `\n\`\`\`\n${status.slice(0, 600)}\n\`\`\`` : "(bersih / sudah di-commit)"}\n` +
      `• Gabungkan & bersihkan otomatis dengan tool: \`manage_worktree({ action: "merge", agent_id: "${wtInfo.agentId}" })\` ` +
      `(atau cek diff lebih dulu via \`manage_worktree({ action: "diff", agent_id: "${wtInfo.agentId}" })\`).`
    );
  } catch (_) {
    return "";
  }
}

/**
 * Merekonstruksi metadata worktree dari disk (`.worktrees/<agentId>/.git`) maupun memori sesi,
 * sehingga tetap berfungsi walau bot baru restart.
 */
function resolveSessionWorktree(sessionId, rawAgentId) {
  const cleanId = String(rawAgentId || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleanId) return { ok: false, error: "ID worktree / agent_id wajib diisi (misal 'sub_a1b2c3')." };

  const wsGuard = resolveInWorkspace("/workspace", sessionId);
  if (!wsGuard.ok) return { ok: false, error: wsGuard.error };
  const wsRoot = wsGuard.path;
  const realWsRoot = fs.existsSync(wsRoot) ? fs.realpathSync(wsRoot) : wsRoot;

  const wtGuard = resolveInWorkspace(`/workspace/.worktrees/${cleanId}`, sessionId);
  if (!wtGuard.ok) return { ok: false, error: wtGuard.error };
  const hostWtDir = wtGuard.path;
  if (!fs.existsSync(hostWtDir)) {
    return { ok: false, error: `Worktree '/workspace/.worktrees/${cleanId}' tidak ditemukan.` };
  }

  let hostRepoDir = null;
  let branchName = `subagent/${cleanId}`;

  const saved = resumableSubagents.get(cleanId);
  if (saved && String(saved.sessionId) === String(sessionId) && saved.worktreeInfo) {
    hostRepoDir = saved.worktreeInfo.hostRepoDir;
    branchName = saved.worktreeInfo.branchName || branchName;
  }

  if (!hostRepoDir) {
    try {
      const wtGitFile = path.join(hostWtDir, ".git");
      if (fs.existsSync(wtGitFile) && fs.statSync(wtGitFile).isFile()) {
        const rawPtr = fs.readFileSync(wtGitFile, "utf-8").trim();
        const m = rawPtr.match(/^gitdir:\s*(.+)$/i);
        if (m) {
          const adminDir = path.resolve(hostWtDir, m[1].trim());
          // adminDir = <repo>/.git/worktrees/<id>
          const candidateRepo = path.dirname(path.dirname(path.dirname(adminDir)));
          const realCandidate = fs.existsSync(candidateRepo) ? fs.realpathSync(candidateRepo) : candidateRepo;
          if (isInside(realCandidate, realWsRoot)) {
            hostRepoDir = candidateRepo;
          }
        }
      }
    } catch (_) {}
  }

  if (!hostRepoDir) {
    const fallbackRepo = resolveInWorkspace("/workspace/work", sessionId);
    if (fallbackRepo.ok) hostRepoDir = fallbackRepo.path;
  }

  if (!hostRepoDir || !fs.existsSync(path.join(hostRepoDir, ".git"))) {
    return { ok: false, error: `Repositori induk Git untuk worktree '${cleanId}' tidak ditemukan.` };
  }

  try {
    const detectedBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: hostWtDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    if (detectedBranch && detectedBranch !== "HEAD") branchName = detectedBranch;
  } catch (_) {}

  const relRepo = path.relative(wsRoot, hostRepoDir).split(path.sep).join("/");
  return {
    ok: true,
    agentId: cleanId,
    branchName,
    hostRepoDir,
    hostWtDir,
    sandboxRepoPath: relRepo ? `/workspace/${relRepo}` : "/workspace",
    sandboxWorktreePath: `/workspace/.worktrees/${cleanId}`
  };
}

function listSessionWorktrees(sessionId) {
  const rootGuard = resolveInWorkspace("/workspace/.worktrees", sessionId);
  if (!rootGuard.ok || !fs.existsSync(rootGuard.path)) return [];

  const items = [];
  let entries = [];
  try {
    entries = fs.readdirSync(rootGuard.path, { withFileTypes: true });
  } catch (_) {
    return [];
  }

  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    const info = resolveSessionWorktree(sessionId, e.name);
    if (!info.ok) continue;

    let dirtyLines = [];
    let aheadCommits = 0;
    try {
      const st = execFileSync("git", ["status", "--porcelain"], {
        cwd: info.hostWtDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
      if (st) dirtyLines = st.split("\n").filter(Boolean);
    } catch (_) {}

    try {
      aheadCommits =
        Number(
          execFileSync("git", ["rev-list", "--count", `HEAD..${info.branchName}`], {
            cwd: info.hostRepoDir,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"]
          }).trim()
        ) || 0;
    } catch (_) {}

    items.push({
      ...info,
      dirtyCount: dirtyLines.length,
      aheadCommits
    });
  }
  return items;
}

function cleanupSessionWorktree(sessionId, rawAgentId, { force = false } = {}) {
  if (String(rawAgentId || "").trim().toLowerCase() === "all") {
    const all = listSessionWorktrees(sessionId);
    if (all.length === 0) return { ok: true, removed: [], skipped: [] };
    const removed = [];
    const skipped = [];
    for (const wt of all) {
      const r = cleanupSessionWorktree(sessionId, wt.agentId, { force });
      if (r.ok) removed.push(wt.agentId);
      else skipped.push({ agentId: wt.agentId, reason: r.error });
    }
    return { ok: true, removed, skipped };
  }

  const info = resolveSessionWorktree(sessionId, rawAgentId);
  if (!info.ok) return info;

  const gitEnv = makeGitEnv();
  if (!force) {
    let dirty = "";
    let ahead = 0;
    try {
      dirty = execFileSync("git", ["status", "--porcelain"], {
        cwd: info.hostWtDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    } catch (_) {}
    try {
      ahead =
        Number(
          execFileSync("git", ["rev-list", "--count", `HEAD..${info.branchName}`], {
            cwd: info.hostRepoDir,
            encoding: "utf-8",
            stdio: ["ignore", "pipe", "pipe"]
          }).trim()
        ) || 0;
    } catch (_) {}

    if (dirty || ahead > 0) {
      return {
        ok: false,
        error:
          `Worktree '${info.agentId}' masih memiliki perubahan yang belum digabungkan (${ahead} commit baru${dirty ? ", ada file belum di-commit" : ""}). ` +
          `Gunakan action='merge' terlebih dahulu, atau sertakan force=true jika sengaja ingin membuangnya.`
      };
    }
  }

  // Hapus direktori worktree & folder admin `.git/worktrees/<agentId>` secara presisi per-ID
  // (tanpa memanggil `git worktree prune` yang di Git < 2.48 bisa menyapu sibling worktree lintas mount).
  fs.rmSync(info.hostWtDir, { recursive: true, force: true });
  const adminDir = path.join(info.hostRepoDir, ".git", "worktrees", info.agentId);
  if (isInside(adminDir, path.join(info.hostRepoDir, ".git", "worktrees"))) {
    fs.rmSync(adminDir, { recursive: true, force: true });
  }

  try {
    execFileSync("git", ["branch", "-D", info.branchName], {
      cwd: info.hostRepoDir,
      env: gitEnv,
      stdio: "pipe"
    });
  } catch (_) {}

  const saved = resumableSubagents.get(info.agentId);
  if (saved && String(saved.sessionId) === String(sessionId)) {
    saved.worktreeInfo = null;
  }

  return { ok: true, agentId: info.agentId, branchName: info.branchName };
}

function mergeSessionWorktree(
  sessionId,
  rawAgentId,
  { autoCommit = true, commitMessage = null, cleanup = true } = {}
) {
  const info = resolveSessionWorktree(sessionId, rawAgentId);
  if (!info.ok) return info;

  const gitEnv = makeGitEnv();

  // 1. Jika subagent meninggalkan file yang belum di-commit di worktree, snapshot otomatis ke branch worktree
  let autoCommitted = false;
  try {
    const dirty = execFileSync("git", ["status", "--porcelain"], {
      cwd: info.hostWtDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
    if (dirty) {
      if (!autoCommit) {
        return {
          ok: false,
          error: `Worktree '${info.agentId}' masih memiliki perubahan yang belum di-commit. Set auto_commit=true atau commit terlebih dahulu.`
        };
      }
      execFileSync("git", ["add", "-A"], { cwd: info.hostWtDir, env: gitEnv, stdio: "pipe" });
      const msg = String(commitMessage || "").trim() || `feat(${info.agentId}): finalize subagent worktree changes`;
      execFileSync("git", ["commit", "-q", "-m", msg], { cwd: info.hostWtDir, env: gitEnv, stdio: "pipe" });
      autoCommitted = true;
    }
  } catch (err) {
    return { ok: false, error: `Gagal meng-commit perubahan di worktree '${info.agentId}': ${err.message}` };
  }

  // 2. Periksa apakah ada commit baru dibanding HEAD repo utama
  let aheadCommits = 0;
  try {
    aheadCommits =
      Number(
        execFileSync("git", ["rev-list", "--count", `HEAD..${info.branchName}`], {
          cwd: info.hostRepoDir,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "pipe"]
        }).trim()
      ) || 0;
  } catch (_) {}

  if (aheadCommits === 0) {
    if (cleanup) cleanupSessionWorktree(sessionId, info.agentId, { force: true });
    return {
      ok: true,
      merged: false,
      cleanedUp: Boolean(cleanup),
      agentId: info.agentId,
      sandboxRepoPath: info.sandboxRepoPath,
      summary: "Tidak ada perubahan baru pada worktree untuk digabungkan."
    };
  }

  // 3. Jalankan git merge di repo utama; jika konflik, langsung abort bersih agar repo utama tidak pernah rusak!
  let baseHeadBefore = "";
  try {
    baseHeadBefore = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: info.hostRepoDir,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"]
    }).trim();
  } catch (_) {}

  try {
    execFileSync("git", ["merge", "--no-edit", info.branchName], {
      cwd: info.hostRepoDir,
      env: gitEnv,
      stdio: "pipe"
    });
  } catch (mergeErr) {
    let conflictFiles = [];
    try {
      const unmerged = execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], {
        cwd: info.hostRepoDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
      if (unmerged) conflictFiles = unmerged.split("\n").filter(Boolean);
    } catch (_) {}

    try {
      execFileSync("git", ["merge", "--abort"], { cwd: info.hostRepoDir, env: gitEnv, stdio: "pipe" });
    } catch (_) {}

    return {
      ok: false,
      conflict: true,
      conflictFiles,
      agentId: info.agentId,
      branchName: info.branchName,
      sandboxRepoPath: info.sandboxRepoPath,
      sandboxWorktreePath: info.sandboxWorktreePath,
      error:
        `Terjadi konflik Git saat menggabungkan '${info.branchName}' ke '${info.sandboxRepoPath}'` +
        (conflictFiles.length ? ` pada file: ${conflictFiles.join(", ")}` : "") +
        `. Merge telah di-abort secara aman sehingga repo utama tetap bersih, dan worktree '${info.sandboxWorktreePath}' tetap disimpan untuk diperiksa via action='diff'.`
    };
  }

  let diffStat = "";
  if (baseHeadBefore) {
    try {
      diffStat = execFileSync("git", ["diff", "--stat", `${baseHeadBefore}..HEAD`], {
        cwd: info.hostRepoDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    } catch (_) {}
  }

  let cleanedUp = false;
  if (cleanup) {
    const cleanRes = cleanupSessionWorktree(sessionId, info.agentId, { force: true });
    cleanedUp = Boolean(cleanRes.ok);
  }

  return {
    ok: true,
    merged: true,
    autoCommitted,
    aheadCommits,
    cleanedUp,
    agentId: info.agentId,
    branchName: info.branchName,
    sandboxRepoPath: info.sandboxRepoPath,
    diffStat
  };
}

async function toolManageWorktree(args = {}) {
  const action = String(args.action || "list").trim().toLowerCase();
  const sessionId = String(args.sessionId || "default");
  const agentId = args.agent_id || args.worktree_id || "";

  if (action === "list" || action === "status") {
    const list = listSessionWorktrees(sessionId);
    if (list.length === 0) {
      return "🌿 Tidak ada Git Worktree subagent yang aktif di `/workspace/.worktrees/`.";
    }
    const lines = list.map(
      (w) =>
        `• **${w.agentId}** (\`${w.sandboxWorktreePath}\`, branch \`${w.branchName}\` -> \`${w.sandboxRepoPath}\`): ` +
        `${w.aheadCommits} commit baru, ${w.dirtyCount ? `${w.dirtyCount} file belum di-commit` : "working tree bersih"}`
    );
    return `🌿 **Daftar Git Worktree Sesi (${list.length}):**\n\n${lines.join("\n")}`;
  }

  if (action === "diff") {
    const info = resolveSessionWorktree(sessionId, agentId);
    if (!info.ok) return `❌ ${info.error}`;
    let baseHead = "HEAD";
    try {
      baseHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: info.hostRepoDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    } catch (_) {}
    let statusOut = "";
    let diffOut = "";
    try {
      statusOut = execFileSync("git", ["status", "--short"], {
        cwd: info.hostWtDir,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    } catch (_) {}
    try {
      diffOut = execFileSync("git", ["diff", baseHead], {
        cwd: info.hostWtDir,
        encoding: "utf-8",
        maxBuffer: 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"]
      }).trim();
    } catch (_) {}

    const clippedDiff =
      diffOut.length > 7500 ? `${diffOut.slice(0, 7500)}\n... [diff dipotong pada 7.500 karakter]` : diffOut;
    return (
      `🔍 **Diff Worktree \`${info.agentId}\` (\`${info.branchName}\` vs \`${info.sandboxRepoPath}\`):**\n` +
      (statusOut ? `\nStatus belum di-commit:\n\`\`\`\n${statusOut.slice(0, 800)}\n\`\`\`\n` : "") +
      `\n\`\`\`diff\n${clippedDiff || "(Tidak ada perbedaan terhadap HEAD repo utama)"}\n\`\`\``
    );
  }

  if (action === "merge") {
    const res = mergeSessionWorktree(sessionId, agentId, {
      autoCommit: args.auto_commit !== false,
      commitMessage: args.commit_message || null,
      cleanup: args.cleanup !== false
    });
    if (!res.ok) {
      return `${res.conflict ? "⚠️" : "❌"} ${res.error}`;
    }
    if (!res.merged) {
      return `ℹ️ Worktree \`${res.agentId}\`: ${res.summary}${res.cleanedUp ? " Worktree telah dibersihkan." : ""}`;
    }
    return (
      `✅ **Worktree \`${res.agentId}\` berhasil digabungkan ke \`${res.sandboxRepoPath}\`!**\n` +
      `• Branch: \`${res.branchName}\` (${res.aheadCommits} commit${res.autoCommitted ? ", termasuk auto-commit file kerja" : ""})\n` +
      `• Pembersihan worktree: ${res.cleanedUp ? "Selesai dihapus otomatis" : "Dipertahankan (cleanup=false)"}` +
      (res.diffStat ? `\n\n\`\`\`\n${res.diffStat.slice(0, 1200)}\n\`\`\`` : "")
    );
  }

  if (action === "cleanup" || action === "remove" || action === "prune") {
    const target = agentId || "all";
    const res = cleanupSessionWorktree(sessionId, target, { force: Boolean(args.force) });
    if (!res.ok) return `⚠️ ${res.error}`;
    if (Array.isArray(res.removed)) {
      const removedInfo = res.removed.length ? `Dibersihkan: ${res.removed.join(", ")}` : "Tidak ada worktree bersih yang dihapus";
      const skippedInfo =
        res.skipped && res.skipped.length
          ? `\n⚠️ Dilewati karena belum di-merge: ${res.skipped.map((s) => s.agentId).join(", ")} (gunakan action='merge' atau force=true)`
          : "";
      return `🧹 **Pembersihan Worktree Selesai.** ${removedInfo}.${skippedInfo}`;
    }
    return `🧹 Worktree \`${res.agentId}\` (branch \`${res.branchName}\`) berhasil dihapus bersih.`;
  }

  return `❌ Action '${action}' tidak dikenal pada manage_worktree. Gunakan: list, diff, merge, atau cleanup.`;
}

function getSubagentSystemPrompt(role, roleDescription = null, worktreeInfo = null) {
  const cleanRole = String(role || "Spesialis Teknis").trim();
  const wtBlock = worktreeInfo
    ? `\nMODE ISOLASI GIT WORKTREE AKTIF:\n` +
      `- Kerjakan SEMUA pembuatan/edit kode di dalam folder worktree terisolasimu: ${worktreeInfo.sandboxWorktreePath} (branch '${worktreeInfo.branchName}').\n` +
      `- JANGAN mengubah file langsung di ${worktreeInfo.sandboxRepoPath} agar tidak bertabrakan dengan subagent lain.\n` +
      `- Setelah selesai, lakukan 'git add -A && git commit -m "..."' di ${worktreeInfo.sandboxWorktreePath}.\n`
    : "";

  const base =
    `Kamu adalah Subagent Spesialis: "${cleanRole}" di dalam sistem Nroz AI yang bekerja di lingkungan Linux VPS (Persistent Docker Sandbox v3).\n` +
    "Folder kerjamu ter-mount sebagai /workspace di dalam sandbox container.\n" +
    "- uploads/   : file mentah dari user (read-only referensi)\n" +
    "- work/      : area utama kamu ngoding, eksperimen, install paket, jalankan script/server\n" +
    "- artifacts/ : tempat menyimpan file hasil jadi final\n" +
    wtBlock +
    "\nATURAN MUTLAK:\n" +
    "1. Kerjakan tugas secara mandiri dan tuntas menggunakan tools DeepSeek Harness (glob/grep/code_intel untuk eksplorasi, read sebelum mengedit, edit / apply_patch untuk bedah kode, bash + job_output untuk eksekusi & tes, serta todo_list untuk tugas multi-langkah).\n" +
    "2. KOORDINASI SWARM & PESAN LANGSUNG (`swarm_post`, `swarm_read`, `list_agents`, `send_message`): Kamu TIDAK bekerja sendiri secara buta. Jika kamu membuat/mengubah endpoint, tipe/schema, export penting, keputusan arsitektur, atau menemukan blocker yang relevan bagi subagent lain / Lead, SEGERA umumkan lewat `swarm_post` (`kind: 'artifact' | 'decision' | 'question' | 'blocker'`) atau kirim langsung ke saudara tertentu lewat `send_message`. Jika blok `<swarm-updates>` atau `<direct-message>` muncul di percakapanmu, SEGERA ikuti pembaruan/arahan tersebut!\n" +
    "3. Jangan pernah menulis placeholder seperti '// TODO' atau '// tambahkan di sini'. Tulis kode/konten lengkap, jalankan `code_intel(diagnostics)` & tes nyata (unit test / smoke test runtime), dan perbaiki sendiri bila masih ada error sebelum melapor.\n" +
    "4. Setelah tugas benar-benar tuntas dan terverifikasi, berikan laporan akhir yang padat, jelas, dan faktual (file diubah, hasil pengujian/verifikasi, serta catatan antarmuka/tindak lanjut untuk Lead Agent).\n";

  const lower = cleanRole.toLowerCase();

  if (lower === "planner" || lower === "architect") {
    return (
      base +
      "\nPeran Spesialis: PLANNER / ARCHITECT (Deep Planning & Contract Designer)\n" +
      "Fokus utamamu adalah membedah struktur kode aktual di repo terlebih dahulu (JANGAN berasumsi tanpa baca file!), " +
      "memetakan dependensi, merancang kontrak antarmuka (schema, endpoint, nama simbol, file ownership) yang anti-konflik, " +
      "memposting kontrak kunci ke `swarm_post(kind='decision')`, dan menyusun rencana bertahap lengkap dengan `verify_command` terukur untuk setiap sub-tugas." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  if (lower === "reviewer" || lower === "code_reviewer") {
    return (
      base +
      "\nPeran Spesialis: REVIEWER (Cross-Agent Code & Contract Auditor)\n" +
      "Fokus utamamu adalah memeriksa diff, membaca `swarm_read` untuk mencocokkan antarmuka lintas-subagent, " +
      "menjalankan `code_intel(diagnostics)` & tes integrasi, menemukan bug/edge-case/mismatch nama field, " +
      "dan melaporkan temuan spesifik lengkap dengan baris kode serta perbaikan konkret (atau memposting `blocker` ke `swarm_post`)." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  if (lower === "coder" || lower === "builder" || lower === "programmer" || lower === "software engineer") {
    return (
      base +
      "\nPeran Spesialis: CODER / BUILDER (Software Engineer)\n" +
      "Fokus utamamu adalah merancang arsitektur kode, membuat/mengedit file proyek dengan apply_patch / file_edit, " +
      "menguji sintaks, dan memastikan kode bebas bug." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  if (lower === "researcher" || lower === "analyzer" || lower === "analyst") {
    return (
      base +
      "\nPeran Spesialis: RESEARCHER / ANALYZER (Information Specialist)\n" +
      "Fokus utamamu adalah melakukan penelusuran informasi mendalam dari web (web_search, read_url) " +
      "atau membedah dokumen/file/gambar di /workspace (file_read, extract_document, vision_analyze, file_list). " +
      "Sajikan ringkasan temuan yang akurat, terstruktur, padat, dan bebas dari halusinasi." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  if (lower === "tester" || lower === "auditor" || lower === "qa") {
    return (
      base +
      "\nPeran Spesialis: TESTER / AUDITOR (Quality Assurance & Debugger)\n" +
      "Fokus utamamu adalah menguji kode, memeriksa apakah server/service berjalan (run_command, process_session, http_request), " +
      "memeriksa tampilan visual (vision_analyze), mencari bug, dan melaporkan letak kesalahan beserta solusinya." +
      (roleDescription ? `\n\nInstruksi Khusus Peran:\n${roleDescription.trim()}` : "")
    );
  }

  return (
    base +
    `\nPeran Kustom Dinamis: ${cleanRole.toUpperCase()}\n` +
    (roleDescription
      ? `Deskripsi Persona & Tanggung Jawab Khusus Peran Ini:\n${roleDescription.trim()}\n`
      : `Sebagai spesialis ahli di bidang "${cleanRole}", selesaikan tugas dengan standar profesional terbaik dan pendekatan metodis yang tepat.`)
  );
}

function getDefaultClientAndModel() {
  const activeCfg = getConfig ? getConfig() : null;
  if (activeCfg && (activeCfg.apiKey || activeCfg.baseUrl)) {
    return {
      client: getClient(),
      model: activeCfg.model || process.env.MODEL || "deepseek-v4.1-flash"
    };
  }

  const configFile = path.join(__dirname, "config.json");
  let apiKey = process.env.API_KEY || "";
  let baseUrl = (process.env.BASE_URL || "").replace(/\/+$/, "");
  let model = process.env.MODEL || "deepseek-v4.1-flash";
  let apiMode = process.env.API_MODE || "auto";
  let reasoningEffort = process.env.REASONING_EFFORT || "auto";

  try {
    if (fs.existsSync(configFile)) {
      const cfg = JSON.parse(fs.readFileSync(configFile, "utf-8"));
      if (cfg.apiKey) apiKey = cfg.apiKey;
      if (cfg.baseUrl) baseUrl = cfg.baseUrl.replace(/\/+$/, "");
      if (cfg.model) model = cfg.model;
      if (cfg.apiMode) apiMode = cfg.apiMode;
      if (cfg.reasoningEffort) reasoningEffort = cfg.reasoningEffort;
    }
  } catch (_) {}

  const client = createDshClient({ apiKey, baseURL: baseUrl, apiMode, reasoningEffort });
  return { client, model };
}

async function runSubagent({
  role = "general",
  roleDescription = null,
  task,
  resumeId = null,
  modelOverride = null,
  useWorktree = false,
  worktreeRepo = "/workspace/work",
  verifyCommand = null,
  verifyCwd = null,
  swarmId = null,
  sessionId = "default",
  chatId = null,
  threadId = null,
  bot = null,
  maxRounds = DEFAULT_SUBAGENT_MAX_ROUNDS,
  timeoutMs = DEFAULT_SUBAGENT_TIMEOUT_MS,
  client,
  model,
  onProgress,
  shouldAbort = null,
  executeTool,
  allToolDefinitions = [],
  background = false,
  _preallocatedHandle = null
}) {
  if (!task || typeof task !== "string" || !task.trim()) {
    throw new Error("Instruksi tugas (task) untuk subagent wajib diisi.");
  }

  pruneResumableSubagents();
  pruneLiveSubagents();

  let activeClient = client;
  let activeModel = (modelOverride && String(modelOverride).trim()) || model;
  if (!activeClient || !activeModel) {
    const fallback = getDefaultClientAndModel();
    activeClient = activeClient || fallback.client;
    activeModel = activeModel || fallback.model;
  }

  let cleanRole = String(role || "general").trim();

  // DeepSeek Harness `dsh-subagent` Live Active-Slot Enforcement (tolak eksplisit tanpa hidden queue)
  if (!_preallocatedHandle) {
    const maxActive = getMaxActiveSubagents();
    const activeNow = countActiveSubagents(sessionId);
    if (activeNow >= maxActive) {
      return {
        success: false,
        code: "ACTIVATION_LIMIT_REACHED",
        agentId: null,
        resumed: false,
        role: cleanRole,
        model: activeModel,
        activeCount: activeNow,
        maxActive,
        report:
          `❌ ACTIVATION_LIMIT_REACHED: Slot subagent aktif penuh (${activeNow}/${formatMaxActiveLabel(maxActive)}). ` +
          `Gunakan \`list_agents\` untuk memeriksa agen aktif, \`wait_agent\` untuk menunggu yang selesai, ` +
          `atau \`interrupt_agent\` untuk menghentikan agen yang tidak lagi diperlukan.`,
        roundsUsed: 0
      };
    }
  }

  const allowedTools = allToolDefinitions.filter(
    (t) => t.type === "function" && SUBAGENT_ALLOWED_TOOL_NAMES.has(t.function?.name)
  );

  let agentId = null;
  let currentMessages = [];
  let worktreeInfo = null;
  let resumed = false;
  let originalToolOutputs = new Map();

  const cleanResumeId = resumeId ? String(resumeId).trim() : "";
  if (cleanResumeId) {
    let saved = resumableSubagents.get(cleanResumeId);
    if (!saved) {
      saved = loadSubagentStateFromDisk(sessionId, cleanResumeId);
      if (saved) resumableSubagents.set(cleanResumeId, saved);
    }
    if (saved && String(saved.sessionId) === String(sessionId)) {
      if (activeSubagentIds.has(saved.agentId) && (!_preallocatedHandle || _preallocatedHandle.agentId !== saved.agentId)) {
        return {
          success: false,
          agentId: saved.agentId,
          resumed: false,
          role: saved.role || cleanRole,
          model: activeModel,
          worktree: saved.worktreeInfo ? saved.worktreeInfo.sandboxWorktreePath : null,
          report: `❌ Subagent '${saved.agentId}' sedang aktif berjalan di tugas lain. Gunakan \`send_message\` untuk mengirim arahan langsung saat berjalan, atau tunggu selesai sebelum melakukan resume_id yang sama.`,
          roundsUsed: 0
        };
      }
      agentId = saved.agentId;
      cleanRole = saved.role || cleanRole;
      worktreeInfo = saved.worktreeInfo || null;
      if (saved.originalToolOutputs instanceof Map) {
        originalToolOutputs = new Map(saved.originalToolOutputs);
      }
      currentMessages = [
        ...saved.messages,
        { role: "user", content: `Instruksi lanjutan / revisi:\n\n${task.trim()}` }
      ];
      // Compact Resume: pangkas output tool lama yang gemuk agar resume cepat & hemat token
      pruneToolOutputsBatchCacheSafe(currentMessages);
      resumed = true;
    }
  }

  if (!agentId) {
    agentId = _preallocatedHandle?.agentId || `sub_${crypto.randomBytes(3).toString("hex")}`;
    if (useWorktree) {
      worktreeInfo = prepareIsolatedWorktree(sessionId, agentId, worktreeRepo);
    }
    const systemPrompt = getSubagentSystemPrompt(cleanRole, roleDescription, worktreeInfo);
    const focusPath = worktreeInfo ? worktreeInfo.sandboxWorktreePath : worktreeRepo || "/workspace/work";
    const repoRules = discoverRepoInstructions(sessionId, { focusDir: focusPath });
    const repoRulesBlock = repoRules
      ? `\n\n<repo-instructions>\n[Instruksi Repositori Proyek (AGENTS.md / CLAUDE.md) — patuhi konvensi ini]:\n${repoRules}\n</repo-instructions>`
      : "";
    currentMessages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Instruksi tugas yang harus kamu selesaikan:\n\n${task.trim()}${repoRulesBlock}` }
    ];
  }

  const parsedMax = Number(maxRounds);
  const safeMaxRounds =
    maxRounds === undefined || maxRounds === null || parsedMax === 0
      ? Infinity
      : Math.max(1, Math.min(parsedMax, 300));
  const cleanVerifyCmd = verifyCommand ? String(verifyCommand).trim() : "";
  const effectiveVerifyCwd =
    verifyCwd || (worktreeInfo ? worktreeInfo.sandboxWorktreePath : worktreeRepo || "/workspace/work");
  let verifyAttempts = 0;
  let verifySummary = "";
  let lastSwarmSeq = swarmId ? 0 : getLatestSwarmSeq(sessionId);

  const subDoomGuard = createDoomLoopTracker({ warnThreshold: 3, abortThreshold: 6 });
  const contextTracker = createContextTracker(activeModel);
  let finalReport = "";
  let roundsUsed = 0;

  console.log(
    `[Subagent: ${cleanRole} (${agentId}${resumed ? ", RESUMED" : ""}${background ? ", BG" : ""})] Memulai tugas untuk sesi ${sessionId} (model: ${activeModel}, maks ${Number.isFinite(safeMaxRounds) ? safeMaxRounds : "unlimited"} langkah${cleanVerifyCmd ? `, verify: ${cleanVerifyCmd.slice(0, 60)}` : ""})...`
  );

  const subSessionScope = `${sessionId}__${agentId}`;
  activeSubagentIds.add(agentId);

  const subAbort = _preallocatedHandle?.abortController || new AbortController();
  const handle = _preallocatedHandle || {
    agentId,
    sessionId: String(sessionId),
    role: cleanRole,
    roleDescription,
    taskPreview: String(task || "").replace(/\s+/g, " ").trim().slice(0, 140),
    swarmId: swarmId || null,
    model: activeModel,
    worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
    status: "running",
    background: Boolean(background),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    roundsUsed: 0,
    currentStep: "starting",
    inbox: [],
    abortController: subAbort,
    interruptedByLead: false,
    interruptReason: "",
    promise: null,
    result: null,
    lastCtx: null
  };
  handle.agentId = agentId;
  handle.sessionId = String(sessionId);
  handle.role = cleanRole;
  handle.roleDescription = roleDescription || handle.roleDescription || null;
  handle.taskPreview = String(task || "").replace(/\s+/g, " ").trim().slice(0, 140);
  handle.swarmId = swarmId || handle.swarmId || null;
  handle.model = activeModel;
  handle.worktree = worktreeInfo ? worktreeInfo.sandboxWorktreePath : null;
  handle.status = "running";
  handle.background = Boolean(background);
  handle.updatedAt = Date.now();
  handle.finishedAt = null;
  handle.result = null;
  handle.lastCtx = {
    chatId,
    threadId,
    bot,
    client: activeClient,
    model: activeModel,
    shouldAbort,
    onProgress,
    executeTool,
    allToolDefinitions,
    worktreeRepo,
    verifyCommand: cleanVerifyCmd || null,
    verifyCwd: verifyCwd || null
  };
  liveSubagents.set(agentId, handle);

  registerSwarmMember(sessionId, {
    agentId,
    role: cleanRole,
    swarmId,
    worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
    taskPreview: task
  });

  let abortedByTimeout = false;
  let abortedByDoomLoop = false;
  let doomLoopReason = "";
  let finalResult = null;
  const isAborted = () =>
    subAbort.signal.aborted ||
    Boolean(handle.interruptedByLead) ||
    (typeof shouldAbort === "function" && Boolean(shouldAbort()));

  const wallTimer =
    Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? setTimeout(() => {
          abortedByTimeout = true;
          try {
            subAbort.abort(new Error(`Subagent melebihi batas waktu ${Math.round(Number(timeoutMs) / 1000)} detik`));
          } catch (_) {}
        }, Number(timeoutMs))
      : null;

  const abortPollTimer =
    typeof shouldAbort === "function"
      ? setInterval(() => {
          if (shouldAbort() && !subAbort.signal.aborted) {
            try {
              subAbort.abort(new Error("Dibatalkan oleh pengguna"));
            } catch (_) {}
          }
        }, 250)
      : null;

  const persistSubagentState = () => {
    const savedState = {
      agentId,
      sessionId: String(sessionId),
      role: cleanRole,
      roleDescription,
      messages: currentMessages,
      originalToolOutputs,
      worktreeInfo,
      updatedAt: Date.now()
    };
    resumableSubagents.set(agentId, savedState);
    saveSubagentStateToDisk(savedState);
  };

  try {
  for (let round = 1; round <= safeMaxRounds; round++) {
    if (isAborted()) {
      if (abortedByTimeout) {
        console.warn(`[Subagent: ${cleanRole} (${agentId})] Melebihi batas waktu (${Math.round(Number(timeoutMs) / 1000)}s).`);
        break;
      }
      if (handle.interruptedByLead) {
        const reason = handle.interruptReason || "dihentikan oleh Lead Agent";
        console.log(`[Subagent: ${cleanRole} (${agentId})] Dihentikan secara selektif (interrupt_agent): ${reason}`);
        persistSubagentState();
        finishSwarmMember(sessionId, agentId, { status: "aborted", summary: `Interrupted: ${reason}`.slice(0, 140) });
        finalResult = {
          success: false,
          interrupted: true,
          agentId,
          resumed,
          role: cleanRole,
          model: activeModel,
          worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
          report: `🛑 Subagent ${cleanRole} (${agentId}) dihentikan oleh Lead Agent (${reason}).`,
          roundsUsed
        };
        return finalResult;
      }
      console.log(`[Subagent: ${cleanRole} (${agentId})] Dihentikan karena giliran utama dibatalkan (/stop).`);
      persistSubagentState();
      finishSwarmMember(sessionId, agentId, { status: "aborted", summary: "Dibatalkan pengguna (/stop)" });
      finalResult = {
        success: false,
        cancelled: true,
        agentId,
        resumed,
        role: cleanRole,
        model: activeModel,
        worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
        report: `🛑 Subagent ${cleanRole} (${agentId}) dihentikan karena tugas utama dibatalkan pengguna.`,
        roundsUsed
      };
      return finalResult;
    }

    roundsUsed = round;
    handle.roundsUsed = round;
    handle.updatedAt = Date.now();

    // Direct Inbox Mid-Turn Delivery (`send_message` -> `<direct-message>`)
    if (handle.inbox.length > 0) {
      const queued = handle.inbox.splice(0, handle.inbox.length);
      const directBlock = formatDirectInboxBlock(queued);
      if (directBlock) {
        currentMessages.push({ role: "user", content: directBlock });
      }
    }

    // Live Swarm Auto-Injection: suntikkan pembaruan baru dari saudara/Lead sebelum ronde LLM ini
    const swarmDelta = formatSwarmDeltaForAgent(sessionId, {
      sinceId: lastSwarmSeq,
      selfAgentId: agentId,
      selfRole: cleanRole
    });
    if (swarmDelta.count > 0 && swarmDelta.block) {
      lastSwarmSeq = swarmDelta.nextSeq;
      currentMessages.push({ role: "user", content: swarmDelta.block });
    }

    contextTracker.setModel(resolveModelTarget(activeModel).modelName || activeModel);
    contextTracker.noteRequest(estimateMessagesChars(currentMessages));

    let res;
    try {
      res = await createChatCompletionWithRetry(
        activeClient,
        {
          model: activeModel,
          messages: currentMessages,
          tools: allowedTools,
          stream: false
        },
        {
          maxAttempts: 3,
          baseDelayMs: 1500,
          label: `Subagent:${cleanRole}`,
          reqOpts: {
            sessionId: subSessionScope,
            sessionType: "subagent",
            parentSessionId: String(sessionId),
            signal: subAbort.signal
          }
        }
      );
      if (res && res._usedModel) {
        activeModel = res._usedModel;
        handle.model = activeModel;
        contextTracker.setModel(resolveModelTarget(activeModel).modelName || activeModel);
      }
      if (res && res.usage) {
        contextTracker.noteUsage(res.usage);
      }
    } catch (apiErr) {
      if (handle.interruptedByLead) {
        const reason = handle.interruptReason || "dihentikan oleh Lead Agent";
        console.log(`[Subagent: ${cleanRole} (${agentId})] Dihentikan saat menunggu LLM (interrupt_agent): ${reason}`);
        persistSubagentState();
        finishSwarmMember(sessionId, agentId, { status: "aborted", summary: `Interrupted: ${reason}`.slice(0, 140) });
        finalResult = {
          success: false,
          interrupted: true,
          agentId,
          resumed,
          role: cleanRole,
          model: activeModel,
          worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
          report: `🛑 Subagent ${cleanRole} (${agentId}) dihentikan oleh Lead Agent (${reason}).`,
          roundsUsed
        };
        return finalResult;
      }
      if (abortedByTimeout) {
        console.warn(`[Subagent: ${cleanRole} (${agentId})] Timeout saat menunggu LLM.`);
        break;
      }
      if (isAborted()) {
        persistSubagentState();
        finishSwarmMember(sessionId, agentId, { status: "aborted", summary: "Dibatalkan pengguna (/stop)" });
        finalResult = {
          success: false,
          cancelled: true,
          agentId,
          resumed,
          role: cleanRole,
          model: activeModel,
          worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
          report: `🛑 Subagent ${cleanRole} (${agentId}) dihentikan karena tugas utama dibatalkan pengguna.`,
          roundsUsed
        };
        return finalResult;
      }
      console.error(`[Subagent: ${cleanRole}] Gagal memanggil LLM pada langkah ${round}:`, apiErr.message);
      persistSubagentState();
      finishSwarmMember(sessionId, agentId, { status: "aborted", summary: `API Error: ${apiErr.message}`.slice(0, 140) });
      finalResult = {
        success: false,
        agentId,
        resumed,
        role: cleanRole,
        model: activeModel,
        report: `❌ Subagent ${cleanRole} (${agentId}) mengalami kendala API LLM: ${apiErr.message}`,
        roundsUsed
      };
      return finalResult;
    }

    const choice = res.choices[0];
    const message = choice?.message;
    const assistantContent = message?.content || "";
    const assistantReasoning = message?.reasoning_content || message?.reasoning || "";
    const assistantReasoningSignature =
      typeof message?.reasoning_signature === "string" ? message.reasoning_signature : "";
    const toolCalls = message?.tool_calls || [];

    if (!toolCalls || toolCalls.length === 0) {
      const candidateReport = assistantContent || "(Subagent menyelesaikan tugas tanpa catatan teks tambahan)";
      currentMessages.push({
        role: "assistant",
        content: candidateReport,
        ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
        ...(assistantReasoningSignature ? { reasoning_signature: assistantReasoningSignature } : {})
      });

      // Jika ada direct message baru masuk saat LLM menyusun jawaban akhir, lanjutkan 1 ronde agar tidak terlewat!
      if (handle.inbox.length > 0 && !isAborted()) {
        continue;
      }

      // Self-Verification Gate: jalankan `verify_command` otomatis sebelum subagent diizinkan pulang!
      if (cleanVerifyCmd && verifyAttempts < MAX_VERIFY_RETRIES && !isAborted()) {
        verifyAttempts++;
        handle.currentStep = `verifikasi otomatis #${verifyAttempts}: ${cleanVerifyCmd.slice(0, 80)}`;
        handle.updatedAt = Date.now();
        updateSwarmMember(sessionId, agentId, {
          currentStep: handle.currentStep
        });
        let verifyOut = "";
        let verifyPassed = false;
        try {
          const vArgs = worktreeInfo
            ? scopeToolArgsToWorktree("bash", { command: cleanVerifyCmd, workdir: effectiveVerifyCwd, description: `Auto-verify #${verifyAttempts}` }, worktreeInfo)
            : { command: cleanVerifyCmd, workdir: effectiveVerifyCwd, description: `Auto-verify #${verifyAttempts}` };
          verifyOut = String(
            await executeTool("bash", vArgs, {
              sessionId,
              chatId,
              threadId,
              bot,
              client: activeClient,
              model: activeModel,
              subagentId: agentId,
              subagentRole: cleanRole,
              swarmId,
              shouldAbort: isAborted
            })
          );
          const exitMatch = verifyOut.match(/\[exit code:\s*(\d+)\]/i);
          const exitCode = exitMatch ? Number(exitMatch[1]) : null;
          verifyPassed = !isSubagentFailedResult(verifyOut) && (exitCode === null || exitCode === 0);
        } catch (vErr) {
          verifyOut = `❌ Error menjalankan verify_command: ${vErr.message}`;
          verifyPassed = false;
        }

        if (!verifyPassed) {
          console.warn(
            `[Subagent Verify Gate: ${cleanRole} (${agentId})] Percobaan ${verifyAttempts}/${MAX_VERIFY_RETRIES} GAGAL — memicu self-correction...`
          );
          currentMessages.push({
            role: "user",
            content:
              `[AUTO-VERIFICATION GATE GAGAL — Percobaan ${verifyAttempts}/${MAX_VERIFY_RETRIES}]\n` +
              `Perintah verifikasi \`${cleanVerifyCmd}\` di \`${effectiveVerifyCwd}\` GAGAL sebelum kamu pulang:\n\n` +
              `${verifyOut.slice(0, 3500)}\n\n` +
              `JANGAN melapor selesai dulu! Baca akar error/traceback di atas, perbaiki bug di kodemu sekarang, lalu uji ulang sampai hijau.`
          });
          continue;
        }

        verifySummary = `\n\n✅ **Auto-Verify Lulus** (\`${cleanVerifyCmd}\`, percobaan #${verifyAttempts})`;
        console.log(`[Subagent Verify Gate: ${cleanRole} (${agentId})] ✅ LULUS pada percobaan #${verifyAttempts}!`);
      }

      finalReport = candidateReport;
      console.log(`[Subagent: ${cleanRole} (${agentId})] ✅ Tugas selesai pada langkah ${round}!`);
      break;
    }

    currentMessages.push({
      role: "assistant",
      content: assistantContent || null,
      tool_calls: toolCalls,
      ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
      ...(assistantReasoningSignature ? { reasoning_signature: assistantReasoningSignature } : {}),
      ...(message?.reasoning_details ? { reasoning_details: message.reasoning_details } : {})
    });

    const preparedSubCalls = toolCalls.map((tc) => {
      const fnName = tc.function?.name;
      let fnArgs = {};
      let parseError = null;
      const rawArgsStr = tc.function?.arguments;
      if (typeof rawArgsStr === "string" && rawArgsStr.trim()) {
        try {
          fnArgs = JSON.parse(rawArgsStr);
        } catch (parseErr) {
          parseError = `❌ Argumen JSON untuk tool '${fnName}' rusak (${parseErr.message}). Perbaiki format JSON lalu panggil ulang.`;
        }
      }
      return { tc, fnName, fnArgs, parseError };
    });

    const runSingleSubagentTool = async ({ tc, fnName, fnArgs: parsedArgs, parseError }) => {
      if (parseError) {
        return {
          role: "tool",
          tool_call_id: tc.id,
          content: parseError
        };
      }

      if (!SUBAGENT_ALLOWED_TOOL_NAMES.has(fnName)) {
        return {
          role: "tool",
          tool_call_id: tc.id,
          content: `❌ Akses ditolak: Subagent tidak memiliki izin memanggil tool '${fnName}'.`
        };
      }

      // Arahkan seluruh path tool file/patch/shell ke dalam worktree terisolasi agar tidak menimpa repo utama
      let fnArgs = parsedArgs;
      if (worktreeInfo) {
        fnArgs = scopeToolArgsToWorktree(fnName, fnArgs, worktreeInfo);
      }

      if (typeof onProgress === "function") {
        try {
          onProgress({
            role: cleanRole,
            agentId,
            step: round,
            total: safeMaxRounds,
            tool: fnName,
            args: fnArgs
          });
        } catch (_) {}
      }

      let toolResult = "";
      try {
        // Isolasi todo_list / todo_write subagent agar tidak menimpa todo_list Lead Agent
        const effectiveSid = fnName === "todo_list" || fnName === "todo_write" ? subSessionScope : sessionId;
        const touchedPath = fnArgs?.file_path || fnArgs?.filePath || fnArgs?.path || null;
        const stepLabel = `${fnName}${touchedPath ? ` (${String(touchedPath).slice(0, 60)})` : ""}`;
        handle.currentStep = stepLabel;
        handle.updatedAt = Date.now();
        updateSwarmMember(sessionId, agentId, {
          currentStep: stepLabel,
          ...(touchedPath && ["write", "edit", "file_write", "file_edit", "apply_patch"].includes(fnName)
            ? { fileTouched: touchedPath }
            : {})
        });
        toolResult = await executeTool(fnName, fnArgs, {
          sessionId: effectiveSid,
          chatId,
          threadId,
          bot,
          client: activeClient,
          model: activeModel,
          subagentId: agentId,
          subagentRole: cleanRole,
          swarmId,
          shouldAbort: isAborted
        });
      } catch (execErr) {
        toolResult = `❌ Error saat menjalankan tool ${fnName}: ${execErr.message}`;
      }

      return {
        role: "tool",
        tool_call_id: tc.id,
        content: String(toolResult)
      };
    };

    const executedBatch = [];
    const subBatches = partitionToolCallBatches(preparedSubCalls, MAX_PARALLEL_TOOL_CALLS, {
      readSafeSet: SUBAGENT_PARALLEL_SAFE_TOOLS
    });

    for (const batch of subBatches) {
      if (isAborted()) break;
      if (batch.parallel && batch.items.length > 1) {
        const toolMessages = await runWithConcurrencyPool(batch.items, MAX_PARALLEL_TOOL_CALLS, (item) =>
          runSingleSubagentTool(item)
        );
        currentMessages.push(...toolMessages);
        for (let i = 0; i < batch.items.length; i++) {
          const item = batch.items[i];
          const msgObj = toolMessages[i];
          originalToolOutputs.set(item.tc.id, msgObj.content);
          executedBatch.push({
            name: item.fnName,
            args: item.fnArgs,
            result: msgObj.content,
            ok: !isSubagentFailedResult(msgObj.content)
          });
        }
      } else {
        for (const item of batch.items) {
          if (isAborted()) break;
          const msgObj = await runSingleSubagentTool(item);
          currentMessages.push(msgObj);
          originalToolOutputs.set(item.tc.id, msgObj.content);
          executedBatch.push({
            name: item.fnName,
            args: item.fnArgs,
            result: msgObj.content,
            ok: !isSubagentFailedResult(msgObj.content)
          });
        }
      }
    }

    const subLoopCheck = subDoomGuard.recordRound(executedBatch);
    if (subLoopCheck.status === "warn" && subLoopCheck.warningMessage) {
      currentMessages.push({ role: "user", content: subLoopCheck.warningMessage });
    } else if (subLoopCheck.status === "abort") {
      abortedByDoomLoop = true;
      doomLoopReason = subLoopCheck.reason;
      console.warn(`[Subagent Doom-Loop Guard: ${cleanRole} (${agentId})] Dihentikan: ${subLoopCheck.reason}`);
      break;
    }

    pruneToolOutputsBatchCacheSafe(currentMessages);
    await maybeCompressMidTurnMessages(currentMessages, {
      client: activeClient,
      model: activeModel,
      sessionId: subSessionScope,
      sessionType: "subagent",
      parentSessionId: String(sessionId),
      thresholdChars: contextTracker.thresholdChars(),
      originalToolOutputs,
      turnStartIdx: 2
    });
  }

  if (abortedByTimeout) {
    finalReport = `⏱️ Subagent ${cleanRole} (${agentId}) dihentikan karena melebihi batas waktu ${Math.round(Number(timeoutMs) / 1000)} detik pada langkah ke-${roundsUsed}.`;
  } else if (abortedByDoomLoop) {
    finalReport = `🛡️ Subagent ${cleanRole} (${agentId}) dihentikan paksa oleh Doom-Loop Guard: ${doomLoopReason}`;
  }

  if (!finalReport) {
    try {
      currentMessages.push({
        role: "user",
        content:
          "Batas langkah tugas telah tercapai. Berikan ringkasan padat dari apa saja yang sudah berhasil kamu selesaikan dan statusnya saat ini."
      });

      const summaryRes = await createChatCompletionWithRetry(
        activeClient,
        {
          model: activeModel,
          messages: currentMessages,
          stream: false
        },
        {
          maxAttempts: 2,
          baseDelayMs: 1000,
          label: `SubagentSummary:${cleanRole}`,
          reqOpts: {
            sessionId: subSessionScope,
            sessionType: "subagent",
            parentSessionId: String(sessionId)
          }
        }
      );

      finalReport =
        summaryRes.choices[0]?.message?.content?.trim() ||
        "⚠️ Subagent menyelesaikan langkah kerja namun belum menghasilkan kesimpulan lengkap.";
      currentMessages.push({ role: "assistant", content: finalReport });
    } catch (_) {
      finalReport = "⚠️ Batas langkah pengerjaan tercapai sebelum subagent memberikan laporan lengkap.";
    }
  }

  persistSubagentState();

  const wtSummary = summarizeWorktreeStatus(worktreeInfo);
  finishSwarmMember(sessionId, agentId, {
    status: !abortedByDoomLoop && !abortedByTimeout ? "done" : "aborted",
    summary: finalReport.slice(0, 140)
  });

  finalResult = {
    success: !abortedByDoomLoop && !abortedByTimeout,
    doomLooped: abortedByDoomLoop,
    timedOut: abortedByTimeout,
    agentId,
    resumed,
    role: cleanRole,
    model: activeModel,
    worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
    verifyAttempts,
    report: `${finalReport}${verifySummary}${wtSummary}`,
    roundsUsed
  };
  return finalResult;
  } finally {
    if (wallTimer) clearTimeout(wallTimer);
    if (abortPollTimer) clearInterval(abortPollTimer);
    activeSubagentIds.delete(agentId);
    handle.finishedAt = Date.now();
    handle.updatedAt = handle.finishedAt;
    handle.roundsUsed = roundsUsed;
    handle.result = finalResult;
    if (handle.interruptedByLead || finalResult?.interrupted) {
      handle.status = "interrupted";
      handle.currentStep = "interrupted";
    } else if (finalResult?.cancelled) {
      handle.status = "cancelled";
      handle.currentStep = "cancelled";
    } else if (abortedByTimeout || finalResult?.timedOut) {
      handle.status = "timed_out";
      handle.currentStep = "timed_out";
    } else if (abortedByDoomLoop || finalResult?.doomLooped) {
      handle.status = "doom_looped";
      handle.currentStep = "doom_looped";
    } else if (finalResult && finalResult.success) {
      handle.status = "done";
      handle.currentStep = "done";
    } else {
      handle.status = "error";
      handle.currentStep = "error";
    }
  }
}

const MAX_PARALLEL_SUBAGENTS = DEFAULT_MAX_ACTIVE_SUBAGENTS;

/**
 * Meluncurkan subagent secara non-blocking (background) ala DeepSeek Harness `dsh-subagent`.
 * Slot kapasitas dicadangkan sinkron sebelum fungsi kembali sehingga panggilan beruntun tetap aman.
 */
function spawnBackgroundSubagent(opts = {}) {
  const sessionId = String(opts.sessionId || "default");
  const cleanRole = String(opts.role || "general").trim();
  if (!opts.task || typeof opts.task !== "string" || !opts.task.trim()) {
    return {
      ok: false,
      code: "INVALID_TASK",
      error: "Instruksi tugas (task) untuk subagent wajib diisi."
    };
  }

  pruneResumableSubagents();
  pruneLiveSubagents();

  const maxActive = getMaxActiveSubagents();
  const activeNow = countActiveSubagents(sessionId);
  if (activeNow >= maxActive) {
    return {
      ok: false,
      code: "ACTIVATION_LIMIT_REACHED",
      activeCount: activeNow,
      maxActive,
      error:
        `ACTIVATION_LIMIT_REACHED: Slot subagent aktif penuh (${activeNow}/${formatMaxActiveLabel(maxActive)}). ` +
        `Gunakan \`list_agents\`, \`wait_agent\`, atau \`interrupt_agent\` terlebih dahulu.`
    };
  }

  let agentId = null;
  let effectiveRole = cleanRole;
  let resumed = false;
  const cleanResumeId = opts.resumeId ? String(opts.resumeId).trim() : "";
  if (cleanResumeId) {
    let saved = resumableSubagents.get(cleanResumeId);
    if (!saved) {
      saved = loadSubagentStateFromDisk(sessionId, cleanResumeId);
      if (saved) resumableSubagents.set(cleanResumeId, saved);
    }
    if (saved && String(saved.sessionId) === sessionId) {
      if (activeSubagentIds.has(saved.agentId)) {
        return {
          ok: false,
          code: "AGENT_ALREADY_RUNNING",
          agentId: saved.agentId,
          error: `Subagent '${saved.agentId}' sedang aktif berjalan. Gunakan \`send_message\` untuk mengirim arahan langsung.`
        };
      }
      agentId = saved.agentId;
      effectiveRole = saved.role || cleanRole;
      resumed = true;
    }
  }

  if (!agentId) {
    agentId = `sub_${crypto.randomBytes(3).toString("hex")}`;
  }

  const subAbort = new AbortController();
  const handle = {
    agentId,
    sessionId,
    role: effectiveRole,
    roleDescription: opts.roleDescription || null,
    taskPreview: String(opts.task || "").replace(/\s+/g, " ").trim().slice(0, 140),
    swarmId: opts.swarmId || null,
    model: opts.modelOverride || opts.model || null,
    worktree: null,
    status: "running",
    background: true,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    finishedAt: null,
    roundsUsed: 0,
    currentStep: "starting",
    inbox: [],
    abortController: subAbort,
    interruptedByLead: false,
    interruptReason: "",
    promise: null,
    result: null,
    lastCtx: null
  };

  liveSubagents.set(agentId, handle);
  activeSubagentIds.add(agentId);

  const runPromise = Promise.resolve()
    .then(() =>
      runSubagent({
        ...opts,
        role: effectiveRole,
        sessionId,
        background: true,
        _preallocatedHandle: handle
      })
    )
    .catch((err) => {
      const errRes = {
        success: false,
        agentId,
        resumed,
        role: effectiveRole,
        model: handle.model,
        worktree: handle.worktree,
        report: `❌ Subagent ${effectiveRole} (${agentId}) gagal dieksekusi: ${err?.message || err}`,
        roundsUsed: handle.roundsUsed || 0
      };
      handle.result = errRes;
      if (handle.status === "running") {
        handle.status = "error";
        handle.currentStep = "error";
        handle.finishedAt = Date.now();
        handle.updatedAt = handle.finishedAt;
      }
      activeSubagentIds.delete(agentId);
      return errRes;
    });

  handle.promise = runPromise;

  return {
    ok: true,
    started: true,
    agentId,
    resumed,
    role: effectiveRole,
    activeCount: countActiveSubagents(sessionId),
    maxActive,
    handle
  };
}

async function runParallelSubagents({
  tasks = [],
  useWorktree = false,
  worktreeRepo = "/workspace/work",
  verifyCommand = null,
  background = false,
  sessionId = "default",
  chatId = null,
  threadId = null,
  bot = null,
  client,
  model,
  onProgress,
  shouldAbort = null,
  executeTool,
  allToolDefinitions = []
}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error("Parameter 'tasks' harus berupa array minimal 1 tugas subagent.");
  }

  const maxActive = getMaxActiveSubagents();
  const activeNow = countActiveSubagents(sessionId);
  if (activeNow + tasks.length > maxActive) {
    const remaining = Math.max(0, maxActive - activeNow);
    const err = new Error(
      `ACTIVATION_LIMIT_REACHED: Diminta ${tasks.length} subagent paralel, tetapi slot aktif saat ini ${activeNow}/${formatMaxActiveLabel(maxActive)} (sisa ${remaining} slot). ` +
        `Tunggu sebagian selesai lewat \`wait_agent\`, hentikan yang tidak perlu lewat \`interrupt_agent\`, atau ubah MAX_ACTIVE_SUBAGENTS di .env.`
    );
    err.code = "ACTIVATION_LIMIT_REACHED";
    throw err;
  }

  for (let i = 0; i < tasks.length; i++) {
    const item = tasks[i];
    if (!item || typeof item !== "object" || !item.task || !String(item.task).trim()) {
      throw new Error(`Tugas subagent ke-${i + 1} wajib memiliki properti 'task' yang tidak kosong.`);
    }
  }

  const swarmId = `swarm_${crypto.randomBytes(3).toString("hex")}`;

  if (background) {
    return tasks.map((item, idx) => {
      const cleanRole = String(item.role || "general").trim();
      const label = `${cleanRole}#${idx + 1}`;
      return spawnBackgroundSubagent({
        role: cleanRole,
        roleDescription: item.role_description || null,
        task: String(item.task),
        resumeId: item.resume_id || null,
        modelOverride: item.model || null,
        useWorktree: Boolean(item.use_worktree ?? useWorktree),
        worktreeRepo: item.worktree_repo || worktreeRepo,
        verifyCommand: item.verify_command ?? verifyCommand ?? null,
        verifyCwd: item.verify_cwd || null,
        swarmId,
        sessionId,
        chatId,
        threadId,
        bot,
        maxRounds: item.max_rounds ?? DEFAULT_SUBAGENT_MAX_ROUNDS,
        client,
        model,
        shouldAbort,
        onProgress:
          typeof onProgress === "function"
            ? (prog) => onProgress({ ...prog, role: label })
            : undefined,
        executeTool,
        allToolDefinitions
      });
    });
  }

  const settled = await Promise.allSettled(
    tasks.map((item, idx) => {
      const cleanRole = String(item.role || "general").trim();
      const label = `${cleanRole}#${idx + 1}`;
      return runSubagent({
        role: cleanRole,
        roleDescription: item.role_description || null,
        task: String(item.task),
        resumeId: item.resume_id || null,
        modelOverride: item.model || null,
        useWorktree: Boolean(item.use_worktree ?? useWorktree),
        worktreeRepo: item.worktree_repo || worktreeRepo,
        verifyCommand: item.verify_command ?? verifyCommand ?? null,
        verifyCwd: item.verify_cwd || null,
        swarmId,
        sessionId,
        chatId,
        threadId,
        bot,
        maxRounds: item.max_rounds ?? DEFAULT_SUBAGENT_MAX_ROUNDS,
        client,
        model,
        shouldAbort,
        onProgress:
          typeof onProgress === "function"
            ? (prog) => onProgress({ ...prog, role: label })
            : undefined,
        executeTool,
        allToolDefinitions
      });
    })
  );

  return settled.map((res, idx) => {
    const cleanRole = String(tasks[idx]?.role || "general").trim();
    if (res.status === "fulfilled") {
      return res.value;
    }
    return {
      success: false,
      agentId: null,
      role: cleanRole,
      report: `❌ Subagent ${cleanRole} gagal dieksekusi: ${res.reason?.message || res.reason}`,
      roundsUsed: 0
    };
  });
}

// ============================================================
// DEEPSEEK HARNESS CONTROL PLANE (`tool-subagent-control`):
// list_agents | send_message | wait_agent | interrupt_agent
// ============================================================

function listLiveSubagents(sessionId, { includeFinished = true } = {}) {
  const sid = String(sessionId || "default");
  pruneLiveSubagents();
  pruneResumableSubagents();

  const seen = new Set();
  const running = [];
  const inactive = [];

  for (const h of liveSubagents.values()) {
    if (String(h.sessionId) !== sid) continue;
    seen.add(h.agentId);
    const entry = {
      agentId: h.agentId,
      role: h.role,
      status: h.status,
      background: Boolean(h.background),
      roundsUsed: h.roundsUsed || 0,
      currentStep: h.currentStep || h.status,
      worktree: h.worktree || null,
      inboxCount: Array.isArray(h.inbox) ? h.inbox.length : 0,
      taskPreview: h.taskPreview || "",
      startedAt: h.startedAt,
      finishedAt: h.finishedAt,
      elapsedMs: (h.finishedAt || Date.now()) - (h.startedAt || Date.now())
    };
    if (h.status === "running" && !h.interruptedByLead) running.push(entry);
    else if (includeFinished) inactive.push(entry);
  }

  if (includeFinished) {
    for (const st of resumableSubagents.values()) {
      if (String(st.sessionId) !== sid || seen.has(st.agentId)) continue;
      seen.add(st.agentId);
      inactive.push({
        agentId: st.agentId,
        role: st.role || "general",
        status: "idle",
        background: false,
        roundsUsed: 0,
        currentStep: "resumable",
        worktree: st.worktreeInfo ? st.worktreeInfo.sandboxWorktreePath : null,
        inboxCount: 0,
        taskPreview: "",
        startedAt: st.updatedAt || Date.now(),
        finishedAt: st.updatedAt || Date.now(),
        elapsedMs: 0
      });
    }
  }

  running.sort((a, b) => a.startedAt - b.startedAt);
  inactive.sort((a, b) => (b.finishedAt || b.startedAt) - (a.finishedAt || a.startedAt));

  return {
    activeCount: running.length,
    maxActive: getMaxActiveSubagents(),
    running,
    inactive,
    agents: [...running, ...inactive]
  };
}

function sendMessageToSubagent(
  sessionId,
  {
    agentId,
    message,
    fromRole = "lead",
    fromId = "lead",
    wakeIfIdle = true,
    runtimeCtx = null
  } = {}
) {
  const sid = String(sessionId || "default");
  const cleanId = String(agentId || "").trim();
  const cleanMsg = String(message || "").trim();
  if (!cleanId) return { ok: false, code: "INVALID_AGENT_ID", error: "Parameter 'agent_id' wajib diisi." };
  if (!cleanMsg) return { ok: false, code: "EMPTY_MESSAGE", error: "Parameter 'message' tidak boleh kosong." };

  const handle = liveSubagents.get(cleanId);
  if (handle && String(handle.sessionId) === sid && handle.status === "running" && !handle.interruptedByLead) {
    const item = {
      id: `dm_${crypto.randomBytes(3).toString("hex")}`,
      fromRole: String(fromRole || "lead"),
      fromId: String(fromId || fromRole || "lead"),
      message: cleanMsg.slice(0, 3000),
      ts: Date.now()
    };
    handle.inbox.push(item);
    handle.updatedAt = Date.now();
    return {
      ok: true,
      mode: "delivered_live",
      agentId: cleanId,
      role: handle.role,
      queueLength: handle.inbox.length
    };
  }

  // Agen tidak sedang berjalan: cek apakah ada di liveSubagents / resumableSubagents / disk untuk dibangunkan (wake_if_idle)
  let saved = resumableSubagents.get(cleanId);
  if (!saved) {
    saved = loadSubagentStateFromDisk(sid, cleanId);
    if (saved) resumableSubagents.set(cleanId, saved);
  }
  const belongsToSession =
    (handle && String(handle.sessionId) === sid) || (saved && String(saved.sessionId) === sid);
  if (!belongsToSession) {
    return {
      ok: false,
      code: "AGENT_NOT_FOUND",
      error: `Subagent '${cleanId}' tidak ditemukan di sesi ini. Panggil \`list_agents\` untuk melihat ID yang tersedia.`
    };
  }

  if (!wakeIfIdle) {
    return {
      ok: false,
      code: "AGENT_NOT_RUNNING",
      agentId: cleanId,
      status: handle?.status || "idle",
      error: `Subagent '${cleanId}' saat ini tidak berjalan (status: ${handle?.status || "idle"}) dan wake_if_idle=false.`
    };
  }

  const prevCtx = handle?.lastCtx || {};
  const mergedCtx = {
    chatId: runtimeCtx?.chatId ?? prevCtx.chatId ?? null,
    threadId: runtimeCtx?.threadId ?? prevCtx.threadId ?? null,
    bot: runtimeCtx?.bot ?? prevCtx.bot ?? null,
    client: runtimeCtx?.client || prevCtx.client,
    model: runtimeCtx?.model || prevCtx.model,
    shouldAbort: runtimeCtx?.shouldAbort || prevCtx.shouldAbort || null,
    onProgress: runtimeCtx?.onProgress || prevCtx.onProgress,
    executeTool: runtimeCtx?.executeTool || prevCtx.executeTool,
    allToolDefinitions: runtimeCtx?.allToolDefinitions?.length
      ? runtimeCtx.allToolDefinitions
      : prevCtx.allToolDefinitions || [],
    worktreeRepo: prevCtx.worktreeRepo || "/workspace/work",
    verifyCommand: prevCtx.verifyCommand || null,
    verifyCwd: prevCtx.verifyCwd || null
  };

  if (typeof mergedCtx.executeTool !== "function") {
    return {
      ok: false,
      code: "MISSING_RUNTIME_CONTEXT",
      error: `Tidak dapat membangunkan subagent '${cleanId}' karena runtime context belum tersedia.`
    };
  }

  const senderLabel =
    fromRole && fromId && fromId !== fromRole ? `${fromRole} (${fromId})` : fromRole || fromId || "lead";
  const woke = spawnBackgroundSubagent({
    role: saved?.role || handle?.role || "general",
    roleDescription: saved?.roleDescription || handle?.roleDescription || null,
    task: `[Pesan langsung dari ${senderLabel}]:\n${cleanMsg}`,
    resumeId: cleanId,
    sessionId: sid,
    ...mergedCtx
  });

  if (!woke.ok) {
    return woke;
  }

  return {
    ok: true,
    mode: "woken_in_background",
    agentId: woke.agentId,
    role: woke.role,
    activeCount: woke.activeCount,
    maxActive: woke.maxActive
  };
}

async function waitForSubagents(
  sessionId,
  { agentIds = null, mode = "all", timeoutSeconds = 180, shouldAbort = null } = {}
) {
  const sid = String(sessionId || "default");
  const cleanMode = String(mode || "all").trim().toLowerCase() === "any" ? "any" : "all";
  const clampedSec = Math.max(1, Math.min(Number(timeoutSeconds) || 180, 900));
  const timeoutMs = clampedSec * 1000;

  let targets = [];
  const missingIds = [];

  if (Array.isArray(agentIds) && agentIds.length > 0) {
    const uniq = [...new Set(agentIds.map((x) => String(x || "").trim()).filter(Boolean))];
    for (const id of uniq) {
      const h = liveSubagents.get(id);
      if (h && String(h.sessionId) === sid) targets.push(h);
      else missingIds.push(id);
    }
  } else {
    for (const h of liveSubagents.values()) {
      if (String(h.sessionId) === sid && h.status === "running" && !h.interruptedByLead) {
        targets.push(h);
      }
    }
  }

  if (targets.length === 0) {
    return {
      ok: true,
      mode: cleanMode,
      timedOut: false,
      aborted: false,
      completed: [],
      stillRunning: [],
      missingIds
    };
  }

  const snapshotHandle = (h) => ({
    agentId: h.agentId,
    role: h.role,
    status: h.status,
    roundsUsed: h.roundsUsed || 0,
    currentStep: h.currentStep || h.status,
    elapsedMs: (h.finishedAt || Date.now()) - (h.startedAt || Date.now()),
    result: h.result
  });

  const alreadyFinished = targets.filter((h) => h.status !== "running");
  const runningTargets = targets.filter((h) => h.status === "running" && h.promise);

  if (runningTargets.length === 0 || (cleanMode === "any" && alreadyFinished.length > 0)) {
    return {
      ok: true,
      mode: cleanMode,
      timedOut: false,
      aborted: false,
      completed: alreadyFinished.map(snapshotHandle),
      stillRunning: runningTargets.map(snapshotHandle),
      missingIds
    };
  }

  let timedOut = false;
  let aborted = false;
  let timer = null;
  let poll = null;

  const stopSentinel = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      resolve("timeout");
    }, timeoutMs);
    if (typeof shouldAbort === "function") {
      poll = setInterval(() => {
        if (shouldAbort()) {
          aborted = true;
          resolve("abort");
        }
      }, 200);
    }
  });

  try {
    if (cleanMode === "any") {
      await Promise.race([
        ...runningTargets.map((h) => Promise.resolve(h.promise).then(() => h.agentId)),
        stopSentinel
      ]);
    } else {
      await Promise.race([
        Promise.allSettled(runningTargets.map((h) => h.promise)),
        stopSentinel
      ]);
    }
  } finally {
    if (timer) clearTimeout(timer);
    if (poll) clearInterval(poll);
  }

  const completed = targets.filter((h) => h.status !== "running").map(snapshotHandle);
  const stillRunning = targets.filter((h) => h.status === "running").map(snapshotHandle);

  return {
    ok: true,
    mode: cleanMode,
    timedOut,
    aborted,
    completed,
    stillRunning,
    missingIds
  };
}

function interruptSubagent(sessionId, agentId, reason = "dihentikan oleh Lead Agent") {
  const sid = String(sessionId || "default");
  const cleanId = String(agentId || "").trim();
  if (!cleanId) return { ok: false, code: "INVALID_AGENT_ID", error: "Parameter 'agent_id' wajib diisi." };

  const handle = liveSubagents.get(cleanId);
  if (!handle || String(handle.sessionId) !== sid) {
    return {
      ok: false,
      code: "AGENT_NOT_FOUND",
      error: `Subagent '${cleanId}' tidak ditemukan di sesi ini.`
    };
  }

  if (handle.status !== "running" || handle.interruptedByLead) {
    return {
      ok: false,
      code: "NOT_RUNNING",
      agentId: cleanId,
      status: handle.status,
      error: `Subagent '${cleanId}' tidak sedang berjalan (status saat ini: ${handle.status}).`
    };
  }

  const cleanReason = String(reason || "dihentikan oleh Lead Agent").trim().slice(0, 200);
  handle.interruptedByLead = true;
  handle.interruptReason = cleanReason;
  handle.updatedAt = Date.now();
  try {
    handle.abortController.abort(new Error(cleanReason));
  } catch (_) {}

  return {
    ok: true,
    agentId: cleanId,
    role: handle.role,
    reason: cleanReason,
    activeCount: countActiveSubagents(sid),
    maxActive: getMaxActiveSubagents()
  };
}

function interruptSessionSubagents(sessionId, reason = "sesi dihentikan") {
  const sid = String(sessionId || "default");
  let count = 0;
  for (const h of liveSubagents.values()) {
    if (String(h.sessionId) === sid && h.status === "running" && !h.interruptedByLead) {
      h.interruptedByLead = true;
      h.interruptReason = reason;
      h.updatedAt = Date.now();
      try {
        h.abortController.abort(new Error(reason));
      } catch (_) {}
      count++;
    }
  }
  return count;
}

async function toolListAgents(args = {}) {
  const sid = String(args.sessionId || "default");
  const includeFinished = args.include_finished !== false;
  const snap = listLiveSubagents(sid, { includeFinished });
  const header = `🤖 **Daftar Subagent Sesi** (slot aktif: **${snap.activeCount}/${formatMaxActiveLabel(snap.maxActive)}**)`;

  if (snap.agents.length === 0) {
    return `${header}\n\n_(Belum ada subagent yang berjalan atau tercatat di sesi ini.)_`;
  }

  const formatRow = (a) => {
    const icon =
      a.status === "running"
        ? "🟢"
        : a.status === "done"
        ? "✅"
        : a.status === "interrupted" || a.status === "cancelled"
        ? "🛑"
        : a.status === "idle"
        ? "💤"
        : "⚠️";
    const meta = [
      `status: \`${a.status}\``,
      `ronde: ${a.roundsUsed}`,
      a.elapsedMs > 0 ? `durasi: ${formatDurationShort(a.elapsedMs)}` : null,
      a.worktree ? `worktree: \`${a.worktree}\`` : null,
      a.inboxCount ? `inbox: ${a.inboxCount}` : null
    ]
      .filter(Boolean)
      .join(" · ");
    const stepStr = a.currentStep ? `\n  Langkah: ${a.currentStep}` : "";
    const taskStr = a.taskPreview ? `\n  Tugas: ${a.taskPreview}` : "";
    return `${icon} **\`${a.agentId}\`** (${a.role}) — ${meta}${stepStr}${taskStr}`;
  };

  const parts = [header];
  if (snap.running.length > 0) {
    parts.push(`\n**Sedang Berjalan (${snap.running.length}):**\n${snap.running.map(formatRow).join("\n")}`);
  }
  if (snap.inactive.length > 0) {
    parts.push(`\n**Selesai / Idle (${snap.inactive.length}):**\n${snap.inactive.slice(0, 20).map(formatRow).join("\n")}`);
  }
  return parts.join("\n");
}

async function toolSendMessage(args = {}) {
  const sid = String(args.sessionId || "default");
  const res = sendMessageToSubagent(sid, {
    agentId: args.agent_id,
    message: args.message,
    fromRole: args.subagentRole || "lead",
    fromId: args.subagentId || "lead",
    wakeIfIdle: args.wake_if_idle !== false,
    runtimeCtx: {
      chatId: args.chatId,
      threadId: args.threadId,
      bot: args.bot,
      client: args.client,
      model: args.model,
      shouldAbort: args.shouldAbort,
      onProgress: args.onSubagentProgress,
      executeTool: args._executeTool,
      allToolDefinitions: args._allToolDefinitions
    }
  });

  if (!res.ok) {
    return `❌ ${res.error}`;
  }
  if (res.mode === "delivered_live") {
    return (
      `📨 Pesan berhasil masuk ke inbox langsung subagent \`${res.agentId}\` (${res.role}, antrean inbox: ${res.queueLength}). ` +
      `Akan otomatis dibaca sebagai \`<direct-message>\` sebelum langkah LLM berikutnya.`
    );
  }
  return (
    `⚡ Subagent \`${res.agentId}\` (${res.role}) yang sedang idle telah dibangunkan kembali di background dengan pesanmu ` +
    `(slot aktif: ${res.activeCount}/${formatMaxActiveLabel(res.maxActive)}). Gunakan \`wait_agent\` saat siap mengambil hasilnya.`
  );
}

async function toolWaitAgent(args = {}) {
  const sid = String(args.sessionId || "default");
  const agentIds = Array.isArray(args.agent_ids)
    ? args.agent_ids
    : args.agent_id
    ? [args.agent_id]
    : null;
  const res = await waitForSubagents(sid, {
    agentIds,
    mode: args.mode || "all",
    timeoutSeconds: args.timeout_seconds ?? 180,
    shouldAbort: args.shouldAbort
  });

  const lines = [];
  if (res.missingIds.length > 0) {
    lines.push(`⚠️ ID tidak ditemukan di sesi ini: ${res.missingIds.map((id) => `\`${id}\``).join(", ")}`);
  }

  if (res.completed.length === 0 && res.stillRunning.length === 0) {
    return lines.length
      ? `${lines.join("\n")}\nℹ️ Tidak ada subagent target yang sedang berjalan.`
      : "ℹ️ Tidak ada subagent yang sedang berjalan di sesi ini.";
  }

  const stateTag = res.aborted
    ? "🛑 Dibatalkan"
    : res.timedOut
    ? "⏱️ Timeout Tunggu (agen lain tetap berjalan)"
    : `✅ Mode \`${res.mode}\` Terpenuhi`;
  lines.push(`⏳ **[wait_agent — ${stateTag}]** (${res.completed.length} selesai, ${res.stillRunning.length} masih berjalan)`);

  if (res.completed.length > 0) {
    const blocks = res.completed.map((c) => {
      const icon = c.result?.success ? "🤖" : c.status === "interrupted" ? "🛑" : "⚠️";
      const report = c.result?.report || `(Status: ${c.status})`;
      return `${icon} **[\`${c.agentId}\` · ${String(c.role || "general").toUpperCase()}]** (${c.roundsUsed} langkah, ${formatDurationShort(c.elapsedMs)}):\n${report}`;
    });
    lines.push(blocks.join("\n\n---\n\n"));
  }

  if (res.stillRunning.length > 0) {
    const runningStr = res.stillRunning
      .map(
        (r) =>
          `• 🟢 \`${r.agentId}\` (${r.role}) — ronde ${r.roundsUsed}, durasi ${formatDurationShort(r.elapsedMs)}, langkah: ${r.currentStep}`
      )
      .join("\n");
    lines.push(`**Masih Berjalan di Background:**\n${runningStr}`);
  }

  return lines.join("\n\n");
}

async function toolInterruptAgent(args = {}) {
  const sid = String(args.sessionId || "default");
  const res = interruptSubagent(sid, args.agent_id, args.reason);
  if (!res.ok) return `❌ ${res.error}`;
  return (
    `🛑 Subagent \`${res.agentId}\` (${res.role}) berhasil dihentikan (${res.reason}). ` +
    `Slot kapasitas langsung dibebaskan (aktif sekarang: ${res.activeCount}/${formatMaxActiveLabel(res.maxActive)}).`
  );
}

function getResumableSubagentState(agentId) {
  return resumableSubagents.get(agentId) || null;
}

module.exports = {
  runSubagent,
  spawnBackgroundSubagent,
  runParallelSubagents,
  listLiveSubagents,
  sendMessageToSubagent,
  waitForSubagents,
  interruptSubagent,
  interruptSessionSubagents,
  toolListAgents,
  toolSendMessage,
  toolWaitAgent,
  toolInterruptAgent,
  getMaxActiveSubagents,
  countActiveSubagents,
  prepareIsolatedWorktree,
  resolveSessionWorktree,
  listSessionWorktrees,
  mergeSessionWorktree,
  cleanupSessionWorktree,
  toolManageWorktree,
  getResumableSubagentState,
  MAX_PARALLEL_SUBAGENTS,
  getSubagentSystemPrompt,
  SUBAGENT_ALLOWED_TOOL_NAMES,
  scopePathToWorktree,
  scopeToolArgsToWorktree,
  isSubagentFailedResult
};
