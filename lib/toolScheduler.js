/**
 * lib/toolScheduler.js — Rolling Parallel Tool Scheduler ala DeepSeek Harness (`dsh-agent-loop`).
 *
 * Dipakai bersama oleh Lead Agent (`bot/agentLoop.js`) dan seluruh Subagent (`subagentManager.js`)
 * agar:
 * - Batch tool baca (`read`, `glob`, `grep`, `code_intel`, `vision_analyze`, `list_agents`, dll.)
 *   tetap berjalan paralel dalam ronde campuran.
 * - Banyak `write`/`edit` ke PATH FILE BERBEDA dijalankan serentak, sementara path yang sama
 *   tetap dipaksa sekuensial (bebas race condition).
 * - Banyak `send_photo`/`send_file` dikirim serentak dalam satu batch pengiriman.
 * - Tool eksklusif (`bash`, `apply_patch`, `ask_user`, dll.) tetap berjalan berurutan sesuai model.
 */

const PARALLEL_SAFE_TOOLS = new Set([
  "read",
  "glob",
  "grep",
  "lsp",
  "job_list",
  "file_read",
  "file_list",
  "code_search",
  "code_intel",
  "web_search",
  "read_url",
  "http_request",
  "search_knowledge",
  "search_raw_memory",
  "system_info",
  "read_skill",
  "check_command_output",
  "vision_analyze",
  "extract_document",
  "tool_search",
  "list_tasks",
  "list_agents",
  "swarm_read",
  "react_message"
]);

const PARALLEL_DELIVERY_TOOLS = new Set(["send_photo", "send_file"]);
const DISJOINT_PATH_WRITE_TOOLS = new Set(["write", "file_write", "edit", "file_edit"]);

const MAX_PARALLEL_TOOL_CALLS = Math.max(1, Number(process.env.MAX_PARALLEL_TOOL_CALLS) || 10);

function getToolTargetPathKey(fnArgs) {
  const raw = fnArgs?.file_path || fnArgs?.filePath || fnArgs?.path;
  if (typeof raw !== "string") return "";
  const clean = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  return clean || "";
}

function partitionToolCallBatches(preparedItems, maxParallel = MAX_PARALLEL_TOOL_CALLS, { readSafeSet = PARALLEL_SAFE_TOOLS } = {}) {
  const cap = Math.max(1, Number(maxParallel) || MAX_PARALLEL_TOOL_CALLS);
  const batches = [];
  let cur = null;

  const flush = () => {
    if (cur && cur.items.length > 0) {
      batches.push({ parallel: cur.parallel && cur.items.length > 1, kind: cur.kind, items: cur.items });
    }
    cur = null;
  };

  for (const item of preparedItems || []) {
    const name = item.fnName;
    if (item.parseError) {
      flush();
      batches.push({ parallel: false, kind: "serial", items: [item] });
      continue;
    }
    if (readSafeSet.has(name)) {
      if (cur && cur.kind === "read" && cur.items.length < cap) {
        cur.items.push(item);
      } else {
        flush();
        cur = { parallel: true, kind: "read", items: [item] };
      }
      continue;
    }
    if (PARALLEL_DELIVERY_TOOLS.has(name)) {
      if (cur && cur.kind === "delivery" && cur.items.length < cap) {
        cur.items.push(item);
      } else {
        flush();
        cur = { parallel: true, kind: "delivery", items: [item] };
      }
      continue;
    }
    if (DISJOINT_PATH_WRITE_TOOLS.has(name)) {
      const targetPath = getToolTargetPathKey(item.fnArgs);
      if (targetPath && cur && cur.kind === "write" && cur.items.length < cap && !cur.paths.has(targetPath)) {
        cur.paths.add(targetPath);
        cur.items.push(item);
      } else if (targetPath) {
        flush();
        cur = { parallel: true, kind: "write", paths: new Set([targetPath]), items: [item] };
      } else {
        flush();
        batches.push({ parallel: false, kind: "serial", items: [item] });
      }
      continue;
    }
    flush();
    batches.push({ parallel: false, kind: "serial", items: [item] });
  }
  flush();
  return batches;
}

/** Menjalankan worker async atas `items` dengan rolling pool maks `concurrency` sambil menjaga urutan hasil. */
async function runWithConcurrencyPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, items.length || 1));
  const results = new Array(items.length);
  let nextIdx = 0;

  const runner = async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await worker(items[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

module.exports = {
  PARALLEL_SAFE_TOOLS,
  PARALLEL_DELIVERY_TOOLS,
  DISJOINT_PATH_WRITE_TOOLS,
  MAX_PARALLEL_TOOL_CALLS,
  getToolTargetPathKey,
  partitionToolCallBatches,
  runWithConcurrencyPool
};
