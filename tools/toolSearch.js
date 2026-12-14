/**
 * tools/toolSearch.js — Dynamic Tool Discovery & On-Demand MCP Loader (`tool_search`)
 *
 * Mengadopsi `tool_search.py` dari NousResearch/hermes-agent & Claude Code Deferred Tools:
 *   - Mencari tool bawaan maupun seluruh tool MCP (termasuk server MCP yang ditandai `deferred: true`
 *     atau saat `MCP_LAZY_LOADING=on`) berdasarkan kata kunci fungsi/kemampuan.
 *   - Otomatis mengaktifkan skema tool MCP yang tertunda (*deferred*) untuk sesi saat ini sehingga
 *     tetap hemat prompt-cache saat punya banyak server MCP!
 */

const mcpManager = require("../mcpManager.js");
const {
  TOOL_DEFINITIONS,
  DEFERRED_BUILTIN_TOOL_NAMES,
  activateBuiltinToolsForSession
} = require("./definitions");

async function toolSearchCatalog(args = {}) {
  const query = String(args.query || "").trim().toLowerCase();
  const activate = args.activate !== false;
  const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25);
  const sessionId = String(args.sessionId || "default");

  const allEntries = [];

  for (const def of TOOL_DEFINITIONS) {
    if (def?.type !== "function" || !def.function) continue;
    allEntries.push({
      name: def.function.name,
      source: "builtin",
      deferred: DEFERRED_BUILTIN_TOOL_NAMES.has(def.function.name),
      description: def.function.description || "",
      parameters: def.function.parameters || {}
    });
  }

  const mcpCatalog = typeof mcpManager.getAllRegisteredMcpTools === "function"
    ? mcpManager.getAllRegisteredMcpTools()
    : [];
  for (const item of mcpCatalog) {
    allEntries.push({
      name: item.name,
      source: `mcp:${item.serverName}`,
      deferred: Boolean(item.deferred),
      description: item.def?.function?.description || "",
      parameters: item.def?.function?.parameters || {}
    });
  }

  const terms = query ? query.split(/\s+/).filter(Boolean) : [];
  const scored = allEntries
    .map((entry) => {
      if (terms.length === 0) return { entry, score: entry.deferred ? 2 : 1 };
      const hayName = entry.name.toLowerCase();
      const hayDesc = `${entry.source} ${entry.description}`.toLowerCase();
      let score = 0;
      for (const t of terms) {
        if (hayName === t) score += 20;
        else if (hayName.includes(t)) score += 10;
        if (hayDesc.includes(t)) score += 4;
      }
      return { entry, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, limit);

  if (scored.length === 0) {
    return `🔍 Tidak ditemukan tool yang cocok dengan kata kunci "${args.query || ""}" dari total ${allEntries.length} tool terdaftar.`;
  }

  const activatedNames = [];
  if (activate) {
    const builtinToActivate = scored
      .filter((s) => s.entry.deferred && s.entry.source === "builtin")
      .map((s) => s.entry.name);
    if (builtinToActivate.length > 0) {
      activateBuiltinToolsForSession(sessionId, builtinToActivate);
      activatedNames.push(...builtinToActivate);
    }

    if (typeof mcpManager.activateMcpToolsForSession === "function") {
      const mcpToActivate = scored
        .filter((s) => s.entry.deferred && s.entry.source !== "builtin")
        .map((s) => s.entry.name);
      if (mcpToActivate.length > 0) {
        mcpManager.activateMcpToolsForSession(sessionId, mcpToActivate);
        activatedNames.push(...mcpToActivate);
      }
    }
  }

  const lines = scored.map(({ entry }, i) => {
    const props = Object.keys(entry.parameters?.properties || {});
    const req = new Set(entry.parameters?.required || []);
    const sig = props.map((k) => (req.has(k) ? `${k}*` : k)).join(", ");
    const shortDesc = entry.description.replace(/\s+/g, " ").slice(0, 180);
    return `${i + 1}. **${entry.name}** (${entry.source}) — argumen: \`(${sig})\`\n   ${shortDesc}`;
  });

  const activatedNote =
    activatedNames.length > 0
      ? `\n\n⚡ _Tool deferred berikut otomatis diaktifkan untuk sesi ini: ${activatedNames.join(", ")}_`
      : "";

  return (
    `🔎 **Hasil Pencarian Katalog Tool (${scored.length} dari ${allEntries.length} tool):**\n\n` +
    lines.join("\n\n") +
    activatedNote
  );
}

module.exports = { toolSearchCatalog };
