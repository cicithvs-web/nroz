/**
 * tools/files.js — Tool file & kode tingkat lanjut (Hermes × Nroz Edition):
 *   - file_read      : nomor baris visual, pagination (`start_line`, `limit`), mode `tail`, & pemotongan batas baris utuh
 *   - file_write     : tulis file + proteksi Anti-Timpa Buta / Stale File Guard ala Hermes + snapshot undo + syntax linter
 *   - file_edit      : surgical single/multi-edit + fuzzy indent + quote-tolerant + diagnostik baris terdekat
 *   - apply_patch    : V4A Multi-File Patch (`Update`, `Add`, `Delete`, `Move`) atomik dengan dry-run overlay & grup undo
 *   - file_list      : daftar isi direktori 1-level maupun pohon rekursif (`depth` 1–5) & filter glob (`pattern`)
 *   - code_search    : pencarian teks/regex dengan `context_lines` (±N baris) & `output_mode` (`content`/`files_only`/`count`)
 *   - workspace_undo : rollback snapshot dari `file_write`, `file_edit`, maupun transaksi multi-file `apply_patch`
 *   - send_photo, send_file
 *
 * Semua path dikunci ketat ke workspace sesi lewat resolveFilePath (lib/pathGuard.js).
 */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const { execFileSync, spawn } = require("child_process");
const { getSessionWorkspace } = require("../sandboxManager.js");
const { truncate, toSandboxPath, resolveFilePath, isSensitiveFile } = require("./common");
const { parseV4aPatch, applyHunkToContent } = require("../lib/v4aPatch");
const { writeTextAtomic } = require("../lib/atomicFile");

const DEFAULT_MAX_READ_CHARS = Number(process.env.FILE_READ_MAX_CHARS) || 12_000;

// Lazy resolver untuk compiler TypeScript (dipakai instant syntax linter .ts/.tsx/.jsx)
let cachedTsModule = undefined;
function getTypeScriptCompiler() {
  if (cachedTsModule !== undefined) return cachedTsModule;
  const candidates = [
    "typescript",
    path.join(__dirname, "..", "node_modules", "typescript"),
    path.join(__dirname, "..", "remotion-engine", "node_modules", "typescript"),
    "/opt/shared/lib/node_modules/typescript",
    "/usr/local/lib/node_modules/typescript"
  ];
  for (const modPath of candidates) {
    try {
      cachedTsModule = require(modPath);
      return cachedTsModule;
    } catch (_) {}
  }
  cachedTsModule = null;
  return null;
}

/**
 * Instant Syntax Linter otomatis setelah file_write, file_edit, atau apply_patch.
 * Mendukung: .json, .js/.cjs/.mjs, .ts/.tsx/.jsx/.mts/.cts, .sh/.bash, .py.
 */
function checkFileSyntax(resolvedPath, content) {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (!ext) return "";

  if (ext === ".json") {
    try {
      JSON.parse(content);
      return "";
    } catch (err) {
      return `\n⚠️ [Peringatan Sintaks JSON — segera perbaiki]: ${err.message}`;
    }
  }

  if (ext === ".js" || ext === ".cjs" || ext === ".mjs") {
    try {
      execFileSync(process.execPath, ["--check", resolvedPath], {
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"]
      });
      return "";
    } catch (err) {
      const stderr = (err.stderr ? err.stderr.toString() : err.message || "").trim();
      const shortErr = stderr.split("\n").slice(0, 5).join("\n");
      return `\n⚠️ [Peringatan Sintaks JS — segera perbaiki]:\n${shortErr}`;
    }
  }

  if (ext === ".ts" || ext === ".tsx" || ext === ".jsx" || ext === ".mts" || ext === ".cts") {
    const ts = getTypeScriptCompiler();
    if (ts) {
      try {
        const isJsx = ext === ".tsx" || ext === ".jsx";
        const res = ts.transpileModule(content, {
          fileName: path.basename(resolvedPath),
          reportDiagnostics: true,
          compilerOptions: {
            target: ts.ScriptTarget.Latest,
            module: ts.ModuleKind.ESNext,
            ...(isJsx ? { jsx: ts.JsxEmit.Preserve } : {})
          }
        });
        const errors = (res.diagnostics || []).filter((d) => d.category === ts.DiagnosticCategory.Error);
        if (errors.length > 0) {
          const lines = errors.slice(0, 4).map((d) => {
            const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n");
            if (d.file && typeof d.start === "number") {
              const pos = d.file.getLineAndCharacterOfPosition(d.start);
              return `  Baris ${pos.line + 1}:${pos.character + 1} — ${msg}`;
            }
            return `  ${msg}`;
          });
          return `\n⚠️ [Peringatan Sintaks ${ext.slice(1).toUpperCase()} — segera perbaiki]:\n${lines.join("\n")}`;
        }
        return "";
      } catch (_) {}
    } else if (ext === ".ts" || ext === ".mts" || ext === ".cts") {
      try {
        execFileSync(process.execPath, ["--experimental-strip-types", "--check", resolvedPath], {
          timeout: 3000,
          stdio: ["ignore", "pipe", "pipe"]
        });
        return "";
      } catch (err) {
        const stderr = (err.stderr ? err.stderr.toString() : "").trim();
        if (stderr && !stderr.includes("bad option: --experimental-strip-types")) {
          const shortErr = stderr.split("\n").slice(0, 5).join("\n");
          return `\n⚠️ [Peringatan Sintaks TS — segera perbaiki]:\n${shortErr}`;
        }
      }
    }
    return "";
  }

  if (ext === ".sh" || ext === ".bash") {
    try {
      execFileSync("bash", ["-n", resolvedPath], {
        timeout: 3000,
        stdio: ["ignore", "pipe", "pipe"]
      });
      return "";
    } catch (err) {
      const stderr = (err.stderr ? err.stderr.toString() : err.message || "").trim();
      const shortErr = stderr.split("\n").slice(0, 4).join("\n");
      return `\n⚠️ [Peringatan Sintaks Bash — segera perbaiki]:\n${shortErr}`;
    }
  }

  if (ext === ".py") {
    try {
      execFileSync(
        "python3",
        ["-c", "import ast, sys; ast.parse(open(sys.argv[1], 'rb').read(), sys.argv[1])", resolvedPath],
        { timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }
      );
      return "";
    } catch (err) {
      if (err.code === "ENOENT") return "";
      const stderr = (err.stderr ? err.stderr.toString() : err.message || "").trim();
      const shortErr = stderr.split("\n").slice(-3).join("\n");
      return `\n⚠️ [Peringatan Sintaks Python — segera perbaiki]:\n${shortErr}`;
    }
  }

  return "";
}

// ============================================================
// READ-BEFORE-OVERWRITE & STALENESS REGISTRY ALA HERMES
// ============================================================

const fileStateRegistry = new Map(); // `${sessionId}::${resolvedPath}` -> { mtimeMs, size, sha256 }
const MAX_FILE_STATE_ENTRIES = 500;

/** Deteksi cepat file biner (null byte atau rasio karakter kontrol tinggi pada 8 KB pertama). */
function isBinaryBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const sampleLen = Math.min(buf.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i];
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32)) suspicious++;
  }
  return suspicious / sampleLen > 0.3;
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf-8").digest("hex");
}

function noteFileKnown(sessionId, resolvedPath, contentStr = null) {
  try {
    const sid = String(sessionId || "default");
    if (!fs.existsSync(resolvedPath)) {
      fileStateRegistry.delete(`${sid}::${resolvedPath}`);
      return;
    }
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) return;
    const text = contentStr !== null ? String(contentStr) : st.size <= 5 * 1024 * 1024 ? fs.readFileSync(resolvedPath, "utf-8") : "";
    const key = `${sid}::${resolvedPath}`;
    if (fileStateRegistry.has(key)) fileStateRegistry.delete(key);
    fileStateRegistry.set(key, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      sha256: sha256Text(text)
    });
    while (fileStateRegistry.size > MAX_FILE_STATE_ENTRIES) {
      const oldest = fileStateRegistry.keys().next().value;
      if (!oldest) break;
      fileStateRegistry.delete(oldest);
    }
  } catch (_) {}
}

