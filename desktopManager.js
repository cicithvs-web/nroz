/**
 * desktopManager.js — Unified In-Sandbox Virtual Desktop & Browser Manager (v3)
 *
 * Seluruh layanan Komputer Virtual GUI & Browser Chromium kini berjalan 100% DI DALAM
 * container Docker Sandbox milik sesi user (`nroz-sandbox-<sessionId>`):
 *   - DISPLAY=:99 (Xvfb 1280x720x24 + Fluxbox) di dalam container sandbox
 *   - Browser GUI: Chromium dengan profil permanen (`/opt/browser-profile` <-> `sandbox-data/browser-profiles/<sessionId>`)
 *     dan folder unduhan langsung ke `/workspace/Downloads`
 *   - CDP Port `127.0.0.1:9222` di dalam container (langsung diakses `browser-cli` & CLI di terminal!)
 *     + bridge internal container `:9223` + TCP Proxy dinamis di Host `127.0.0.1:9222` untuk `@playwright/mcp`
 *   - `xdg-open` & `$BROWSER` di dalam terminal sandbox otomatis membuka tab di layar noVNC yang sama
 *   - Callback OAuth CLI (`http://localhost:<port>/callback`) 100% satu jaringan `localhost` dengan browser noVNC!
 */

const fs = require("fs");
const net = require("net");
const path = require("path");
const crypto = require("crypto");
const axios = require("axios");
const { execSync, execFileSync } = require("child_process");
const {
  ensureSandbox,
  ensureSandboxAsync,
  execInSandboxAsync,
  getSafeSessionId,
  getSafeContainerName,
  getSessionWorkspace,
  getSessionBrowserProfileDir,
  getSandboxIP
} = require("./sandboxManager.js");
const { checkPortOpen, startWebPreview, stopWebPreview, listActivePreviews } = require("./webPreviewManager.js");
const { checkFeatureReady } = require("./lib/profileGuard");

const DISPLAY_NUM = ":99";
const SCREEN_WIDTH = 1280;
const SCREEN_HEIGHT = 720;
const VNC_PORT = 5999;
const NOVNC_PORT = 6080;
const CDP_PORT = 9222;
const CDP_BRIDGE_PORT = 9223;

// Kompatibilitas konstanta lama
const PROFILE_DIR = path.join(__dirname, "workspace", ".browser-profile");

const desktopInitPromises = new Map(); // safeSessionId -> Promise
let activeDesktopSessionId = "default";
let cdpProxyServer = null;
let cdpProxyListeningPromise = null;

// Cache Set-of-Mark (SoM) elemen interaktif per sesi: sid -> { elements: [...], capturedAt: number }
const somElementsCache = new Map();
const SOM_TTL_MS = 3 * 60 * 1000;

// Cache resolusi layar dinamis per sesi (berubah saat TigerVNC resize=remote dari HP/Laptop)
const desktopResolutionCache = new Map(); // sid -> { width, height, updatedAt }
const RES_TTL_MS = 10_000;

function setCachedResolution(sessionId, width, height) {
  const w = Number(width);
  const h = Number(height);
  if (Number.isFinite(w) && Number.isFinite(h) && w >= 200 && h >= 200) {
    desktopResolutionCache.set(resolveSid(sessionId), { width: Math.round(w), height: Math.round(h), updatedAt: Date.now() });
  }
}

/**
 * Membaca resolusi layar live (:99) untuk container sandbox sesi (mendukung TigerVNC resize=remote).
 */
function getDesktopResolution(sessionId) {
  const sid = resolveSid(sessionId);
  const cached = desktopResolutionCache.get(sid);
  if (cached && Date.now() - cached.updatedAt < RES_TTL_MS) {
    return { width: cached.width, height: cached.height };
  }
  try {
    const out = runDesktopXdotool(["getdisplaygeometry"], { sessionId: sid, timeout: 2000 });
    const m = String(out || "").trim().match(/^(\d+)\s+(\d+)/);
    if (m) {
      const width = Number(m[1]);
      const height = Number(m[2]);
      setCachedResolution(sid, width, height);
      return { width, height };
    }
  } catch (_) {}
  if (cached) return { width: cached.width, height: cached.height };
  return { width: SCREEN_WIDTH, height: SCREEN_HEIGHT };
}

function getSomElementById(sessionId, elementId) {
  const sid = resolveSid(sessionId);
  const entry = somElementsCache.get(sid);
  if (!entry || !Array.isArray(entry.elements)) return null;
  if (Date.now() - entry.capturedAt > SOM_TTL_MS) {
    somElementsCache.delete(sid);
    return null;
  }
  const num = Number(elementId);
  if (!Number.isFinite(num) || num <= 0) return null;
  return entry.elements.find((e) => e.id === num) || null;
}

function invalidateSomCache(sessionId) {
  somElementsCache.delete(resolveSid(sessionId));
}

function setSomCacheForTest(sessionId, elements) {
  somElementsCache.set(resolveSid(sessionId), { elements: elements || [], capturedAt: Date.now() });
}

function resolveSid(sessionIdOrOpts) {
  if (typeof sessionIdOrOpts === "string" && sessionIdOrOpts.trim()) {
    return getSafeSessionId(sessionIdOrOpts);
  }
  if (sessionIdOrOpts && typeof sessionIdOrOpts === "object" && sessionIdOrOpts.sessionId) {
    return getSafeSessionId(sessionIdOrOpts.sessionId);
  }
  return getSafeSessionId(activeDesktopSessionId || "default");
}

function touchDesktopActivity(sessionId) {
  if (sessionId) activeDesktopSessionId = getSafeSessionId(sessionId);
}

function getActiveDesktopSession() {
  return activeDesktopSessionId;
}

function setActiveDesktopSession(sessionId) {
  const next = getSafeSessionId(sessionId || "default");
  const prev = activeDesktopSessionId;
  activeDesktopSessionId = next;
  return { previous: prev, current: next, changed: prev !== next };
}

