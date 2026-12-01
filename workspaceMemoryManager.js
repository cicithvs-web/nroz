/**
 * workspaceMemoryManager.js — Sistem Pengelola Struktur Workspace & File-Based Memory AI
 *
 * Struktur Folder per Sesi:
 * /workspace/<sessionId>/
 * ├── uploads/              # File mentah kiriman user (ZIP, PDF, gambar, audio) — readonly
 * ├── work/                 # Tempat kerja AI (ngoding, install package, test, run server)
 * ├── artifacts/            # Hasil final siap pakai (MP4 render, ZIP final, build output)
 * └── .memory/              # Pusat Memori AI
 *     ├── decisions.md      # Catatan kesepakatan & pilihan user (Pilihan A/B/C, preferensi)
 *     ├── project_context.md# State & status proyek saat ini (port aktif, file utama, service)
 *     └── raw/              # Log percakapan mentah (cold storage)
 *         └── chat_YYYY-MM-DD.jsonl
 */

const fs = require("fs");
const path = require("path");
const { isInside, resolveInWorkspace } = require("./lib/pathGuard");
const { writeTextAtomic } = require("./lib/atomicFile");

const WORKSPACE_BASE = path.join(__dirname, "workspace");

function getSafeSessionId(sessionId) {
  return String(sessionId || "default").trim().replace(/[^a-zA-Z0-9_\-]/g, "_");
}

/**
 * Sandbox (root di container) bisa mengganti folder seperti uploads/ dengan symlink ke path
 * host (misal /root/.ssh). Bot menulis ke folder ini dari HOST, jadi symlink yang keluar dari
 * workspace dihapus (hanya link-nya, bukan targetnya) lalu folder aslinya dibuat ulang.
 */
