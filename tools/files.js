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

const DEFAULT_MAX_READ_CHARS = Number(process.env.FILE_READ_MAX_BYTES || process.env.FILE_READ_MAX_CHARS) || 51_200;
const DSH_READ_DEFAULT_LIMIT = Number(process.env.DSH_READ_LIMIT) || 2000;
const DSH_READ_MAX_LINE_LENGTH = Number(process.env.DSH_READ_MAX_LINE_LENGTH) || 2000;
const DSH_GLOB_MAX_RESULTS = Number(process.env.DSH_GLOB_MAX_RESULTS) || 100;
const DSH_GREP_MAX_MATCHES = Number(process.env.DSH_GREP_MAX_MATCHES) || 250;
const DSH_GREP_MAX_LINE_CHARS = Number(process.env.DSH_GREP_MAX_LINE_CHARS) || 2000;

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

function stripLineNumbers(s, expectedSingleLineNum = null) {
  if (!s || typeof s !== "string") return null;
  const lines = s.replace(/\r\n/g, "\n").split("\n");
  if (lines.some((l) => /^\s*\d+\s*\|\s?/.test(l))) {
    return lines.map((l) => l.replace(/^\s*\d+\s*\|\s?/, "")).join("\n");
  }
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  if (nonEmpty.length === 1 && lines.length === 1) {
    const m = lines[0].match(/^(\d+): (.*)$/);
    if (m) {
      if (expectedSingleLineNum !== null && Number(m[1]) !== expectedSingleLineNum) return null;
      return m[2];
    }
  }
  if (nonEmpty.length >= 2 && nonEmpty.every((l) => /^\d+:\s?/.test(l))) {
    const nums = nonEmpty.map((l) => Number((l.match(/^(\d+):/) || [])[1]));
    let sequential = true;
    for (let i = 1; i < nums.length; i++) {
      if (nums[i] !== nums[i - 1] + 1) {
        sequential = false;
        break;
      }
    }
    if (sequential) {
      return lines.map((l) => l.replace(/^\d+:\s?/, "")).join("\n");
    }
  }
  return null;
}