/**
 * Mengambil atau membuat password VNC unik di dalam folder profil browser sesi
 * (ter-mount ke `/opt/browser-profile/.vnc_token` di dalam container sehingga sinkron 1:1).
 */
function getVncPassword(sessionId) {
  if (process.env.DESKTOP_VNC_PASSWORD) {
    return process.env.DESKTOP_VNC_PASSWORD.trim();
  }
  try {
    const profileDir = getSessionBrowserProfileDir(resolveSid(sessionId));
    const tokenFile = path.join(profileDir, ".vnc_token");
    if (fs.existsSync(tokenFile)) {
      const saved = fs.readFileSync(tokenFile, "utf8").trim();
      if (saved) return saved;
    }
    const token = crypto.randomBytes(6).toString("hex");
    fs.writeFileSync(tokenFile, token, { mode: 0o600 });
    return token;
  } catch (_) {
    return "nrozdesktop";
  }
}

/**
 * Jembatan TCP dinamis di Host `127.0.0.1:9222` -> `<activeContainerIP>:9223` -> Container `127.0.0.1:9222`.
 * Membuat `@playwright/mcp` (`--cdp-endpoint http://127.0.0.1:9222`) otomatis berbicara langsung dengan
 * Chromium GUI yang berjalan di dalam container sandbox milik sesi aktif, tanpa mismatch header `Host`!
 */
async function ensureHostCdpProxy() {
  if (cdpProxyServer && cdpProxyServer.listening) return true;
  if (cdpProxyListeningPromise) return cdpProxyListeningPromise;

  cdpProxyListeningPromise = new Promise((resolve) => {
    const createProxy = () => {
      const srv = net.createServer(async (clientSocket) => {
        clientSocket.pause();
        clientSocket.on("error", () => {});

        try {
          const sid = getSafeSessionId(activeDesktopSessionId || "default");
          await ensureDesktopServices({ startBrowser: true, sessionId: sid, skipProxyEnsure: true });
          const ip = getSandboxIP(sid);
          if (!ip) {
            clientSocket.destroy();
            return;
          }
          const upstream = net.connect(CDP_BRIDGE_PORT, ip, () => {
            clientSocket.pipe(upstream);
            upstream.pipe(clientSocket);
            clientSocket.resume();
          });
          upstream.on("error", () => clientSocket.destroy());
          clientSocket.on("close", () => upstream.destroy());
        } catch (_) {
          clientSocket.destroy();
        }
      });

      srv.once("error", (err) => {
        if (err && err.code === "EADDRINUSE") {
          // Bersihkan sisa proses Chromium Host lama (sebelum migrasi ke v3) yang masih menduduki 127.0.0.1:9222
          try {
            getSessionBrowserProfileDir(activeDesktopSessionId || "default");
            execSync("pkill -TERM -f 'remote-debugging-port=9222' 2>/dev/null || true");
          } catch (_) {}
          setTimeout(() => {
            const retrySrv = net.createServer(srv.listeners("connection")[0]);
            retrySrv.on("error", (e2) => {
              console.warn("[Desktop CDP Proxy] Gagal bind 127.0.0.1:9222:", e2.message);
              resolve(false);
            });
            retrySrv.listen(CDP_PORT, "127.0.0.1", () => {
              cdpProxyServer = retrySrv;
              resolve(true);
            });
            retrySrv.unref();
          }, 450);
          return;
        }
        console.warn("[Desktop CDP Proxy] Error:", err.message);
        resolve(false);
      });

      srv.listen(CDP_PORT, "127.0.0.1", () => {
        cdpProxyServer = srv;
        resolve(true);
      });
      srv.unref();
    };

    createProxy();
  }).finally(() => {
    cdpProxyListeningPromise = null;
  });

  return cdpProxyListeningPromise;
}

/**
 * Memastikan container sandbox sesi + seluruh layanan Virtual Desktop GUI (Xvfb, Fluxbox, x11vnc, noVNC, Chromium)
 * menyala di DALAM container sandbox sesi tersebut.
 */
async function ensureDesktopServices(opts = {}) {
  const ready = checkFeatureReady("desktop");
  if (!ready.ready) {
    throw new Error(ready.reason);
  }

  const startBrowser = opts.startBrowser !== false;
  const sid = resolveSid(opts);
  touchDesktopActivity(sid);

  if (!opts.skipProxyEnsure) {
    await ensureHostCdpProxy();
  }

  const key = `${sid}:${startBrowser ? "full" : "nobrowser"}`;
  if (desktopInitPromises.has(key)) {
    return desktopInitPromises.get(key);
  }

  const p = (async () => {
    // Pastikan token VNC sudah dibuat di host sebelum container membacanya
    const passwd = getVncPassword(sid);
    await ensureSandboxAsync(sid);
    const flag = startBrowser ? "--json" : "--no-browser --json";
    const out = await execInSandboxAsync(sid, `/usr/local/bin/start-sandbox-desktop ${flag}`, {
      timeout: 45_000
    });

    let parsed = {};
    try {
      const lastLine = String(out || "")
        .trim()
        .split("\n")
        .pop();
      parsed = JSON.parse(lastLine);
    } catch (_) {}

    if (parsed.width && parsed.height) {
      setCachedResolution(sid, parsed.width, parsed.height);
    }

    return {
      ok: true,
      sessionId: sid,
      containerName: getSafeContainerName(sid),
      containerIp: getSandboxIP(sid),
      display: DISPLAY_NUM,
      resolution: parsed.resolution || `${SCREEN_WIDTH}x${SCREEN_HEIGHT}`,
      vncPort: VNC_PORT,
      novncPort: NOVNC_PORT,
      cdpPort: CDP_PORT,
      vncPassword: parsed.vncPassword || passwd,
      ...parsed
    };
  })().finally(() => {
    desktopInitPromises.delete(key);
  });

  desktopInitPromises.set(key, p);
  return p;
}

