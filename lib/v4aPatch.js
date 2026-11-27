/**
 * lib/v4aPatch.js — Parser & Atomic Applier untuk format V4A Multi-File Patch ala Hermes Agent (`tools/patch_parser.py`).
 *
 * Mendukung operasi dalam satu panggilan `apply_patch`:
 *   *** Begin Patch
 *   *** Update File: path/ke/file.js
 *   @@ optional context hint @@
 *    baris konteks
 *   -baris lama dihapus
 *   +baris baru ditambah
 *   *** Add File: path/ke/baru.ts
 *   +isi baris 1
 *   +isi baris 2
 *   *** Delete File: path/ke/usang.js
 *   *** Move File: path/lama.js -> path/baru.js
 *   *** End Patch
 *
 * Seluruh operasi divalidasi secara dry-run di memori terlebih dahulu (atomic overlay).
 * Jika ada satu saja hunk atau path yang gagal/ambigu, 0 file di disk yang berubah.
 */

const BEGIN_MARKER_RE = /^\*\*\*\s*Begin\s+Patch\s*$/i;
const END_MARKER_RE = /^\*\*\*\s*End\s+Patch\s*$/i;
const UPDATE_HEADER_RE = /^\*\*\*\s*Update\s+File:\s*(.+)$/;
const ADD_HEADER_RE = /^\*\*\*\s*Add\s+File:\s*(.+)$/;
const DELETE_HEADER_RE = /^\*\*\*\s*Delete\s+File:\s*(.+)$/;
const MOVE_HEADER_RE = /^\*\*\*\s*Move\s+File:\s*(.+?)\s*->\s*(.+)$/;
const MOVE_TO_LINE_RE = /^\*\*\*\s*Move\s+to:\s*(.+)$/i;
const END_OF_FILE_MARKER_RE = /^\*\*\*\s*End\s+of\s+File\s*$/i;
const HINT_RE = /^@@(?:\s*(.+?)\s*@@|\s*(.*))?$/;

function parseV4aPatch(patchContent) {
  if (!patchContent || typeof patchContent !== "string" || !patchContent.trim()) {
    return { operations: [], error: "Isi patch kosong." };
  }

  const rawLines = patchContent.split("\n").map((ln) => ln.replace(/\r$/, ""));
  let startIdx = -1;
  let endIdx = rawLines.length;

  for (let i = 0; i < rawLines.length; i++) {
    if (BEGIN_MARKER_RE.test(rawLines[i].trim())) {
      startIdx = i;
    } else if (startIdx !== -1 && END_MARKER_RE.test(rawLines[i].trim())) {
      endIdx = i;
      break;
    }
  }

  // Jika tidak ada *** Begin Patch, tetap izinkan mulai dari baris pertama bila ada header *** Update/Add/Delete/Move
  const slice = rawLines.slice(startIdx + 1, endIdx);
  const operations = [];
  let currentOp = null;
  let currentHunk = null;

  const flushHunk = () => {
    if (currentOp && currentHunk && currentHunk.lines.length > 0) {
      currentOp.hunks.push(currentHunk);
    }
    currentHunk = null;
  };

  const flushOp = () => {
    if (currentOp) {
      flushHunk();
      operations.push(currentOp);
      currentOp = null;
    }
  };

  for (const line of slice) {
    if (END_MARKER_RE.test(line.trim())) break;
    if (END_OF_FILE_MARKER_RE.test(line.trim())) continue;

    let m;
    if ((m = MOVE_HEADER_RE.exec(line))) {
      flushOp();
      operations.push({
        type: "move",
        filePath: m[1].trim(),
        newPath: m[2].trim(),
        hunks: []
      });
      continue;
    }
    if ((m = UPDATE_HEADER_RE.exec(line))) {
      flushOp();
      currentOp = { type: "update", filePath: m[1].trim(), newPath: null, hunks: [] };
      continue;
    }
    if ((m = ADD_HEADER_RE.exec(line))) {
      flushOp();
      currentOp = { type: "add", filePath: m[1].trim(), newPath: null, hunks: [] };
      currentHunk = { hint: null, lines: [] };
      continue;
    }
    if ((m = DELETE_HEADER_RE.exec(line))) {
      flushOp();
      operations.push({ type: "delete", filePath: m[1].trim(), newPath: null, hunks: [] });
      continue;
    }

    // Dukungan sintaks Codex CLI `*** Update File: a.js` diikuti `*** Move to: b.js`
    if (currentOp && currentOp.type === "update" && (m = MOVE_TO_LINE_RE.exec(line))) {
      currentOp.newPath = m[1].trim();
      continue;
    }

    if (!currentOp) continue;

    if (currentOp.type === "add") {
      if (line.startsWith("+")) {
        currentHunk.lines.push({ prefix: "+", content: line.slice(1) });
      } else if (!line.startsWith("\\")) {
        // Toleransi jika model lupa tanda '+' pada blok Add File
        currentHunk.lines.push({ prefix: "+", content: line });
      }
      continue;
    }

    // currentOp.type === "update"
    if (line.startsWith("@@")) {
      flushHunk();
      const hm = HINT_RE.exec(line);
      const hint = (hm && (hm[1] ?? hm[2]) ? String(hm[1] ?? hm[2]).trim() : "") || null;
      currentHunk = { hint, lines: [] };
      continue;
    }

    if (!currentHunk) {
      if (line === "") continue;
      currentHunk = { hint: null, lines: [] };
    }

    const first = line[0];
    if (first === "+" || first === "-" || first === " ") {
      currentHunk.lines.push({ prefix: first, content: line.slice(1) });
    } else if (line === "") {
      // Baris kosong di dalam hunk = baris konteks kosong
      currentHunk.lines.push({ prefix: " ", content: "" });
    } else if (!line.startsWith("\\")) {
      // Implicit context line (model kadang lupa spasi di kolom 0)
      currentHunk.lines.push({ prefix: " ", content: line });
    }
  }

  flushOp();

  if (operations.length === 0) {
    return {
      operations: [],
      error:
        "Tidak ditemukan header operasi V4A yang valid. Gunakan '*** Update File: <path>', '*** Add File: <path>', '*** Delete File: <path>', atau '*** Move File: <lama> -> <baru>'."
    };
  }

  const parseErrors = [];
  for (const op of operations) {
    if (!op.filePath) parseErrors.push(`Operasi '${op.type}' tidak memiliki path file.`);
    if (op.type === "update" && op.hunks.length === 0 && !op.newPath) {
      parseErrors.push(`UPDATE '${op.filePath}': tidak ditemukan hunk perubahan (@@ / - / +).`);
    }
    if (op.type === "move" && !op.newPath) {
      parseErrors.push(`MOVE '${op.filePath}': path tujuan kosong (gunakan 'lama -> baru').`);
    }
  }

  if (parseErrors.length > 0) {
    return { operations: [], error: `Parse error: ${parseErrors.join("; ")}` };
  }

  return { operations, error: null };
}