function ensureRealDirInside(dir, baseDir) {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) {
      let target = null;
      try {
        target = fs.realpathSync(dir);
      } catch (_) {}
      if (!target || !isInside(target, fs.realpathSync(baseDir))) {
        console.warn(`[Workspace Memory] Symlink ${dir} -> ${target} keluar dari workspace, diganti folder biasa.`);
        fs.unlinkSync(dir);
      }
    } else if (!st.isDirectory()) {
      fs.rmSync(dir, { force: true });
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Memastikan struktur folder workspace dan file memori untuk sesi telah terbentuk.
 * @param {string} sessionId
 * @returns {object} Path direktori dan file lengkap
 */
function ensureWorkspaceStructure(sessionId) {
  const safeSession = getSafeSessionId(sessionId);
  const baseDir = path.join(WORKSPACE_BASE, safeSession);

  const uploadsDir = path.join(baseDir, "uploads");
  const workDir = path.join(baseDir, "work");
  const artifactsDir = path.join(baseDir, "artifacts");
  const memoryDir = path.join(baseDir, ".memory");
  const rawDir = path.join(memoryDir, "raw");

  const decisionsFile = path.join(memoryDir, "decisions.md");
  const projectContextFile = path.join(memoryDir, "project_context.md");
  const notesFile = path.join(memoryDir, "notes.md");

  // Buat semua direktori jika belum ada (dan pastikan bukan symlink ke luar workspace)
  if (!fs.existsSync(baseDir)) fs.mkdirSync(baseDir, { recursive: true });
  for (const dir of [uploadsDir, workDir, artifactsDir, memoryDir, rawDir]) {
    ensureRealDirInside(dir, baseDir);
  }

  // Buat file template decisions.md jika belum ada
  if (!fs.existsSync(decisionsFile)) {
    const defaultDecisions = [
      "# 📋 Catatan Pilihan & Keputusan User",
      "Dokumen ini mencatat kesepakatan, pilihan pendekatan, atau preferensi yang ditentukan user.",
      "AI akan selalu mengingat poin-poin di bawah ini dalam percakapan.",
      "",
      "---",
      ""
    ].join("\n");
    fs.writeFileSync(decisionsFile, defaultDecisions, "utf-8");
  }

  // Buat file template project_context.md jika belum ada
  if (!fs.existsSync(projectContextFile)) {
    const defaultContext = [
      "# 🛠️ Konteks & Status Proyek Aktif",
      "- Status: Belum ada proyek aktif",
      "- File Utama: -",
      "- Service / Port Aktif: -",
      "- Catatan Terakhir: Sesi baru dimulai",
      ""
    ].join("\n");
    fs.writeFileSync(projectContextFile, defaultContext, "utf-8");
  }

  // Buat file notes.md (catatan teknis terkurasi sesi ala MEMORY.md Hermes — murni per sesi, TANPA USER.md global)
  if (!fs.existsSync(notesFile)) {
    fs.writeFileSync(notesFile, "", "utf-8");
  }

  return {
    baseDir,
    uploadsDir,
    workDir,
    artifactsDir,
    memoryDir,
    rawDir,
    decisionsFile,
    projectContextFile,
    notesFile,
    // Path relatif dalam container sandbox Docker (/workspace/...)
    sandbox: {
      base: "/workspace",
      uploads: "/workspace/uploads",
      work: "/workspace/work",
      artifacts: "/workspace/artifacts",
      memory: "/workspace/.memory",
      decisions: "/workspace/.memory/decisions.md",
      projectContext: "/workspace/.memory/project_context.md",
      notes: "/workspace/.memory/notes.md",
      raw: "/workspace/.memory/raw"
    }
  };
}

/**
 * Mencatat log percakapan mentah ke .memory/raw/chat_YYYY-MM-DD.jsonl
 */
function appendRawLog(sessionId, role, text, extra = {}) {
  try {
    const { rawDir } = ensureWorkspaceStructure(sessionId);
    const dateStr = new Date().toISOString().slice(0, 10);
    const logFile = path.join(rawDir, `chat_${dateStr}.jsonl`);

    const entry = {
      timestamp: new Date().toISOString(),
      role,
      content: String(text || ""),
      ...extra
    };

    fs.appendFileSync(logFile, JSON.stringify(entry) + "\n", "utf-8");
  } catch (err) {
    console.warn(`[Workspace Memory] Gagal mencatat raw log chat sesi ${sessionId}:`, err.message);
  }
}

/**
 * Format baris keputusan di decisions.md:
 *   aktif   : - **[2026-11-02 10:00] [Kategori]**: teks
 *   dicabut : - ~~**[2026-11-02 10:00] [Kategori]**: teks~~ _(dicabut 2026-11-03 09:00: alasan)_
 * ID keputusan = urutan kemunculannya (aktif maupun dicabut) mulai dari 1. Entri dicabut tetap
 * disimpan sebagai riwayat, jadi ID tidak bergeser.
 */
const ACTIVE_DECISION_RE = /^- \*\*\[/;
const REVOKED_DECISION_RE = /^- ~~\*\*\[/;
const DECISIONS_INJECT_BUDGET = 4000; // karakter

function oneLine(text) {
  return String(text || "").replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function parseDecisions(content) {
  const lines = content.split("\n");
  const entries = [];
  lines.forEach((line, lineIdx) => {
    const active = ACTIVE_DECISION_RE.test(line);
    if (active || REVOKED_DECISION_RE.test(line)) {
      entries.push({ id: entries.length + 1, lineIdx, active, line });
    }
  });
  return { lines, entries };
}

function nowStamp() {
  return new Date().toISOString().slice(0, 16).replace("T", " ");
}

/** Daftar keputusan aktif: [{ id, category, text }]. */
function listActiveDecisions(sessionId) {
  const { decisionsFile } = ensureWorkspaceStructure(sessionId);
  const { entries } = parseDecisions(fs.readFileSync(decisionsFile, "utf-8"));
  return entries
    .filter((e) => e.active)
    .map((e) => {
      const m = e.line.match(/^- \*\*\[[^\]]*\] \[([^\]]*)\]\*\*: (.*)$/);
      return { id: e.id, category: m ? m[1] : "Umum", text: m ? m[2] : e.line.slice(2) };
    });
}

/**
 * Mencabut keputusan (tidak dihapus, hanya ditandai dicabut agar tetap jadi riwayat).
 * @returns {{id:number, text:string}} baris yang dicabut
 */
function revokeDecision(sessionId, id, reason = "") {
  const { decisionsFile } = ensureWorkspaceStructure(sessionId);
  const num = Number(id);
  if (!Number.isInteger(num) || num < 1) throw new Error("ID keputusan harus berupa angka bulat >= 1.");

  const { lines, entries } = parseDecisions(fs.readFileSync(decisionsFile, "utf-8"));
  const target = entries.find((e) => e.id === num);
  if (!target) throw new Error(`Keputusan #${num} tidak ditemukan.`);
  if (!target.active) throw new Error(`Keputusan #${num} sudah dicabut sebelumnya.`);

  const why = oneLine(reason);
  lines[target.lineIdx] = `- ~~${target.line.slice(2)}~~ _(dicabut ${nowStamp()}${why ? `: ${why}` : ""})_`;
  writeTextAtomic(decisionsFile, lines.join("\n"));
  return { id: num, text: target.line.slice(2) };
}

/**
 * Menambahkan keputusan / pilihan user ke .memory/decisions.md
 * @param {string} sessionId
 * @param {string} decision - Teks ringkas keputusan user
 * @param {string} [category="Umum"]
 * @param {number} [supersedes] - ID keputusan lama yang digantikan (otomatis dicabut)
 */
function recordDecision(sessionId, decision, category = "Umum", supersedes = null) {
  const { decisionsFile } = ensureWorkspaceStructure(sessionId);
  const cleanDecision = oneLine(decision);
  const cleanCategory = oneLine(category).replace(/[\[\]]/g, "") || "Umum";

  if (!cleanDecision) {
    throw new Error("Teks keputusan (decision) tidak boleh kosong.");
  }

  let replaced = null;
  if (supersedes !== null && supersedes !== undefined && supersedes !== "") {
    // Dicabut dulu: kalau ID tidak valid, error dilempar sebelum ada yang ditulis.
    replaced = revokeDecision(sessionId, supersedes, "digantikan keputusan baru");
  }

  const content = fs.readFileSync(decisionsFile, "utf-8");
  const id = parseDecisions(content).entries.length + 1;
  const entry = `- **[${nowStamp()}] [${cleanCategory}]**: ${cleanDecision}`;
  const prefix = content.endsWith("\n") || content === "" ? "" : "\n";
  fs.appendFileSync(decisionsFile, `${prefix}${entry}\n`, "utf-8");
  return { success: true, id, entry: `#${id} ${entry.slice(2)}`, replaced, file: decisionsFile };
}

/**
 * Memperbarui ringkasan project context di .memory/project_context.md
 */
function updateProjectContext(sessionId, { summary, active_files, active_services, status = "Aktif" }) {
  const { projectContextFile } = ensureWorkspaceStructure(sessionId);
  const nowStr = new Date().toISOString().slice(0, 16).replace("T", " ");

  const filesList = Array.isArray(active_files) && active_files.length > 0
    ? active_files.map((f) => `  - \`${f}\``).join("\n")
    : "  - (tidak ada file aktif spesifik)";

  const servicesStr = active_services ? String(active_services).trim() : "-";
  const summaryStr = summary ? String(summary).trim() : "-";

  const content = [
    "# 🛠️ Konteks & Status Proyek Aktif",
    `*Terakhir diperbarui: ${nowStr}*`,
    "",
    `- **Status Proyek**: ${status}`,
    `- **Ringkasan**: ${summaryStr}`,
    `- **File Utama / Aktif**:`,
    filesList,
    `- **Service / Port Aktif**: ${servicesStr}`,
    ""
  ].join("\n");

  fs.writeFileSync(projectContextFile, content, "utf-8");
  return { success: true, file: projectContextFile };
}

const SEARCH_STOPWORDS = new Set([
  "yang", "dan", "di", "ke", "dari", "itu", "ini", "apa", "kita", "kamu", "aku", "saya", "untuk",
  "dengan", "pada", "adalah", "ada", "atau", "tadi", "kemarin", "dulu", "waktu", "lalu", "tentang",
  "the", "and", "for", "was", "what", "did", "we", "you", "about"
]);
const SEARCH_SNIPPET_CHARS = 600;
const SEARCH_MAX_LIMIT = 20;
const SEARCH_MAX_SCANNED_LINES = 20000;

/** Memecah query jadi kata kunci (huruf/angka). Kata umum dibuang, kecuali semuanya kata umum. */
function tokenizeQuery(query) {
  const all = [...new Set(String(query || "").toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])]
    .filter((t) => t.length >= 2);
  const meaningful = all.filter((t) => !SEARCH_STOPWORDS.has(t));
  return meaningful.length > 0 ? meaningful : all;
}

/** Potongan teks ±SEARCH_SNIPPET_CHARS di sekitar kemunculan pertama kata yang cocok. */
function buildSnippet(content, lower, tokens) {
  if (content.length <= SEARCH_SNIPPET_CHARS) return content;
  let pos = -1;
  for (const t of tokens) {
    const i = lower.indexOf(t);
    if (i !== -1 && (pos === -1 || i < pos)) pos = i;
  }
  const start = Math.max(0, Math.min(pos - Math.floor(SEARCH_SNIPPET_CHARS / 3), content.length - SEARCH_SNIPPET_CHARS));
  const end = start + SEARCH_SNIPPET_CHARS;
  return `${start > 0 ? "…" : ""}${content.slice(start, end)}${end < content.length ? "…" : ""}`;
}

/**
 * Mencari cuplikan percakapan masa lalu di .memory/raw/
 *
 * Query dipecah jadi kata kunci; pesan harus memuat minimal separuh kata kunci (di posisi mana pun).
 * Hasil diurutkan berdasarkan skor: proporsi kata cocok, bonus jika frasa utuh muncul, dan bonus
 * kecil untuk pesan yang lebih baru. Cuplikan diambil di sekitar kata yang cocok.
 */
function searchRawMemory(sessionId, query, limit = 5) {
  const { rawDir } = ensureWorkspaceStructure(sessionId);
  if (!fs.existsSync(rawDir)) return [];

  const phrase = String(query || "").toLowerCase().trim();
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return [];
  const maxResults = Math.min(Math.max(Math.floor(Number(limit)) || 5, 1), SEARCH_MAX_LIMIT);
  const minMatched = Math.max(1, Math.ceil(tokens.length / 2));
  const now = Date.now();

  const files = fs.readdirSync(rawDir)
    .filter((f) => f.startsWith("chat_") && f.endsWith(".jsonl"))
    .sort()
    .reverse(); // Terbaru lebih dulu

  const candidates = [];
  let scanned = 0;

  outer: for (const file of files) {
    let lines;
    try {
      lines = fs.readFileSync(path.join(rawDir, file), "utf-8").split("\n");
    } catch (_) {
      continue;
    }
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i]) continue;
      if (++scanned > SEARCH_MAX_SCANNED_LINES) break outer;

      // Saringan cepat sebelum JSON.parse: baris harus memuat minimal satu kata kunci.
      const rawLower = lines[i].toLowerCase();
      if (!tokens.some((t) => rawLower.includes(t))) continue;

      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch (_) {
        continue;
      }
      if (!entry || typeof entry.content !== "string") continue;

      const lower = entry.content.toLowerCase();
      const matched = tokens.filter((t) => lower.includes(t));
      if (matched.length < minMatched) continue;

      const ageDays = Math.max(0, (now - (Date.parse(entry.timestamp) || now)) / 86400_000);
      const score =
        matched.length / tokens.length +
        (phrase && lower.includes(phrase) ? 0.5 : 0) +
        0.1 / (1 + ageDays / 30);

      candidates.push({
        file,
        timestamp: entry.timestamp || "",
        role: entry.role || "?",
        content: buildSnippet(entry.content, lower, matched),
        score
      });
    }
  }

  return candidates
    .sort((a, b) => b.score - a.score || b.timestamp.localeCompare(a.timestamp))
    .slice(0, maxResults);
}

