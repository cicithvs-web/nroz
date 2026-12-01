/**
 * lib/toolOutputPruner.js — Pemangkas Output Tool Hemat Konteks & Ramah Prompt-Cache.
 *
 * Menyediakan dua strategi:
 * 1. `pruneToolOutputsBatchCacheSafe` (default di `agentLoop` & `subagentManager`):
 *    Membiarkan pesan tool lama 100% immutable antar-ronde sampai jumlah tool lama yang belum
 *    dipangkas mencapai `batchStride` (default 10) ATAU ukurannya melewati `forceCharsThreshold`
 *    (default 36.000 karakter), lalu memangkas semuanya sekaligus dalam SATU batch diskrit.
 *    Dengan demikian upstream KV/prefix prompt cache (Claude, OpenAI/Codex, DeepSeek, Qwen, Kimi)
 *    tetap hangat (cache HIT) sepanjang ronde di antara batch!
 * 2. `pruneToolOutputsSlidingWindow`:
 *    Pemangkasan langsung berbasis jendela geser (dipertahankan untuk pemanggil eksplisit & unit test).
 */

const PRUNED_TOOL_PREFIX = "[Hasil lampau:";

function isAlreadyPrunedToolOutput(content) {
  return typeof content === "string" && content.startsWith(PRUNED_TOOL_PREFIX);
}

function compactSingleToolMessage(m, maxFirstLine = 100) {
  const firstLine = m.content.split("\n").find((l) => l.trim()) || "Selesai";
  const statusText = m.content.includes("❌") ? "[Hasil lampau: Error]" : "[Hasil lampau: Selesai]";
  m.content = `${statusText} — ${firstLine.slice(0, maxFirstLine)}`;
}

function pruneToolOutputsSlidingWindow(messages, keepRecent = 8) {
  if (!Array.isArray(messages)) return;
  let toolCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === "tool") {
      toolCount++;
      if (toolCount > keepRecent && typeof m.content === "string" && m.content.length > 150 && !isAlreadyPrunedToolOutput(m.content)) {
        compactSingleToolMessage(m, 100);
      }
    }
  }
}

function pruneToolOutputsBatchCacheSafe(
  messages,
  {
    keepRecent = Number(process.env.TOOL_PRUNE_KEEP_RECENT) || 6,
    batchStride = Number(process.env.TOOL_PRUNE_BATCH_STRIDE) || 10,
    forceCharsThreshold = Number(process.env.TOOL_PRUNE_FORCE_CHARS) || 36_000,
    minEntryChars = 200
  } = {}
) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return { pruned: false, count: 0, savedChars: 0 };
  }

  const candidates = [];
  let toolCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== "tool") continue;
    toolCount++;
    if (toolCount <= keepRecent) continue;
    if (typeof m.content === "string" && m.content.length > minEntryChars && !isAlreadyPrunedToolOutput(m.content)) {
      candidates.push(m);
    }
  }

  if (candidates.length === 0) {
    return { pruned: false, count: 0, savedChars: 0 };
  }

  const candidateChars = candidates.reduce((sum, m) => sum + m.content.length, 0);
  if (candidates.length < batchStride && candidateChars < forceCharsThreshold) {
    return {
      pruned: false,
      count: 0,
      savedChars: 0,
      pendingCount: candidates.length,
      pendingChars: candidateChars
    };
  }

  let savedChars = 0;
  for (const m of candidates) {
    const before = m.content.length;
    compactSingleToolMessage(m, 100);
    savedChars += Math.max(0, before - m.content.length);
  }
  return { pruned: true, count: candidates.length, savedChars };
}

module.exports = {
  PRUNED_TOOL_PREFIX,
  isAlreadyPrunedToolOutput,
  pruneToolOutputsSlidingWindow,
  pruneToolOutputsBatchCacheSafe
};