function splitHunkLines(hunk) {
  const searchLines = [];
  const replaceLines = [];
  for (const l of hunk.lines) {
    if (l.prefix !== "+") searchLines.push(l.content);
    if (l.prefix !== "-") replaceLines.push(l.content);
  }
  return { searchLines, replaceLines };
}

/**
 * Menerapkan satu hunk V4A ke isi file teks dengan fallback:
 * 1) Exact match -> 2) Quote-normalized -> 3) Trimmed/fuzzy-indent -> 4) Idempotent already-applied check.
 */
function applyHunkToContent(content, hunk, findClosestMatchFn = null) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const normContent = content.replace(/\r\n/g, "\n");
  const { searchLines, replaceLines } = splitHunkLines(hunk);

  if (
    searchLines.length === replaceLines.length &&
    searchLines.every((v, idx) => v === replaceLines[idx])
  ) {
    return { ok: true, content, mode: "noop", diffLines: 0 };
  }

  // Addition-only hunk (tanpa konteks / baris '-'): gunakan context hint @@ ... @@ jika ada
  if (searchLines.length === 0) {
    const addedBlock = replaceLines.join("\n");
    if (!hunk.hint) {
      const next = normContent ? `${normContent}\n${addedBlock}` : addedBlock;
      return { ok: true, content: next.replace(/\n/g, eol), mode: "append", diffLines: replaceLines.length };
    }
    const contentLines = normContent.split("\n");
    const hitIndices = [];
    for (let i = 0; i < contentLines.length; i++) {
      if (contentLines[i].includes(hunk.hint)) hitIndices.push(i);
    }
    if (hitIndices.length === 0) {
      return { ok: false, error: `Context hint '@@ ${hunk.hint} @@' tidak ditemukan.` };
    }
    if (hitIndices.length > 1) {
      return {
        ok: false,
        error: `Context hint '@@ ${hunk.hint} @@' ambigu (muncul di ${hitIndices.length} baris). Tambahkan baris konteks.`
      };
    }
    const at = hitIndices[0] + 1;
    const merged = [...contentLines.slice(0, at), ...replaceLines, ...contentLines.slice(at)];
    return { ok: true, content: merged.join(eol), mode: "hint-insert", diffLines: replaceLines.length };
  }

  const targetBlock = searchLines.join("\n");
  const replaceBlock = replaceLines.join("\n");

  // 1. Exact match (dengan disambiguasi via hunk.hint bila muncul >1 kali)
  const exactPositions = [];
  let searchFrom = 0;
  while (searchFrom <= normContent.length) {
    const idx = normContent.indexOf(targetBlock, searchFrom);
    if (idx === -1) break;
    exactPositions.push(idx);
    searchFrom = idx + Math.max(1, targetBlock.length);
  }

  if (exactPositions.length === 1) {
    const pos = exactPositions[0];
    const updated = normContent.slice(0, pos) + replaceBlock + normContent.slice(pos + targetBlock.length);
    return {
      ok: true,
      content: updated.replace(/\n/g, eol),
      mode: "exact",
      diffLines: replaceLines.length - searchLines.length
    };
  }

  if (exactPositions.length > 1 && hunk.hint) {
    const hintIdx = normContent.indexOf(hunk.hint);
    if (hintIdx !== -1) {
      const afterHint = exactPositions.filter((p) => p >= hintIdx);
      if (afterHint.length >= 1) {
        const pos = afterHint[0];
        const updated = normContent.slice(0, pos) + replaceBlock + normContent.slice(pos + targetBlock.length);
        return {
          ok: true,
          content: updated.replace(/\n/g, eol),
          mode: "exact-hint",
          diffLines: replaceLines.length - searchLines.length
        };
      }
    }
  }

  if (exactPositions.length > 1) {
    return {
      ok: false,
      error: `Blok hunk muncul di ${exactPositions.length} lokasi berbeda. Tambahkan 2-3 baris konteks unik atau header @@ fungsi @@.`
    };
  }

  // 2. Fuzzy line/indent & quote-tolerant match
  const contentLines = normContent.split("\n");
  const m = searchLines.length;
  if (m <= contentLines.length) {
    const normLine = (s) => s.trim().replace(/"/g, "'");
    const normTarget = searchLines.map(normLine);
    const fuzzyHits = [];

    for (let i = 0; i <= contentLines.length - m; i++) {
      let ok = true;
      for (let k = 0; k < m; k++) {
        if (normLine(contentLines[i + k]) !== normTarget[k]) {
          ok = false;
          break;
        }
      }
      if (ok) fuzzyHits.push(i);
    }

    if (fuzzyHits.length === 1) {
      const startIdx = fuzzyHits[0];
      const firstNonEmpty = searchLines.findIndex((l) => l.trim().length > 0);
      let adjustedRep = replaceLines;
      if (firstNonEmpty !== -1) {
        const fileIndent = (contentLines[startIdx + firstNonEmpty].match(/^[ \t]*/) || [""])[0];
        const targetIndent = (searchLines[firstNonEmpty].match(/^[ \t]*/) || [""])[0];
        if (fileIndent !== targetIndent) {
          adjustedRep = replaceLines.map((line) => {
            if (!line.trim()) return line;
            if (targetIndent && line.startsWith(targetIndent)) return fileIndent + line.slice(targetIndent.length);
            if (!targetIndent) return fileIndent + line;
            return line;
          });
        }
      }
      const updatedLines = [
        ...contentLines.slice(0, startIdx),
        ...adjustedRep,
        ...contentLines.slice(startIdx + m)
      ];
      return {
        ok: true,
        content: updatedLines.join(eol),
        mode: "fuzzy",
        diffLines: adjustedRep.length - m
      };
    }

    if (fuzzyHits.length > 1) {
      return {
        ok: false,
        error: `Blok hunk cocok secara fuzzy di ${fuzzyHits.length} lokasi. Tambahkan baris konteks agar unik.`
      };
    }
  }

  // 3. Cek idempoten: apakah perubahan sudah pernah diterapkan sebelumnya?
  if (replaceBlock.trim() && normContent.includes(replaceBlock)) {
    return { ok: true, content, mode: "already-applied", diffLines: 0 };
  }

  let diag = "";
  if (typeof findClosestMatchFn === "function") {
    const hint = findClosestMatchFn(normContent, targetBlock);
    if (hint) {
      diag = `\n🔍 Kemiripan terdekat di baris ${hint.startLine}-${hint.endLine}:\n${hint.snippet}`;
    }
  }
  return {
    ok: false,
    error: `Konteks hunk tidak cocok dengan isi file saat ini.${diag}`
  };
}

module.exports = {
  parseV4aPatch,
  splitHunkLines,
  applyHunkToContent
};