/**
 * CATATAN MEMORI SESI TERKURASI (.memory/notes.md — bergaya MemoryStore Hermes, murni per sesi tanpa USER.md)
 * Entri dipisahkan oleh delimiter `\n§\n`, dibatasi maksimal NOTES_CHAR_LIMIT karakter agar ramping & hemat token.
 */
const NOTES_DELIMITER = "\n§\n";
const NOTES_CHAR_LIMIT = 3000;
const REPO_RULES_INJECT_BUDGET = Math.max(1000, Number(process.env.REPO_RULES_MAX_CHARS) || 6000);
const REPO_RULE_FILENAMES = ["AGENTS.md", "AGENTS.override.md", "CLAUDE.md", ".claude/CLAUDE.md", ".cursorrules"];
const REPO_SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".memory",
  ".bg",
  ".worktrees",
  "__pycache__",
  ".next",
  "dist",
  "build",
  ".cache",
  "venv",
  ".venv"
]);
const INVISIBLE_UNICODE_RE = /[\u{E0000}-\u{E007F}\u202E\u2066-\u2069]/gu;

/**
 * Auto-Discovery Instruksi Repositori Hierarkis (`AGENTS.md`, `CLAUDE.md`, `.claude/rules/*.md`, `.cursorrules`)
 * ala OpenAI Codex CLI & Anthropic Claude Code.
 *
 * Keamanan: setiap file & direktori diverifikasi dengan `realpathSync` + `isInside(realPath, realBaseDir)`
 * sehingga symlink di dalam repo clone tidak pernah bisa membocorkan file host di luar workspace sesi.
 */