function checkBlindOrStaleWrite(sessionId, resolvedPath, overwrite = false) {
  if (overwrite === true) return null;
  if (!fs.existsSync(resolvedPath)) return null;
  let st;
  try {
    st = fs.statSync(resolvedPath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.size <= 256) return null;

  const sid = String(sessionId || "default");
  const key = `${sid}::${resolvedPath}`;
  const shown = toSandboxPath(resolvedPath, sid);
  const known = fileStateRegistry.get(key);

  if (!known) {
    let lineCount = "?";
    try {
      lineCount = fs.readFileSync(resolvedPath, "utf-8").split("\n").length;
    } catch (_) {}
    return (
      `⛔ [Proteksi Anti-Timpa Buta]: File '${shown}' sudah ada di disk (${st.size} bytes, ${lineCount} baris) ` +
      `dan belum pernah kamu baca (file_read) di sesi ini.\n` +
      `Tips: Panggil 'file_read' terlebih dahulu lalu gunakan 'apply_patch' atau 'file_edit' agar kode penting tidak terhapus ` +
      `(atau sertakan 'overwrite: true' hanya jika kamu benar-benar ingin menulis ulang seluruh file dari nol).`
    );
  }

  if (st.size !== known.size || Math.abs(st.mtimeMs - known.mtimeMs) > 5) {
    try {
      const diskSha = sha256Text(fs.readFileSync(resolvedPath, "utf-8"));
      if (diskSha !== known.sha256) {
        return (
          `⛔ [Proteksi File Stale]: File '${shown}' telah berubah di disk sejak terakhir kali kamu membacanya.\n` +
          `Tips: Panggil 'file_read' ulang untuk memeriksa isi terbarunya sebelum menulis/mengedit (atau set 'overwrite: true').`
        );
      }
    } catch (_) {}
  }

  return null;
}

/**
 * Mengecek apakah file yang PERNAH dibaca di sesi ini telah berubah di disk oleh proses lain
 * (mis. run_command, linter, atau subagent lain). Tidak memblokir file yang belum pernah dibaca.
 */
function checkStaleIfKnown(sessionId, resolvedPath) {
  if (!fs.existsSync(resolvedPath)) return null;
  const sid = String(sessionId || "default");
  const key = `${sid}::${resolvedPath}`;
  const known = fileStateRegistry.get(key);
  if (!known) return null;

  let st;
  try {
    st = fs.statSync(resolvedPath);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;

  if (st.size !== known.size || Math.abs(st.mtimeMs - known.mtimeMs) > 5) {
    try {
      const diskSha = sha256Text(fs.readFileSync(resolvedPath, "utf-8"));
      if (diskSha !== known.sha256) {
        const shown = toSandboxPath(resolvedPath, sid);
        return (
          `⛔ [Proteksi File Stale]: File '${shown}' telah berubah di disk sejak terakhir kali kamu membacanya.\n` +
          `Tips: Panggil 'file_read' ulang pada '${shown}' untuk memeriksa isi terbarunya sebelum mengedit.`
        );
      }
    } catch (_) {}
  }
  return null;
}

// ============================================================
// SNAPSHOT UNDO STACK (MENDUKUNG SINGLE FILE & MULTI-FILE PATCH)
// ============================================================

const fileUndoStacks = new Map();
const MAX_UNDO_PER_SESSION = 25;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
let undoCounter = 0;

function captureSinglePathState(sessionId, resolvedPath) {
  const sid = String(sessionId || "default");
  const existed = fs.existsSync(resolvedPath);
  let prevContent = null;
  if (existed) {
    const st = fs.statSync(resolvedPath);
    if (!st.isFile() || st.size > MAX_SNAPSHOT_BYTES) return null;
    prevContent = fs.readFileSync(resolvedPath, "utf-8");
  }
  return {
    resolvedPath,
    sandboxPath: toSandboxPath(resolvedPath, sid),
    existed,
    prevContent
  };
}

function pushUndoEntry(sessionId, op, changes) {
  const sid = String(sessionId || "default");
  const validChanges = (changes || []).filter(Boolean);
  if (validChanges.length === 0) return;
  if (!fileUndoStacks.has(sid)) fileUndoStacks.set(sid, []);
  const stack = fileUndoStacks.get(sid);
  const primary = validChanges[0];
  stack.push({
    id: `undo_${++undoCounter}`,
    ts: Date.now(),
    op,
    resolvedPath: primary.resolvedPath,
    sandboxPath: primary.sandboxPath,
    existed: primary.existed,
    prevContent: primary.prevContent,
    changes: validChanges
  });
  if (stack.length > MAX_UNDO_PER_SESSION) {
    stack.splice(0, stack.length - MAX_UNDO_PER_SESSION);
  }
}

function recordFileSnapshot(sessionId, resolvedPath, op) {
  try {
    const state = captureSinglePathState(sessionId, resolvedPath);
    if (state) pushUndoEntry(sessionId, op, [state]);
  } catch (_) {}
}

function recordMultiFileSnapshot(sessionId, resolvedPaths, op) {
  try {
    const unique = [...new Set(resolvedPaths)];
    const states = unique.map((p) => captureSinglePathState(sessionId, p)).filter(Boolean);
    if (states.length > 0) pushUndoEntry(sessionId, op, states);
  } catch (_) {}
}

// ============================================================
// HELPER PENCOCOKAN & DIAGNOSTIK BARIS TERDEKAT
// ============================================================

function extractDiagnosticTokens(s) {
  const words = s.toLowerCase().match(/[a-z0-9_$]{2,}/g) || [];
  const tokens = [];
  for (const w of words) {
    tokens.push(w);
    const sub = w.split(/[_$]+/).filter((p) => p.length >= 2);
    if (sub.length > 1) tokens.push(...sub);
  }
  return tokens;
}

function findClosestMatch(content, target) {
  try {
    const contentLines = content.replace(/\r\n/g, "\n").split("\n");
    if (contentLines.length === 0 || !target || typeof target !== "string" || !target.trim()) {
      return null;
    }

    const lowerContent = content.toLowerCase();
    const lowerTarget = target.toLowerCase().trim();
    const lowerIdx = lowerContent.indexOf(lowerTarget);
    if (lowerIdx !== -1) {
      const linesBefore = content.slice(0, lowerIdx).split("\n").length;
      const matchLineCount = target.split("\n").length;
      const startLine = linesBefore;
      const endLine = startLine + matchLineCount - 1;
      const ctxStart = Math.max(0, startLine - 2);
      const ctxEnd = Math.min(contentLines.length - 1, endLine);
      const snippet = contentLines
        .slice(ctxStart, ctxEnd + 1)
        .map((l, i) => `  ${String(ctxStart + i + 1).padStart(4, " ")} | ${l.length > 120 ? l.slice(0, 117) + "..." : l}`)
        .join("\n");
      return {
        reason: "case_mismatch",
        startLine,
        endLine,
        snippet
      };
    }

    const targetTokens = extractDiagnosticTokens(target);
    if (targetTokens.length === 0) return null;
    const targetSet = new Set(targetTokens);

    const targetLines = target.replace(/\r\n/g, "\n").split("\n");
    const m = targetLines.length;
    const winSizes = m === 1 ? [1, 2, 3] : [Math.max(1, m - 1), m, m + 1, m + 2];

    let bestScore = 0;
    let bestStart = -1;
    let bestEnd = -1;

    for (const win of winSizes) {
      if (win > contentLines.length) continue;
      for (let i = 0; i <= contentLines.length - win; i++) {
        const slice = contentLines.slice(i, i + win).join("\n");
        const sliceTokens = extractDiagnosticTokens(slice);
        if (sliceTokens.length === 0) continue;

        let overlap = 0;
        for (const t of sliceTokens) {
          if (targetSet.has(t)) overlap++;
        }
        const score = (2 * overlap) / (targetSet.size + sliceTokens.length);

        if (score > bestScore) {
          bestScore = score;
          bestStart = i;
          bestEnd = i + win - 1;
        }
      }
    }

    if (bestScore < 0.2 || bestStart === -1) return null;

    const ctxStart = Math.max(0, bestStart - 1);
    const ctxEnd = Math.min(contentLines.length - 1, bestEnd + 1);
    const snippet = contentLines
      .slice(ctxStart, ctxEnd + 1)
      .map((l, i) => `  ${String(ctxStart + i + 1).padStart(4, " ")} | ${l.length > 120 ? l.slice(0, 117) + "..." : l}`)
      .join("\n");

    return {
      reason: "similarity",
      score: Math.round(bestScore * 100),
      startLine: bestStart + 1,
      endLine: bestEnd + 1,
      snippet
    };
  } catch (_) {
    return null;
  }
}

function tryQuoteNormalize(content, target) {
  const normC = content.replace(/"/g, "\x27");
  const normT = target.replace(/"/g, "\x27");
  if (!normC.includes(normT)) return null;

  const count = normC.split(normT).length - 1;
  if (count === 1) {
    const idx = normC.indexOf(normT);
    const actualTarget = content.slice(idx, idx + target.length);
    return { actualTarget, count };
  }
  return { count };
}

function fuzzyLineReplace(content, target, replacement) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const contentLines = content.replace(/\r\n/g, "\n").split("\n");
  const targetLines = target.replace(/\r\n/g, "\n").split("\n");
  const replacementLines = replacement.replace(/\r\n/g, "\n").split("\n");

  const m = targetLines.length;
  if (m === 0 || targetLines.every((l) => l.trim() === "")) {
    return { ok: false, reason: "not_found" };
  }
  if (m > contentLines.length) {
    return { ok: false, reason: "not_found" };
  }

  const trimmedTarget = targetLines.map((l) => l.trim().replace(/"/g, "\x27"));
  const matches = [];

  for (let i = 0; i <= contentLines.length - m; i++) {
    let allMatch = true;
    for (let k = 0; k < m; k++) {
      const cLine = contentLines[i + k].trim().replace(/"/g, "\x27");
      if (cLine !== trimmedTarget[k]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) matches.push(i);
  }

  if (matches.length === 0) return { ok: false, reason: "not_found" };
  if (matches.length > 1) return { ok: false, reason: "ambiguous", count: matches.length };

  const startIdx = matches[0];
  const firstNonEmptyIdx = targetLines.findIndex((l) => l.trim().length > 0);
  let adjustedReplacement = replacementLines;
  if (firstNonEmptyIdx !== -1) {
    const fileIndent = (contentLines[startIdx + firstNonEmptyIdx].match(/^[ \t]*/) || [""])[0];
    const targetIndent = (targetLines[firstNonEmptyIdx].match(/^[ \t]*/) || [""])[0];
    if (fileIndent !== targetIndent) {
      adjustedReplacement = replacementLines.map((line) => {
        if (!line.trim()) return line;
        if (targetIndent && line.startsWith(targetIndent)) {
          return fileIndent + line.slice(targetIndent.length);
        }
        if (!targetIndent) {
          return fileIndent + line;
        }
        return line;
      });
    }
  }

  const updatedLines = [
    ...contentLines.slice(0, startIdx),
    ...adjustedReplacement,
    ...contentLines.slice(startIdx + m)
  ];
  return {
    ok: true,
    content: updatedLines.join(eol),
    occurrences: 1,
    mode: "fuzzy-indent",
    diffLines: adjustedReplacement.length - m
  };
}

function stripLineNumbers(s) {
  if (!s || typeof s !== "string") return null;
  const lines = s.replace(/\r\n/g, "\n").split("\n");
  const hasLineNumPattern = lines.some((l) => /^\s*\d+\s*\|\s?/.test(l));
  if (!hasLineNumPattern) return null;
  return lines.map((l) => l.replace(/^\s*\d+\s*\|\s?/, "")).join("\n");
}

function applySingleEdit(content, target, replacement, { replaceAll = false } = {}) {
  let effectiveTarget = target;
  let effectiveReplacement = replacement;
  let mode = "exact";

  if (!content.includes(effectiveTarget)) {
    const strippedTarget = stripLineNumbers(target);
    if (strippedTarget && content.includes(strippedTarget)) {
      effectiveTarget = strippedTarget;
      const strippedRep = stripLineNumbers(replacement);
      if (strippedRep) effectiveReplacement = strippedRep;
      mode = "strip-line-numbers";
    }
  }

  if (!content.includes(effectiveTarget)) {
    const lfTarget = effectiveTarget.replace(/\r\n/g, "\n");
    const crlfTarget = effectiveTarget.replace(/\n/g, "\r\n");
    if (content.includes(lfTarget)) {
      effectiveTarget = lfTarget;
      effectiveReplacement = effectiveReplacement.replace(/\r\n/g, "\n");
      mode = "line-ending";
    } else if (content.includes(crlfTarget)) {
      effectiveTarget = crlfTarget;
      effectiveReplacement = effectiveReplacement.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
      mode = "line-ending";
    } else {
      const qRes = tryQuoteNormalize(content, effectiveTarget);
      if (qRes && qRes.count === 1) {
        effectiveTarget = qRes.actualTarget;
        mode = "quote-tolerant";
      } else {
        const fuzzyRes = fuzzyLineReplace(content, effectiveTarget, effectiveReplacement);
        if (fuzzyRes.ok) return fuzzyRes;

        if (mode !== "strip-line-numbers") {
          const strippedTarget = stripLineNumbers(target);
          if (strippedTarget) {
            const strippedRep = stripLineNumbers(replacement) || replacement;
            return fuzzyLineReplace(content, strippedTarget, strippedRep);
          }
        }
        return fuzzyRes;
      }
    }
  }

  const occurrences = content.split(effectiveTarget).length - 1;
  if (occurrences > 1 && !replaceAll) {
    return { ok: false, reason: "ambiguous", count: occurrences };
  }
  const newContent = replaceAll
    ? content.replaceAll(effectiveTarget, effectiveReplacement)
    : content.replace(effectiveTarget, () => effectiveReplacement);
  const diffLines = effectiveReplacement.split("\n").length - effectiveTarget.split("\n").length;
  return {
    ok: true,
    content: newContent,
    occurrences,
    mode,
    diffLines
  };
}

// ============================================================
// IMPLEMENTASI TOOL FILE & PATCHING
// ============================================================

/**
 * Tool: file_read
 * Mendukung start_line, limit, tail, dan pemotongan cerdas di batas baris utuh (ala Hermes `file_tools.py`).
 */
async function toolFileRead({ path: filePath, start_line, limit, tail, sessionId }) {
  if (!filePath || typeof filePath !== "string") {
    return "❌ Parameter 'path' wajib berupa string.";
  }

  const guard = resolveFilePath(filePath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;

  if (isSensitiveFile(resolved)) {
    return `⛔ Akses ditolak: file '${filePath}' termasuk file sensitif yang diproteksi.`;
  }

  try {
    if (!fs.existsSync(resolved)) {
      return `❌ File tidak ditemukan: ${toSandboxPath(resolved, sessionId)}`;
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      return `❌ Path '${filePath}' adalah direktori, bukan file. Gunakan tool file_list.`;
    }

    if (stat.size > 5 * 1024 * 1024) {
      return `⚠️ File terlalu besar (${(stat.size / 1024 / 1024).toFixed(2)} MB). Maksimum 5 MB.`;
    }

    const rawBuf = fs.readFileSync(resolved);
    if (isBinaryBuffer(rawBuf)) {
      const ext = path.extname(resolved).toLowerCase();
      const hint = /\.(png|jpe?g|webp|gif|bmp)$/i.test(ext)
        ? "Gunakan tool 'vision_analyze' untuk memeriksa gambar ini."
        : /\.(pdf|docx|xlsx|pptx)$/i.test(ext)
        ? "Gunakan tool 'extract_document' untuk mengekstrak isi dokumen ini."
        : "Gunakan tool 'run_command' (mis. file/hexdump/python) jika perlu menginspeksi file biner.";
      return `⛔ File '${toSandboxPath(resolved, sessionId)}' adalah file biner (${stat.size} bytes), bukan teks UTF-8. ${hint}`;
    }

    const content = rawBuf.toString("utf-8");
    noteFileKnown(sessionId, resolved, content);

    const rawLines = content.replace(/\r\n/g, "\n").split("\n");
    const totalLines = rawLines.length;

    let start;
    let end;
    const tailCount = parseInt(tail, 10);
    if (Number.isFinite(tailCount) && tailCount > 0) {
      start = Math.max(1, totalLines - tailCount + 1);
      end = totalLines;
    } else {
      start = Math.max(1, parseInt(start_line, 10) || 1);
      const maxLimit = Math.max(1, parseInt(limit, 10) || (totalLines > 200 ? 150 : totalLines));
      end = Math.min(totalLines, start + maxLimit - 1);
    }

    const sliceLines = rawLines.slice(start - 1, end);
    const padLen = Math.max(2, String(end).length);

    // Pemotongan tepat di batas baris utuh (char budget) seperti Hermes `_truncate_to_char_budget`
    const keptLines = [];
    let runningChars = 0;
    let charTruncated = false;

    for (let idx = 0; idx < sliceLines.length; idx++) {
      const lineNum = String(start + idx).padStart(padLen, " ");
      const formatted = `${lineNum} | ${sliceLines[idx]}`;
      const addLen = formatted.length + (keptLines.length > 0 ? 1 : 0);
      if (runningChars + addLen > DEFAULT_MAX_READ_CHARS) {
        if (keptLines.length === 0) {
          keptLines.push(`${formatted.slice(0, DEFAULT_MAX_READ_CHARS)} … [baris sangat panjang dipotong]`);
        }
        charTruncated = true;
        break;
      }
      keptLines.push(formatted);
      runningChars += addLen;
    }

    const actualEnd = start + Math.max(0, keptLines.length - 1);
    let headerNote = "";
    if (start > 1 || actualEnd < totalLines) {
      headerNote = ` (baris ${start}-${actualEnd} dari total ${totalLines} baris)`;
    } else {
      headerNote = ` (${totalLines} baris)`;
    }

    let footerNote = "";
    if (actualEnd < totalLines) {
      const reason = charTruncated ? `kuota ${DEFAULT_MAX_READ_CHARS} karakter tercapai; ` : "";
      footerNote = `\n\n... (${reason}${totalLines - actualEnd} baris berikutnya belum ditampilkan; gunakan 'start_line: ${actualEnd + 1}' untuk membaca lanjutannya) ...`;
    }

    return `📄 ${toSandboxPath(resolved, sessionId)} (${stat.size} bytes)${headerNote}:\n\n${keptLines.join("\n")}${footerNote}`;
  } catch (err) {
    return `❌ Gagal membaca file: ${err.message}`;
  }
}

/**
 * Tool: file_write
 * Dilengkapi Read-Before-Overwrite & Staleness Guard ala Hermes Agent.
 */
async function toolFileWrite({ path: filePath, content, overwrite = false, sessionId }) {
  if (!filePath || typeof filePath !== "string") {
    return "❌ Parameter 'path' wajib berupa string.";
  }
  if (content === undefined || content === null) {
    return "❌ Parameter 'content' wajib diisi.";
  }

  const guard = resolveFilePath(filePath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;

  if (isSensitiveFile(resolved)) {
    return `⛔ Penulisan ditolak: '${filePath}' termasuk nama file sensitif yang diproteksi.`;
  }

  const guardErr = checkBlindOrStaleWrite(sessionId, resolved, Boolean(overwrite));
  if (guardErr) return guardErr;

  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    recordFileSnapshot(sessionId, resolved, "file_write");
    const strContent = String(content);
    writeTextAtomic(resolved, strContent);
    noteFileKnown(sessionId, resolved, strContent);
    const size = Buffer.byteLength(strContent, "utf-8");
    const syntaxWarn = checkFileSyntax(resolved, strContent);
    return `✅ Berhasil menulis ${toSandboxPath(resolved, sessionId)} (${size} bytes)${syntaxWarn}`;
  } catch (err) {
    return `❌ Gagal menulis file: ${err.message}`;
  }
}

/**
 * Tool: file_edit
 */
async function toolFileEdit({ path: filePath, target, replacement, replace_all = false, edits, sessionId }) {
  if (!filePath || typeof filePath !== "string") {
    return "❌ Parameter 'path' wajib berupa string.";
  }

  const editList = [];
  if (typeof target === "string" && target.length > 0) {
    if (typeof replacement !== "string") {
      return "❌ Parameter 'replacement' wajib berupa string (gunakan string kosong \"\" jika ingin menghapus target).";
    }
    editList.push({ target, replacement, replaceAll: Boolean(replace_all) });
  }
  if (Array.isArray(edits)) {
    for (let i = 0; i < edits.length; i++) {
      const item = edits[i];
      if (!item || typeof item.target !== "string" || item.target.length === 0 || typeof item.replacement !== "string") {
        return `❌ Item edits[${i}] tidak valid: wajib memiliki 'target' (string tidak kosong) dan 'replacement' (string).`;
      }
      editList.push({
        target: item.target,
        replacement: item.replacement,
        replaceAll: Boolean(item.replace_all ?? replace_all)
      });
    }
  }

  if (editList.length === 0) {
    return "❌ Berikan parameter 'target' & 'replacement' atau array 'edits' ([{target, replacement}]).";
  }

  const guard = resolveFilePath(filePath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;

  if (isSensitiveFile(resolved)) {
    return `⛔ Pengeditan ditolak: '${filePath}' termasuk file sensitif.`;
  }

  if (!fs.existsSync(resolved)) {
    return `❌ File '${filePath}' tidak ditemukan. Gunakan tool 'file_write' atau 'apply_patch' (Add File) jika ingin membuat file baru.`;
  }

  const staleErr = checkStaleIfKnown(sessionId, resolved);
  if (staleErr) return staleErr;

  try {
    const originalContent = fs.readFileSync(resolved, "utf-8");
    let workingContent = originalContent;
    let totalOccurrences = 0;
    let totalDiffLines = 0;
    let usedFuzzy = false;
    let usedQuote = false;

    for (let i = 0; i < editList.length; i++) {
      const { target: t, replacement: r, replaceAll: rAll } = editList[i];
      const res = applySingleEdit(workingContent, t, r, { replaceAll: rAll });
      if (!res.ok) {
        const label = editList.length > 1 ? ` pada edits[${i}]` : "";
        if (res.reason === "ambiguous") {
          return (
            `❌ Target teks${label} ambigu: ditemukan di ${res.count} lokasi dalam '${filePath}'.\n` +
            `Tips: Sertakan 2-3 baris konteks di atas/bawahnya agar lokasi yang dimaksud unik, atau set 'replace_all: true' jika memang ingin mengganti semua kecocokan.`
          );
        }

        const hint = findClosestMatch(workingContent, t);
        let hintMsg = "";
        if (hint) {
          const reasonTitle =
            hint.reason === "case_mismatch"
              ? "Perbedaan huruf besar/kecil (case-mismatch)"
              : `Kemiripan tertinggi (${hint.score}%)`;
          hintMsg =
            `\n🔍 ${reasonTitle}${label} ditemukan di sekitar baris ${hint.startLine}-${hint.endLine}:\n` +
            `${hint.snippet}\n` +
            `Tips: Salin persis blok kode di atas untuk parameter 'target', lalu jalankan ulang file_edit.`;
        } else {
          hintMsg = `\nTips: Gunakan tool 'file_read' terlebih dahulu untuk memeriksa isi file yang sebenarnya.`;
        }

        const multiNote =
          editList.length > 1
            ? `\n⚠️ Seluruh perubahan (${editList.length} edits) DIBATALKAN; isi file di disk TIDAK BERUBAH.`
            : "";

        return `❌ Target teks${label} tidak ditemukan dalam file '${filePath}'.${multiNote}\n${hintMsg}`;
      }
      workingContent = res.content;
      totalOccurrences += res.occurrences;
      totalDiffLines += res.diffLines;
      if (res.mode === "fuzzy-indent") usedFuzzy = true;
      if (res.mode === "quote-tolerant") usedQuote = true;
    }

    recordFileSnapshot(sessionId, resolved, "file_edit");
    writeTextAtomic(resolved, workingContent);
    noteFileKnown(sessionId, resolved, workingContent);

    const diffStr = totalDiffLines >= 0 ? `+${totalDiffLines}` : `${totalDiffLines}`;
    const modeNotes = [];
    if (usedFuzzy) modeNotes.push("toleransi indentasi otomatis");
    if (usedQuote) modeNotes.push("toleransi tanda petik (' vs \")");
    const modeStr = modeNotes.length > 0 ? ` [${modeNotes.join(", ")}]` : "";
    const syntaxWarn = checkFileSyntax(resolved, workingContent);

    return (
      `✅ Berhasil mengedit file '${filePath}' (${totalOccurrences} bagian diganti, ${diffStr} baris)${modeStr}.\n` +
      `Dari sandbox terlihat sebagai: ${toSandboxPath(resolved, sessionId)}${syntaxWarn}`
    );
  } catch (err) {
    return `❌ Gagal mengedit file: ${err.message}`;
  }
}

/**
 * Tool: apply_patch (V4A Multi-File Patch ala Hermes Agent / Codex)
 * Menjalankan dry-run overlay di memori terlebih dahulu; jika semua operasi valid, baru ditulis atomik ke disk.
 */
async function toolApplyPatch({ patch: patchText, sessionId }) {
  if (!patchText || typeof patchText !== "string") {
    return "❌ Parameter 'patch' wajib berupa string dalam format V4A (*** Begin Patch ... *** End Patch).";
  }

  const { operations, error } = parseV4aPatch(patchText);
  if (error) return `❌ ${error}`;

  const sid = String(sessionId || "default");
  // Virtual filesystem overlay: resolvedPath -> { exists: boolean, content: string }
  const overlay = new Map();
  const touchedOrder = [];

  const trackTouch = (p) => {
    if (!touchedOrder.includes(p)) touchedOrder.push(p);
  };

  const resolveSafe = (rawPath) => {
    const g = resolveFilePath(rawPath, sid);
    if (!g.ok) return { ok: false, error: `⛔ ${g.error}` };
    if (isSensitiveFile(g.path)) {
      return { ok: false, error: `⛔ Akses ditolak untuk file sensitif '${rawPath}'.` };
    }
    return { ok: true, path: g.path };
  };

  const getOverlayState = (resolvedPath) => {
    if (overlay.has(resolvedPath)) return overlay.get(resolvedPath);
    if (!fs.existsSync(resolvedPath)) {
      const state = { exists: false, content: "" };
      overlay.set(resolvedPath, state);
      return state;
    }
    const st = fs.statSync(resolvedPath);
    if (!st.isFile()) {
      throw new Error(`Path '${toSandboxPath(resolvedPath, sid)}' adalah direktori, bukan file.`);
    }
    const content = fs.readFileSync(resolvedPath, "utf-8");
    const state = { exists: true, content };
    overlay.set(resolvedPath, state);
    return state;
  };

  const summaryLines = [];

  try {
    for (let opIdx = 0; opIdx < operations.length; opIdx++) {
      const op = operations[opIdx];
      const srcCheck = resolveSafe(op.filePath);
      if (!srcCheck.ok) return srcCheck.error;
      const srcPath = srcCheck.path;

      if (op.type === "add") {
        const cur = getOverlayState(srcPath);
        if (cur.exists) {
          return (
            `❌ Patch dibatalkan (0 file berubah): ADD '${op.filePath}' gagal karena file sudah ada.\n` +
            `Tips: Gunakan '*** Update File: ${op.filePath}' untuk mengedit file yang sudah ada.`
          );
        }
        const newContent = (op.hunks[0]?.lines || []).map((l) => l.content).join("\n");
        overlay.set(srcPath, { exists: true, content: newContent });
        trackTouch(srcPath);
        summaryLines.push(`• [ADD] ${toSandboxPath(srcPath, sid)} (${newContent.split("\n").length} baris)`);
        continue;
      }

      if (op.type === "delete") {
        const cur = getOverlayState(srcPath);
        if (!cur.exists) {
          return `❌ Patch dibatalkan (0 file berubah): DELETE '${op.filePath}' gagal karena file tidak ditemukan.`;
        }
        overlay.set(srcPath, { exists: false, content: "" });
        trackTouch(srcPath);
        summaryLines.push(`• [DELETE] ${toSandboxPath(srcPath, sid)}`);
        continue;
      }

      if (op.type === "move") {
        const dstCheck = resolveSafe(op.newPath);
        if (!dstCheck.ok) return dstCheck.error;
        const dstPath = dstCheck.path;

        const curSrc = getOverlayState(srcPath);
        if (!curSrc.exists) {
          return `❌ Patch dibatalkan (0 file berubah): MOVE '${op.filePath}' gagal karena file asal tidak ditemukan.`;
        }
        if (dstPath !== srcPath) {
          const curDst = getOverlayState(dstPath);
          if (curDst.exists) {
            return `❌ Patch dibatalkan (0 file berubah): MOVE '${op.filePath} -> ${op.newPath}' gagal karena file tujuan sudah ada.`;
          }
          overlay.set(dstPath, { exists: true, content: curSrc.content });
          overlay.set(srcPath, { exists: false, content: "" });
          trackTouch(srcPath);
          trackTouch(dstPath);
        }
        summaryLines.push(`• [MOVE] ${toSandboxPath(srcPath, sid)} -> ${toSandboxPath(dstPath, sid)}`);
        continue;
      }

      // op.type === "update"
      if (!overlay.has(srcPath)) {
        const staleErr = checkStaleIfKnown(sid, srcPath);
        if (staleErr) return `❌ Patch dibatalkan (0 file berubah):\n${staleErr}`;
      }
      const cur = getOverlayState(srcPath);
      if (!cur.exists) {
        return (
          `❌ Patch dibatalkan (0 file berubah): UPDATE '${op.filePath}' gagal karena file tidak ditemukan.\n` +
          `Tips: Gunakan '*** Add File: ${op.filePath}' untuk membuat file baru.`
        );
      }

      let working = cur.content;
      let fileDiff = 0;
      let fuzzyUsed = false;

      for (let hIdx = 0; hIdx < op.hunks.length; hIdx++) {
        const hRes = applyHunkToContent(working, op.hunks[hIdx], findClosestMatch);
        if (!hRes.ok) {
          return (
            `❌ Patch dibatalkan total (0 file berubah di disk) — gagal pada '${op.filePath}' hunk #${hIdx + 1}:\n` +
            `${hRes.error}\n` +
            `Tips: Panggil 'file_read' pada '${op.filePath}' untuk melihat baris kode persisnya.`
          );
        }
        working = hRes.content;
        fileDiff += hRes.diffLines;
        if (hRes.mode === "fuzzy") fuzzyUsed = true;
      }

      if (op.newPath) {
        const dstCheck = resolveSafe(op.newPath);
        if (!dstCheck.ok) return dstCheck.error;
        const dstPath = dstCheck.path;
        if (dstPath !== srcPath) {
          const curDst = getOverlayState(dstPath);
          if (curDst.exists) {
            return `❌ Patch dibatalkan (0 file berubah): Move to '${op.newPath}' gagal karena file tujuan sudah ada.`;
          }
          overlay.set(dstPath, { exists: true, content: working });
          overlay.set(srcPath, { exists: false, content: "" });
          trackTouch(srcPath);
          trackTouch(dstPath);
          summaryLines.push(
            `• [UPDATE+MOVE] ${toSandboxPath(srcPath, sid)} -> ${toSandboxPath(dstPath, sid)} (${op.hunks.length} hunk)`
          );
          continue;
        }
      }

      overlay.set(srcPath, { exists: true, content: working });
      trackTouch(srcPath);
      const diffLabel = fileDiff >= 0 ? `+${fileDiff}` : `${fileDiff}`;
      summaryLines.push(
        `• [UPDATE] ${toSandboxPath(srcPath, sid)} (${op.hunks.length} hunk, ${diffLabel} baris${fuzzyUsed ? ", fuzzy-indent" : ""})`
      );
    }

    // Semua operasi valid! Simpan snapshot transaksi untuk workspace_undo sebelum menyentuh disk
    recordMultiFileSnapshot(sid, touchedOrder, "apply_patch");

    const syntaxWarnings = [];
    for (const targetPath of touchedOrder) {
      const nextState = overlay.get(targetPath);
      if (!nextState) continue;
      if (nextState.exists) {
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        writeTextAtomic(targetPath, nextState.content);
        noteFileKnown(sid, targetPath, nextState.content);
        const warn = checkFileSyntax(targetPath, nextState.content);
        if (warn) syntaxWarnings.push(`📄 ${toSandboxPath(targetPath, sid)}:${warn}`);
      } else {
        try {
          fs.rmSync(targetPath, { force: true });
        } catch (_) {}
        noteFileKnown(sid, targetPath, null);
      }
    }

    return (
      `✅ Patch V4A berhasil diterapkan (${operations.length} operasi pada ${touchedOrder.length} path):\n` +
      summaryLines.join("\n") +
      (syntaxWarnings.length > 0 ? `\n${syntaxWarnings.join("\n")}` : "")
    );
  } catch (err) {
    return `❌ Gagal menerapkan patch: ${err.message}`;
  }
}

/**
 * Tool: workspace_undo
 * Mengembalikan perubahan file terakhir (mendukung file_write, file_edit, maupun transaksi multi-file apply_patch).
 */
async function toolWorkspaceUndo({ path: filePath, steps = 1, action = "undo", sessionId }) {
  const sid = String(sessionId || "default");
  const stack = fileUndoStacks.get(sid) || [];

  if (action === "list") {
    if (stack.length === 0) {
      return "ℹ️ Belum ada riwayat perubahan file (snapshot) yang tercatat di sesi ini.";
    }
    const lines = [...stack].reverse().map((s, idx) => {
      const changes = Array.isArray(s.changes) && s.changes.length > 1
        ? `${s.sandboxPath} (+${s.changes.length - 1} file lain)`
        : `${s.sandboxPath} (${s.existed ? "ubah/hapus file" : "buat file baru"})`;
      return `${idx + 1}. [${s.op}] ${changes} — ${new Date(s.ts).toLocaleTimeString("id-ID")}`;
    });
    return `⏪ Riwayat Snapshot Undo (${stack.length} perubahan terakhir, terbaru di atas):\n${lines.join("\n")}`;
  }

  if (stack.length === 0) {
    return "❌ Tidak ada riwayat perubahan file yang bisa di-undo di sesi ini.";
  }

  let targetResolved = null;
  if (filePath && typeof filePath === "string" && filePath.trim()) {
    const guard = resolveFilePath(filePath.trim(), sid);
    if (!guard.ok) return `⛔ ${guard.error}`;
    targetResolved = guard.path;
  }

  const count = Math.max(1, Math.min(Number(steps) || 1, 10));
  const restored = [];

  for (let n = 0; n < count; n++) {
    let idx = -1;
    for (let i = stack.length - 1; i >= 0; i--) {
      const entryChanges = Array.isArray(stack[i].changes) ? stack[i].changes : [stack[i]];
      if (!targetResolved || entryChanges.some((c) => c.resolvedPath === targetResolved)) {
        idx = i;
        break;
      }
    }
    if (idx === -1) break;

    const snap = stack.splice(idx, 1)[0];
    const entryChanges = Array.isArray(snap.changes) ? snap.changes : [snap];

    for (const ch of entryChanges) {
      if (targetResolved && ch.resolvedPath !== targetResolved) continue;
      const guard = resolveFilePath(ch.resolvedPath, sid);
      if (!guard.ok) continue;

      if (ch.existed) {
        fs.mkdirSync(path.dirname(guard.path), { recursive: true });
        writeTextAtomic(guard.path, ch.prevContent);
        noteFileKnown(sid, guard.path, ch.prevContent);
        restored.push(`• ${ch.sandboxPath}: dikembalikan ke kondisi sebelum ${snap.op}`);
      } else {
        try {
          fs.rmSync(guard.path, { force: true });
        } catch (_) {}
        noteFileKnown(sid, guard.path, null);
        restored.push(`• ${ch.sandboxPath}: file baru hasil ${snap.op} dihapus kembali`);
      }
    }
  }

  if (restored.length === 0) {
    return `❌ Tidak ditemukan riwayat perubahan untuk '${filePath || "workspace"}' yang bisa di-undo.`;
  }

  return `⏪ Berhasil membatalkan perubahan (${restored.length} file dipulihkan):\n${restored.join("\n")}`;
}

const IGNORED_SEARCH_DIRS = new Set([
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

function matchFilePattern(fileName, pattern) {
  if (!pattern || !String(pattern).trim()) return true;
  const p = String(pattern).trim().toLowerCase();
  const name = fileName.toLowerCase();
  if (p.startsWith("*.")) return name.endsWith(p.slice(1));
  if (p.startsWith(".")) return name.endsWith(p);
  if (p.includes("*")) {
    const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i").test(name);
  }
  return name.includes(p);
}

function formatFileSize(filePath) {
  try {
    const kb = fs.statSync(filePath).size / 1024;
    return kb >= 1024 ? ` (${(kb / 1024).toFixed(1)} MB)` : ` (${kb.toFixed(1)} KB)`;
  } catch {
    return "";
  }
}

/**
 * Tool: file_list
 * Mendukung daftar 1-level maupun pohon direktori rekursif (`depth` 1–5) + filter glob (`pattern`).
 */
async function toolFileList({ path: dirPath, depth = 1, pattern, sessionId }) {
  const guard = resolveFilePath(dirPath || "/workspace", sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;
  const shown = toSandboxPath(resolved, sessionId);

  try {
    if (!fs.existsSync(resolved)) {
      return `❌ Direktori tidak ditemukan: ${shown}`;
    }
    if (!fs.statSync(resolved).isDirectory()) {
      return `❌ Path '${shown}' bukan direktori. Gunakan tool file_read untuk membaca file.`;
    }

    const maxDepth = Math.min(Math.max(parseInt(depth, 10) || (pattern ? 4 : 1), 1), 5);
    const hasFilter = Boolean(pattern && String(pattern).trim());

    if (maxDepth === 1 && !hasFilter) {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      if (entries.length === 0) {
        return `📁 ${shown}: (direktori kosong)`;
      }
      const sorted = entries.sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
      });
      const lines = sorted.map((entry) => {
        const icon = entry.isDirectory() ? "📁" : entry.isSymbolicLink() ? "🔗" : "📄";
        const sizeStr = entry.isFile() ? formatFileSize(path.join(resolved, entry.name)) : "";
        return `  ${icon} ${entry.name}${sizeStr}`;
      });
      return truncate(`📁 ${shown} (${entries.length} item):\n\n${lines.join("\n")}`);
    }

    // Mode Pohon Rekursif (depth > 1 atau pattern aktif)
    const treeLines = [];
    const MAX_TREE_ENTRIES = 250;
    let totalShown = 0;
    let capped = false;

    const walkTree = (currentDir, curDepth, indentPrefix) => {
      if (curDepth > maxDepth || capped) return;
      let entries;
      try {
        entries = fs.readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => {
        if (a.isDirectory() && !b.isDirectory()) return -1;
        if (!a.isDirectory() && b.isDirectory()) return 1;
        return a.name.localeCompare(b.name);
      });

      for (const entry of entries) {
        if (totalShown >= MAX_TREE_ENTRIES) {
          capped = true;
          break;
        }
        if (entry.isSymbolicLink()) continue;
        const full = path.join(currentDir, entry.name);

        if (entry.isDirectory()) {
          if (curDepth > 1 && IGNORED_SEARCH_DIRS.has(entry.name)) continue;
          if (IGNORED_SEARCH_DIRS.has(entry.name) && hasFilter) continue;

          if (!hasFilter) {
            treeLines.push(`${indentPrefix}📁 ${entry.name}/`);
            totalShown++;
          }
          if (curDepth < maxDepth && !IGNORED_SEARCH_DIRS.has(entry.name)) {
            const beforeLen = treeLines.length;
            walkTree(full, curDepth + 1, hasFilter ? indentPrefix : `${indentPrefix}  `);
            if (hasFilter && treeLines.length > beforeLen) {
              // Tampilkan jalur relatif saat filter aktif
            }
          }
        } else if (entry.isFile()) {
          if (hasFilter && !matchFilePattern(entry.name, pattern)) continue;
          const relName = hasFilter ? toSandboxPath(full, sessionId) : entry.name;
          treeLines.push(`${indentPrefix}📄 ${relName}${formatFileSize(full)}`);
          totalShown++;
        }
      }
    };

    walkTree(resolved, 1, "  ");
    if (treeLines.length === 0) {
      return hasFilter
        ? `📁 ${shown}: Tidak ditemukan file yang cocok dengan pola '${pattern}' (depth=${maxDepth}).`
        : `📁 ${shown}: (direktori kosong)`;
    }

    const capNote = capped ? `\n\n... (dibatasi ${MAX_TREE_ENTRIES} item pertama; persempit 'path' atau gunakan 'pattern')` : "";
    const filterNote = hasFilter ? `, filter='${pattern}'` : "";
    return truncate(`📁 ${shown} (depth=${maxDepth}${filterNote}, ${totalShown} item):\n\n${treeLines.join("\n")}${capNote}`);
  } catch (err) {
    return `❌ Gagal membaca direktori: ${err.message}`;
  }
}

const JS_LOOKAROUND_RE = /\(\?(?:=|!|<=|<!)/;
const RG_TIMEOUT_MS = 15_000;

function toRipgrepGlob(pattern) {
  if (!pattern || !String(pattern).trim()) return null;
  const p = String(pattern).trim();
  if (p.startsWith("*.")) return p;
  if (p.startsWith(".")) return `*${p}`;
  if (p.includes("*") || p.includes("?") || p.includes("{")) return p;
  return `*${p}*`;
}

/**
 * Eksekutor pencarian berbasis `ripgrep` (`rg --json`) secara async non-blocking.
 * Mengembalikan `{ supported: false }` bila binary `rg` tidak tersedia atau regex butuh fallback.
 */
function runRipgrepJsonSearch({
  rootPath,
  query,
  filePattern,
  caseSensitive,
  fixedStrings = false,
  limit,
  mode,
  sessionId
}) {
  return new Promise((resolve) => {
    let isDir = true;
    try {
      isDir = fs.statSync(rootPath).isDirectory();
    } catch (_) {}

    const args = [
      "--json",
      "--no-follow",
      isDir ? "--no-ignore-parent" : "--no-ignore",
      "--hidden",
      "--max-filesize",
      "2M"
    ];

    if (isDir) {
      const rootBase = path.basename(rootPath);
      for (const dirName of IGNORED_SEARCH_DIRS) {
        if (dirName === rootBase) continue;
        args.push("--glob", `!**/${dirName}/**`);
      }
    }
    // Saring awal file kredensial umum sebelum post-filter `isSensitiveFile`
    args.push("--glob", "!**/.env", "--glob", "!**/.env.*", "--glob", "!**/*.pem", "--glob", "!**/*.key");

    const iglob = toRipgrepGlob(filePattern);
    if (iglob) {
      args.push("--iglob", iglob);
    }

    if (!caseSensitive) args.push("--ignore-case");
    if (fixedStrings) args.push("--fixed-strings");

    args.push("--", query, rootPath);

    let searchCwd = rootPath;
    try {
      if (!fs.statSync(rootPath).isDirectory()) {
        searchCwd = path.dirname(rootPath);
      }
    } catch (_) {}

    let child;
    try {
      // Set cwd ke rootPath agar `--no-ignore-parent` tidak pernah membaca `.gitignore` milik host di luar `/workspace`!
      child = spawn("rg", args, { cwd: searchCwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (_) {
      return resolve({ supported: false });
    }

    const rawMatches = []; // [{ fullPath, displayPath, lineNumber, lineText }]
    const fileCounts = new Map();
    let totalHitCount = 0;
    let filesScanned = 0;
    let remainder = "";
    let stderrBuf = "";
    let spawnErr = false;
    let earlyKilled = false;

    const timer = setTimeout(() => {
      earlyKilled = true;
      try {
        child.kill("SIGKILL");
      } catch (_) {}
    }, RG_TIMEOUT_MS);

    const processJsonLine = (line) => {
      if (!line) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (_) {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "summary") {
        const searches = Number(msg.data?.stats?.searches);
        if (Number.isFinite(searches) && searches >= 0) filesScanned = searches;
        return;
      }

      if (msg.type !== "match") return;
      const fullPath = msg.data?.path?.text;
      if (!fullPath || isSensitiveFile(fullPath)) return;

      const displayPath = toSandboxPath(fullPath, sessionId);
      const lineNumber = Number(msg.data?.line_number) || 1;
      const rawText = String(msg.data?.lines?.text ?? "").replace(/\r?\n$/, "");

      totalHitCount++;
      fileCounts.set(displayPath, (fileCounts.get(displayPath) || 0) + 1);

      if (mode === "content" && rawMatches.length < limit) {
        rawMatches.push({ fullPath, displayPath, lineNumber, lineText: rawText });
        if (rawMatches.length >= limit && !earlyKilled) {
          // Untuk mode content tanpa perlu hitungan penuh seluruh repo raksasa, hentikan segera setelah kuota cukup
          earlyKilled = true;
          try {
            child.kill("SIGTERM");
          } catch (_) {}
        }
      } else if (mode === "files_only" && fileCounts.size >= limit && !earlyKilled) {
        earlyKilled = true;
        try {
          child.kill("SIGTERM");
        } catch (_) {}
      }
    };

    child.stdout.on("data", (chunk) => {
      remainder += chunk.toString("utf-8");
      let nl;
      while ((nl = remainder.indexOf("\n")) !== -1) {
        const line = remainder.slice(0, nl);
        remainder = remainder.slice(nl + 1);
        processJsonLine(line);
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 2048) stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", () => {
      spawnErr = true;
      clearTimeout(timer);
      resolve({ supported: false });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (spawnErr) return;
      if (remainder) {
        processJsonLine(remainder);
        remainder = "";
      }
      // Exit code 2 pada rg menandakan syntax error pada regex (mis. kurung belum ditutup) -> sinyal retry fixed-strings
      if (code === 2 && !earlyKilled) {
        return resolve({ supported: false, regexError: true, stderr: stderrBuf });
      }
      if (!filesScanned && fileCounts.size > 0) {
        filesScanned = fileCounts.size;
      }
      resolve({
        supported: true,
        rawMatches,
        fileCounts,
        totalHitCount,
        filesScanned
      });
    });
  });
}

/**
 * Fallback async Node.js murni (non-blocking dengan yield `setImmediate`) bila binary `rg` tidak tersedia
 * atau pola regex memakai sintaks khusus JavaScript lookaround.
 */
async function runAsyncNodeSearch({
  rootPath,
  query,
  filePattern,
  caseSensitive,
  limit,
  mode,
  sessionId
}) {
  const flags = caseSensitive ? "" : "i";
  let matcher;
  try {
    const regex = new RegExp(query, flags);
    matcher = (line) => regex.test(line);
  } catch (_) {
    const needle = caseSensitive ? query : query.toLowerCase();
    matcher = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
  }

  const rawMatches = [];
  const fileCounts = new Map();
  let totalHitCount = 0;
  let filesScanned = 0;
  let opsSinceYield = 0;

  const maybeYield = async () => {
    if (++opsSinceYield >= 25) {
      opsSinceYield = 0;
      await new Promise((r) => setImmediate(r));
    }
  };

  const searchOneFile = async (fullPath) => {
    if (mode === "content" && rawMatches.length >= limit) return;
    if (mode !== "content" && fileCounts.size >= limit) return;
    if (isSensitiveFile(fullPath)) return;

    await maybeYield();
    try {
      const st = await fsp.lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 2 * 1024 * 1024 || st.size === 0) return;
      const buf = await fsp.readFile(fullPath);
      const checkLen = Math.min(buf.length, 1024);
      for (let i = 0; i < checkLen; i++) {
        if (buf[i] === 0) return;
      }
      filesScanned++;
      const lines = buf.toString("utf-8").split(/\r?\n/);
      const displayPath = toSandboxPath(fullPath, sessionId);
      let hitsInThisFile = 0;

      for (let idx = 0; idx < lines.length; idx++) {
        if (!matcher(lines[idx])) continue;
        hitsInThisFile++;
        totalHitCount++;
        if (mode === "content" && rawMatches.length < limit) {
          rawMatches.push({
            fullPath,
            displayPath,
            lineNumber: idx + 1,
            lineText: lines[idx]
          });
          if (rawMatches.length >= limit) break;
        }
      }

      if (hitsInThisFile > 0) {
        fileCounts.set(displayPath, hitsInThisFile);
      }
    } catch (_) {}
  };

  const walk = async (dir) => {
    if (mode === "content" && rawMatches.length >= limit) return;
    if (mode !== "content" && fileCounts.size >= limit) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (mode === "content" && rawMatches.length >= limit) break;
      if (mode !== "content" && fileCounts.size >= limit) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
        await walk(full);
      } else if (entry.isFile()) {
        if (!matchFilePattern(entry.name, filePattern)) continue;
        await searchOneFile(full);
      }
    }
  };

  const rootStat = await fsp.stat(rootPath);
  if (rootStat.isFile()) {
    await searchOneFile(rootPath);
  } else if (rootStat.isDirectory()) {
    await walk(rootPath);
  }

  return { rawMatches, fileCounts, totalHitCount, filesScanned };
}

/**
 * Tool: code_search (P2 Upgrade: Async Native `ripgrep` Engine + Non-Blocking JS Fallback)
 * Mendukung context_lines (±N baris sekitar) dan output_mode ('content' | 'files_only' | 'count').
 */
async function toolCodeSearch({
  query,
  path: searchPath,
  file_pattern,
  case_sensitive = false,
  context_lines = 0,
  output_mode = "content",
  max_results = 30,
  sessionId,
  _forceJsEngine = false
}) {
  if (!query || typeof query !== "string" || !query.trim()) {
    return "❌ Parameter 'query' wajib diisi (teks atau pola regex yang dicari).";
  }

  const guard = resolveFilePath(searchPath || "/workspace", sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const rootPath = guard.path;

  if (!fs.existsSync(rootPath)) {
    return `❌ Path tidak ditemukan: ${toSandboxPath(rootPath, sessionId)}`;
  }

  const limit = Math.min(Math.max(Number(max_results) || 30, 1), 80);
  const ctxLines = Math.min(Math.max(parseInt(context_lines, 10) || 0, 0), 5);
  const mode = ["content", "files_only", "count"].includes(output_mode) ? output_mode : "content";

  let searchOut = null;
  const useRipgrep = !_forceJsEngine && !JS_LOOKAROUND_RE.test(query);

  if (useRipgrep) {
    let rgRes = await runRipgrepJsonSearch({
      rootPath,
      query,
      filePattern: file_pattern,
      caseSensitive: Boolean(case_sensitive),
      fixedStrings: false,
      limit,
      mode,
      sessionId
    });
    if (!rgRes.supported && rgRes.regexError) {
      // Pola bukan regex valid (misal mencari literal "foo(bar"): ulangi cepat dengan --fixed-strings
      rgRes = await runRipgrepJsonSearch({
        rootPath,
        query,
        filePattern: file_pattern,
        caseSensitive: Boolean(case_sensitive),
        fixedStrings: true,
        limit,
        mode,
        sessionId
      });
    }
    if (rgRes.supported) {
      searchOut = rgRes;
    }
  }

  if (!searchOut) {
    searchOut = await runAsyncNodeSearch({
      rootPath,
      query,
      filePattern: file_pattern,
      caseSensitive: Boolean(case_sensitive),
      limit,
      mode,
      sessionId
    });
  }

  const { rawMatches, fileCounts, totalHitCount, filesScanned } = searchOut;
  const scannedLabel = filesScanned > 0 ? `${filesScanned} file diperiksa` : "pencarian selesai";

  if (fileCounts.size === 0 && rawMatches.length === 0) {
    return `🔍 Tidak ditemukan kecocokan untuk "${query}" (${scannedLabel} di ${toSandboxPath(rootPath, sessionId)}).`;
  }

  if (mode === "files_only") {
    const fileList = [...fileCounts.keys()].slice(0, limit);
    return truncate(
      `🔎 File yang memuat "${query}" (${fileList.length} file, ${scannedLabel}):\n\n` +
        fileList.join("\n")
    );
  }

  if (mode === "count") {
    const entries = [...fileCounts.entries()].slice(0, limit);
    const countLines = entries.map(([f, n]) => `${f}: ${n} kecocokan`);
    return truncate(
      `🔎 Jumlah kecocokan "${query}" (${totalHitCount} total di ${fileCounts.size} file):\n\n` +
        countLines.join("\n")
    );
  }

  // Format mode === "content" (baca baris konteks ±ctxLines hanya untuk file yang benar-benar cocok)
  const matches = [];
  const fileLinesCache = new Map();
  for (const hit of rawMatches) {
    if (ctxLines === 0) {
      matches.push(`${hit.displayPath}:${hit.lineNumber}: ${hit.lineText.trim().slice(0, 180)}`);
      continue;
    }
    let lines = fileLinesCache.get(hit.fullPath);
    if (!lines) {
      try {
        const content = await fsp.readFile(hit.fullPath, "utf-8");
        lines = content.split(/\r?\n/);
      } catch (_) {
        lines = [];
      }
      fileLinesCache.set(hit.fullPath, lines);
    }
    const idx = hit.lineNumber - 1;
    if (lines.length === 0 || idx < 0 || idx >= lines.length) {
      matches.push(`${hit.displayPath}:${hit.lineNumber}: ${hit.lineText.trim().slice(0, 180)}`);
      continue;
    }
    const cStart = Math.max(0, idx - ctxLines);
    const cEnd = Math.min(lines.length - 1, idx + ctxLines);
    const block = [];
    for (let k = cStart; k <= cEnd; k++) {
      const marker = k === idx ? ">" : " ";
      block.push(`  ${marker} ${String(k + 1).padStart(4, " ")} | ${lines[k].slice(0, 160)}`);
    }
    matches.push(`📄 ${hit.displayPath}:${hit.lineNumber}\n${block.join("\n")}`);
  }

  const sep = ctxLines > 0 ? "\n\n" : "\n";
  const moreNote =
    matches.length >= limit
      ? `\n\n(Menampilkan ${limit} hasil pertama. Persempit query atau isi 'path' / 'file_pattern' jika perlu.)`
      : "";
  return truncate(
    `🔎 Hasil pencarian "${query}" (${matches.length} baris cocok, ${scannedLabel}):\n\n` +
      matches.join(sep) +
      moreNote,
    8000
  );
}

/**
 * Mencari file kiriman di workspace dengan toleransi folder artifacts/ dan root workspace.
 */
function findWorkspaceFile(rawPath, sessionId) {
  const primary = resolveFilePath(rawPath, sessionId);
  const base = path.basename(String(rawPath || ""));
  const candidates = [];
  if (primary.ok) candidates.push(primary.path);
  if (base) {
    candidates.push(path.join(getSessionWorkspace(sessionId), "artifacts", base));
    candidates.push(path.join(getSessionWorkspace(sessionId), base));
  }

  for (const c of candidates) {
    const g = resolveFilePath(c, sessionId);
    if (!g.ok) continue;
    try {
      if (fs.statSync(g.path).isFile()) return { path: g.path };
    } catch (_) {}
  }
  return { path: null, error: primary.ok ? null : primary.error };
}

/**
 * Tool: send_photo
 */
async function toolSendPhoto({ file_path, caption, sessionId, chatId, threadId, bot, onMediaSent }) {
  if (!file_path) return "❌ Parameter 'file_path' wajib diisi.";
  const found = findWorkspaceFile(file_path, sessionId);
  if (!found.path) {
    if (found.error) return `⛔ ${found.error}`;
    return `❌ File gambar tidak ditemukan di: ${file_path}. Pastikan file gambar sudah dibuat sebelumnya di /workspace/ atau /workspace/artifacts/.`;
  }
  const hostPath = found.path;
  const fileName = path.basename(hostPath);

  if (!bot || !chatId) {
    return `✅ Gambar '${fileName}' siap dikirim. <<<SENDPHOTO:${file_path}>>>`;
  }

  const sendOpts = {};
  if (caption) {
    sendOpts.caption = caption;
    sendOpts.parse_mode = "Markdown";
  }
  if (threadId) sendOpts.message_thread_id = threadId;

  try {
    await bot.sendPhoto(chatId, hostPath, sendOpts);
    if (typeof onMediaSent === "function") onMediaSent("photo");
    return `✅ Foto '${fileName}' berhasil dikirim langsung ke chat Telegram user.`;
  } catch (err) {
    console.error(`[toolSendPhoto Error] ${err.message}`);
    try {
      const docOpts = { caption: caption || `🖼️ Gambar: ${fileName}` };
      if (threadId) docOpts.message_thread_id = threadId;
      await bot.sendDocument(chatId, hostPath, docOpts);
      if (typeof onMediaSent === "function") onMediaSent("photo");
      return `✅ Gambar '${fileName}' berhasil dikirim sebagai dokumen ke chat Telegram user.`;
    } catch (docErr) {
      return `❌ Gagal mengirim foto ke Telegram: ${err.message}`;
    }
  }
}

/**
 * Tool: send_file
 */
async function toolSendFile({ file_path, caption, sessionId, chatId, threadId, bot, onMediaSent }) {
  if (!file_path) return "❌ Parameter 'file_path' wajib diisi.";
  const found = findWorkspaceFile(file_path, sessionId);
  if (!found.path) {
    if (found.error) return `⛔ ${found.error}`;
    return `❌ File tidak ditemukan di: ${file_path}.`;
  }
  const hostPath = found.path;
  const fileName = path.basename(hostPath);

  if (!bot || !chatId) {
    return `✅ File '${fileName}' siap dikirim. <<<SENDFILE:${file_path}>>>`;
  }

  const sendOpts = {};
  if (caption) sendOpts.caption = caption;
  if (threadId) sendOpts.message_thread_id = threadId;

  try {
    try {
      await bot.sendDocument(chatId, hostPath, caption ? { ...sendOpts, parse_mode: "Markdown" } : sendOpts);
    } catch (err) {
      if (!/can't parse entities/i.test(err.message)) throw err;
      await bot.sendDocument(chatId, hostPath, sendOpts);
    }
    if (typeof onMediaSent === "function") onMediaSent("file");
    return `✅ File '${fileName}' berhasil dikirim langsung ke chat Telegram user.`;
  } catch (err) {
    console.error(`[toolSendFile Error] ${err.message}`);
    return `❌ Gagal mengirim file ke Telegram: ${err.message}`;
  }
}

module.exports = {
  toolFileRead,
  toolFileWrite,
  toolFileEdit,
  toolApplyPatch,
  toolFileList,
  toolCodeSearch,
  toolWorkspaceUndo,
  checkFileSyntax,
  getTypeScriptCompiler,
  noteFileKnown,
  toolSendPhoto,
  toolSendFile,
  findWorkspaceFile
};
