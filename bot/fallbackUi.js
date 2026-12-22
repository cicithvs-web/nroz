/**
 * bot/fallbackUi.js — Pengelola Interaktif Fallback Model (Default & Provider Cadangan)
 *
 * Fitur:
 *  - Mode tambah (+1 append) bawaan untuk `/setfallback <model...>` dan `/provider fallback <nama> <model...>`.
 *    (Tetap mendukung `off`/`clear` untuk mengosongkan dan `set <model...>` bila ingin menimpa penuh.)
 *  - Deteksi otomatis model yang sudah ada (di daftar yang sama, Model Utama, maupun provider lain)
 *    dengan konfirmasi tombol inline: Tetap Tambah / Skip Duplikat / Batal.
 *  - Manajemen hapus 1 atau beberapa model sekaligus via tombol multi-select (`[ ]` / `[x]`)
 *    untuk `/setfallback` dan `/provider fallback [nama]` (dengan pemilih provider interaktif).
 */

const crypto = require("crypto");
const ctx = require("./context");
const {
  getConfig,
  updateConfig,
  parseFallbackModels,
  listProviders,
  setProviderFallbackModels,
  moveProviderOrder,
  reorderProviders,
  isOwner
} = require("./config");
const { saveBotConfig } = require("../dbHelper.js");
const { replyRich, replyText } = require("./send");

const STATE_TTL_MS = 10 * 60 * 1000;
const pendingManagers = new Map(); // token -> { scope, providerName, selected: Set<number>, chatId, threadId, createdAt }
const pendingAdds = new Map(); // token -> { scope, providerName, incoming, fresh, conflicts, chatId, threadId, createdAt }

function pruneExpiredFallbackStates() {
  const now = Date.now();
  for (const [k, v] of pendingManagers.entries()) {
    if (now - v.createdAt > STATE_TTL_MS) pendingManagers.delete(k);
  }
  for (const [k, v] of pendingAdds.entries()) {
    if (now - v.createdAt > STATE_TTL_MS) pendingAdds.delete(k);
  }
}