function applySingleEdit(content, target, replacement, { replaceAll = false } = {}) {
  let effectiveTarget = target;
  let effectiveReplacement = replacement;
  let mode = "exact";

  if (!content.includes(effectiveTarget)) {
    const strippedTarget = stripLineNumbers(target);
    if (strippedTarget && content.includes(strippedTarget)) {
      effectiveTarget = strippedTarget;
      const singleNumMatch = !target.includes("\n") ? target.match(/^(\d+): /) : null;
      const strippedRep = stripLineNumbers(replacement, singleNumMatch ? Number(singleNumMatch[1]) : null);
      if (strippedRep !== null) effectiveReplacement = strippedRep;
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

function truncateReadLine(line, maxLineLen = DSH_READ_MAX_LINE_LENGTH) {
  if (typeof line !== "string" || line.length <= maxLineLen) return line;
  return `${line.slice(0, maxLineLen)}... (line truncated to ${maxLineLen} chars)`;
}

function writeSpillArtifact(sessionId, label, fullText) {
  if (!sessionId) return null;
  try {
    const hostWs = getSessionWorkspace(sessionId);
    const bgDir = path.join(hostWs, ".bg");
    fs.mkdirSync(bgDir, { recursive: true });
    const safeLabel = String(label || "out").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
    const fileName = `spill_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${safeLabel}.log`;
    fs.writeFileSync(path.join(bgDir, fileName), fullText, "utf-8");
    return `/workspace/.bg/${fileName}`;
  } catch {
    return null;
  }
}

/**
 * Tool: read (DeepSeek Harness `dsh-tool-fs` / OpenCode standard envelope)
 * Format output:
 * <path>/workspace/...</path>
 * <type>file</type>
 * <content>
 * 1: ...
 *
 * (End of file - total N lines)
 * </content>
 */
async function toolRead({ file_path, path: altPath, offset, start_line, limit, tail, sessionId }) {
  const rawPath = file_path ?? altPath;
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) {
    return "❌ Error: invalid arguments: file_path must be a non-empty string";
  }

  const guard = resolveFilePath(rawPath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;
  const shown = toSandboxPath(resolved, sessionId);

  if (isSensitiveFile(resolved)) {
    return `⛔ Akses ditolak: file '${rawPath}' termasuk file sensitif yang diproteksi.`;
  }

  try {
    if (!fs.existsSync(resolved)) {
      return `❌ Error: cannot read "${shown}": not found`;
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      const dirents = fs
        .readdirSync(resolved, { withFileTypes: true })
        .filter((d) => !d.isSymbolicLink() && !isSensitiveFile(path.join(resolved, d.name)))
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
      const reqOffset = offset !== undefined ? Math.max(1, Math.floor(Number(offset) || 1)) : 1;
      const reqLimit = limit !== undefined ? Math.max(1, Math.floor(Number(limit) || 200)) : 200;
      const slice = dirents.slice(reqOffset - 1, reqOffset - 1 + reqLimit);
      const formattedEntries = slice.map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
      const endIdx = reqOffset - 1 + slice.length;
      const footer =
        dirents.length === 0
          ? "(Empty directory)"
          : endIdx < dirents.length
            ? `(Showing ${reqOffset}-${endIdx} of ${dirents.length} entries. Use offset=${endIdx + 1} to continue.)`
            : `(${dirents.length} entries)`;
      const body = formattedEntries.length > 0 ? `${formattedEntries.join("\n")}\n\n${footer}` : footer;
      return `<path>${shown}</path>\n<type>directory</type>\n<entries>\n${body}\n</entries>`;
    }

    if (stat.size > 10 * 1024 * 1024) {
      return `⚠️ Error: cannot read "${shown}": file too large (${(stat.size / 1024 / 1024).toFixed(2)} MB, max 10 MB).`;
    }

    const rawBuf = fs.readFileSync(resolved);
    if (isBinaryBuffer(rawBuf)) {
      const ext = path.extname(resolved).toLowerCase();
      const hint = /\.(png|jpe?g|webp|gif|bmp)$/i.test(ext)
        ? "Gunakan tool 'vision_analyze' (aktifkan via tool_search bila belum aktif) untuk memeriksa gambar ini."
        : /\.(pdf|docx|xlsx|pptx)$/i.test(ext)
          ? "Gunakan tool 'extract_document' (aktifkan via tool_search bila belum aktif) untuk mengekstrak isi dokumen ini."
          : "Gunakan tool 'bash' (mis. file/hexdump/python3) jika perlu menginspeksi file biner.";
      return `⛔ File '${shown}' adalah file biner (${stat.size} bytes), bukan teks UTF-8. ${hint}`;
    }

    const content = rawBuf.toString("utf-8");
    noteFileKnown(sessionId, resolved, content);

    const rawLines = content.length === 0 ? [] : content.replace(/\r\n/g, "\n").split("\n");
    const totalLines = rawLines.length;

    let resolvedOffset = 1;
    let resolvedLimit = DSH_READ_DEFAULT_LIMIT;
    const tailCount = parseInt(tail, 10);

    if (Number.isFinite(tailCount) && tailCount > 0) {
      resolvedOffset = Math.max(1, totalLines - tailCount + 1);
      resolvedLimit = tailCount;
    } else {
      const reqOffset = offset !== undefined ? Number(offset) : start_line !== undefined ? Number(start_line) : 1;
      if (!Number.isFinite(reqOffset) || reqOffset < 1) {
        return "❌ Error: invalid arguments: offset must be a positive 1-based integer";
      }
      resolvedOffset = Math.floor(reqOffset);
      if (limit !== undefined && limit !== null) {
        const reqLim = Number(limit);
        if (!Number.isFinite(reqLim) || reqLim < 1) {
          return "❌ Error: invalid arguments: limit must be a positive integer";
        }
        resolvedLimit = Math.min(Math.floor(reqLim), DSH_READ_DEFAULT_LIMIT);
      }
    }

    if (resolvedOffset > totalLines && !(totalLines === 0 && resolvedOffset === 1)) {
      return `❌ Error: offset ${resolvedOffset} is out of range for "${shown}" (${totalLines} lines)`;
    }

    const endTarget = Math.min(totalLines, resolvedOffset + resolvedLimit - 1);
    const kept = [];
    let outputBytes = 0;
    let truncatedByBytes = false;

    for (let lineNo = resolvedOffset; lineNo <= endTarget; lineNo++) {
      const text = truncateReadLine(rawLines[lineNo - 1], DSH_READ_MAX_LINE_LENGTH);
      const formatted = `${lineNo}: ${text}`;
      const addBytes = Buffer.byteLength(formatted, "utf8") + (kept.length > 0 ? 1 : 0);
      if (outputBytes + addBytes > DEFAULT_MAX_READ_CHARS) {
        if (kept.length === 0) {
          kept.push(`${lineNo}: ${text.slice(0, Math.min(text.length, DSH_READ_MAX_LINE_LENGTH))}`);
        }
        truncatedByBytes = true;
        break;
      }
      outputBytes += addBytes;
      kept.push(formatted);
    }

    const endLine = kept.length > 0 ? resolvedOffset + kept.length - 1 : Math.max(0, resolvedOffset - 1);
    let footer;
    if (truncatedByBytes) {
      footer = `(Output capped. Showing lines ${resolvedOffset}-${endLine}. Use offset=${endLine + 1} to continue.)`;
    } else if (endLine < totalLines) {
      footer = `(Showing lines ${resolvedOffset}-${endLine} of ${totalLines}. Use offset=${endLine + 1} to continue.)`;
    } else {
      footer = `(End of file - total ${totalLines} lines)`;
    }

    const body = kept.length > 0 ? `${kept.join("\n")}\n\n${footer}` : footer;
    return `<path>${shown}</path>\n<type>file</type>\n<content>\n${body}\n</content>`;
  } catch (err) {
    return `❌ Error: cannot read "${shown}": ${err.message}`;
  }
}

/**
 * Tool: file_read (kompatibilitas skema lama dengan kapasitas jendela baca DSH 2000 baris / 50 KB)
 */
async function toolFileRead({ path: filePath, file_path, start_line, offset, limit, tail, sessionId }) {
  const effectivePath = filePath ?? file_path;
  if (!effectivePath || typeof effectivePath !== "string") {
    return "❌ Parameter 'path' wajib berupa string.";
  }

  const guard = resolveFilePath(effectivePath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;

  if (isSensitiveFile(resolved)) {
    return `⛔ Akses ditolak: file '${effectivePath}' termasuk file sensitif yang diproteksi.`;
  }

  try {
    if (!fs.existsSync(resolved)) {
      return `❌ File tidak ditemukan: ${toSandboxPath(resolved, sessionId)}`;
    }

    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      return `❌ Path '${effectivePath}' adalah direktori, bukan file. Gunakan tool glob atau file_list.`;
    }

    if (stat.size > 10 * 1024 * 1024) {
      return `⚠️ File terlalu besar (${(stat.size / 1024 / 1024).toFixed(2)} MB). Maksimum 10 MB.`;
    }

    const rawBuf = fs.readFileSync(resolved);
    if (isBinaryBuffer(rawBuf)) {
      const ext = path.extname(resolved).toLowerCase();
      const hint = /\.(png|jpe?g|webp|gif|bmp)$/i.test(ext)
        ? "Gunakan tool 'vision_analyze' untuk memeriksa gambar ini."
        : /\.(pdf|docx|xlsx|pptx)$/i.test(ext)
        ? "Gunakan tool 'extract_document' untuk mengekstrak isi dokumen ini."
        : "Gunakan tool 'bash' / 'run_command' (mis. file/hexdump/python) jika perlu menginspeksi file biner.";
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
      start = Math.max(1, parseInt(start_line ?? offset, 10) || 1);
      const maxLimit = Math.max(1, Math.min(parseInt(limit, 10) || DSH_READ_DEFAULT_LIMIT, DSH_READ_DEFAULT_LIMIT));
      end = Math.min(totalLines, start + maxLimit - 1);
    }

    const sliceLines = rawLines.slice(start - 1, end);
    const padLen = Math.max(2, String(end).length);

    const keptLines = [];
    let runningChars = 0;
    let charTruncated = false;

    for (let idx = 0; idx < sliceLines.length; idx++) {
      const lineNum = String(start + idx).padStart(padLen, " ");
      const safeLine = truncateReadLine(sliceLines[idx], DSH_READ_MAX_LINE_LENGTH);
      const formatted = `${lineNum} | ${safeLine}`;
      const addLen = Buffer.byteLength(formatted, "utf8") + (keptLines.length > 0 ? 1 : 0);
      if (runningChars + addLen > DEFAULT_MAX_READ_CHARS) {
        if (keptLines.length === 0) {
          keptLines.push(`${formatted.slice(0, DSH_READ_MAX_LINE_LENGTH)} … [baris sangat panjang dipotong]`);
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
      const reason = charTruncated ? `kuota ${DEFAULT_MAX_READ_CHARS} byte tercapai; ` : "";
      footerNote = `\n\n... (${reason}${totalLines - actualEnd} baris berikutnya belum ditampilkan; gunakan 'offset: ${actualEnd + 1}' untuk membaca lanjutannya) ...`;
    }

    return `📄 ${toSandboxPath(resolved, sessionId)} (${stat.size} bytes)${headerNote}:\n\n${keptLines.join("\n")}${footerNote}`;
  } catch (err) {
    return `❌ Gagal membaca file: ${err.message}`;
  }
}

function notifyLspFileMutation(sessionId, resolvedPath, deleted = false) {
  if (!sessionId || !resolvedPath) return;
  try {
    const lsp = require("../lib/lspManager.js");
    if (deleted) {
      lsp.notifyFileDeleted(sessionId, resolvedPath).catch(() => {});
    } else {
      lsp.notifyFileChanged(sessionId, resolvedPath).catch(() => {});
    }
  } catch (_) {}
}

/**
 * Tool: write (DeepSeek Harness `dsh-tool-fs` envelope + Read-Before-Overwrite Guard + Undo + Linter)
 */
async function toolWrite({ file_path, path: altPath, content, overwrite = false, sessionId }) {
  const rawPath = file_path ?? altPath;
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) {
    return "❌ Error: invalid arguments: file_path must be a non-empty string";
  }
  if (content === undefined || content === null) {
    return "❌ Error: invalid arguments: content must be provided";
  }

  const guard = resolveFilePath(rawPath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;
  const shown = toSandboxPath(resolved, sessionId);

  if (isSensitiveFile(resolved)) {
    return `⛔ Penulisan ditolak: '${rawPath}' termasuk nama file sensitif yang diproteksi.`;
  }

  const guardErr = checkBlindOrStaleWrite(sessionId, resolved, Boolean(overwrite));
  if (guardErr) return guardErr;

  try {
    const existedBefore = fs.existsSync(resolved);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    recordFileSnapshot(sessionId, resolved, "write");
    const strContent = String(content);
    writeTextAtomic(resolved, strContent);
    noteFileKnown(sessionId, resolved, strContent);
    notifyLspFileMutation(sessionId, resolved, false);
    const syntaxWarn = checkFileSyntax(resolved, strContent);
    return `<path>${shown}</path>\n<type>file</type>\n<content>\n${existedBefore ? "Updated file" : "Created file"}\n</content>${syntaxWarn}`;
  } catch (err) {
    return `❌ Error: cannot write "${shown}": ${err.message}`;
  }
}

/**
 * Tool: file_write
 * Dilengkapi Read-Before-Overwrite & Staleness Guard.
 */
async function toolFileWrite({ path: filePath, file_path, content, overwrite = false, sessionId }) {
  const effectivePath = filePath ?? file_path;
  if (!effectivePath || typeof effectivePath !== "string") {
    return "❌ Parameter 'path' wajib berupa string.";
  }
  if (content === undefined || content === null) {
    return "❌ Parameter 'content' wajib diisi.";
  }

  const guard = resolveFilePath(effectivePath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;

  if (isSensitiveFile(resolved)) {
    return `⛔ Penulisan ditolak: '${effectivePath}' termasuk nama file sensitif yang diproteksi.`;
  }

  const guardErr = checkBlindOrStaleWrite(sessionId, resolved, Boolean(overwrite));
  if (guardErr) return guardErr;

  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    recordFileSnapshot(sessionId, resolved, "file_write");
    const strContent = String(content);
    writeTextAtomic(resolved, strContent);
    noteFileKnown(sessionId, resolved, strContent);
    notifyLspFileMutation(sessionId, resolved, false);
    const size = Buffer.byteLength(strContent, "utf-8");
    const syntaxWarn = checkFileSyntax(resolved, strContent);
    return `✅ Berhasil menulis ${toSandboxPath(resolved, sessionId)} (${size} bytes)${syntaxWarn}`;
  } catch (err) {
    return `❌ Gagal menulis file: ${err.message}`;
  }
}

/**
 * Tool: edit (DeepSeek Harness `dsh-tool-fs` `edit` + fuzzy/quote/CRLF/closest-line diagnostics)
 */
async function toolEdit({
  file_path,
  path: altPath,
  old_string,
  new_string,
  target,
  replacement,
  replace_all = false,
  edits,
  sessionId
}) {
  return runSurgicalEdit({
    rawPath: file_path ?? altPath,
    oldString: old_string ?? target,
    newString: new_string ?? replacement,
    replaceAll: replace_all,
    edits,
    sessionId,
    dshFormat: true
  });
}

/**
 * Tool: file_edit
 */
async function toolFileEdit({
  path: filePath,
  file_path,
  target,
  replacement,
  old_string,
  new_string,
  replace_all = false,
  edits,
  sessionId
}) {
  return runSurgicalEdit({
    rawPath: filePath ?? file_path,
    oldString: target ?? old_string,
    newString: replacement ?? new_string,
    replaceAll: replace_all,
    edits,
    sessionId,
    dshFormat: false
  });
}

async function runSurgicalEdit({
  rawPath,
  oldString,
  newString,
  replaceAll = false,
  edits,
  sessionId,
  dshFormat = false
}) {
  if (!rawPath || typeof rawPath !== "string" || !rawPath.trim()) {
    return dshFormat
      ? "❌ Error: invalid arguments: file_path must be a non-empty string"
      : "❌ Parameter 'path' wajib berupa string.";
  }

  const editList = [];
  if (typeof oldString === "string" && oldString.length > 0) {
    if (typeof newString !== "string") {
      return dshFormat
        ? "❌ Error: invalid arguments: new_string must be a string"
        : "❌ Parameter 'replacement' wajib berupa string (gunakan string kosong \"\" jika ingin menghapus target).";
    }
    if (dshFormat && oldString === newString && !Array.isArray(edits)) {
      return "❌ Error: invalid arguments: old_string and new_string must differ";
    }
    editList.push({ target: oldString, replacement: newString, replaceAll: Boolean(replaceAll) });
  }
  if (Array.isArray(edits)) {
    for (let i = 0; i < edits.length; i++) {
      const item = edits[i];
      const itemOld = item?.old_string ?? item?.target;
      const itemNew = item?.new_string ?? item?.replacement;
      if (!item || typeof itemOld !== "string" || itemOld.length === 0 || typeof itemNew !== "string") {
        return `❌ Item edits[${i}] tidak valid: wajib memiliki 'old_string'/'target' (string tidak kosong) dan 'new_string'/'replacement' (string).`;
      }
      editList.push({
        target: itemOld,
        replacement: itemNew,
        replaceAll: Boolean(item.replace_all ?? replaceAll)
      });
    }
  }

  if (editList.length === 0) {
    return dshFormat
      ? "❌ Error: invalid arguments: old_string must be a non-empty string"
      : "❌ Berikan parameter 'target' & 'replacement' atau array 'edits' ([{target, replacement}]).";
  }

  const guard = resolveFilePath(rawPath, sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const resolved = guard.path;
  const shown = toSandboxPath(resolved, sessionId);

  if (isSensitiveFile(resolved)) {
    return `⛔ Pengeditan ditolak: '${rawPath}' termasuk file sensitif.`;
  }

  if (!fs.existsSync(resolved)) {
    return `❌ File '${shown}' tidak ditemukan. Gunakan tool 'write' atau 'apply_patch' (Add File) jika ingin membuat file baru.`;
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
            `❌ Target teks${label} ambigu: ditemukan di ${res.count} lokasi dalam '${shown}'.\n` +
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
            `Tips: Salin persis blok kode di atas untuk '${dshFormat ? "old_string" : "target"}', lalu jalankan ulang.`;
        } else {
          hintMsg = `\nTips: Gunakan tool '${dshFormat ? "read" : "file_read"}' terlebih dahulu untuk memeriksa isi file yang sebenarnya.`;
        }

        const multiNote =
          editList.length > 1
            ? `\n⚠️ Seluruh perubahan (${editList.length} edits) DIBATALKAN; isi file di disk TIDAK BERUBAH.`
            : "";

        return `❌ Target teks${label} tidak ditemukan dalam file '${shown}'.${multiNote}\n${hintMsg}`;
      }
      workingContent = res.content;
      totalOccurrences += res.occurrences;
      totalDiffLines += res.diffLines;
      if (res.mode === "fuzzy-indent") usedFuzzy = true;
      if (res.mode === "quote-tolerant") usedQuote = true;
    }

    recordFileSnapshot(sessionId, resolved, dshFormat ? "edit" : "file_edit");
    writeTextAtomic(resolved, workingContent);
    noteFileKnown(sessionId, resolved, workingContent);
    notifyLspFileMutation(sessionId, resolved, false);

    const diffStr = totalDiffLines >= 0 ? `+${totalDiffLines}` : `${totalDiffLines}`;
    const modeNotes = [];
    if (usedFuzzy) modeNotes.push("toleransi indentasi otomatis");
    if (usedQuote) modeNotes.push("toleransi tanda petik (' vs \")");
    const modeStr = modeNotes.length > 0 ? ` [${modeNotes.join(", ")}]` : "";
    const syntaxWarn = checkFileSyntax(resolved, workingContent);

    if (dshFormat) {
      const baseMsg = replaceAll
        ? `The file ${shown} has been updated. All occurrences were successfully replaced.`
        : `The file ${shown} has been updated successfully.`;
      return `${baseMsg}${modeStr}${syntaxWarn}`;
    }

    return (
      `✅ Berhasil mengedit file '${rawPath}' (${totalOccurrences} bagian diganti, ${diffStr} baris)${modeStr}.\n` +
      `Dari sandbox terlihat sebagai: ${shown}${syntaxWarn}`
    );
  } catch (err) {
    return `❌ Gagal mengedit file: ${err.message}`;
  }
}

/**
 * Tool: apply_patch (V4A Multi-File Patch ala DeepSeek Harness / Codex)
 * Menerima argumen `input` (standar dsh/Codex) maupun `patch` (kompatibilitas lama).
 * Menjalankan dry-run overlay di memori terlebih dahulu; jika semua operasi valid, baru ditulis atomik ke disk.
 */
async function toolApplyPatch({ input, patch: patchArg, sessionId }) {
  const patchText = input ?? patchArg;
  if (!patchText || typeof patchText !== "string") {
    return "❌ Parameter 'input' (atau 'patch') wajib berupa string dalam format V4A (*** Begin Patch ... *** End Patch).";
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
        summaryLines.push(`A ${toSandboxPath(srcPath, sid)} (${newContent.split("\n").length} baris)`);
        continue;
      }

      if (op.type === "delete") {
        const cur = getOverlayState(srcPath);
        if (!cur.exists) {
          return `❌ Patch dibatalkan (0 file berubah): DELETE '${op.filePath}' gagal karena file tidak ditemukan.`;
        }
        overlay.set(srcPath, { exists: false, content: "" });
        trackTouch(srcPath);
        summaryLines.push(`D ${toSandboxPath(srcPath, sid)}`);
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
        summaryLines.push(`M ${toSandboxPath(dstPath, sid)} (moved from ${toSandboxPath(srcPath, sid)})`);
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
            `M ${toSandboxPath(dstPath, sid)} (moved from ${toSandboxPath(srcPath, sid)}, ${op.hunks.length} hunk)`
          );
          continue;
        }
      }

      overlay.set(srcPath, { exists: true, content: working });
      trackTouch(srcPath);
      const diffLabel = fileDiff >= 0 ? `+${fileDiff}` : `${fileDiff}`;
      summaryLines.push(
        `M ${toSandboxPath(srcPath, sid)} (${op.hunks.length} hunk, ${diffLabel} baris${fuzzyUsed ? ", fuzzy-indent" : ""})`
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
        notifyLspFileMutation(sid, targetPath, false);
        const warn = checkFileSyntax(targetPath, nextState.content);
        if (warn) syntaxWarnings.push(`📄 ${toSandboxPath(targetPath, sid)}:${warn}`);
      } else {
        try {
          fs.rmSync(targetPath, { force: true });
        } catch (_) {}
        noteFileKnown(sid, targetPath, null);
        notifyLspFileMutation(sid, targetPath, true);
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
        notifyLspFileMutation(sid, guard.path, false);
        restored.push(`• ${ch.sandboxPath}: dikembalikan ke kondisi sebelum ${snap.op}`);
      } else {
        try {
          fs.rmSync(guard.path, { force: true });
        } catch (_) {}
        noteFileKnown(sid, guard.path, null);
        notifyLspFileMutation(sid, guard.path, true);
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
 * Mengubah pola glob sederhana menjadi RegExp untuk fallback Node.js ketika `rg` tidak tersedia.
 */
function globPatternToRegExp(rawPattern) {
  let pat = String(rawPattern || "*").trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!pat) pat = "*";
  const matchAnyDepthBasename = !pat.includes("/");
  // Ekspansi brace sederhana `{ts,tsx,js}` -> `(ts|tsx|js)`
  let reStr = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          reStr += "(?:.+/)?";
          i += 2;
        } else {
          reStr += ".*";
          i += 1;
        }
      } else {
        reStr += "[^/]*";
      }
    } else if (c === "?") {
      reStr += "[^/]";
    } else if (c === "{") {
      const close = pat.indexOf("}", i);
      if (close > i) {
        const alts = pat
          .slice(i + 1, close)
          .split(",")
          .map((s) => s.replace(/[.+^$()|[\]\\]/g, "\\$&"));
        reStr += `(?:${alts.join("|")})`;
        i = close;
      } else {
        reStr += "\\{";
      }
    } else if (/[.+^$()|[\]\\]/.test(c)) {
      reStr += `\\${c}`;
    } else {
      reStr += c;
    }
  }
  const regex = new RegExp(`^${reStr}$`, "i");
  return (relPosixPath) => {
    if (matchAnyDepthBasename) {
      return regex.test(path.posix.basename(relPosixPath));
    }
    return regex.test(relPosixPath);
  };
}