function discoverRepoInstructions(
  sessionId,
  { focusDir = null, budgetChars = REPO_RULES_INJECT_BUDGET, maxActiveRepos = 4 } = {}
) {
  try {
    const { baseDir, workDir } = ensureWorkspaceStructure(sessionId);
    const realBaseDir = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
    const seenRealFiles = new Set();
    const collected = []; // [{ sandboxPath, content }]

    const toDisplaySandboxPath = (absPath) => {
      const rel = path.relative(baseDir, absPath).split(path.sep).join("/");
      return rel ? `/workspace/${rel}` : "/workspace";
    };

    const isSafeRealDir = (dirPath) => {
      try {
        if (!fs.existsSync(dirPath)) return false;
        const st = fs.lstatSync(dirPath);
        if (st.isSymbolicLink() || !st.isDirectory()) return false;
        const real = fs.realpathSync(dirPath);
        return isInside(real, realBaseDir);
      } catch (_) {
        return false;
      }
    };

    const tryReadRuleFile = (filePath) => {
      try {
        if (!fs.existsSync(filePath)) return;
        const lst = fs.lstatSync(filePath);
        if (lst.isSymbolicLink()) {
          // Hanya izinkan symlink internal yang target aslinya tetap di dalam workspace sesi
          const realTarget = fs.realpathSync(filePath);
          if (!isInside(realTarget, realBaseDir)) return;
        }
        const realFile = fs.realpathSync(filePath);
        if (!isInside(realFile, realBaseDir) || seenRealFiles.has(realFile)) return;
        const st = fs.statSync(realFile);
        if (!st.isFile() || st.size === 0 || st.size > 256 * 1024) return;

        const raw = fs.readFileSync(realFile, "utf-8").replace(INVISIBLE_UNICODE_RE, "").trim();
        if (!raw) return;
        seenRealFiles.add(realFile);
        collected.push({
          sandboxPath: toDisplaySandboxPath(filePath),
          content: raw
        });
      } catch (_) {}
    };

    const scanSingleRepoDir = (dirPath) => {
      if (!isSafeRealDir(dirPath)) return;
      for (const relName of REPO_RULE_FILENAMES) {
        tryReadRuleFile(path.join(dirPath, relName));
      }
      const claudeRulesDir = path.join(dirPath, ".claude", "rules");
      if (isSafeRealDir(claudeRulesDir)) {
        try {
          const ruleEntries = fs
            .readdirSync(claudeRulesDir, { withFileTypes: true })
            .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith(".md"))
            .map((e) => e.name)
            .sort()
            .slice(0, 8);
          for (const fName of ruleEntries) {
            tryReadRuleFile(path.join(claudeRulesDir, fName));
          }
        } catch (_) {}
      }
    };

    const scanWorkSubprojects = () => {
      if (!isSafeRealDir(workDir)) return;
      try {
        const subDirs = [];
        for (const entry of fs.readdirSync(workDir, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          if (REPO_SCAN_SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
          const full = path.join(workDir, entry.name);
          if (!isSafeRealDir(full)) continue;
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs || 0;
          } catch (_) {}
          subDirs.push({ full, name: entry.name, mtimeMs });
        }
        subDirs
          .sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name))
          .slice(0, maxActiveRepos)
          .forEach((d) => scanSingleRepoDir(d.full));
      } catch (_) {}
    };

    if (focusDir) {
      const guard = resolveInWorkspace(String(focusDir), sessionId, { base: WORKSPACE_BASE });
      if (guard.ok && isSafeRealDir(guard.path)) {
        // Susuri rantai direktori dari /workspace turun sampai focusDir (persis hierarki Codex & Claude Code)
        const chain = [];
        let cur = path.resolve(guard.path);
        const rootResolved = path.resolve(baseDir);
        while (isInside(cur, rootResolved)) {
          chain.unshift(cur);
          if (cur === rootResolved) break;
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
        for (const d of chain) scanSingleRepoDir(d);
        if (path.resolve(guard.path) === path.resolve(workDir)) {
          scanWorkSubprojects();
        }
      } else {
        scanSingleRepoDir(baseDir);
        scanSingleRepoDir(workDir);
        scanWorkSubprojects();
      }
    } else {
      scanSingleRepoDir(baseDir);
      scanSingleRepoDir(workDir);
      scanWorkSubprojects();
    }

    if (collected.length === 0) return "";

    const blocks = [];
    let used = 0;
    const maxBudget = Math.max(500, Number(budgetChars) || REPO_RULES_INJECT_BUDGET);

    for (const item of collected) {
      const header = `--- ${item.sandboxPath} ---`;
      const remaining = maxBudget - used - header.length - 4;
      if (remaining < 120) break;

      let body = item.content;
      if (body.length > remaining) {
        const cut = body.slice(0, remaining);
        const nl = cut.lastIndexOf("\n");
        const cleanCut = (nl > remaining * 0.5 ? cut.slice(0, nl) : cut).trimEnd();
        body = `${cleanCut}\n... [dipotong sesuai anggaran konteks; panggil file_read("${item.sandboxPath}") bila butuh isi penuh]`;
      }
      const formatted = `${header}\n${body}`;
      blocks.push(formatted);
      used += formatted.length + 2;
    }

    return blocks.join("\n\n");
  } catch (err) {
    console.warn(`[Workspace Memory] Gagal memindai instruksi repo sesi ${sessionId}:`, err.message);
    return "";
  }
}