/**
 * Dipanggil oleh `mcpManager.js` tepat sebelum menjalankan tool `browser_*`:
 * Mengarahkan jembatan CDP Host ke sandbox milik `sessionId`, menyalakan browser di sandbox itu,
 * dan memberi tahu apakah sesi berganti sehingga `@playwright/mcp` perlu reconnect ringan.
 */
async function switchActiveCdpSession(sessionId) {
  const { changed, current } = setActiveDesktopSession(sessionId);
  await ensureDesktopServices({ startBrowser: true, sessionId: current });
  return { sessionId: current, switched: changed };
}

/**
 * Mengembalikan URL Cloudflare Tunnel untuk Live Desktop sesi ini jika sedang aktif, atau null.
 */
function getActiveDesktopTunnelUrl(sessionId) {
  const sid = resolveSid(sessionId);
  const ip = getSandboxIP(sid);
  const tunnels = listActivePreviews();
  const hit = tunnels.find(
    (t) =>
      Number(t.port) === NOVNC_PORT &&
      ((t.owner && getSafeSessionId(t.owner) === sid) || (ip && t.targetHost === ip))
  );
  if (!hit || !hit.url) return null;
  const passwd = getVncPassword(sid);
  return `${hit.url}/vnc.html?autoconnect=true&resize=remote&password=${encodeURIComponent(passwd)}`;
}

/**
 * Menyalakan layanan desktop di dalam sandbox sesi + membuka Cloudflare Tunnel ke noVNC container (`:6080`).
 */
async function startDesktopTunnel(durationMinutes = 120, options = {}) {
  const sid = resolveSid(options);
  const info = await ensureDesktopServices({ startBrowser: true, sessionId: sid });
  const baseUrl = await startWebPreview(NOVNC_PORT, durationMinutes, { sessionId: sid });
  const passwd = info.vncPassword || getVncPassword(sid);
  const fullUrl = `${baseUrl}/vnc.html?autoconnect=true&resize=remote&password=${encodeURIComponent(passwd)}`;
  const liveRes = info.resolution || `${SCREEN_WIDTH}x${SCREEN_HEIGHT}`;
  return {
    url: fullUrl,
    baseUrl,
    password: passwd,
    resolution: liveRes,
    durationMinutes,
    sessionId: sid,
    containerName: info.containerName
  };
}

/**
 * Menutup tunnel publik Live Desktop milik sesi (layar, browser, & sesi login di sandbox tetap hidup).
 */
function stopDesktopTunnel(sessionId) {
  const sid = resolveSid(sessionId);
  const ip = getSandboxIP(sid);
  const tunnels = listActivePreviews();
  const hit = tunnels.find(
    (t) =>
      Number(t.port) === NOVNC_PORT &&
      ((t.owner && getSafeSessionId(t.owner) === sid) || (ip && t.targetHost === ip))
  );
  if (hit) {
    return stopWebPreview(NOVNC_PORT, hit.targetHost);
  }
  return ip ? stopWebPreview(NOVNC_PORT, ip) : false;
}

/**
 * Menjalankan xdotool di dalam DISPLAY=:99 milik container sandbox sesi.
 */
function runDesktopXdotool(args, { sessionId, timeout = 5000 } = {}) {
  const sid = resolveSid(sessionId);
  const containerName = ensureSandbox(sid);
  return execFileSync(
    "docker",
    ["exec", "-i", "-e", `DISPLAY=${DISPLAY_NUM}`, containerName, "xdotool", ...args],
    { timeout, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }
  );
}

/**
 * Mengetik teks dengan aman & cepat di dalam container sandbox sesi (xclip + Ctrl+V atau fallback xdotool type).
 */
function typeDesktopTextSafe(text, { sessionId } = {}) {
  const str = String(text ?? "");
  if (!str) return;
  const sid = resolveSid(sessionId);
  const containerName = ensureSandbox(sid);
  const needsClipboard = str.length > 12 || /[^a-zA-Z0-9 .,_-]/.test(str);
  if (needsClipboard) {
    try {
      execFileSync(
        "docker",
        ["exec", "-i", "-e", `DISPLAY=${DISPLAY_NUM}`, containerName, "xclip", "-selection", "clipboard"],
        { input: str, timeout: 3500, stdio: ["pipe", "pipe", "pipe"] }
      );
      runDesktopXdotool(["key", "--clearmodifiers", "ctrl+v"], { sessionId: sid });
      return;
    } catch (_) {}
  }
  runDesktopXdotool(["type", "--clearmodifiers", "--delay", "20", "--", str], {
    sessionId: sid,
    timeout: 15_000
  });
}

/**
 * Membaca koordinat kursor mouse saat ini di DISPLAY=:99 dalam container sandbox sesi.
 */
function getMouseLocation(sessionId) {
  try {
    const out = runDesktopXdotool(["getmouselocation", "--shell"], { sessionId, timeout: 2500 });
    const xMatch = out.match(/^X=(\d+)/m);
    const yMatch = out.match(/^Y=(\d+)/m);
    return {
      x: xMatch ? Number(xMatch[1]) : Math.round(SCREEN_WIDTH / 2),
      y: yMatch ? Number(yMatch[1]) : Math.round(SCREEN_HEIGHT / 2)
    };
  } catch (_) {
    return { x: Math.round(SCREEN_WIDTH / 2), y: Math.round(SCREEN_HEIGHT / 2) };
  }
}

/**
 * Mengambil screenshot layar desktop (1280x720) langsung dari DISPLAY=:99 di dalam container sandbox sesi,
 * lengkap dengan versi ber-grid koordinat untuk analisis Vision AI.
 */
