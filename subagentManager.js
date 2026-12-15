/**
 * subagentManager.js — Sistem Orchestrasi Subagent Mandiri Generasi v2 (Hermes × Antigravity)
 *
 * Fitur:
 * - Resumable Subagent (`agent_id` / `resume_id` ala Hermes `delegate_tool_resumable.py`):
 *   Lead Agent dapat melanjutkan percakapan/revisi ke subagent yang sama tanpa mengulang konteks dari nol!
 * - Full V4A Coding Tools: Subagent kini memiliki akses penuh ke `apply_patch`, `todo_list`, `process_session`,
 *   `vision_analyze`, dan `extract_document`.
 * - Model Routing (`model_override`): Lead Agent dapat memilih model spesifik per subagent bila diinginkan.
 * - Isolated Git Worktree Swarm (`use_worktree: true` ala Hermes `subagent_worktree.py`):
 *   Membuat branch & git worktree terisolasi (`/workspace/.worktrees/<agent_id>`) agar banyak subagent coder paralel
 *   tidak pernah saling menimpa file!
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
/** Kunci konkurensi agar resume_id yang sama tidak dieksekusi paralel bersamaan. */
const activeSubagentIds = new Set();
const MAX_STORED_SUBAGENTS = 40;
const SUBAGENT_TTL_MS = 6 * 3600 * 1000;
const DEFAULT_SUBAGENT_TIMEOUT_MS = Number(process.env.SUBAGENT_TIMEOUT_MS) || 10 * 60 * 1000;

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
    "2. Jangan pernah menulis placeholder seperti '// TODO' atau '// tambahkan di sini'. Tulis kode/konten yang lengkap dan jalankan code_intel(diagnostics) / bash test sebelum melapor.\n" +
    "3. Setelah tugas selesai tuntas, berikan laporan akhir yang padat, jelas, dan faktual tentang apa yang telah kamu kerjakan (file yang dibuat, status pengujian, dan instruksi selanjutnya untuk Lead Agent).\n";

  const lower = cleanRole.toLowerCase();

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
  sessionId = "default",
  chatId = null,
  threadId = null,
  bot = null,
  maxRounds = 50,
  timeoutMs = DEFAULT_SUBAGENT_TIMEOUT_MS,
  client,
  model,
  onProgress,
  shouldAbort = null,
  executeTool,
  allToolDefinitions = []
}) {
  if (!task || typeof task !== "string" || !task.trim()) {
    throw new Error("Instruksi tugas (task) untuk subagent wajib diisi.");
  }

  pruneResumableSubagents();

  let activeClient = client;
  let activeModel = (modelOverride && String(modelOverride).trim()) || model;
  if (!activeClient || !activeModel) {
    const fallback = getDefaultClientAndModel();
    activeClient = activeClient || fallback.client;
    activeModel = activeModel || fallback.model;
  }

  const allowedTools = allToolDefinitions.filter(
    (t) => t.type === "function" && SUBAGENT_ALLOWED_TOOL_NAMES.has(t.function?.name)
  );

  let agentId = null;
  let cleanRole = String(role || "general").trim();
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
      if (activeSubagentIds.has(saved.agentId)) {
        return {
          success: false,
          agentId: saved.agentId,
          resumed: false,
          role: saved.role || cleanRole,
          model: activeModel,
          worktree: saved.worktreeInfo ? saved.worktreeInfo.sandboxWorktreePath : null,
          report: `❌ Subagent '${saved.agentId}' sedang aktif berjalan di tugas lain. Tunggu selesai sebelum melakukan resume_id yang sama.`,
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
      resumed = true;
    }
  }

  if (!agentId) {
    agentId = `sub_${crypto.randomBytes(3).toString("hex")}`;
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
  const safeMaxRounds = parsedMax === 0 ? Infinity : Math.max(1, Math.min(parsedMax || 50, 300));
  const subDoomGuard = createDoomLoopTracker({ warnThreshold: 3, abortThreshold: 6 });
  const contextTracker = createContextTracker(activeModel);
  let finalReport = "";
  let roundsUsed = 0;

  console.log(
    `[Subagent: ${cleanRole} (${agentId}${resumed ? ", RESUMED" : ""})] Memulai tugas untuk sesi ${sessionId} (model: ${activeModel}, maks ${Number.isFinite(safeMaxRounds) ? safeMaxRounds : "unlimited"} langkah)...`
  );

  const subSessionScope = `${sessionId}__${agentId}`;
  activeSubagentIds.add(agentId);

  const subAbort = new AbortController();
  let abortedByTimeout = false;
  let abortedByDoomLoop = false;
  let doomLoopReason = "";
  const isAborted = () => subAbort.signal.aborted || (typeof shouldAbort === "function" && Boolean(shouldAbort()));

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

  try {
  for (let round = 1; round <= safeMaxRounds; round++) {
    if (isAborted()) {
      if (abortedByTimeout) {
        console.warn(`[Subagent: ${cleanRole} (${agentId})] Melebihi batas waktu (${Math.round(Number(timeoutMs) / 1000)}s).`);
        break;
      }
      console.log(`[Subagent: ${cleanRole} (${agentId})] Dihentikan karena giliran utama dibatalkan (/stop).`);
      return {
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
    }

    roundsUsed = round;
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
        contextTracker.setModel(resolveModelTarget(activeModel).modelName || activeModel);
      }
      if (res && res.usage) {
        contextTracker.noteUsage(res.usage);
      }
    } catch (apiErr) {
      console.error(`[Subagent: ${cleanRole}] Gagal memanggil LLM pada langkah ${round}:`, apiErr.message);
      return {
        success: false,
        agentId,
        resumed,
        role: cleanRole,
        model: activeModel,
        report: `❌ Subagent ${cleanRole} (${agentId}) mengalami kendala API LLM: ${apiErr.message}`,
        roundsUsed
      };
    }

    const choice = res.choices[0];
    const message = choice?.message;
    const assistantContent = message?.content || "";
    const assistantReasoning = message?.reasoning_content || message?.reasoning || "";
    const assistantReasoningSignature =
      typeof message?.reasoning_signature === "string" ? message.reasoning_signature : "";
    const toolCalls = message?.tool_calls || [];

    if (!toolCalls || toolCalls.length === 0) {
      finalReport = assistantContent || "(Subagent menyelesaikan tugas tanpa catatan teks tambahan)";
      currentMessages.push({
        role: "assistant",
        content: finalReport,
        ...(assistantReasoning ? { reasoning_content: assistantReasoning } : {}),
        ...(assistantReasoningSignature ? { reasoning_signature: assistantReasoningSignature } : {})
      });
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

    const canRunParallel =
      toolCalls.length > 1 && toolCalls.every((tc) => SUBAGENT_PARALLEL_SAFE_TOOLS.has(tc.function?.name));

    const runSingleSubagentTool = async (tc) => {
      const fnName = tc.function?.name;
      let fnArgs = {};
      const rawArgsStr = tc.function?.arguments;
      if (typeof rawArgsStr === "string" && rawArgsStr.trim()) {
        try {
          fnArgs = JSON.parse(rawArgsStr);
        } catch (parseErr) {
          return {
            role: "tool",
            tool_call_id: tc.id,
            content: `❌ Argumen JSON untuk tool '${fnName}' rusak (${parseErr.message}). Perbaiki format JSON lalu panggil ulang.`
          };
        }
      }

      if (!SUBAGENT_ALLOWED_TOOL_NAMES.has(fnName)) {
        return {
          role: "tool",
          tool_call_id: tc.id,
          content: `❌ Akses ditolak: Subagent tidak memiliki izin memanggil tool '${fnName}'.`
        };
      }

      // Arahkan seluruh path tool file/patch/shell ke dalam worktree terisolasi agar tidak menimpa repo utama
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
        toolResult = await executeTool(fnName, fnArgs, {
          sessionId: effectiveSid,
          chatId,
          threadId,
          bot,
          client: activeClient,
          model: activeModel,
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
    if (canRunParallel) {
      const toolMessages = await Promise.all(toolCalls.map((tc) => runSingleSubagentTool(tc)));
      currentMessages.push(...toolMessages);
      for (let i = 0; i < toolCalls.length; i++) {
        originalToolOutputs.set(toolCalls[i].id, toolMessages[i].content);
        let a = {};
        try { a = JSON.parse(toolCalls[i].function?.arguments || "{}"); } catch (_) {}
        executedBatch.push({
          name: toolCalls[i].function?.name,
          args: a,
          result: toolMessages[i].content,
          ok: !isSubagentFailedResult(toolMessages[i].content)
        });
      }
    } else {
      for (const tc of toolCalls) {
        if (isAborted()) break;
        const msgObj = await runSingleSubagentTool(tc);
        currentMessages.push(msgObj);
        originalToolOutputs.set(tc.id, msgObj.content);
        let a = {};
        try { a = JSON.parse(tc.function?.arguments || "{}"); } catch (_) {}
        executedBatch.push({
          name: tc.function?.name,
          args: a,
          result: msgObj.content,
          ok: !isSubagentFailedResult(msgObj.content)
        });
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

  const wtSummary = summarizeWorktreeStatus(worktreeInfo);

  return {
    success: !abortedByDoomLoop && !abortedByTimeout,
    doomLooped: abortedByDoomLoop,
    timedOut: abortedByTimeout,
    agentId,
    resumed,
    role: cleanRole,
    model: activeModel,
    worktree: worktreeInfo ? worktreeInfo.sandboxWorktreePath : null,
    report: `${finalReport}${wtSummary}`,
    roundsUsed
  };
  } finally {
    if (wallTimer) clearTimeout(wallTimer);
    if (abortPollTimer) clearInterval(abortPollTimer);
    activeSubagentIds.delete(agentId);
  }
}

const MAX_PARALLEL_SUBAGENTS = 4;

async function runParallelSubagents({
  tasks = [],
  useWorktree = false,
  worktreeRepo = "/workspace/work",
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
  if (tasks.length > MAX_PARALLEL_SUBAGENTS) {
    throw new Error(`Maksimal ${MAX_PARALLEL_SUBAGENTS} subagent paralel dalam satu panggilan.`);
  }

  for (let i = 0; i < tasks.length; i++) {
    const item = tasks[i];
    if (!item || typeof item !== "object" || !item.task || !String(item.task).trim()) {
      throw new Error(`Tugas subagent ke-${i + 1} wajib memiliki properti 'task' yang tidak kosong.`);
    }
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
        sessionId,
        chatId,
        threadId,
        bot,
        maxRounds: item.max_rounds ?? 50,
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

function getResumableSubagentState(agentId) {
  return resumableSubagents.get(agentId) || null;
}

module.exports = {
  runSubagent,
  runParallelSubagents,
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