// Cache Frozen Snapshot per sesi (menjaga prompt prefix cache tetap stabil selama sesi/giliran berjalan)
const frozenMemorySnapshots = new Map(); // safeSessionId -> { key: id giliran yang jejaknya dilewati, text }

function readSessionNotes(sessionId) {
  const { notesFile } = ensureWorkspaceStructure(sessionId);
  if (!fs.existsSync(notesFile)) return [];
  const raw = fs.readFileSync(notesFile, "utf-8").trim();
  if (!raw) return [];
  return raw
    .split(NOTES_DELIMITER)
    .map((s) => s.trim())
    .filter(Boolean);
}

function writeSessionNotes(sessionId, entries) {
  const { notesFile } = ensureWorkspaceStructure(sessionId);
  const cleaned = entries.map((s) => String(s || "").trim()).filter(Boolean);
  const serialized = cleaned.join(NOTES_DELIMITER);
  if (serialized.length > NOTES_CHAR_LIMIT) {
    throw new Error(
      `Melebihi batas kuota catatan memori sesi (${serialized.length}/${NOTES_CHAR_LIMIT} karakter). ` +
        `Gunakan action='patch' untuk meringkas entri lama atau action='remove' untuk menghapus yang usang.`
    );
  }
  writeTextAtomic(notesFile, serialized ? `${serialized}\n` : "");
  return {
    entries: cleaned,
    usedChars: serialized.length,
    limitChars: NOTES_CHAR_LIMIT
  };
}

function mutateSessionNotes(sessionId, { action, content, old_text }) {
  const entries = readSessionNotes(sessionId);
  const act = String(action || "").trim().toLowerCase();

  if (act === "add") {
    const clean = String(content || "").trim();
    if (!clean) throw new Error("Parameter 'content' wajib diisi untuk action='add'.");
    if (entries.some((e) => e.toLowerCase() === clean.toLowerCase())) {
      return {
        action: "noop",
        message: "Catatan identik sudah ada di memori sesi.",
        ...writeSessionNotes(sessionId, entries)
      };
    }
    const res = writeSessionNotes(sessionId, [...entries, clean]);
    return { action: "added", entry: clean, ...res };
  }

  if (act === "patch") {
    const needle = String(old_text || "").trim();
    const replacement = String(content ?? "").trim();
    if (!needle) throw new Error("Parameter 'old_text' wajib diisi untuk action='patch'.");
    if (!replacement) throw new Error("Parameter 'content' wajib diisi untuk action='patch' (gunakan 'remove' untuk menghapus).");

    const hitIndices = [];
    entries.forEach((e, idx) => {
      if (e.includes(needle)) hitIndices.push(idx);
    });
    if (hitIndices.length === 0) {
      throw new Error(`Substring '${needle.slice(0, 60)}' tidak ditemukan di catatan memori sesi.`);
    }
    if (hitIndices.length > 1) {
      throw new Error(`Substring '${needle.slice(0, 60)}' cocok dengan ${hitIndices.length} catatan berbeda; berikan old_text yang lebih spesifik.`);
    }
    const idx = hitIndices[0];
    const updatedEntry = entries[idx].replace(needle, replacement).trim();
    const next = [...entries];
    next[idx] = updatedEntry;
    const res = writeSessionNotes(sessionId, next);
    return { action: "patched", entry: updatedEntry, ...res };
  }

  if (act === "remove") {
    const needle = String(old_text || content || "").trim();
    if (!needle) throw new Error("Parameter 'old_text' wajib diisi untuk action='remove'.");
    const hitIndices = [];
    entries.forEach((e, idx) => {
      if (e.includes(needle)) hitIndices.push(idx);
    });
    if (hitIndices.length === 0) {
      throw new Error(`Substring '${needle.slice(0, 60)}' tidak ditemukan di catatan memori sesi.`);
    }
    if (hitIndices.length > 1) {
      throw new Error(`Substring '${needle.slice(0, 60)}' cocok dengan ${hitIndices.length} catatan; perjelas old_text.`);
    }
    const removed = entries[hitIndices[0]];
    const next = entries.filter((_, idx) => idx !== hitIndices[0]);
    const res = writeSessionNotes(sessionId, next);
    return { action: "removed", removed, ...res };
  }

  throw new Error(`Action '${action}' tidak dikenal. Gunakan: add, patch, remove, atau read.`);
}