async function captureDesktopScreenshot({ withGrid = true, withSom = true, saveToPath = null, sessionId } = {}) {
  const sid = resolveSid(sessionId);
  await ensureDesktopServices({ startBrowser: true, sessionId: sid });

  const hostWs = getSessionWorkspace(sid);
  const bgDir = path.join(hostWs, ".bg");
  fs.mkdirSync(bgDir, { recursive: true });

  const hostRawPath = path.join(bgDir, ".desktop_raw.png");
  const hostGridPath = path.join(bgDir, ".desktop_grid.png");
  const hostSomPath = path.join(bgDir, ".desktop_som.json");
  const sbRawPath = "/workspace/.bg/.desktop_raw.png";
  const sbGridPath = "/workspace/.bg/.desktop_grid.png";
  const sbSomPath = "/workspace/.bg/.desktop_som.json";

  // Kumpulkan elemen interaktif Set-of-Mark (SoM) dari tab Chromium aktif (best-effort)
  let somElements = [];
  if (withGrid && withSom) {
    try {
      somElements = await collectInteractiveElementsViaCDP(sid);
    } catch (_) {
      somElements = [];
    }
  }
  try {
    fs.writeFileSync(hostSomPath, JSON.stringify(somElements), "utf-8");
  } catch (_) {}

  const captureScript = `
DISPLAY=${DISPLAY_NUM} scrot -o "${sbRawPath}" 2>/dev/null || DISPLAY=${DISPLAY_NUM} import -window root "${sbRawPath}"
eval $(DISPLAY=${DISPLAY_NUM} xdotool getmouselocation --shell 2>/dev/null || echo "X=640 Y=360")
MX=\${X:-640}
MY=\${Y:-360}
read -r DW DH < <(DISPLAY=${DISPLAY_NUM} xdotool getdisplaygeometry 2>/dev/null || echo "${SCREEN_WIDTH} ${SCREEN_HEIGHT}")
DW=\${DW:-${SCREEN_WIDTH}}
DH=\${DH:-${SCREEN_HEIGHT}}
if [ "${withGrid ? "1" : "0"}" = "1" ]; then
  python3 - "${sbRawPath}" "${sbGridPath}" "$MX" "$MY" "${sbSomPath}" <<'PY' || cp -f "${sbRawPath}" "${sbGridPath}"
import json, os, sys
from PIL import Image, ImageDraw

raw_path, grid_path, mx, my, som_path = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
img = Image.open(raw_path).convert("RGBA")
w, h = img.size
overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
draw = ImageDraw.Draw(overlay)

for x in range(100, w, 100):
    draw.line([(x, 0), (x, h)], fill=(0, 180, 255, 55), width=1)
    draw.rectangle([(x - 18, 2), (x + 18, 16)], fill=(0, 0, 0, 175))
    draw.text((x - 14, 3), str(x), fill=(255, 255, 0, 255))

for y in range(100, h, 100):
    draw.line([(0, y), (w, y)], fill=(0, 180, 255, 55), width=1)
    draw.rectangle([(2, y - 7), (32, y + 7)], fill=(0, 0, 0, 175))
    draw.text((4, y - 6), str(y), fill=(255, 255, 0, 255))

# Set-of-Mark (SoM) bounding boxes + numbered badges ala Hermes cua-driver
som_items = []
if os.path.exists(som_path):
    try:
        with open(som_path, "r", encoding="utf-8") as f:
            som_items = json.load(f)
    except Exception:
        som_items = []

for el in som_items:
    try:
        eid = str(el["id"])
        ex, ey, ew, eh = int(el["x"]), int(el["y"]), int(el["w"]), int(el["h"])
        x2, y2 = min(w - 1, ex + ew), min(h - 1, ey + eh)
        draw.rectangle([(ex, ey), (x2, y2)], outline=(255, 110, 0, 210), width=2)
        bw = 10 + 6 * len(eid)
        bx = max(0, min(w - bw - 1, ex))
        by = max(0, ey - 14) if ey >= 14 else min(h - 15, ey)
        draw.rectangle([(bx, by), (bx + bw, by + 14)], fill=(230, 50, 0, 235))
        draw.text((bx + 4, by + 2), eid, fill=(255, 255, 255, 255))
    except Exception:
        pass

draw.ellipse([(mx - 8, my - 8), (mx + 8, my + 8)], outline=(255, 30, 30, 240), width=2)
draw.ellipse([(mx - 2, my - 2), (mx + 2, my + 2)], fill=(255, 30, 30, 255))

out = Image.alpha_composite(img, overlay).convert("RGB")
out.save(grid_path, "PNG")
PY
else
  cp -f "${sbRawPath}" "${sbGridPath}"
fi
printf '{"x":%s,"y":%s,"w":%s,"h":%s}\n' "$MX" "$MY" "$DW" "$DH"
`;

  const out = await execInSandboxAsync(sid, captureScript, { timeout: 15_000 });
  let meta = { x: 640, y: 360, w: SCREEN_WIDTH, h: SCREEN_HEIGHT };
  try {
    const last = String(out || "").trim().split("\n").pop();
    meta = { ...meta, ...JSON.parse(last) };
  } catch (_) {}
  setCachedResolution(sid, meta.w, meta.h);

  if (saveToPath) {
    try {
      fs.mkdirSync(path.dirname(saveToPath), { recursive: true });
      fs.copyFileSync(hostRawPath, saveToPath);
    } catch (_) {}
  }

  const rawBuf = fs.readFileSync(hostRawPath);
  const gridBuf = fs.readFileSync(hostGridPath);

  return {
    rawPath: saveToPath || hostRawPath,
    gridPath: hostGridPath,
    rawBuffer: rawBuf,
    gridBuffer: gridBuf,
    rawBase64: rawBuf.toString("base64"),
    gridBase64: gridBuf.toString("base64"),
    mouseX: meta.x,
    mouseY: meta.y,
    somElements,
    width: meta.w || SCREEN_WIDTH,
    height: meta.h || SCREEN_HEIGHT
  };
}