function runRipgrepFilesGlob({ rootPath, pattern }) {
  return new Promise((resolve) => {
    const cleanPat = String(pattern || "*").trim().replace(/\\/g, "/").replace(/^\.\//, "") || "*";
    const rgGlob = cleanPat.includes("/") ? cleanPat : `**/${cleanPat}`;
    const args = ["--files", "--hidden", "--no-follow", "--no-ignore-parent"];

    const rootBase = path.basename(rootPath);
    for (const dirName of IGNORED_SEARCH_DIRS) {
      if (dirName === rootBase) continue;
      args.push("--glob", `!**/${dirName}/**`);
    }
    args.push("--glob", "!**/.env", "--glob", "!**/.env.*", "--glob", "!**/*.pem", "--glob", "!**/*.key");
    args.push("--iglob", rgGlob, ".");

    let child;
    try {
      child = spawn("rg", args, { cwd: rootPath, stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return resolve({ supported: false });
    }

    const relFiles = [];
    let remainder = "";
    let stderrBuf = "";
    let spawnErr = false;

    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch (_) {}
    }, RG_TIMEOUT_MS);

    child.stdout.on("data", (chunk) => {
      remainder += chunk.toString("utf-8");
      let nl;
      while ((nl = remainder.indexOf("\n")) !== -1) {
        const rel = remainder.slice(0, nl).replace(/\r$/, "").replace(/^\.\//, "");
        remainder = remainder.slice(nl + 1);
        if (rel) relFiles.push(rel);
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
      if (remainder.trim()) {
        relFiles.push(remainder.trim().replace(/^\.\//, ""));
      }
      if (code === 2 && relFiles.length === 0) {
        return resolve({ supported: false, invalidPattern: true, stderr: stderrBuf });
      }
      resolve({ supported: true, relFiles });
    });
  });
}

async function runNodeFilesGlob({ rootPath, pattern }) {
  const matcher = globPatternToRegExp(pattern);
  const relFiles = [];
  const walk = async (dir, relPrefix) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_SEARCH_DIRS.has(entry.name)) continue;
        await walk(full, rel);
      } else if (entry.isFile()) {
        if (isSensitiveFile(full)) continue;
        if (matcher(rel)) relFiles.push(rel);
      }
    }
  };
  await walk(rootPath, "");
  return relFiles;
}

/**
 * Tool: glob (DeepSeek Harness `dsh-tool-fs-search` `glob` parity)
 * Menemukan file berdasarkan pola glob (pola tanpa `/` cocok di kedalaman mana pun),
 * diurutkan dari `mtime` terbaru, dengan spill file bila hasil > 100.
 */
async function toolGlob({ pattern, path: searchPath, sessionId, _forceJsEngine = false }) {
  if (!pattern || typeof pattern !== "string" || !pattern.trim()) {
    return "❌ Error: invalid arguments: pattern must be a non-empty string";
  }

  const guard = resolveFilePath(searchPath || "/workspace", sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const rootPath = guard.path;
  const shownRoot = toSandboxPath(rootPath, sessionId);

  if (!fs.existsSync(rootPath)) {
    return `❌ Error: search path "${shownRoot}" not found`;
  }
  if (!fs.statSync(rootPath).isDirectory()) {
    return `❌ Error: search path "${shownRoot}" is not a directory`;
  }

  let relFiles = null;
  if (!_forceJsEngine) {
    const rgRes = await runRipgrepFilesGlob({ rootPath, pattern });
    if (rgRes.supported) {
      relFiles = rgRes.relFiles;
    }
  }
  if (!relFiles) {
    relFiles = await runNodeFilesGlob({ rootPath, pattern });
  }

  // Saring file sensitif & kumpulkan mtimeMs untuk diurutkan terbaru -> terlama (`dsh-tool-fs-search`)
  const decorated = [];
  for (const rel of relFiles) {
    const full = path.join(rootPath, rel);
    if (isSensitiveFile(full)) continue;
    let mtimeMs = 0;
    try {
      const st = await fsp.lstat(full);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    decorated.push({
      displayPath: toSandboxPath(full, sessionId),
      mtimeMs
    });
  }

  decorated.sort((a, b) => b.mtimeMs - a.mtimeMs || a.displayPath.localeCompare(b.displayPath));

  if (decorated.length === 0) {
    return `No files matched pattern "${pattern}" in ${shownRoot}.`;
  }

  const allPaths = decorated.map((d) => d.displayPath);
  if (allPaths.length <= DSH_GLOB_MAX_RESULTS) {
    return `${allPaths.join("\n")}\n\n(Found ${allPaths.length} file${allPaths.length === 1 ? "" : "s"}, sorted by most recently modified.)`;
  }

  const shownSlice = allPaths.slice(0, DSH_GLOB_MAX_RESULTS);
  const spillPath = writeSpillArtifact(sessionId, "glob", allPaths.join("\n"));
  const spillNote = spillPath
    ? `Full list (${allPaths.length} files) saved to ${spillPath} — use read or grep on that path if needed.`
    : `Narrow 'pattern' or specify 'path' to inspect specific subdirectories.`;

  return `${shownSlice.join("\n")}\n\n(Showing ${DSH_GLOB_MAX_RESULTS} of ${allPaths.length} matching files, newest first. ${spillNote})`;
}

/**
 * Tool: grep (DeepSeek Harness `dsh-tool-fs-search` `grep` parity)
 * Pencarian regex/teks berbasis `ripgrep --json` yang dikelompokkan per file (`Line N: <preview>`)
 * lengkap dengan auto-fallback `--fixed-strings` dan spill artifact saat melewati kuota.
 */
async function toolGrep({
  pattern,
  query,
  path: searchPath,
  include,
  file_pattern,
  case_sensitive = false,
  max_matches,
  sessionId,
  _forceJsEngine = false
}) {
  const rawPattern = pattern ?? query;
  if (!rawPattern || typeof rawPattern !== "string" || !rawPattern.trim()) {
    return "❌ Error: invalid arguments: pattern must be a non-empty string";
  }

  const includeGlob = include !== undefined ? include : file_pattern;
  if (typeof includeGlob === "string" && includeGlob.length > 0) {
    const trimmedInc = includeGlob.trim();
    if (!trimmedInc || trimmedInc.startsWith("!")) {
      return "❌ Error: invalid arguments: include must be a positive non-empty glob pattern";
    }
  }

  const guard = resolveFilePath(searchPath || "/workspace", sessionId);
  if (!guard.ok) return `⛔ ${guard.error}`;
  const rootPath = guard.path;
  const shownRoot = toSandboxPath(rootPath, sessionId);

  if (!fs.existsSync(rootPath)) {
    return `❌ Error: search path "${shownRoot}" not found`;
  }

  const inlineCap = Math.min(Math.max(Number(max_matches) || DSH_GREP_MAX_MATCHES, 1), 500);
  // Ambil hingga 1000 match agar spill file tetap menyimpan daftar lebih lengkap saat melebihi inlineCap
  const collectLimit = Math.max(inlineCap, 1000);
  const useRipgrep = !_forceJsEngine && !JS_LOOKAROUND_RE.test(rawPattern);
  let searchOut = null;

  if (useRipgrep) {
    let rgRes = await runRipgrepJsonSearch({
      rootPath,
      query: rawPattern,
      filePattern: includeGlob,
      caseSensitive: Boolean(case_sensitive),
      fixedStrings: false,
      limit: collectLimit,
      mode: "content",
      sessionId
    });
    if (!rgRes.supported && rgRes.regexError) {
      rgRes = await runRipgrepJsonSearch({
        rootPath,
        query: rawPattern,
        filePattern: includeGlob,
        caseSensitive: Boolean(case_sensitive),
        fixedStrings: true,
        limit: collectLimit,
        mode: "content",
        sessionId
      });
    }
    if (rgRes.supported) searchOut = rgRes;
  }

  if (!searchOut) {
    searchOut = await runAsyncNodeSearch({
      rootPath,
      query: rawPattern,
      filePattern: includeGlob,
      caseSensitive: Boolean(case_sensitive),
      limit: collectLimit,
      mode: "content",
      sessionId
    });
  }

  const { rawMatches, fileCounts, totalHitCount } = searchOut;
  if (!rawMatches || rawMatches.length === 0) {
    return `No matches found for "${rawPattern}" in ${shownRoot}.`;
  }

  const formatGrouped = (hitList) => {
    const groups = new Map();
    for (const h of hitList) {
      if (!groups.has(h.displayPath)) groups.set(h.displayPath, []);
      const preview =
        h.lineText.length > DSH_GREP_MAX_LINE_CHARS
          ? `${h.lineText.slice(0, DSH_GREP_MAX_LINE_CHARS)}... (line truncated)`
          : h.lineText;
      groups.get(h.displayPath).push(`  Line ${h.lineNumber}: ${preview}`);
    }
    const blocks = [];
    for (const [disp, lines] of groups.entries()) {
      blocks.push(`${disp}:\n${lines.join("\n")}`);
    }
    return { text: blocks.join("\n\n"), fileCount: groups.size };
  };

  const inlineHits = rawMatches.slice(0, inlineCap);
  const renderedInline = formatGrouped(inlineHits);

  if (rawMatches.length <= inlineCap && totalHitCount <= inlineCap) {
    return (
      `Found ${inlineHits.length} match${inlineHits.length === 1 ? "" : "es"} across ${renderedInline.fileCount} file${renderedInline.fileCount === 1 ? "" : "s"}:\n\n` +
      renderedInline.text
    );
  }

  const fullFormatted = formatGrouped(rawMatches).text;
  const spillPath = writeSpillArtifact(sessionId, "grep", fullFormatted);
  const totalKnown = Math.max(totalHitCount, rawMatches.length);
  const spillHint = spillPath
    ? `Additional results saved to ${spillPath} — use read with offset/limit on that file if needed.`
    : `Narrow 'pattern', 'path', or 'include' for more specific results.`;

  return (
    `Found ${totalKnown}+ matches across ${Math.max(fileCounts.size, renderedInline.fileCount)} files (showing first ${inlineHits.length}):\n\n` +
    `${renderedInline.text}\n\n` +
    `(Results capped at ${inlineCap} matches. ${spillHint})`
  );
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
  toolRead,
  toolWrite,
  toolEdit,
  toolGlob,
  toolGrep,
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