/**
 * Membaca decisions.md, project_context.md, notes.md, dan last_turn.json untuk diselipkan ke prompt.
 * Mendukung mode Frozen Snapshot ala Hermes (`useFrozenSnapshot: true`) agar blok memori tidak berubah
 * di tengah sesi/giliran sehingga prefix prompt cache upstream tetap utuh!
 */
function getInjectedMemoryContext(
  sessionId,
  { useFrozenSnapshot = false, refreshSnapshot = false, skipTraceTurnIds = [] } = {}
) {
  const safeId = getSafeSessionId(sessionId);
  const skipIds = new Set((skipTraceTurnIds || []).map(String).filter(Boolean));
  const cacheKey = [...skipIds].sort().join(",");
  if (useFrozenSnapshot && !refreshSnapshot && frozenMemorySnapshots.has(safeId)) {
    const cached = frozenMemorySnapshots.get(safeId);
    if (cached.key === cacheKey) return cached.text;
  }

  try {
    const { decisionsFile, projectContextFile } = ensureWorkspaceStructure(sessionId);
    const parts = [];

    if (fs.existsSync(decisionsFile)) {
      const decContent = fs.readFileSync(decisionsFile, "utf-8").trim();
      const active = parseDecisions(decContent).entries.filter((e) => e.active);
      if (active.length > 0) {
        // Semua keputusan aktif disertakan (terbaru diprioritaskan) sampai batas karakter.
        const picked = [];
        let used = 0;
        for (let i = active.length - 1; i >= 0; i--) {
          const text = `#${active[i].id} ${active[i].line.slice(2)}`;
          if (picked.length > 0 && used + text.length > DECISIONS_INJECT_BUDGET) break;
          picked.unshift(text);
          used += text.length + 1;
        }
        const omitted = active.length - picked.length;
        const note = omitted > 0
          ? `\n(${omitted} keputusan lama tidak ditampilkan; baca /workspace/.memory/decisions.md jika perlu.)`
          : "";
        parts.push(
          `[Catatan Keputusan & Pilihan User]:\n${picked.join("\n")}${note}\n` +
          "Jika user mengubah/membatalkan salah satu keputusan di atas, panggil memory(target='decisions', ...) atau record_decision dengan supersedes=<nomor #> " +
          "(atau forget_decision) supaya yang lama tidak lagi berlaku."
        );
      }
    }

    if (fs.existsSync(projectContextFile)) {
      const ctxContent = fs.readFileSync(projectContextFile, "utf-8").trim();
      if (ctxContent && !ctxContent.includes("Belum ada proyek aktif")) {
        parts.push(`[Konteks & Status Proyek Aktif]:\n${ctxContent}`);
      }
    }

    const repoInstructions = discoverRepoInstructions(sessionId);
    if (repoInstructions) {
      parts.push(
        `[Instruksi Repositori Proyek (AGENTS.md / CLAUDE.md) — patuhi aturan & konvensi proyek ini]:\n${repoInstructions}`
      );
    }

    const notes = readSessionNotes(sessionId);
    if (notes.length > 0) {
      parts.push(`[Catatan Memori Teknis Sesi (.memory/notes.md)]:\n${notes.map((n, i) => `• (${i + 1}) ${n}`).join("\n")}`);
    }

    const cp = loadTurnCheckpoint(sessionId);
    // Giliran yang terpotong sudah tampil lengkap di checkpoint; jangan diulang di jejak kerja.
    // Giliran yang transkrip lengkapnya sudah ada di riwayat pesan tidak perlu jejak ringkas lagi.
    const traceList = loadTurnTraces(sessionId).filter((t) => !(t.turnId && skipIds.has(String(t.turnId))));
    const traces = formatTurnTraces(traceList, { skipLastIfUnfinished: Boolean(cp) });
    if (traces) {
      parts.push(`[Jejak Kerja Tool dari Giliran-Giliran Terakhir]:\n${traces}`);
    }

    const checkpoint = formatTurnCheckpoint(cp);
    if (checkpoint) {
      parts.push(`[Pekerjaan Tertunda dari Giliran Sebelumnya]:\n${checkpoint}`);
    }

    const built = parts.join("\n\n");
    if (useFrozenSnapshot || refreshSnapshot) {
      frozenMemorySnapshots.set(safeId, { key: cacheKey, text: built });
    }
    return built;
  } catch (err) {
    console.warn(`[Workspace Memory] Gagal memuat memory inject untuk sesi ${sessionId}:`, err.message);
    return "";
  }
}