/**
 * Helper HTTP ke CDP milik container sandbox sesi (`http://<containerIP>:9223/...` dengan Host `127.0.0.1:9222`).
 */
async function cdpRequestForSession(sid, method, pathname, timeout = 3500) {
  const ip = getSandboxIP(sid);
  if (!ip) throw new Error("Container sandbox belum berjalan.");
  return axios({
    method,
    url: `http://${ip}:${CDP_BRIDGE_PORT}${pathname}`,
    headers: { Host: `127.0.0.1:${CDP_PORT}` },
    timeout
  });
}

/**
 * Mengambil daftar tab Chromium yang terbuka di dalam container sandbox sesi.
 */
async function listBrowserTabs(sessionId) {
  const sid = resolveSid(sessionId);
  try {
    const ip = getSandboxIP(sid);
    if (!ip) return [];
    const res = await cdpRequestForSession(sid, "GET", "/json/list", 2500);
    if (!Array.isArray(res.data)) return [];
    return res.data
      .filter((t) => t.type === "page" && !String(t.url || "").startsWith("devtools://"))
      .map((t, idx) => ({
        index: idx + 1,
        id: t.id,
        title: t.title || "(Tanpa Judul)",
        url: t.url || "",
        webSocketDebuggerUrl: t.webSocketDebuggerUrl
          ? String(t.webSocketDebuggerUrl).replace(`127.0.0.1:${CDP_PORT}`, `${ip}:${CDP_BRIDGE_PORT}`)
          : null
      }));
  } catch (_) {
    return [];
  }
}

/**
 * Membuka URL di Chromium GUI dalam container sandbox sesi (tab aktif atau tab baru).
 */
async function openBrowserUrl(targetUrl, { newTab = false, sessionId } = {}) {
  const sid = resolveSid(sessionId);
  await ensureDesktopServices({ startBrowser: true, sessionId: sid });
  let url = String(targetUrl || "").trim();
  if (!/^https?:\/\//i.test(url) && !url.startsWith("about:") && !url.startsWith("file://")) {
    url = `https://${url}`;
  }

  const tabs = await listBrowserTabs(sid);
  try {
    const res = await cdpRequestForSession(sid, "PUT", `/json/new?${encodeURIComponent(url)}`, 4500);
    if (res.data && res.data.id) {
      await cdpRequestForSession(sid, "GET", `/json/activate/${res.data.id}`, 2500).catch(() => {});
      if (!newTab && tabs.length > 0 && tabs[0].id !== res.data.id) {
        await cdpRequestForSession(sid, "GET", `/json/close/${tabs[0].id}`, 2500).catch(() => {});
      } else if (newTab && tabs.length === 1 && tabs[0].url === "about:blank") {
        await cdpRequestForSession(sid, "GET", `/json/close/${tabs[0].id}`, 2500).catch(() => {});
      }
      return { ok: true, url, tabCount: (await listBrowserTabs(sid)).length };
    }
  } catch (_) {}

  // Fallback via browser-cli di dalam container
  await execInSandboxAsync(
    sid,
    `/usr/local/bin/browser-cli open ${JSON.stringify(url)}${newTab ? " --new-tab" : ""}`,
    { timeout: 10_000 }
  );
  return { ok: true, url, tabCount: (await listBrowserTabs(sid)).length };
}

/**
 * Mengaktifkan tab berdasarkan nomor urut (1-based), ID tab, atau kata kunci di sandbox sesi.
 */
async function activateBrowserTab(target, sessionId) {
  const sid = resolveSid(sessionId);
  const tabs = await listBrowserTabs(sid);
  if (tabs.length === 0) return { ok: false, error: "Tidak ada tab browser yang terbuka." };
  const idx = Number(target);
  const found =
    Number.isInteger(idx) && idx >= 1 && idx <= tabs.length
      ? tabs[idx - 1]
      : tabs.find(
          (t) =>
            t.id === String(target) ||
            t.url.toLowerCase().includes(String(target).toLowerCase()) ||
            t.title.toLowerCase().includes(String(target).toLowerCase())
        );
  if (!found) {
    return { ok: false, error: `Tab '${target}' tidak ditemukan (total ${tabs.length} tab).` };
  }
  await cdpRequestForSession(sid, "GET", `/json/activate/${found.id}`, 2500);
  return { ok: true, tab: found, tabs };
}

/**
 * Menutup tab berdasarkan nomor urut (1-based) atau ID tab di sandbox sesi.
 */
async function closeBrowserTab(target, sessionId) {
  const sid = resolveSid(sessionId);
  const tabs = await listBrowserTabs(sid);
  if (tabs.length === 0) return { ok: false, error: "Tidak ada tab browser yang terbuka." };
  const idx = Number(target);
  const found =
    Number.isInteger(idx) && idx >= 1 && idx <= tabs.length
      ? tabs[idx - 1]
      : tabs.find((t) => t.id === String(target)) || tabs[0];
  await cdpRequestForSession(sid, "GET", `/json/close/${found.id}`, 2500);
  return { ok: true, closed: found, remaining: (await listBrowserTabs(sid)).length };
}

/**
 * Mencari koordinat layar (X, Y) dari elemen web berdasarkan teks/labelnya via CDP WebSocket container sesi.
 */
/**
 * Mengindeks seluruh elemen interaktif yang terlihat di viewport tab Chromium aktif
 * dalam koordinat layar absolut (Set-of-Mark / SoM ala Hermes cua-driver).
 */
