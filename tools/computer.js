/**
 * tools/computer.js — Tool computer_use: Kontrol Komputer Virtual GUI (1280x720)
 *
 * Memberikan kemampuan "Computer Use" (ala Claude Computer Use / OpenAI Operator):
 *   - Menyalakan & membagikan link Live Web Desktop (noVNC via Cloudflare Tunnel)
 *   - Melihat layar penuh 1280x720 dengan penggaris koordinat (Vision Grid)
 *   - Menggerakkan mouse, klik kiri/kanan/ganda, drag & drop, scroll di koordinat (x, y)
 *   - Mengetik teks dan menekan shortcut keyboard (Ctrl+T, Ctrl+W, Tab, Return, dll)
 *   - Membuka URL & berpindah antar-tab di Browser Chromium GUI (profil permanen)
 */

const ctx = require("../bot/context");
const {
  DISPLAY_NUM,
  SCREEN_WIDTH,
  SCREEN_HEIGHT,
  ensureDesktopServices,
  startDesktopTunnel,
  stopDesktopTunnel,
  getActiveDesktopTunnelUrl,
  captureDesktopScreenshot,
  runDesktopXdotool,
  typeDesktopTextSafe,
  getDesktopResolution,
  listBrowserTabs,
  openBrowserUrl,
  activateBrowserTab,
  closeBrowserTab,
  findElementByTextViaCDP,
  scrollViaCDP,
  getSomElementById,
  getDesktopStatus
} = require("../desktopManager.js");
const { analyzeScreenshotWithVision } = require("../mcpManager.js");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function clampCoord(val, max) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(max, n));
}

function runXdotool(args, sessionId, timeout = 5000) {
  return runDesktopXdotool(args, { sessionId, timeout });
}

function typeTextSafe(text, sessionId) {
  return typeDesktopTextSafe(text, { sessionId });
}

/**
 * Mengambil screenshot layar komputer di dalam sandbox sesi, mengirim ke Telegram (opsional), dan menjalankan analisis Vision ber-grid.
 */
async function captureAndInspect({
  caption,
  sendToChat = false,
  analyzeVisual = true,
  visualFocus = "",
  context = {}
}) {
  const sessionId = context.sessionId || "default";
  const shot = await captureDesktopScreenshot({ withGrid: true, sessionId });
  const tabs = await listBrowserTabs(sessionId);
  const activeTabInfo =
    tabs.length > 0
      ? `\n🌐 Tab Browser Terbuka (${tabs.length}):\n` +
        tabs
          .slice(0, 8)
          .map((t) => `  ${t.index}. ${t.title} — ${t.url}`)
          .join("\n")
      : "";

  const activeBot = context.bot || ctx.bot;
  if (sendToChat && context.chatId && activeBot && typeof activeBot.sendPhoto === "function") {
    try {
      const sendOpts = { caption: (caption || "🖥️ Tampilan Layar Komputer Virtual (1280x720)").slice(0, 1000) };
      if (context.threadId) sendOpts.message_thread_id = context.threadId;
      await activeBot.sendPhoto(context.chatId, shot.rawBuffer, sendOpts, {
        filename: "virtual_desktop.png",
        contentType: "image/png"
      });
      if (typeof context.onMediaSent === "function") context.onMediaSent("photo");
    } catch (err) {
      console.warn("[ComputerUse] Gagal kirim foto layar ke Telegram:", err.message);
    }
  }

  const somList = Array.isArray(shot.somElements) ? shot.somElements : [];
  const somSection =
    somList.length > 0
      ? `\n🎯 Elemen Interaktif Set-of-Mark (${somList.length} elemen — klik presisi pakai element_id):\n` +
        somList
          .slice(0, 45)
          .map((e) => `  [${e.id}] <${e.kind}> ${e.label ? `"${e.label}"` : "(tanpa label)"} @(${e.cx}, ${e.cy})`)
          .join("\n")
      : "";

  let visionNote = "";
  if (analyzeVisual) {
    const focusPrompt =
      (visualFocus ? `${visualFocus}. ` : "") +
      (somList.length > 0
        ? "Perhatikan label kotak bernomor merah/oranye [1], [2], ... (Set-of-Mark) serta penggaris koordinat (X: 100..1200, Y: 100..700). Sebutkan nomor [element_id] untuk tombol/input penting di layar."
        : "Perhatikan angka penggaris koordinat (X di atas: 100..1200, Y di kiri: 100..700) dan sebutkan koordinat (x, y) tombol/input penting yang terlihat di layar.");
    const report = await analyzeScreenshotWithVision(shot.gridBase64, "image/png", context, {
      analyze_visual: true,
      visual_focus: focusPrompt
    });
    if (report) {
      visionNote = `\n\n👁️ [Analisis Visual Layar & Koordinat (1280x720)]:\n${report}`;
    }
  }

  return (
    `📍 Posisi kursor saat ini: (${shot.mouseX}, ${shot.mouseY}) pada layar ${shot.width || SCREEN_WIDTH}x${shot.height || SCREEN_HEIGHT}.` +
    activeTabInfo +
    somSection +
    visionNote
  );
}