function invalidateMemorySnapshot(sessionId) {
  if (!sessionId) {
    frozenMemorySnapshots.clear();
    return;
  }
  frozenMemorySnapshots.delete(getSafeSessionId(sessionId));
}

/**
 * CHECKPOINT GILIRAN YANG TERPOTONG
 *
 * Riwayat percakapan hanya menyimpan jawaban final, bukan tool call. Kalau giliran berhenti
 * sebelum selesai (batas langkah, /stop, atau error AI), langkah yang sudah dikerjakan
 * disimpan di .memory/last_turn.json lalu diselipkan ke system prompt giliran berikutnya,
 * supaya "lanjutkan" benar-benar meneruskan dari titik terakhir. Checkpoint dihapus begitu
 * ada giliran yang selesai normal.
 */
const CHECKPOINT_MAX_STEPS = 60;
const CHECKPOINT_STATUS_LABEL = {
  doom_loop: "dihentikan Doom-Loop Guard karena mengulang langkah yang sama tanpa kemajuan",
  limit: "berhenti karena batas langkah maraton tercapai",
  stopped: "dihentikan user lewat /stop",
  error: "terputus karena AI gagal dihubungi"
};

function checkpointFile(sessionId) {
  return path.join(ensureWorkspaceStructure(sessionId).memoryDir, "last_turn.json");
}

function saveTurnCheckpoint(sessionId, { status, userRequest, steps, lastAssistantNote }) {
  try {
    const data = {
      status,
      userRequest: String(userRequest || "").slice(0, 800),
      steps: (steps || []).slice(-CHECKPOINT_MAX_STEPS),
      totalSteps: (steps || []).length,
      lastAssistantNote: String(lastAssistantNote || "").slice(0, 600),
      savedAt: new Date().toISOString()
    };
    fs.writeFileSync(checkpointFile(sessionId), JSON.stringify(data, null, 2), "utf-8");
    return data;
  } catch (err) {
    console.warn(`[Workspace Memory] Gagal menyimpan checkpoint sesi ${sessionId}:`, err.message);
    return null;
  }
}