async function collectInteractiveElementsViaCDP(sessionId, maxElements = 60) {
  const sid = resolveSid(sessionId);
  const tabs = await listBrowserTabs(sid);
  if (tabs.length === 0 || !tabs[0].webSocketDebuggerUrl) {
    somElementsCache.set(sid, { elements: [], capturedAt: Date.now() });
    return [];
  }

  const wsUrl = tabs[0].webSocketDebuggerUrl;
  const expression = `(() => {
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const chromeTopOffset = Math.max(0, (window.outerHeight || vh) - vh);
    const chromeLeftOffset = Math.max(0, (window.outerWidth || vw) - vw);
    const selectors = 'button, a[href], input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"], [contenteditable="true"], summary, label[for]';
    const rawNodes = Array.from(document.querySelectorAll(selectors));
    const items = [];
    for (const el of rawNodes) {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0 || style.pointerEvents === 'none') continue;
      const r = el.getBoundingClientRect();
      if (r.width < 6 || r.height < 6) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > vh || r.left > vw) continue;
      const cx = Math.round((window.screenX || 0) + chromeLeftOffset + r.left + r.width / 2);
      const cy = Math.round((window.screenY || 0) + chromeTopOffset + r.top + r.height / 2);
      if (cx < 0 || cy < 0 || cx > 1280 || cy > 720) continue;
      const sx = Math.max(0, Math.round((window.screenX || 0) + chromeLeftOffset + r.left));
      const sy = Math.max(0, Math.round((window.screenY || 0) + chromeTopOffset + r.top));
      const label = (
        el.getAttribute('aria-label') ||
        el.innerText ||
        el.getAttribute('placeholder') ||
        el.value ||
        el.getAttribute('title') ||
        el.getAttribute('name') ||
        ''
      ).replace(/\\s+/g, ' ').trim().slice(0, 60);
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role') || '';
      const typeAttr = el.getAttribute('type') || '';
      const kind = tag === 'input' && typeAttr ? 'input:' + typeAttr : (role || tag);
      // Hindari duplikasi koordinat pusat yang hampir identik (< 10px)
      if (items.some((p) => Math.abs(p.cx - cx) < 10 && Math.abs(p.cy - cy) < 10)) continue;
      items.push({ kind, label, x: sx, y: sy, w: Math.round(r.width), h: Math.round(r.height), cx, cy });
    }
    items.sort((a, b) => (Math.abs(a.cy - b.cy) > 12 ? a.cy - b.cy : a.cx - b.cx));
    return items.slice(0, ${Math.min(Math.max(Number(maxElements) || 60, 10), 100)}).map((it, idx) => ({ id: idx + 1, ...it }));
  })()`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (arr) => {
      if (!settled) {
        settled = true;
        const clean = Array.isArray(arr) ? arr : [];
        somElementsCache.set(sid, { elements: clean, capturedAt: Date.now() });
        resolve(clean);
      }
    };
    const timer = setTimeout(() => finish([]), 2500);
    try {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression, returnByValue: true }
          })
        );
      };
      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(String(ev.data || "{}"));
          if (data.id === 1) {
            clearTimeout(timer);
            try { ws.close(); } catch (_) {}
            finish(data.result?.result?.value || []);
          }
        } catch (_) {}
      };
      ws.onerror = () => {
        clearTimeout(timer);
        finish([]);
      };
    } catch (_) {
      clearTimeout(timer);
      finish([]);
    }
  });
}

async function findElementByTextViaCDP(searchText, sessionId) {
  const sid = resolveSid(sessionId);
  touchDesktopActivity(sid);
  const query = String(searchText || "").trim();
  if (!query) return { found: false, error: "Teks pencarian kosong." };

  const tabs = await listBrowserTabs(sid);
  if (tabs.length === 0 || !tabs[0].webSocketDebuggerUrl) {
    return { found: false, error: "Tidak ada tab browser aktif yang bisa diperiksa." };
  }

  const wsUrl = tabs[0].webSocketDebuggerUrl;
  const expression = `(() => {
    const q = ${JSON.stringify(query.toLowerCase())};
    const isVisible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    };
    const getText = (el) => {
      return [
        el.innerText,
        el.value,
        el.getAttribute && el.getAttribute('placeholder'),
        el.getAttribute && el.getAttribute('aria-label'),
        el.getAttribute && el.getAttribute('title'),
        el.getAttribute && el.getAttribute('name'),
        el.id
      ].filter(Boolean).map((s) => String(s).trim()).join(' | ');
    };
    const selectors = 'button, a, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], label, summary, h1, h2, h3, span, div';
    const all = Array.from(document.querySelectorAll(selectors)).filter(isVisible);
    let best = null;
    let bestScore = -1;
    for (const el of all) {
      const raw = (el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
      const low = raw.toLowerCase();
      if (!low) continue;
      let score = -1;
      if (low === q) score = 100;
      else if (low.startsWith(q)) score = 80 - Math.min(30, low.length - q.length);
      else if (low.includes(q)) score = 60 - Math.min(40, low.length - q.length);
      if (score > 0) {
        const tag = el.tagName.toLowerCase();
        if (['button', 'a', 'input', 'textarea', 'select', 'label'].includes(tag) || el.getAttribute('role') === 'button') {
          score += 15;
        }
        if (score > bestScore) {
          bestScore = score;
          best = el;
        }
      }
    }
    if (!best) return { found: false };
    best.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const rect = best.getBoundingClientRect();
    const chromeTopOffset = Math.max(0, window.outerHeight - window.innerHeight);
    const chromeLeftOffset = Math.max(0, window.outerWidth - window.innerWidth);
    const screenX = Math.round((window.screenX || 0) + chromeLeftOffset + rect.left + rect.width / 2);
    const screenY = Math.round((window.screenY || 0) + chromeTopOffset + rect.top + rect.height / 2);
    return {
      found: true,
      x: screenX,
      y: screenY,
      tag: best.tagName.toLowerCase(),
      matchedText: getText(best).slice(0, 100)
    };
  })()`;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (!settled) {
        settled = true;
        resolve(val);
      }
    };
    const timer = setTimeout(() => finish({ found: false, error: "Timeout menghubungi CDP tab." }), 4500);
    try {
      const ws = new WebSocket(wsUrl);
      ws.onopen = () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: { expression, returnByValue: true, awaitPromise: true }
          })
        );
      };
      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          if (msg.id === 1) {
            clearTimeout(timer);
            try { ws.close(); } catch (_) {}
            const val = msg.result?.result?.value;
            finish(val && typeof val === "object" ? val : { found: false, error: "Elemen tidak ditemukan." });
          }
        } catch (err) {
          clearTimeout(timer);
          try { ws.close(); } catch (_) {}
          finish({ found: false, error: err.message });
        }
      };
      ws.onerror = (err) => {
        clearTimeout(timer);
        finish({ found: false, error: err?.message || "WebSocket error" });
      };
    } catch (err) {
      clearTimeout(timer);
      finish({ found: false, error: err.message });
    }
  });
}