function escCell(val, maxLen = 90) {
  const s = String(val ?? "").replace(/\s+/g, " ").trim();
  const clipped = s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
  return clipped.replace(/\|/g, "\\|").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function clipBtn(str, maxLen = 36) {
  const s = String(str ?? "").trim();
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
}

function getScopeModels(scope, providerName = null) {
  const cfg = getConfig();
  if (scope === "default") {
    return [...(cfg.fallbackModels || [])];
  }
  const clean = String(providerName || "").trim().toLowerCase();
  const prov = cfg.providers?.[clean];
  return prov ? [...(prov.models || [])] : null;
}

async function saveScopeModels(scope, providerName, nextModels) {
  if (scope === "default") {
    updateConfig({ fallbackModels: nextModels });
  } else {
    const clean = String(providerName || "").trim().toLowerCase();
    setProviderFallbackModels(clean, nextModels);
  }
  try {
    await saveBotConfig(getConfig());
  } catch (err) {
    console.warn("[FallbackUI] Gagal simpan konfigurasi ke PostgreSQL:", err.message);
  }
}

/**
 * Menganalisis model yang akan ditambahkan terhadap seluruh konfigurasi aktif
 * (Model Utama, Fallback Default, & seluruh Provider Cadangan).
 */
function analyzeFallbackAddition(scope, providerName, incomingModels) {
  const cfg = getConfig();
  const cleanProv = scope === "provider" ? String(providerName || "").trim().toLowerCase() : null;
  const primary = String(cfg.model || "").trim();
  const defaultFb = cfg.fallbackModels || [];
  const providers = cfg.providers || {};

  const fresh = [];
  const conflicts = [];

  for (const model of incomingModels) {
    const locations = [];
    let sameScope = false;

    if (primary && primary === model) {
      locations.push("Model Utama Default");
      if (scope === "default") sameScope = true;
    }

    const defIdx = defaultFb.indexOf(model);
    if (defIdx >= 0) {
      locations.push(`Fallback Default #${defIdx + 1}`);
      if (scope === "default") sameScope = true;
    }

    for (const [pName, entry] of Object.entries(providers)) {
      const pIdx = (entry.models || []).indexOf(model);
      if (pIdx >= 0) {
        locations.push(`Provider ${pName} #${pIdx + 1}`);
        if (scope === "provider" && pName === cleanProv) sameScope = true;
      }
    }

    if (locations.length > 0) {
      conflicts.push({ model, sameScope, locations });
    } else {
      fresh.push(model);
    }
  }

  return { fresh, conflicts };
}

/**
 * Menerapkan penambahan model ke daftar target.
 * - `includeConflicts = true`: model baru ditambahkan, konflik lintas-provider ditambahkan,
 *   dan konflik pada daftar yang sama dipindahkan ke posisi paling bawah agar urutannya sesuai.
 * - `includeConflicts = false`: hanya menambahkan `fresh` (duplikat dilewati).
 */
function computeNextFallbackList(existingModels, incomingModels, conflicts, { includeConflicts = true } = {}) {
  const conflictSet = new Set(conflicts.map((c) => c.model));
  const sameScopeSet = new Set(conflicts.filter((c) => c.sameScope).map((c) => c.model));

  let next = [...existingModels];
  const added = [];
  const moved = [];
  const skipped = [];

  for (const model of incomingModels) {
    if (!conflictSet.has(model)) {
      if (!next.includes(model)) {
        next.push(model);
        added.push(model);
      }
      continue;
    }

    if (!includeConflicts) {
      skipped.push(model);
      continue;
    }

    if (sameScopeSet.has(model) && next.includes(model)) {
      next = next.filter((m) => m !== model);
      next.push(model);
      moved.push(model);
    } else if (!next.includes(model)) {
      next.push(model);
      added.push(model);
    }
  }

  return { next, added, moved, skipped };
}

function buildManagerKeyboard(token, state, models) {
  const keyboard = [];

  if (state.scope === "provider" && !state.providerName) {
    const provs = listProviders();
    for (let i = 0; i < provs.length; i += 2) {
      const row = [];
      for (const p of provs.slice(i, i + 2)) {
        row.push({
          text: `${clipBtn(p.name, 18)} (${p.models.length})`,
          callback_data: `fb:prov:${token}:${p.name}`
        });
      }
      keyboard.push(row);
    }
    keyboard.push([{ text: "Tutup", callback_data: `fb:done:${token}` }]);
    return keyboard;
  }

  models.forEach((model, idx) => {
    const checked = state.selected.has(idx);
    keyboard.push([
      {
        text: `${checked ? "[x]" : "[ ]"} ${idx + 1}. ${clipBtn(model, 34)}`,
        callback_data: `fb:tog:${token}:${idx}`
      }
    ]);
  });

  if (models.length > 0) {
    const selCount = state.selected.size;
    keyboard.push([
      {
        text: selCount > 0 ? `Hapus Terpilih (${selCount})` : "Hapus Terpilih (0)",
        callback_data: `fb:del:${token}`
      },
      {
        text: "Kosongkan Semua",
        callback_data: `fb:clr:${token}`
      }
    ]);
  }

  const navRow = [];
  if (state.scope === "provider") {
    navRow.push({ text: "Kembali ke Provider", callback_data: `fb:back:${token}` });
  }
  navRow.push({ text: "Selesai", callback_data: `fb:done:${token}` });
  keyboard.push(navRow);

  return keyboard;
}

function buildManagerView(token, state, notice = "") {
  if (state.scope === "provider" && !state.providerName) {
    const provs = listProviders();
    const parts = [`### Kelola Fallback Provider`];
    if (provs.length === 0) {
      parts.push(`> Belum ada provider cadangan terdaftar.`);
      parts.push(`Tambahkan provider dulu dengan \`/provider add <nama> <baseUrl> <apiKey>\`.`);
      return { richText: parts.join("\n\n"), keyboard: [] };
    }
    parts.push(`> Pilih provider di bawah untuk melihat atau menghapus model fallback-nya.`);
    const rows = provs.map((p) => {
      const mods = p.models.length
        ? p.models.map((m, i) => `${i + 1}. \`${escCell(m, 45)}\``).join(" → ")
        : "_(belum ada model)_";
      return `| ${p.order} | **${escCell(p.name, 25)}** | ${p.models.length} | ${mods} |`;
    });
    parts.push(`| # | Provider | Jumlah | Model Fallback |\n| :--- | :--- | :--- | :--- |\n${rows.join("\n")}`);
    parts.push(
      `<footer>Untuk menambah model: /provider fallback &lt;nama&gt; &lt;model&gt; · pakai "set" untuk timpa penuh</footer>`
    );
    return { richText: parts.join("\n\n"), keyboard: buildManagerKeyboard(token, state, []) };
  }

  const isDefault = state.scope === "default";
  const models = getScopeModels(state.scope, state.providerName) || [];
  const title = isDefault
    ? `### Fallback Model Default (${models.length})`
    : `### Fallback Provider: \`${escCell(state.providerName, 40)}\` (${models.length})`;

  const parts = [title];
  if (notice) {
    parts.push(`> ${notice}`);
  } else if (isDefault) {
    parts.push(`> Urutan cadangan pada API Key & Base URL Default sebelum berpindah ke Provider Cadangan.`);
  } else {
    parts.push(`> Urutan model cadangan pada provider **${escCell(state.providerName, 40)}**.`);
  }

  if (models.length === 0) {
    parts.push(`_Belum ada model fallback terdaftar._`);
  } else {
    const rows = models.map((m, i) => `| ${i + 1} | \`${escCell(m, 75)}\` |`);
    parts.push(`| # | Model |\n| :--- | :--- |\n${rows.join("\n")}`);
  }

  const addCmd = isDefault
    ? `/setfallback <model>`
    : `/provider fallback ${state.providerName} <model>`;
  const replaceCmd = isDefault
    ? `/setfallback set <m1> <m2>`
    : `/provider fallback ${state.providerName} set <m1> <m2>`;

  parts.push(
    `**Cara Menambah:** \`${addCmd}\` _(otomatis menambah +1 di belakang)_\n` +
      `**Timpa Penuh:** \`${replaceCmd}\``
  );
  parts.push(
    models.length > 0
      ? `<footer>Centang 1 atau beberapa model di bawah lalu ketuk Hapus Terpilih</footer>`
      : `<footer>Kirim perintah di atas untuk menambahkan model fallback baru</footer>`
  );

  return { richText: parts.join("\n\n"), keyboard: buildManagerKeyboard(token, state, models) };
}

function buildDuplicatePromptView(token, entry) {
  const targetLabel =
    entry.scope === "default" ? "Fallback Default" : `Provider \`${escCell(entry.providerName, 40)}\``;
  const rows = entry.conflicts.map(
    (c) => `| \`${escCell(c.model, 60)}\` | ${escCell(c.locations.join(", "), 80)} |`
  );

  const hasSameScope = entry.conflicts.some((c) => c.sameScope);
  const parts = [
    `### Model Sudah Terdaftar`,
    `> Sebagian atau seluruh model yang ingin ditambahkan ke **${targetLabel}** sudah ada di konfigurasi.`,
    `| Model | Sudah Ada Di |\n| :--- | :--- |\n${rows.join("\n")}`
  ];

  if (entry.fresh.length > 0) {
    const freshList = entry.fresh.map((m) => `\`${escCell(m, 60)}\``).join(", ");
    parts.push(`**Model baru (belum ada):** ${freshList}`);
  }

  if (hasSameScope) {
    parts.push(
      `_Catatan: Jika memilih **Tetap Tambah** untuk model yang sudah ada di daftar yang sama, posisinya akan dipindahkan ke urutan paling bawah._`
    );
  }

  parts.push(`<footer>Pilih Tetap Tambah untuk melanjutkan, atau Skip Duplikat untuk melewati model yang sudah ada</footer>`);

  const skipLabel =
    entry.fresh.length > 0 ? `Skip Duplikat (+${entry.fresh.length} Baru)` : "Skip (Abaikan)";
  const keyboard = [
    [
      { text: "Tetap Tambah", callback_data: `fb:addkeep:${token}` },
      { text: skipLabel, callback_data: `fb:addskip:${token}` }
    ],
    [{ text: "Batal", callback_data: `fb:addcancel:${token}` }]
  ];

  return { richText: parts.join("\n\n"), keyboard };
}

function buildSavedFallbackSummary(scope, providerName, models, { added = [], moved = [], skipped = [], replaced = false } = {}) {
  const title =
    scope === "default"
      ? `### Fallback Default Diperbarui (${models.length})`
      : `### Fallback Provider \`${escCell(providerName, 40)}\` Diperbarui (${models.length})`;

  const summaryBits = [];
  if (replaced) summaryBits.push(`daftar ditimpa penuh (${models.length} model)`);
  if (added.length > 0) summaryBits.push(`+${added.length} model ditambahkan`);
  if (moved.length > 0) summaryBits.push(`${moved.length} model dipindah ke posisi bawah`);
  if (skipped.length > 0) summaryBits.push(`${skipped.length} duplikat dilewati`);

  const parts = [title];
  if (summaryBits.length > 0) {
    parts.push(`> ${summaryBits.join(" · ")}.`);
  }

  if (models.length === 0) {
    parts.push(
      scope === "default"
        ? `_Daftar Fallback Default sekarang kosong (saat error akan langsung lanjut ke Provider Cadangan bila ada)._`
        : `_Daftar model fallback untuk provider \`${escCell(providerName, 40)}\` sekarang kosong._`
    );
  } else {
    const rows = models.map((m, i) => `| ${i + 1} | \`${escCell(m, 75)}\` |`);
    parts.push(`| # | Model |\n| :--- | :--- |\n${rows.join("\n")}`);
  }

  const manageHint = scope === "default" ? "/setfallback" : `/provider fallback ${providerName}`;
  parts.push(`<footer>Gunakan ${manageHint} tanpa argumen kapan saja untuk menghapus model lewat tombol</footer>`);
  return parts.join("\n\n");
}

async function openFallbackManager(msg, scope, providerName = null) {
  pruneExpiredFallbackStates();
  const cleanProv = scope === "provider" && providerName ? String(providerName).trim().toLowerCase() : null;
  if (scope === "provider" && cleanProv && !getConfig().providers?.[cleanProv]) {
    return replyText(
      msg,
      `Provider \`${cleanProv}\` tidak ditemukan. Tambahkan dulu lewat \`/provider add ${cleanProv} <baseUrl> <apiKey>\`.`
    );
  }

  const token = crypto.randomBytes(4).toString("hex");
  const state = {
    scope,
    providerName: cleanProv,
    selected: new Set(),
    chatId: msg.chat.id,
    threadId: msg.message_thread_id || null,
    createdAt: Date.now()
  };

  const view = buildManagerView(token, state);
  if (view.keyboard.length > 0) {
    pendingManagers.set(token, state);
  }
  return replyRich(msg, view.richText, view.keyboard.length ? { reply_markup: { inline_keyboard: view.keyboard } } : {});
}

/**
 * Menangani perintah tambah/timpa/kosongkan fallback untuk Default maupun Provider.
 */
async function handleFallbackMutationCommand(msg, scope, providerName, rawArg) {
  pruneExpiredFallbackStates();
  const cleanProv = scope === "provider" ? String(providerName || "").trim().toLowerCase() : null;
  if (scope === "provider" && !getConfig().providers?.[cleanProv]) {
    return replyText(
      msg,
      `Provider \`${providerName}\` tidak ditemukan. Tambahkan dulu lewat \`/provider add ${cleanProv} <baseUrl> <apiKey>\`.`
    );
  }

  const trimmed = String(rawArg || "").trim();
  if (!trimmed) {
    return openFallbackManager(msg, scope, cleanProv);
  }

  // Kosongkan semua
  if (/^(off|none|clear|-)$/i.test(trimmed)) {
    await saveScopeModels(scope, cleanProv, []);
    return replyRich(msg, buildSavedFallbackSummary(scope, cleanProv, []));
  }

  // Mode timpa penuh opsional: `set <m1> [m2]` atau `replace <m1> [m2]`
  const replaceMatch = trimmed.match(/^(?:set|replace)\s+([\s\S]+)$/i);
  if (replaceMatch) {
    const models = parseFallbackModels(replaceMatch[1]);
    await saveScopeModels(scope, cleanProv, models);
    return replyRich(msg, buildSavedFallbackSummary(scope, cleanProv, models, { replaced: true }));
  }

  // Mode bawaan: Append (+1) dengan deteksi duplikat
  const incoming = parseFallbackModels(trimmed);
  if (incoming.length === 0) {
    return openFallbackManager(msg, scope, cleanProv);
  }

  const existing = getScopeModels(scope, cleanProv) || [];
  const { fresh, conflicts } = analyzeFallbackAddition(scope, cleanProv, incoming);

  if (conflicts.length === 0) {
    const { next, added } = computeNextFallbackList(existing, incoming, [], { includeConflicts: true });
    await saveScopeModels(scope, cleanProv, next);
    return replyRich(msg, buildSavedFallbackSummary(scope, cleanProv, next, { added }));
  }

  const token = crypto.randomBytes(4).toString("hex");
  const entry = {
    scope,
    providerName: cleanProv,
    incoming,
    fresh,
    conflicts,
    chatId: msg.chat.id,
    threadId: msg.message_thread_id || null,
    createdAt: Date.now()
  };
  pendingAdds.set(token, entry);

  const view = buildDuplicatePromptView(token, entry);
  return replyRich(msg, view.richText, { reply_markup: { inline_keyboard: view.keyboard } });
}

function buildProviderOrderView(token, notice = "") {
  const provs = listProviders();
  const parts = [`### Urutan Prioritas Provider (${provs.length})`];

  if (provs.length === 0) {
    parts.push(`> Belum ada provider cadangan terdaftar.`);
    parts.push(`Tambahkan provider dulu dengan \`/provider add <nama> <baseUrl> <apiKey>\`.`);
    return { richText: parts.join("\n\n"), keyboard: [] };
  }

  parts.push(
    notice
      ? `> ${notice}`
      : `> Urutan saat error: **Default → Fallback Default → #1 → #2 → …**`
  );

  const rows = provs.map((p) => {
    const st = p.healthy ? "Sehat" : `Cooldown ${p.cooldownSec}s`;
    const mods = p.models.length
      ? p.models.map((m, i) => `${i + 1}. \`${escCell(m, 40)}\``).join(" → ")
      : "_(belum ada model)_";
    return `| ${p.order} | **${escCell(p.name, 25)}** | ${st} | ${mods} |`;
  });
  parts.push(`| # | Provider | Status | Model Fallback |\n| :--- | :--- | :--- | :--- |\n${rows.join("\n")}`);

  if (provs.length < 2) {
    parts.push(`_Minimal 2 provider untuk mengubah urutan._`);
    return { richText: parts.join("\n\n"), keyboard: [] };
  }

  parts.push(
    `**Cara cepat via teks:** \`/provider move <nama> <posisi>\` _(contoh: \`/provider move ${provs[provs.length - 1].name} 1\`)_`
  );
  parts.push(`<footer>Ketuk ▲ / ▼ di bawah untuk menggeser urutan provider · perubahan tersimpan otomatis</footer>`);

  const keyboard = provs.map((p, idx) => [
    { text: `#${p.order} ${clipBtn(p.name, 20)}`, callback_data: `fb:ordnop:${token}` },
    idx > 0
      ? { text: "▲", callback_data: `fb:ordup:${token}:${p.name}` }
      : { text: "·", callback_data: `fb:ordnop:${token}` },
    idx < provs.length - 1
      ? { text: "▼", callback_data: `fb:orddn:${token}:${p.name}` }
      : { text: "·", callback_data: `fb:ordnop:${token}` }
  ]);
  keyboard.push([{ text: "Selesai", callback_data: `fb:done:${token}` }]);

  return { richText: parts.join("\n\n"), keyboard };
}

async function openProviderOrderManager(msg, notice = "") {
  pruneExpiredFallbackStates();
  const token = crypto.randomBytes(4).toString("hex");
  const state = {
    scope: "order",
    providerName: null,
    selected: new Set(),
    chatId: msg.chat.id,
    threadId: msg.message_thread_id || null,
    createdAt: Date.now()
  };
  const view = buildProviderOrderView(token, notice);
  if (view.keyboard.length > 0) {
    pendingManagers.set(token, state);
  }
  return replyRich(msg, view.richText, view.keyboard.length ? { reply_markup: { inline_keyboard: view.keyboard } } : {});
}

/**
 * Menangani `/provider order` & `/provider move`:
 * - Tanpa argumen: buka panel tombol ▲ / ▼ interaktif.
 * - `/provider move <nama> <posisi|top|bottom|up|down>`: pindahkan 1 provider langsung.
 * - `/provider order <nama1> <nama2> ...`: atur urutan sekaligus sesuai daftar nama.
 */
async function handleProviderOrderCommand(msg, args = []) {
  const cleanArgs = (args || []).map((a) => String(a || "").trim()).filter(Boolean);
  if (cleanArgs.length === 0) {
    return openProviderOrderManager(msg);
  }

  try {
    const posKeywordRe = /^(?:\d+|top|first|atas|bottom|last|bawah|up|naik|down|turun)$/i;
    let notice = "";
    if (cleanArgs.length === 2 && posKeywordRe.test(cleanArgs[1])) {
      const res = moveProviderOrder(cleanArgs[0], cleanArgs[1]);
      notice =
        res.fromOrder === res.toOrder
          ? `Provider **${escCell(res.name, 30)}** sudah berada di posisi **#${res.toOrder}**.`
          : `Provider **${escCell(res.name, 30)}** dipindah dari **#${res.fromOrder}** ke **#${res.toOrder}**.`;
    } else {
      const res = reorderProviders(cleanArgs);
      notice = `Urutan provider diperbarui: ${res.order.map((n, i) => `**#${i + 1}** \`${escCell(n, 25)}\``).join(" → ")}.`;
    }
    try {
      await saveBotConfig(getConfig());
    } catch (err) {
      console.warn("[FallbackUI] Gagal simpan urutan provider ke PostgreSQL:", err.message);
    }
    return openProviderOrderManager(msg, notice);
  } catch (err) {
    return replyText(msg, `Gagal mengubah urutan provider: ${err.message}`);
  }
}

async function replacePanelMessage(query, richText, keyboard) {
  const bot = ctx.bot;
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;
  if (chatId && messageId) {
    try {
      await bot.deleteMessage(chatId, messageId);
    } catch (_) {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
  }
  const target = query.message || { chat: { id: chatId } };
  return replyRich(target, richText, keyboard && keyboard.length ? { reply_markup: { inline_keyboard: keyboard } } : {});
}

/** Handler seluruh callback inline `fb:...` (Owner only). */
async function handleFallbackCallback(query) {
  const bot = ctx.bot;
  if (!isOwner(query)) {
    return bot.answerCallbackQuery(query.id, {
      text: "Hanya Owner yang dapat mengubah daftar fallback model.",
      show_alert: true
    });
  }

  pruneExpiredFallbackStates();
  const parts = String(query.data || "").split(":");
  const action = parts[1];
  const token = parts[2];
  const extra = parts.slice(3).join(":");
  const chatId = query.message?.chat?.id;
  const messageId = query.message?.message_id;

  // --- A. Konfirmasi duplikat saat menambah model ---
  if (action === "addkeep" || action === "addskip" || action === "addcancel") {
    const entry = token ? pendingAdds.get(token) : null;
    if (!entry) {
      if (chatId && messageId) {
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
      }
      return bot.answerCallbackQuery(query.id, {
        text: "Konfirmasi sudah kedaluwarsa atau telah diproses.",
        show_alert: true
      });
    }

    pendingAdds.delete(token);
    if (chatId && messageId) {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
    const target = query.message || { chat: { id: entry.chatId }, message_thread_id: entry.threadId };

    if (action === "addcancel") {
      await bot.answerCallbackQuery(query.id, { text: "Penambahan dibatalkan." });
      return replyRich(target, `### Penambahan Dibatalkan\n\n> Daftar fallback tidak diubah.`);
    }

    const existing = getScopeModels(entry.scope, entry.providerName);
    if (!existing) {
      await bot.answerCallbackQuery(query.id, { text: "Provider tidak ditemukan lagi.", show_alert: true });
      return;
    }

    const includeConflicts = action === "addkeep";
    const { next, added, moved, skipped } = computeNextFallbackList(existing, entry.incoming, entry.conflicts, {
      includeConflicts
    });

    if (added.length === 0 && moved.length === 0) {
      await bot.answerCallbackQuery(query.id, { text: "Model duplikat dilewati." });
      return replyRich(
        target,
        `### Duplikat Dilewati\n\n> Tidak ada model baru yang ditambahkan (${skipped.length} model sudah ada dilewati).`
      );
    }

    await saveScopeModels(entry.scope, entry.providerName, next);
    await bot.answerCallbackQuery(query.id, { text: "Daftar fallback diperbarui." });
    return replyRich(
      target,
      buildSavedFallbackSummary(entry.scope, entry.providerName, next, { added, moved, skipped })
    );
  }

  // --- B. Manager multi-select hapus & pilih provider ---
  const state = token ? pendingManagers.get(token) : null;
  if (!state) {
    if (chatId && messageId) {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
    return bot.answerCallbackQuery(query.id, {
      text: "Panel fallback sudah kedaluwarsa. Jalankan /setfallback atau /provider fallback lagi.",
      show_alert: true
    });
  }
  state.createdAt = Date.now(); // perpanjang TTL selama masih aktif diklik

  if (action === "done") {
    pendingManagers.delete(token);
    if (chatId && messageId) {
      await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
    return bot.answerCallbackQuery(query.id, { text: "Selesai." });
  }

  if (action === "prov") {
    const provName = String(extra || "").trim().toLowerCase();
    if (!getConfig().providers?.[provName]) {
      return bot.answerCallbackQuery(query.id, { text: `Provider '${provName}' tidak ditemukan.`, show_alert: true });
    }
    state.providerName = provName;
    state.selected.clear();
    await bot.answerCallbackQuery(query.id, { text: `Membuka ${provName}` });
    const view = buildManagerView(token, state);
    return replacePanelMessage(query, view.richText, view.keyboard);
  }

  if (action === "back") {
    state.providerName = null;
    state.selected.clear();
    await bot.answerCallbackQuery(query.id, { text: "Kembali ke daftar provider" });
    const view = buildManagerView(token, state);
    return replacePanelMessage(query, view.richText, view.keyboard);
  }

  if (action === "tog") {
    const idx = Number(extra);
    const models = getScopeModels(state.scope, state.providerName) || [];
    if (!Number.isInteger(idx) || idx < 0 || idx >= models.length) {
      return bot.answerCallbackQuery(query.id, { text: "Daftar berubah; buka ulang panel." });
    }
    if (state.selected.has(idx)) state.selected.delete(idx);
    else state.selected.add(idx);

    const nextKeyboard = buildManagerKeyboard(token, state, models);
    if (chatId && messageId) {
      await bot.editMessageReplyMarkup({ inline_keyboard: nextKeyboard }, { chat_id: chatId, message_id: messageId }).catch(() => {});
    }
    return bot.answerCallbackQuery(query.id, {
      text: state.selected.has(idx) ? `Ditandai: ${clipBtn(models[idx], 30)}` : `Batal tandai #${idx + 1}`
    });
  }

  if (action === "del") {
    if (state.selected.size === 0) {
      return bot.answerCallbackQuery(query.id, {
        text: "Pilih minimal 1 model dulu dengan mengetuk tombol di atas.",
        show_alert: true
      });
    }
    const models = getScopeModels(state.scope, state.providerName) || [];
    const removed = [];
    const kept = models.filter((m, idx) => {
      if (state.selected.has(idx)) {
        removed.push(m);
        return false;
      }
      return true;
    });
    state.selected.clear();
    await saveScopeModels(state.scope, state.providerName, kept);
    await bot.answerCallbackQuery(query.id, { text: `${removed.length} model dihapus.` });
    const removedTxt = removed.map((m) => `\`${escCell(m, 50)}\``).join(", ");
    const view = buildManagerView(token, state, `Berhasil menghapus **${removed.length} model**: ${removedTxt}.`);
    return replacePanelMessage(query, view.richText, view.keyboard);
  }

  if (action === "clr") {
    const models = getScopeModels(state.scope, state.providerName) || [];
    state.selected.clear();
    await saveScopeModels(state.scope, state.providerName, []);
    await bot.answerCallbackQuery(query.id, { text: `Semua model (${models.length}) dikosongkan.` });
    const view = buildManagerView(token, state, `Seluruh daftar fallback (**${models.length} model**) telah dikosongkan.`);
    return replacePanelMessage(query, view.richText, view.keyboard);
  }

  if (action === "ordnop") {
    return bot.answerCallbackQuery(query.id);
  }

  if (action === "ordup" || action === "orddn") {
    const provName = String(extra || "").trim().toLowerCase();
    const dir = action === "ordup" ? "up" : "down";
    try {
      const res = moveProviderOrder(provName, dir);
      try {
        await saveBotConfig(getConfig());
      } catch (err) {
        console.warn("[FallbackUI] Gagal simpan urutan provider ke PostgreSQL:", err.message);
      }
      await bot.answerCallbackQuery(query.id, {
        text: `${res.name}: #${res.fromOrder} → #${res.toOrder}`
      });
      const view = buildProviderOrderView(
        token,
        `Provider **${escCell(res.name, 30)}** dipindah dari **#${res.fromOrder}** ke **#${res.toOrder}**.`
      );
      return replacePanelMessage(query, view.richText, view.keyboard);
    } catch (err) {
      return bot.answerCallbackQuery(query.id, { text: err.message, show_alert: true });
    }
  }

  return bot.answerCallbackQuery(query.id);
}

module.exports = {
  openFallbackManager,
  openProviderOrderManager,
  handleFallbackMutationCommand,
  handleProviderOrderCommand,
  handleFallbackCallback,
  analyzeFallbackAddition,
  computeNextFallbackList,
  buildManagerView,
  buildProviderOrderView,
  buildDuplicatePromptView,
  pendingManagers,
  pendingAdds
};