function loadTurnCheckpoint(sessionId) {
  try {
    const file = checkpointFile(sessionId);
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch (_) {
    return null;
  }
}

function clearTurnCheckpoint(sessionId) {
  try {
    fs.rmSync(checkpointFile(sessionId), { force: true });
  } catch (_) {}
}

/** Teks checkpoint untuk system prompt. */
function formatTurnCheckpoint(cp) {
  if (!cp || !Array.isArray(cp.steps)) return "";
  const skipped = (cp.totalSteps || cp.steps.length) - cp.steps.length;
  const lines = cp.steps.map((s) => `${s.n}. ${s.ok ? "✅" : "❌"} ${s.desc}${s.result ? ` → ${s.result}` : ""}`);
  return [
    `Giliran sebelumnya ${CHECKPOINT_STATUS_LABEL[cp.status] || cp.status} (${cp.savedAt}).`,
    `Permintaan user saat itu: ${cp.userRequest || "-"}`,
    `Langkah yang sudah dikerjakan (${cp.totalSteps || cp.steps.length} total${skipped > 0 ? `, ${skipped} langkah awal tidak ditampilkan` : ""}):`,
    ...lines,
    cp.lastAssistantNote ? `Catatan terakhir AI: ${cp.lastAssistantNote}` : "",
    "Jika user meminta lanjut, teruskan dari langkah terakhir. Jangan ulangi langkah yang sudah ✅ kecuali perlu diverifikasi; perbaiki langkah ❌ lebih dulu."
  ].filter(Boolean).join("\n");
}

/**
 * JEJAK KERJA TOOL ANTAR GILIRAN
 *
 * chat_memory hanya menyimpan jawaban final. Supaya giliran berikutnya tahu file apa yang dibaca/diubah,
 * perintah apa yang dijalankan, dan error apa yang muncul, langkah tool setiap giliran (selesai maupun
 * terpotong) disimpan ringkas di .memory/turn_traces.json. TURN_TRACE_KEEP giliran terakhir disisipkan
 * ke konteks dengan batas karakter; giliran paling lama dipangkas lebih dulu.
 */
const TURN_TRACE_KEEP = Math.max(1, Number(process.env.TURN_TRACE_KEEP) || 3);
const TURN_TRACE_MAX_STEPS = 40;
const TURN_TRACE_INJECT_BUDGET = Math.max(500, Number(process.env.TURN_TRACE_INJECT_CHARS) || 4000);
const TURN_TRACE_STEPS_SHOWN = 20;

function turnTraceFile(sessionId) {
  return path.join(ensureWorkspaceStructure(sessionId).memoryDir, "turn_traces.json");
}

function loadTurnTraces(sessionId) {
  try {
    const file = turnTraceFile(sessionId);
    if (!fs.existsSync(file)) return [];
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

function cleanStepForTrace(s) {
  const step = {
    n: s.n,
    ok: s.ok !== false,
    desc: String(s.desc || "").slice(0, 140),
    result: String(s.result || "").slice(0, 160)
  };
  if (s.args) step.args = String(s.args).slice(0, 200);
  if (s.detail) step.detail = String(s.detail).slice(0, 400);
  return step;
}

/** Menyimpan langkah tool satu giliran. Giliran tanpa langkah tool tidak dicatat. */
function saveTurnTrace(sessionId, { status = "done", userRequest = "", steps = [], finalNote = "", turnId = "" } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  try {
    const entry = {
      ...(turnId ? { turnId: String(turnId) } : {}),
      status,
      userRequest: String(userRequest || "").replace(/\s+/g, " ").trim().slice(0, 300),
      totalSteps: steps.length,
      steps: steps.slice(-TURN_TRACE_MAX_STEPS).map(cleanStepForTrace),
      finalNote: String(finalNote || "").replace(/\s+/g, " ").trim().slice(0, 300),
      savedAt: new Date().toISOString()
    };
    const traces = [...loadTurnTraces(sessionId), entry].slice(-TURN_TRACE_KEEP);
    writeTextAtomic(turnTraceFile(sessionId), JSON.stringify(traces, null, 2));
    return entry;
  } catch (err) {
    console.warn(`[Workspace Memory] Gagal menyimpan jejak kerja sesi ${sessionId}:`, err.message);
    return null;
  }
}

function clearTurnTraces(sessionId) {
  try {
    fs.rmSync(turnTraceFile(sessionId), { force: true });
  } catch (_) {}
}

const TURN_TRACE_PINNED_FAILURES = 5;

function formatOneTrace(t, label, maxSteps) {
  const all = t.steps || [];
  const recent = all.slice(-maxSteps);
  // Langkah gagal di luar jendela terbaru tetap ditampilkan: error-lah yang paling sering dirujuk ("benerin error tadi").
  const pinned = all
    .slice(0, all.length - recent.length)
    .filter((s) => s.ok === false)
    .slice(-TURN_TRACE_PINNED_FAILURES);
  const steps = [...pinned, ...recent];
  const hidden = (t.totalSteps || all.length) - steps.length;
  const lines = [
    `${label} (${t.savedAt || "-"}${t.status && t.status !== "done" ? `, status: ${t.status}` : ""}) — permintaan: ${t.userRequest || "-"}`
  ];
  if (hidden > 0) lines.push(`  (${hidden} langkah lain yang berhasil tidak ditampilkan)`);
  for (const s of steps) {
    let line = `  ${s.n}. ${s.ok === false ? "❌" : "✅"} ${s.desc}`;
    if (s.args) line += ` [${s.args}]`;
    if (s.result) line += ` → ${s.result}`;
    if (s.ok === false && s.detail) line += `\n     error: ${s.detail}`;
    lines.push(line);
  }
  return lines.join("\n");
}

/** Teks jejak kerja untuk konteks, dari giliran terbaru mundur sampai anggaran karakter habis. */
function formatTurnTraces(traces, { skipLastIfUnfinished = false, budget = TURN_TRACE_INJECT_BUDGET } = {}) {
  let list = Array.isArray(traces) ? [...traces] : [];
  if (skipLastIfUnfinished && list.length > 0 && list[list.length - 1].status !== "done") list = list.slice(0, -1);
  if (list.length === 0) return "";

  const blocks = [];
  let used = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    const age = list.length - 1 - i;
    const label = age === 0 ? "Giliran terakhir" : `${age + 1} giliran lalu`;
    let block = formatOneTrace(list[i], label, TURN_TRACE_STEPS_SHOWN);
    // Giliran terbaru selalu ditampilkan; kalau terlalu panjang, kurangi langkah yang ditampilkan.
    for (let shown = TURN_TRACE_STEPS_SHOWN; block.length > budget - used && shown > 3; shown = Math.floor(shown / 2)) {
      block = formatOneTrace(list[i], label, Math.floor(shown / 2));
    }
    if (blocks.length > 0 && used + block.length > budget) break;
    blocks.unshift(block.slice(0, budget));
    used += block.length + 1;
  }
  return [
    ...blocks,
    "Gunakan jejak ini untuk merujuk pekerjaan sebelumnya (file, perintah, error). Isi file bisa sudah berubah; baca ulang sebelum mengedit."
  ].join("\n");
}

module.exports = {
  saveTurnTrace,
  loadTurnTraces,
  clearTurnTraces,
  formatTurnTraces,
  ensureWorkspaceStructure,
  appendRawLog,
  recordDecision,
  revokeDecision,
  listActiveDecisions,
  updateProjectContext,
  readSessionNotes,
  writeSessionNotes,
  mutateSessionNotes,
  NOTES_CHAR_LIMIT,
  discoverRepoInstructions,
  searchRawMemory,
  getInjectedMemoryContext,
  invalidateMemorySnapshot,
  saveTurnCheckpoint,
  loadTurnCheckpoint,
  clearTurnCheckpoint,
  formatTurnCheckpoint,
  WORKSPACE_BASE
};