/**
 * Scroll halaman / modal Chromium aktif lewat CDP (`Input.dispatchMouseEvent` mouseWheel)
 * dengan fallback cerdas ke `element.scrollBy()` pada container scrollable/modal terdekat di (x, y).
 */
async function scrollViaCDP({ x, y, direction = "down", amount = 4, sessionId } = {}) {
  const sid = resolveSid(sessionId);
  touchDesktopActivity(sid);

  const tabs = await listBrowserTabs(sid);
  if (tabs.length === 0 || !tabs[0].webSocketDebuggerUrl) {
    return { ok: false, error: "Tidak ada tab browser aktif." };
  }

  const dir = String(direction || "down").toLowerCase();
  const steps = Math.min(Math.max(Math.round(Number(amount) || 4), 1), 25);
  const deltaPerStep = 120;
  const totalDeltaY = dir === "up" ? -steps * deltaPerStep : dir === "down" ? steps * deltaPerStep : 0;
  const totalDeltaX = dir === "left" ? -steps * deltaPerStep : dir === "right" ? steps * deltaPerStep : 0;
  const hasExplicitCoord = x !== undefined && x !== null && y !== undefined && y !== null && Number.isFinite(Number(x)) && Number.isFinite(Number(y));
  const rawX = hasExplicitCoord ? Number(x) : null;
  const rawY = hasExplicitCoord ? Number(y) : null;

  const wsUrl = tabs[0].webSocketDebuggerUrl;

  return new Promise((resolve) => {
    let settled = false;
    let nextId = 1;
    const pending = new Map();
    let ws = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const [, p] of pending) p.reject(new Error("CDP closed"));
      pending.clear();
      try { if (ws) ws.close(); } catch (_) {}
      resolve(val);
    };

    const timer = setTimeout(() => finish({ ok: false, error: "Timeout CDP scroll." }), 5500);

    const call = (method, params = {}) =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { resolve: res, reject: rej });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const evalJs = async (expression) => {
      const r = await call("Runtime.evaluate", { expression, returnByValue: true });
      return r?.result?.value;
    };

    const probeExpr = (applyDomDelta) => `(() => {
      const isVert = ${JSON.stringify(dir === "up" || dir === "down")};
      const hasExplicit = ${JSON.stringify(hasExplicitCoord)};
      const rawX = ${JSON.stringify(rawX)};
      const rawY = ${JSON.stringify(rawY)};
      const chromeTop = Math.max(0, (window.outerHeight || window.innerHeight) - window.innerHeight);
      const chromeLeft = Math.max(0, (window.outerWidth || window.innerWidth) - window.innerWidth);
      let vpX = hasExplicit ? Math.round(rawX - (window.screenX || 0) - chromeLeft) : Math.round(window.innerWidth / 2);
      let vpY = hasExplicit ? Math.round(rawY - (window.screenY || 0) - chromeTop) : Math.round(window.innerHeight / 2);
      vpX = Math.max(8, Math.min(Math.max(8, window.innerWidth - 8), vpX));
      vpY = Math.max(8, Math.min(Math.max(8, window.innerHeight - 8), vpY));

      const isScrollable = (el) => {
        if (!el || el === document || el === window) return false;
        const st = window.getComputedStyle(el);
        const ov = isVert ? st.overflowY : st.overflowX;
        if (ov === 'hidden' || ov === 'clip') return false;
        const diff = isVert ? (el.scrollHeight - el.clientHeight) : (el.scrollWidth - el.clientWidth);
        return diff > 4;
      };

      const deepElementAt = (px, py) => {
        let el = document.elementFromPoint(px, py);
        let guard = 0;
        while (el && el.shadowRoot && guard++ < 8) {
          const inner = el.shadowRoot.elementFromPoint(px, py);
          if (!inner || inner === el) break;
          el = inner;
        }
        return el;
      };

      const findScrollableFrom = (startEl) => {
        let cur = startEl;
        let guard = 0;
        while (cur && guard++ < 40) {
          if (isScrollable(cur)) return cur;
          if (cur.parentElement) {
            cur = cur.parentElement;
          } else {
            const root = cur.getRootNode && cur.getRootNode();
            cur = root && root.host ? root.host : null;
          }
        }
        return null;
      };

      let target = findScrollableFrom(deepElementAt(vpX, vpY));
      if (!target && !hasExplicit) {
        const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [aria-modal="true"], dialog, .modal, .mdc-dialog__surface'));
        for (let i = dialogs.length - 1; i >= 0; i--) {
          const r = dialogs[i].getBoundingClientRect();
          if (r.width < 120 || r.height < 120) continue;
          const inner = Array.from(dialogs[i].querySelectorAll('*')).find(isScrollable) || (isScrollable(dialogs[i]) ? dialogs[i] : null);
          if (inner) {
            target = inner;
            const ir = inner.getBoundingClientRect();
            vpX = Math.max(8, Math.min(window.innerWidth - 8, Math.round(ir.left + ir.width / 2)));
            vpY = Math.max(8, Math.min(window.innerHeight - 8, Math.round(ir.top + ir.height / 2)));
            break;
          }
        }
      }
      if (!target) target = document.scrollingElement || document.documentElement || document.body;

      const readState = (el) => {
        const pos = Math.round(isVert ? (el.scrollTop || 0) : (el.scrollLeft || 0));
        const max = Math.max(0, Math.round(isVert ? ((el.scrollHeight || 0) - (el.clientHeight || 0)) : ((el.scrollWidth || 0) - (el.clientWidth || 0))));
        return { pos, max };
      };

      const before = readState(target);
      if (${applyDomDelta ? "true" : "false"}) {
        try {
          target.scrollBy({ left: ${totalDeltaX}, top: ${totalDeltaY}, behavior: 'instant' });
        } catch (_) {
          if (isVert) target.scrollTop += ${totalDeltaY};
          else target.scrollLeft += ${totalDeltaX};
        }
      }
      const after = readState(target);
      return {
        vpX,
        vpY,
        beforePos: before.pos,
        pos: after.pos,
        max: after.max,
        tag: (target.tagName || 'document').toLowerCase()
      };
    })()`;

    try {
      ws = new WebSocket(wsUrl);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data || "{}"));
          if (msg.id && pending.has(msg.id)) {
            const p = pending.get(msg.id);
            pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || "CDP error"));
            else p.resolve(msg.result);
          }
        } catch (_) {}
      };
      ws.onerror = (err) => finish({ ok: false, error: err?.message || "WebSocket error" });
      ws.onopen = async () => {
        try {
          const pre = (await evalJs(probeExpr(false))) || { vpX: 640, vpY: 360, pos: 0, max: 0 };

          // Kirim mouseWheel bertahap agar smooth & memicu lazy-load/React/modal scroll
          const chunks = Math.min(steps, 10);
          const chunkX = Math.round(totalDeltaX / chunks);
          const chunkY = Math.round(totalDeltaY / chunks);
          for (let i = 0; i < chunks; i++) {
            await call("Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x: pre.vpX,
              y: pre.vpY,
              deltaX: chunkX,
              deltaY: chunkY
            });
          }

          await new Promise((r) => setTimeout(r, 140));
          const post = (await evalJs(probeExpr(false))) || pre;
          let movedPx = Math.abs((post.pos || 0) - (pre.pos || 0));
          let finalState = post;
          let method = "cdp_wheel";

          // Jika mouseWheel tidak menggeser (mis. event wheel dicegat atau container modal), pakai DOM scrollBy langsung
          if (movedPx === 0 && (post.max || 0) > 0) {
            const domRes = (await evalJs(probeExpr(true))) || post;
            const domMoved = Math.abs((domRes.pos || 0) - (domRes.beforePos || 0));
            if (domMoved > 0) {
              movedPx = domMoved;
              finalState = domRes;
              method = "cdp_dom_scroll";
            }
          }

          const pos = finalState.pos || 0;
          const max = finalState.max || 0;
          const atEdge =
            max > 0 &&
            ((dir === "down" || dir === "right") ? pos >= max - 2 : pos <= 2);

          finish({
            ok: true,
            method,
            movedPx,
            scrollPos: pos,
            maxScroll: max,
            atEdge,
            vpX: pre.vpX,
            vpY: pre.vpY
          });
        } catch (err) {
          finish({ ok: false, error: err.message });
        }
      };
    } catch (err) {
      finish({ ok: false, error: err.message });
    }
  });
}