/**
 * Tool: computer_use
 */
async function toolComputerUse(args = {}) {
  const action = String(args.action || "").trim().toLowerCase();
  if (!action) {
    return "❌ Parameter 'action' wajib diisi (start_desktop, screenshot, open_url, click, double_click, right_click, move, drag, scroll, type, key, list_tabs, switch_tab, close_tab, wait, stop_desktop).";
  }

  const sessionId = args.sessionId || "default";
  const context = {
    sessionId,
    chatId: args.chatId,
    threadId: args.threadId,
    client: args.client,
    model: args.model,
    onMediaSent: args.onMediaSent
  };

  try {
    await ensureDesktopServices({ startBrowser: true, sessionId });

    // 1. start_desktop / get_desktop_link / status
    if (action === "start_desktop" || action === "get_desktop_link" || action === "status") {
      const duration = Math.min(Math.max(Number(args.duration_minutes) || 120, 5), 1440);
      const tunnel = await startDesktopTunnel(duration, { sessionId });
      const status = await getDesktopStatus(sessionId);
      const tabLines =
        status.tabs.length > 0
          ? status.tabs.map((t) => `  ${t.index}. ${t.title} (${t.url})`).join("\n")
          : "  (Belum ada halaman dibuka)";

      return (
        `🖥️ **Unified Komputer Virtual GUI (Di Dalam Sandbox) Aktif!**\n` +
        `• Container: \`${status.containerName}\` (100% satu \`localhost\` & filesystem dengan CLI terminal!)\n` +
        `• Resolusi Layar: \`${status.resolution}\` (Display \`${DISPLAY_NUM}\`)\n` +
        `• 🔗 **Link Live Desktop (Buka di HP/Laptop)**:\n${tunnel.url}\n` +
        `• Durasi Link: ${duration} menit (otomatis login tanpa ketik password)\n` +
        `• Tab Browser Aktif (${status.tabs.length}):\n${tabLines}\n\n` +
        `💡 Sesi login web di layar ini langsung sinkron dengan CLI sandbox (\`browser-cli auth\`, \`browser-cli cookies\`, callback \`http://localhost:PORT\`, & \`/workspace/Downloads\`).`
      );
    }

    // 2. stop_desktop
    if (action === "stop_desktop") {
      const stopped = stopDesktopTunnel(sessionId);
      return stopped
        ? "🛑 Link publik Cloudflare Tunnel untuk Live Desktop telah ditutup (komputer & sesi browser di sandbox tetap hidup)."
        : "ℹ️ Tidak ada link tunnel Live Desktop yang sedang terbuka.";
    }

    // 3. screenshot
    if (action === "screenshot") {
      const sendToChat = args.send_to_chat !== false;
      const info = await captureAndInspect({
        caption: args.caption || "🖥️ Tampilan Layar Komputer Virtual",
        sendToChat,
        analyzeVisual: args.analyze_visual !== false,
        visualFocus: args.visual_focus || "",
        context
      });
      const tunnelUrl = getActiveDesktopTunnelUrl(sessionId);
      return (
        `📸 Screenshot layar komputer berhasil diambil${sendToChat ? " dan dikirim ke Telegram" : ""}.\n` +
        (tunnelUrl ? `🔗 Link Live Desktop: ${tunnelUrl}\n` : "") +
        info
      );
    }

    // 4. open_url
    if (action === "open_url") {
      if (!args.url) return "❌ Parameter 'url' wajib diisi untuk action='open_url'.";
      const res = await openBrowserUrl(args.url, { newTab: Boolean(args.new_tab), sessionId });
      await sleep(1800);
      const info = await captureAndInspect({
        caption: `🌐 Membuka ${res.url}`,
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        visualFocus: args.visual_focus || `Halaman ${res.url} baru dibuka`,
        context
      });
      return `✅ Berhasil membuka URL di Chromium GUI Sandbox: ${res.url} (total ${res.tabCount} tab).\n${info}`;
    }

    // 5. list_tabs
    if (action === "list_tabs") {
      const tabs = await listBrowserTabs(sessionId);
      if (tabs.length === 0) return "ℹ️ Belum ada tab browser yang terbuka.";
      return (
        `🌐 Daftar Tab Browser Terbuka (${tabs.length}):\n` +
        tabs.map((t) => `${t.index}. **${t.title}**\n   URL: ${t.url} (id: ${t.id})`).join("\n")
      );
    }

    // 6. switch_tab
    if (action === "switch_tab") {
      const target = args.tab ?? args.index ?? args.url;
      if (target === undefined || target === null) {
        return "❌ Parameter 'tab' (nomor urut tab 1, 2, ... atau kata kunci judul/URL) wajib diisi untuk switch_tab.";
      }
      const res = await activateBrowserTab(target, sessionId);
      if (!res.ok) return `❌ ${res.error}`;
      await sleep(500);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        context
      });
      return `✅ Berpindah ke tab #${res.tab.index}: "${res.tab.title}" (${res.tab.url}).\n${info}`;
    }

    // 7. close_tab
    if (action === "close_tab") {
      const target = args.tab ?? args.index ?? 1;
      const res = await closeBrowserTab(target, sessionId);
      if (!res.ok) return `❌ ${res.error}`;
      await sleep(400);
      return `✅ Tab "${res.closed.title}" (${res.closed.url}) ditutup. Sisa ${res.remaining} tab.`;
    }

    // 7b. click_text (klik otomatis elemen berdasarkan teks tombol/link/placeholder via CDP)
    if (action === "click_text") {
      const targetText = String(args.target_text || args.label || args.text || "").trim();
      if (!targetText) {
        return "❌ Parameter 'target_text' (atau 'text') wajib diisi untuk action='click_text' (contoh: 'Sign in', 'Kirim Kode', 'Email').";
      }
      const found = await findElementByTextViaCDP(targetText, sessionId);
      if (!found || !found.found) {
        return `❌ Elemen dengan teks/label "${targetText}" tidak ditemukan di tab aktif (${found?.error || "coba gunakan screenshot + click koordinat (x,y)"}).`;
      }
      const { width: screenW, height: screenH } = getDesktopResolution(sessionId);
      const x = clampCoord(found.x, screenW);
      const y = clampCoord(found.y, screenH);
      runXdotool(["mousemove", String(x), String(y), "click", "1"], sessionId);

      let extraDesc = "";
      const inputToType = args.input_text !== undefined ? String(args.input_text) : "";
      if (inputToType.length > 0) {
        await sleep(180);
        if (args.clear_first) {
          runXdotool(["key", "--clearmodifiers", "ctrl+a", "BackSpace"], sessionId);
          await sleep(80);
        }
        typeTextSafe(inputToType, sessionId);
        extraDesc += `, lalu mengetik "${inputToType.slice(0, 40)}"`;
      }
      if (args.press_enter) {
        await sleep(120);
        runXdotool(["key", "--clearmodifiers", "Return"], sessionId);
        extraDesc += ", lalu menekan Enter";
      }

      await sleep(700);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        visualFocus: args.visual_focus || `Hasil setelah click_text "${targetText}" di (${x}, ${y})`,
        context
      });
      return `✅ Berhasil menemukan & mengklik elemen <${found.tag}> "${found.matchedText}" di koordinat (${x}, ${y})${extraDesc}.\n${info}`;
    }

    // 8. click / double_click / right_click / move (mendukung Set-of-Mark element_id ATAU koordinat x,y)
    if (["click", "double_click", "right_click", "move"].includes(action)) {
      const { width: screenW, height: screenH } = getDesktopResolution(sessionId);
      let x = clampCoord(args.x, screenW);
      let y = clampCoord(args.y, screenH);
      let somTag = "";
      if (args.element_id !== undefined && args.element_id !== null && args.element_id !== "") {
        const el = getSomElementById(sessionId, args.element_id);
        if (!el) {
          return `❌ Elemen Set-of-Mark element_id=${args.element_id} tidak ditemukan atau sudah kedaluwarsa. Panggil action='screenshot' dulu untuk memperbarui daftar elemen [1..N].`;
        }
        x = clampCoord(el.cx, screenW);
        y = clampCoord(el.cy, screenH);
        somTag = ` [SoM #${el.id} <${el.kind}>${el.label ? ` "${el.label}"` : ""}]`;
      }
      if (x === null || y === null) {
        return `❌ Berikan 'element_id' (dari daftar Set-of-Mark screenshot terakhir) atau koordinat 'x' (0..${screenW}) & 'y' (0..${screenH}) untuk action='${action}'.`;
      }

      if (action === "move") {
        runXdotool(["mousemove", String(x), String(y)], sessionId);
        return `✅ Kursor mouse dipindahkan ke (${x}, ${y})${somTag}.`;
      }

      if (action === "click") {
        runXdotool(["mousemove", String(x), String(y), "click", "1"], sessionId);
      } else if (action === "double_click") {
        runXdotool(["mousemove", String(x), String(y), "click", "--repeat", "2", "--delay", "80", "1"], sessionId);
      } else if (action === "right_click") {
        runXdotool(["mousemove", String(x), String(y), "click", "3"], sessionId);
      }

      // Kombo praktis: klik kotak input lalu langsung ketik teks & tekan Enter dalam 1 langkah
      let extraDesc = "";
      if (typeof args.text === "string" && args.text.length > 0) {
        await sleep(180);
        if (args.clear_first) {
          runXdotool(["key", "--clearmodifiers", "ctrl+a", "BackSpace"], sessionId);
          await sleep(80);
        }
        typeTextSafe(args.text, sessionId);
        extraDesc += `, mengetik "${args.text.slice(0, 40)}"`;
      }
      if (args.press_enter) {
        await sleep(120);
        runXdotool(["key", "--clearmodifiers", "Return"], sessionId);
        extraDesc += ", lalu menekan Enter";
      }

      if (args.auto_screenshot === false) {
        return `✅ Berhasil ${action} di koordinat (${x}, ${y})${extraDesc}.`;
      }

      await sleep(700);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        visualFocus: args.visual_focus || `Hasil setelah ${action} di (${x}, ${y})${extraDesc}`,
        context
      });
      return `✅ Berhasil ${action} di koordinat (${x}, ${y})${extraDesc}.\n${info}`;
    }

    // 9. drag
    if (action === "drag") {
      const { width: screenW, height: screenH } = getDesktopResolution(sessionId);
      const x = clampCoord(args.x, screenW);
      const y = clampCoord(args.y, screenH);
      const toX = clampCoord(args.to_x, screenW);
      const toY = clampCoord(args.to_y, screenH);
      if (x === null || y === null || toX === null || toY === null) {
        return "❌ Parameter 'x', 'y', 'to_x', dan 'to_y' wajib diisi angka untuk action='drag'.";
      }
      runXdotool(
        [
          "mousemove",
          String(x),
          String(y),
          "mousedown",
          "1",
          "mousemove",
          String(toX),
          String(toY),
          "mouseup",
          "1"
        ],
        sessionId
      );
      await sleep(500);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        context
      });
      return `✅ Berhasil drag dari (${x}, ${y}) ke (${toX}, ${toY}).\n${info}`;
    }

    // 10. scroll (utamakan CDP mouseWheel + DOM scroll container/modal, fallback xdotool di tengah layar)
    if (action === "scroll") {
      const { width: screenW, height: screenH } = getDesktopResolution(sessionId);
      const dir = String(args.direction || "down").toLowerCase();
      const amount = Math.min(Math.max(Number(args.amount) || 4, 1), 25);
      const hasCoord = args.x !== undefined && args.y !== undefined;
      const sx = hasCoord ? clampCoord(args.x, screenW) : Math.round(screenW / 2);
      const sy = hasCoord ? clampCoord(args.y, screenH) : Math.round(screenH / 2);

      let methodNote = "";
      const cdpRes = await scrollViaCDP({
        x: hasCoord ? sx : undefined,
        y: hasCoord ? sy : undefined,
        direction: dir,
        amount,
        sessionId
      }).catch(() => ({ ok: false }));

      if (cdpRes && cdpRes.ok) {
        const edgeNote = cdpRes.atEdge ? " · sudah mentok ujung" : "";
        const posNote = cdpRes.maxScroll > 0 ? ` · posisi ${cdpRes.scrollPos}/${cdpRes.maxScroll}px` : "";
        methodNote = ` (${cdpRes.movedPx}px via ${cdpRes.method}${posNote}${edgeNote})`;
      } else {
        if (sx !== null && sy !== null) {
          runXdotool(["mousemove", String(sx), String(sy)], sessionId);
        }
        // Button X11: 4=up, 5=down, 6=left, 7=right
        const btn = dir === "up" ? "4" : dir === "left" ? "6" : dir === "right" ? "7" : "5";
        runXdotool(["click", "--repeat", String(amount), "--delay", "40", btn], sessionId);
        methodNote = " (via xdotool)";
      }

      await sleep(350);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        context
      });
      return `✅ Berhasil scroll ${dir} (${amount}x)${methodNote}.\n${info}`;
    }

    // 11. type
    if (action === "type") {
      const text = String(args.text ?? "");
      if (!text) return "❌ Parameter 'text' wajib diisi untuk action='type'.";
      if (args.clear_first) {
        runXdotool(["key", "--clearmodifiers", "ctrl+a", "BackSpace"], sessionId);
        await sleep(80);
      }
      typeTextSafe(text, sessionId);
      if (args.press_enter) {
        await sleep(100);
        runXdotool(["key", "--clearmodifiers", "Return"], sessionId);
      }
      if (args.auto_screenshot === false) {
        return `✅ Berhasil mengetik teks (${text.length} karakter)${args.press_enter ? " + Enter" : ""}.`;
      }
      await sleep(600);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        context
      });
      return `✅ Berhasil mengetik teks (${text.length} karakter)${args.press_enter ? " + Enter" : ""}.\n${info}`;
    }

    // 12. key
    if (action === "key") {
      const key = String(args.key || args.text || "").trim();
      if (!key) {
        return "❌ Parameter 'key' wajib diisi untuk action='key' (contoh: 'Return', 'Tab', 'Escape', 'ctrl+t', 'ctrl+w', 'ctrl+l', 'BackSpace').";
      }
      runXdotool(["key", "--clearmodifiers", key], sessionId);
      if (args.auto_screenshot === false) {
        return `✅ Berhasil menekan tombol '${key}'.`;
      }
      await sleep(600);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        context
      });
      return `✅ Berhasil menekan tombol '${key}'.\n${info}`;
    }

    // 13. wait
    if (action === "wait") {
      const sec = Math.min(Math.max(Number(args.seconds) || 3, 1), 30);
      await sleep(sec * 1000);
      const info = await captureAndInspect({
        sendToChat: Boolean(args.send_to_chat),
        analyzeVisual: args.analyze_visual !== false,
        context
      });
      return `⏳ Selesai menunggu ${sec} detik.\n${info}`;
    }

    return `❌ Action '${action}' tidak dikenal. Gunakan salah satu: start_desktop, stop_desktop, screenshot, open_url, list_tabs, switch_tab, close_tab, click, double_click, right_click, move, drag, scroll, type, key, wait.`;
  } catch (err) {
    return `❌ Gagal menjalankan computer_use (${action}): ${err.message}`;
  }
}

module.exports = { toolComputerUse };
