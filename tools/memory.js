/**
 * tools/memory.js — Tool memori workspace Hybrid Nroz × Hermes (murni per sesi di .memory/, TANPA USER.md global):
 *   - `memory`: satu pintu bergaya Hermes (`add`, `patch`, `remove`, `read` + batch `operations`)
 *     untuk mengelola `.memory/notes.md`, `.memory/decisions.md`, dan `.memory/project_context.md`.
 *   - `record_decision`, `forget_decision`, `update_project_context`, `search_raw_memory`: tetap tersedia penuh.
 */

const fs = require("fs");
const {
  ensureWorkspaceStructure,
  recordDecision,
  revokeDecision,
  listActiveDecisions,
  updateProjectContext,
  readSessionNotes,
  mutateSessionNotes,
  NOTES_CHAR_LIMIT,
  searchRawMemory
} = require("../workspaceMemoryManager.js");
const { writeTextAtomic } = require("../lib/atomicFile");

function executeSingleMemoryOp(sid, { target = "notes", action = "read", content, new_text, old_text, category, id, supersedes, active_files, active_services, status }) {
  const cleanTarget = String(target || "notes").trim().toLowerCase();
  const cleanAction = String(action || "read").trim().toLowerCase();
  const textContent = content !== undefined && content !== null && content !== "" ? String(content) : new_text ? String(new_text) : "";

  if (!["notes", "decisions", "context"].includes(cleanTarget)) {
    throw new Error(`Target memori '${target}' tidak valid. Gunakan: 'notes', 'decisions', atau 'context' (murni per sesi).`);
  }

  // 1. Target: notes (.memory/notes.md)
  if (cleanTarget === "notes") {
    if (cleanAction === "read") {
      const notes = readSessionNotes(sid);
      const used = notes.join("\n§\n").length;
      if (notes.length === 0) {
        return `📝 Catatan memori sesi (.memory/notes.md) masih kosong (0/${NOTES_CHAR_LIMIT} karakter).`;
      }
      return (
        `📝 Catatan Memori Sesi (${used}/${NOTES_CHAR_LIMIT} karakter · ${notes.length} entri):\n` +
        notes.map((n, i) => `${i + 1}. ${n}`).join("\n")
      );
    }
    const res = mutateSessionNotes(sid, { action: cleanAction, content: textContent, old_text });
    return `✅ Memori 'notes' (${res.action}) berhasil disimpan (${res.usedChars}/${res.limitChars} karakter, ${res.entries.length} entri).`;
  }

  // 2. Target: decisions (.memory/decisions.md)
  if (cleanTarget === "decisions") {
    if (cleanAction === "read") {
      const active = listActiveDecisions(sid);
      if (active.length === 0) return "📋 Belum ada keputusan aktif di .memory/decisions.md.";
      return (
        `📋 Keputusan Aktif (${active.length}):\n` +
        active.map((d) => `#${d.id} [${d.category}] ${d.text}`).join("\n")
      );
    }
    if (cleanAction === "add") {
      if (!textContent.trim()) throw new Error("Parameter 'content' wajib diisi untuk menambah keputusan.");
      const res = recordDecision(sid, textContent, category || "Umum", supersedes);
      return `✅ Keputusan dicatat: ${res.entry}${res.replaced ? ` (menggantikan #${res.replaced.id})` : ""}`;
    }
    if (cleanAction === "patch") {
      const active = listActiveDecisions(sid);
      let targetEntry = null;
      if (id !== undefined && id !== null && id !== "") {
        targetEntry = active.find((d) => d.id === Number(id));
      } else if (old_text) {
        const hits = active.filter((d) => d.text.includes(String(old_text).trim()));
        if (hits.length > 1) throw new Error(`old_text cocok dengan ${hits.length} keputusan; sebutkan 'id' spesifik.`);
        targetEntry = hits[0] || null;
      }
      if (!targetEntry) throw new Error("Keputusan target yang ingin di-patch tidak ditemukan.");
      const newDecisionText =
        old_text && targetEntry.text.includes(String(old_text).trim())
          ? targetEntry.text.replace(String(old_text).trim(), textContent)
          : textContent;
      const res = recordDecision(sid, newDecisionText, category || targetEntry.category, targetEntry.id);
      return `✅ Keputusan #${targetEntry.id} diperbarui menjadi ${res.entry}`;
    }
    if (cleanAction === "remove") {
      let targetId = id;
      if ((targetId === undefined || targetId === null || targetId === "") && old_text) {
        const active = listActiveDecisions(sid);
        const hits = active.filter((d) => d.text.includes(String(old_text).trim()));
        if (hits.length === 0) throw new Error(`Keputusan dengan teks '${old_text}' tidak ditemukan.`);
        if (hits.length > 1) throw new Error(`old_text cocok dengan ${hits.length} keputusan; gunakan nomor 'id'.`);
        targetId = hits[0].id;
      }
      const res = revokeDecision(sid, targetId, textContent || "dicabut lewat tool memory");
      return `✅ Keputusan #${res.id} dicabut: ${res.text}`;
    }
    throw new Error(`Action '${action}' tidak didukung untuk target='decisions'. Gunakan: add, patch, remove, read.`);
  }

  // 3. Target: context (.memory/project_context.md)
  const { projectContextFile } = ensureWorkspaceStructure(sid);
  if (cleanAction === "read") {
    return `🛠️ Konteks Proyek (.memory/project_context.md):\n\n${fs.readFileSync(projectContextFile, "utf-8").trim()}`;
  }
  if (cleanAction === "add") {
    if (!textContent.trim() && !Array.isArray(active_files)) {
      throw new Error("Isi 'content' (ringkasan proyek) atau 'active_files' untuk memperbarui konteks proyek.");
    }
    updateProjectContext(sid, {
      summary: textContent,
      active_files,
      active_services,
      status: status || "Dalam Pengerjaan"
    });
    return "✅ Konteks proyek berhasil diperbarui di .memory/project_context.md.";
  }
  if (cleanAction === "patch") {
    const needle = String(old_text || "").trim();
    if (!needle || !textContent) {
      throw new Error("Action 'patch' pada target='context' membutuhkan 'old_text' dan 'content'.");
    }
    const cur = fs.readFileSync(projectContextFile, "utf-8");
    if (!cur.includes(needle)) {
      throw new Error(`Teks '${needle.slice(0, 60)}' tidak ditemukan di .memory/project_context.md.`);
    }
    writeTextAtomic(projectContextFile, cur.replace(needle, textContent));
    return "✅ Bagian konteks proyek di .memory/project_context.md berhasil di-patch.";
  }
  if (cleanAction === "remove") {
    updateProjectContext(sid, { summary: "-", active_files: [], active_services: "-", status: "Belum ada proyek aktif" });
    return "🧹 Konteks proyek di .memory/project_context.md telah direset.";
  }
  throw new Error(`Action '${action}' tidak dikenal.`);
}

/**
 * Tool: memory (Terpadu ala Hermes Agent — mendukung single action maupun batch `operations`)
 */
async function toolMemory(args = {}) {
  const sid = String(args.sessionId || "default");
  try {
    if (Array.isArray(args.operations) && args.operations.length > 0) {
      const results = [];
      for (let i = 0; i < args.operations.length; i++) {
        const op = args.operations[i] || {};
        const mergedOp = {
          target: op.target || args.target || "notes",
          ...op
        };
        results.push(executeSingleMemoryOp(sid, mergedOp));
      }
      return `🧠 Batch Memori Sesi (${results.length} operasi berhasil):\n${results.join("\n")}`;
    }
    return executeSingleMemoryOp(sid, args);
  } catch (err) {
    return `❌ Gagal menjalankan operasi memori: ${err.message}`;
  }
}

/**
 * Tool: record_decision
 * Mencatat keputusan, kesepakatan, atau pilihan user ke .memory/decisions.md.
 * Dengan `supersedes`, keputusan lama dengan nomor itu otomatis dicabut.
 */
async function toolRecordDecision({ decision, category, supersedes, sessionId }) {
  if (!decision) return "❌ Parameter 'decision' wajib diisi.";
  try {
    const res = recordDecision(sessionId || "default", decision, category || "Umum", supersedes);
    const replaced = res.replaced ? `\n♻️ Keputusan lama #${res.replaced.id} dicabut (digantikan).` : "";
    return `✅ Keputusan berhasil dicatat ke .memory/decisions.md:\n${res.entry}${replaced}`;
  } catch (err) {
    return `❌ Gagal mencatat keputusan: ${err.message}`;
  }
}

/**
 * Tool: forget_decision
 * Mencabut keputusan lama yang sudah tidak berlaku (entri tetap tersimpan sebagai riwayat).
 */
async function toolForgetDecision({ id, reason, sessionId }) {
  if (id === undefined || id === null || id === "") return "❌ Parameter 'id' wajib diisi.";
  try {
    const res = revokeDecision(sessionId || "default", id, reason);
    return `✅ Keputusan #${res.id} dicabut dan tidak akan diselipkan lagi ke memori:\n${res.text}`;
  } catch (err) {
    return `❌ Gagal mencabut keputusan: ${err.message}`;
  }
}

/**
 * Tool: update_project_context
 * Memperbarui status proyek terkini di .memory/project_context.md
 */
async function toolUpdateProjectContext({ summary, active_files, active_services, status, sessionId }) {
  if (!summary && !active_files) return "❌ Minimal sertakan parameter 'summary' atau 'active_files'.";
  try {
    updateProjectContext(sessionId || "default", {
      summary,
      active_files,
      active_services,
      status: status || "Dalam Pengerjaan"
    });
    return `✅ Status proyek berhasil diperbarui di .memory/project_context.md`;
  } catch (err) {
    return `❌ Gagal memperbarui status proyek: ${err.message}`;
  }
}

/**
 * Tool: search_raw_memory
 * Mencari cuplikan pada arsip percakapan mentah masa lalu di .memory/raw/
 */
async function toolSearchRawMemory({ query, limit, sessionId }) {
  if (!query) return "❌ Parameter 'query' wajib diisi.";
  try {
    const matches = searchRawMemory(sessionId || "default", query, Number(limit) || 5);
    if (!matches.length) {
      return `🔍 Tidak ditemukan arsip obrolan yang cocok dengan kata kunci "${query}".`;
    }
    const formatted = matches
      .map((m, idx) => `[Arsip #${idx + 1}] (${m.timestamp.slice(0, 16)} - ${m.role.toUpperCase()}):\n${m.content}`)
      .join("\n\n---\n\n");
    return `🔍 Ditemukan ${matches.length} arsip obrolan relevan:\n\n${formatted}`;
  } catch (err) {
    return `❌ Gagal mencari arsip obrolan: ${err.message}`;
  }
}

module.exports = {
  toolMemory,
  toolRecordDecision,
  toolForgetDecision,
  toolUpdateProjectContext,
  toolSearchRawMemory
};