async function checkSmartSleep() {
  // Browser kini berjalan terisolasi per container sandbox; biarkan sesi login hidup 24/7.
}

/**
 * Status ringkas layanan Unified Virtual Desktop milik sesi.
 */
async function getDesktopStatus(sessionId) {
  const sid = resolveSid(sessionId);
  const ip = getSandboxIP(sid);
  const novncUp = ip ? await checkPortOpen(ip, NOVNC_PORT) : false;
  const browserUp = ip ? await checkPortOpen(ip, CDP_BRIDGE_PORT) : false;
  const tunnelUrl = getActiveDesktopTunnelUrl(sid);
  const tabs = browserUp ? await listBrowserTabs(sid) : [];
  const res = novncUp || browserUp ? getDesktopResolution(sid) : { width: SCREEN_WIDTH, height: SCREEN_HEIGHT };
  return {
    sessionId: sid,
    containerName: getSafeContainerName(sid),
    unifiedSandbox: true,
    displayUp: novncUp || browserUp,
    vncUp: novncUp,
    novncUp,
    browserUp,
    tunnelUrl,
    resolution: `${res.width}x${res.height}`,
    tabs
  };
}

module.exports = {
  DISPLAY_NUM,
  SCREEN_WIDTH,
  SCREEN_HEIGHT,
  VNC_PORT,
  NOVNC_PORT,
  CDP_PORT,
  CDP_BRIDGE_PORT,
  PROFILE_DIR,
  ensureHostCdpProxy,
  ensureDesktopServices,
  switchActiveCdpSession,
  getActiveDesktopSession,
  setActiveDesktopSession,
  startDesktopTunnel,
  stopDesktopTunnel,
  getActiveDesktopTunnelUrl,
  captureDesktopScreenshot,
  runDesktopXdotool,
  typeDesktopTextSafe,
  getMouseLocation,
  getDesktopResolution,
  listBrowserTabs,
  openBrowserUrl,
  activateBrowserTab,
  closeBrowserTab,
  findElementByTextViaCDP,
  scrollViaCDP,
  collectInteractiveElementsViaCDP,
  getSomElementById,
  invalidateSomCache,
  setSomCacheForTest,
  touchDesktopActivity,
  checkSmartSleep,
  getDesktopStatus
};
