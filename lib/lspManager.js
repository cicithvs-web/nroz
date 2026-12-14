/**
 * lib/lspManager.js — Multi-Language Stateful LSP Client & Process Pool
 *
 * Fitur:
 * - Menjalankan daemon LSP persisten via JSON-RPC 2.0 (`stdio`) langsung di dalam Docker sandbox
 *   (`docker exec -i`) saat container aktif, atau di host bila server tersedia lokal.
 * - Multi-bahasa bawaan:
 *     • TypeScript / JavaScript : `/usr/bin/tsc --lsp -stdio` (TypeScript 7 native Go LSP) atau `typescript-language-server`
 *     • Python                  : `/opt/shared/npm/bin/pyright-langserver --stdio` atau `basedpyright-langserver`
 *     • Go (siap pakai/ekstensi): `gopls serve`
 *     • Rust (siap pakai)       : `rust-analyzer`
 *   Plus ekstensi bebas lewat file konfigurasi `lsp_servers.json` atau env `NROZ_LSP_CONFIG`.
 * - Lazy-spawn per `(sessionId, langId, projectRoot)`, LRU cap (`NROZ_LSP_MAX_CLIENTS`, default 12),
 *   dan auto-shutdown idle (`NROZ_LSP_IDLE_MS`, default 8 menit) agar hemat RAM di VPS multi-container.
 * - Sinkronisasi dokumen live (`didOpen` / `didChange` / `didSave` / `didClose` / `didChangeWatchedFiles`)
 *   sehingga edit file via `write`/`edit`/`apply_patch` langsung terlihat oleh type-checker stateful.
 */

const fs = require("fs");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const { pathToFileURL, fileURLToPath } = require("url");
const {
  SHARED_PACKAGES_DIR,
  getSafeSessionId,
  getSessionWorkspace,
  getSafeContainerName,
  isSandboxRunning
} = require("../sandboxManager.js");
const { toSandboxPath } = require("../tools/common");

const DEFAULT_IDLE_MS = Number(process.env.NROZ_LSP_IDLE_MS) || 8 * 60 * 1000;
const MAX_ACTIVE_CLIENTS = Math.max(2, Number(process.env.NROZ_LSP_MAX_CLIENTS) || 12);
const REQUEST_TIMEOUT_MS = Number(process.env.NROZ_LSP_TIMEOUT_MS) || 15_000;
const CMD_PROBE_TTL_MS = 60_000;

const BUILTIN_LSP_SERVERS = {
  typescript: {
    id: "typescript",
    label: "TypeScript/JS LSP",
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    languageIdFor(ext) {
      const e = String(ext || "").toLowerCase();
      if (e === ".tsx") return "typescriptreact";
      if (e === ".jsx") return "javascriptreact";
      if (e === ".js" || e === ".mjs" || e === ".cjs") return "javascript";
      return "typescript";
    },
    rootMarkers: ["tsconfig.json", "jsconfig.json", "package.json", ".git"],
    sandboxCommands: [
      { command: "/usr/bin/tsc", args: ["--lsp", "-stdio"] },
      { command: "/opt/shared/npm/bin/typescript-language-server", args: ["--stdio"] },
      { command: "typescript-language-server", args: ["--stdio"] }
    ],
    hostCommands: [
      { command: "typescript-language-server", args: ["--stdio"] }
    ],
    env: {
      NODE_PATH: "/opt/shared/npm/lib/node_modules:/usr/local/lib/node_modules:/usr/lib/node_modules"
    }
  },
  python: {
    id: "python",
    label: "Python LSP (Pyright)",
    extensions: [".py", ".pyi"],
    languageIdFor: () => "python",
    rootMarkers: ["pyrightconfig.json", "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", ".git"],
    sandboxCommands: [
      { command: "/opt/shared/npm/bin/pyright-langserver", args: ["--stdio"] },
      { command: "/opt/shared/pyuser/bin/basedpyright-langserver", args: ["--stdio"] },
      { command: "basedpyright-langserver", args: ["--stdio"] },
      { command: "pyright-langserver", args: ["--stdio"] }
    ],
    hostCommands: [
      { command: path.join(SHARED_PACKAGES_DIR, "npm", "bin", "pyright-langserver"), args: ["--stdio"] },
      { command: "basedpyright-langserver", args: ["--stdio"] },
      { command: "pyright-langserver", args: ["--stdio"] }
    ],
    env: {
      PYTHONPATH: "/opt/shared/pyuser/lib/python3.12/site-packages"
    }
  },
  go: {
    id: "go",
    label: "Go LSP (gopls)",
    extensions: [".go"],
    languageIdFor: () => "go",
    rootMarkers: ["go.work", "go.mod", ".git"],
    sandboxCommands: [
      { command: "/opt/shared/bin/gopls", args: ["serve"] },
      { command: "/usr/local/go/bin/gopls", args: ["serve"] },
      { command: "/root/go/bin/gopls", args: ["serve"] },
      { command: "gopls", args: ["serve"] }
    ],
    hostCommands: [
      { command: "gopls", args: ["serve"] }
    ]
  },
  rust: {
    id: "rust",
    label: "Rust LSP (rust-analyzer)",
    extensions: [".rs"],
    languageIdFor: () => "rust",
    rootMarkers: ["Cargo.toml", ".git"],
    sandboxCommands: [
      { command: "/opt/shared/bin/rust-analyzer", args: [] },
      { command: "/root/.cargo/bin/rust-analyzer", args: [] },
      { command: "rust-analyzer", args: [] }
    ],
    hostCommands: [
      { command: "rust-analyzer", args: [] }
    ]
  }
};

// Cache konfigurasi tambahan dari lsp_servers.json / NROZ_LSP_CONFIG
let cachedExtraConfig = { path: null, mtimeMs: -1, servers: {} };

function resolveConfigFilePath() {
  const custom = String(process.env.NROZ_LSP_CONFIG || "").trim();
  if (custom) return path.resolve(custom);
  return path.join(__dirname, "..", "lsp_servers.json");
}

function loadExtraLspServers() {
  const cfgPath = resolveConfigFilePath();
  if (!fs.existsSync(cfgPath)) {
    cachedExtraConfig = { path: cfgPath, mtimeMs: -1, servers: {} };
    return {};
  }
  try {
    const st = fs.statSync(cfgPath);
    if (cachedExtraConfig.path === cfgPath && cachedExtraConfig.mtimeMs === st.mtimeMs) {
      return cachedExtraConfig.servers;
    }
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf-8"));
    const src = raw && typeof raw === "object" ? (raw.servers && typeof raw.servers === "object" ? raw.servers : raw) : {};
    const out = {};
    for (const [id, entry] of Object.entries(src)) {
      if (!entry || typeof entry !== "object") continue;
      const exts = Array.isArray(entry.extensions)
        ? entry.extensions.map((e) => (String(e).startsWith(".") ? String(e).toLowerCase() : `.${String(e).toLowerCase()}`))
        : [];
      const cmdObj =
        typeof entry.command === "string" && entry.command.trim()
          ? [{ command: entry.command.trim(), args: Array.isArray(entry.args) ? entry.args.map(String) : [] }]
          : Array.isArray(entry.commands)
          ? entry.commands.filter((c) => c && typeof c.command === "string")
          : [];
      if (exts.length === 0 && !BUILTIN_LSP_SERVERS[id]) continue;
      const base = BUILTIN_LSP_SERVERS[id] || {};
      const langIdConst = typeof entry.languageId === "string" ? entry.languageId : id;
      out[id] = {
        ...base,
        id,
        label: entry.label || base.label || `${id} LSP`,
        extensions: exts.length > 0 ? exts : base.extensions || [],
        languageIdFor: base.languageIdFor || (() => langIdConst),
        rootMarkers: Array.isArray(entry.rootMarkers) ? entry.rootMarkers : base.rootMarkers || [".git"],
        sandboxCommands: cmdObj.length > 0 ? [...cmdObj, ...(base.sandboxCommands || [])] : base.sandboxCommands || [],
        hostCommands: cmdObj.length > 0 ? [...cmdObj, ...(base.hostCommands || [])] : base.hostCommands || [],
        env: { ...(base.env || {}), ...(entry.env || {}) },
        initializationOptions: entry.initializationOptions || base.initializationOptions || undefined
      };
    }
    cachedExtraConfig = { path: cfgPath, mtimeMs: st.mtimeMs, servers: out };
    return out;
  } catch (err) {
    console.warn(`[LSP] Gagal memuat konfigurasi ${cfgPath}:`, err.message);
    return {};
  }
}

function getAllLspServerConfigs() {
  const extra = loadExtraLspServers();
  return { ...BUILTIN_LSP_SERVERS, ...extra };
}

function detectLanguageForFile(filePath) {
  if (!filePath) return null;
  const ext = path.extname(filePath).toLowerCase();
  if (!ext) return null;
  const all = getAllLspServerConfigs();
  for (const cfg of Object.values(all)) {
    if (Array.isArray(cfg.extensions) && cfg.extensions.includes(ext)) {
      return cfg;
    }
  }
  return null;
}

function inferLspProjectRoot(hostFilePath, wsRoot, rootMarkers = []) {
  let startDir = hostFilePath;
  try {
    if (!fs.statSync(hostFilePath).isDirectory()) {
      startDir = path.dirname(hostFilePath);
    }
  } catch (_) {
    startDir = path.dirname(hostFilePath);
  }
  const stop = wsRoot ? path.resolve(wsRoot) : startDir;
  let cur = path.resolve(startDir);
  while (true) {
    for (const marker of rootMarkers) {
      if (fs.existsSync(path.join(cur, marker))) return cur;
    }
    if (cur === stop || path.dirname(cur) === cur) break;
    cur = path.dirname(cur);
  }
  if (wsRoot) {
    const workDir = path.join(path.resolve(wsRoot), "work");
    if (startDir === workDir || startDir.startsWith(workDir + path.sep)) return workDir;
    return path.resolve(wsRoot);
  }
  return startDir;
}

// Cache probe ketersediaan binary LSP: `${scope}::${langId}` -> { cmd, checkedAt }
const commandProbeCache = new Map();

function resolveAvailableCommand(langCfg, { inSandbox, containerName }) {
  const scope = inSandbox ? `sb:${containerName}` : "host";
  const cacheKey = `${scope}::${langCfg.id}`;
  const cached = commandProbeCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < CMD_PROBE_TTL_MS) {
    return cached.cmd;
  }

  const candidates = inSandbox ? langCfg.sandboxCommands || [] : langCfg.hostCommands || [];
  let chosen = null;

  if (inSandbox && containerName) {
    if (candidates.length > 0) {
      const checkScript = candidates
        .map((c, i) => {
          const esc = c.command.replace(/'/g, "'\\''");
          return `if [ -x '${esc}' ] || command -v '${esc}' >/dev/null 2>&1; then echo ${i}; exit 0; fi`;
        })
        .join("; ");
      try {
        const out = execFileSync("docker", ["exec", containerName, "bash", "-c", checkScript], {
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 4000
        }).trim();
        const idx = Number(out);
        if (Number.isInteger(idx) && candidates[idx]) {
          chosen = candidates[idx];
        }
      } catch (_) {}
    }
  } else {
    for (const c of candidates) {
      if (path.isAbsolute(c.command)) {
        if (fs.existsSync(c.command)) {
          chosen = c;
          break;
        }
      } else {
        try {
          execFileSync("which", [c.command], { stdio: "pipe", timeout: 2000 });
          chosen = c;
          break;
        } catch (_) {}
      }
    }
  }

  commandProbeCache.set(cacheKey, { cmd: chosen, checkedAt: Date.now() });
  return chosen;
}

function clearCommandProbeCache() {
  commandProbeCache.clear();
}

// ============================================================
// LSP CLIENT (STATEFUL JSON-RPC 2.0 OVER STDIO / DOCKER EXEC)
// ============================================================

class LspClient {
  constructor({ key, sessionId, langCfg, rootHostPath, inSandbox, containerName, resolvedCmd }) {
    this.key = key;
    this.sessionId = sessionId;
    this.safeSessionId = getSafeSessionId(sessionId);
    this.hostWs = path.resolve(getSessionWorkspace(sessionId));
    this.langCfg = langCfg;
    this.rootHostPath = path.resolve(rootHostPath);
    this.inSandbox = Boolean(inSandbox);
    this.containerName = containerName || null;
    this.resolvedCmd = resolvedCmd;

    this.proc = null;
    this.pid = null;
    this.initialized = false;
    this.closing = false;
    this.dead = false;
    this.capabilities = {};
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.readBuf = Buffer.alloc(0);

    this.openDocs = new Map(); // uri -> { version, text, mtimeMs, size, hostPath, updatedAt }
    this.diagnosticsByUri = new Map(); // uri -> { diagnostics, receivedAt, version }
    this.diagWaiters = new Map(); // uri -> Set<{ resolve, minTime }>
    this.lastWorkspaceMutationAt = 0;

    this.startedAt = Date.now();
    this.lastUsedAt = Date.now();
    this.initPromise = null;
    this.stderrTail = "";
  }

  touch() {
    this.lastUsedAt = Date.now();
  }

  toLspPath(hostFilePath) {
    const resolved = path.resolve(hostFilePath);
    if (!this.inSandbox) return resolved;
    if (resolved === this.hostWs) return "/workspace";
    if (resolved.startsWith(this.hostWs + path.sep)) {
      const rel = resolved.slice(this.hostWs.length).split(path.sep).join("/");
      return `/workspace${rel}`;
    }
    return resolved.split(path.sep).join("/");
  }

  toLspUri(hostFilePath) {
    return pathToFileURL(this.toLspPath(hostFilePath)).href;
  }

  fromLspUri(uri) {
    let fsPath;
    try {
      fsPath = fileURLToPath(uri);
    } catch (_) {
      fsPath = String(uri || "").replace(/^file:\/\//, "");
    }
    if (this.inSandbox) {
      if (fsPath === "/workspace" || fsPath.startsWith("/workspace/")) {
        const rel = fsPath.slice("/workspace".length);
        return {
          sandboxPath: fsPath,
          hostPath: path.join(this.hostWs, rel)
        };
      }
      return { sandboxPath: fsPath, hostPath: fsPath };
    }
    return {
      sandboxPath: toSandboxPath(fsPath, this.sessionId),
      hostPath: fsPath
    };
  }

  async ensureStarted() {
    if (this.dead) throw new Error("LSP client already terminated");
    if (this.initialized) {
      this.touch();
      return;
    }
    if (!this.initPromise) {
      this.initPromise = this._startAndInitialize().catch((err) => {
        this.dead = true;
        this._cleanupOnExit(err);
        throw err;
      });
    }
    await this.initPromise;
    this.touch();
  }

  async _startAndInitialize() {
    const rootLspPath = this.toLspPath(this.rootHostPath);
    const rootUri = pathToFileURL(rootLspPath).href;
    const envMap = this.langCfg.env || {};

    if (this.inSandbox && this.containerName) {
      const dockerArgs = ["exec", "-i", "-w", rootLspPath];
      for (const [k, v] of Object.entries(envMap)) {
        dockerArgs.push("-e", `${k}=${v}`);
      }
      dockerArgs.push(this.containerName, this.resolvedCmd.command, ...(this.resolvedCmd.args || []));
      this.proc = spawn("docker", dockerArgs, { stdio: ["pipe", "pipe", "pipe"] });
    } else {
      this.proc = spawn(this.resolvedCmd.command, this.resolvedCmd.args || [], {
        cwd: this.rootHostPath,
        env: { ...process.env, ...envMap },
        stdio: ["pipe", "pipe", "pipe"]
      });
    }

    this.pid = this.proc.pid || null;

    this.proc.stdout.on("data", (chunk) => this._onStdoutData(chunk));
    this.proc.stderr.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf-8")).slice(-2000);
    });
    this.proc.stdin.on("error", () => {});
    this.proc.on("error", (err) => {
      this.dead = true;
      this._cleanupOnExit(err);
    });
    this.proc.on("close", (code) => {
      this.dead = true;
      this._cleanupOnExit(new Error(`LSP process exited (code ${code})`));
    });

    const initResult = await this.sendRequest(
      "initialize",
      {
        processId: this.inSandbox ? null : process.pid,
        clientInfo: { name: "nroz-lsp-client", version: "1.0.0" },
        rootPath: rootLspPath,
        rootUri,
        initializationOptions: this.langCfg.initializationOptions,
        workspaceFolders: [{ uri: rootUri, name: path.basename(rootLspPath) || "workspace" }],
        capabilities: {
          textDocument: {
            synchronization: { dynamicRegistration: false, didSave: true, willSave: false, willSaveWaitUntil: false },
            hover: { contentFormat: ["markdown", "plaintext"] },
            definition: { linkSupport: true },
            implementation: { linkSupport: true },
            typeDefinition: { linkSupport: true },
            references: {},
            documentSymbol: { hierarchicalDocumentSymbolSupport: true },
            publishDiagnostics: { relatedInformation: true, versionSupport: true },
            diagnostic: { dynamicRegistration: false },
            callHierarchy: { dynamicRegistration: false }
          },
          workspace: {
            workspaceFolders: true,
            configuration: true,
            didChangeWatchedFiles: { dynamicRegistration: false },
            symbol: {}
          }
        }
      },
      20_000
    );

    this.capabilities = initResult?.capabilities || {};
    this.sendNotification("initialized", {});
    this.initialized = true;
  }

  _sendRaw(payload) {
    if (this.dead || !this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error("LSP stdin unavailable");
    }
    const json = JSON.stringify(payload);
    const header = `Content-Length: ${Buffer.byteLength(json, "utf-8")}\r\n\r\n`;
    this.proc.stdin.write(header + json, "utf-8");
  }

  sendNotification(method, params) {
    this._sendRaw({ jsonrpc: "2.0", method, params });
  }

  sendRequest(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new Error(`LSP client dead before request '${method}'`));
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (timer.unref) timer.unref();

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _onStdoutData(chunk) {
    this.readBuf = Buffer.concat([this.readBuf, chunk]);
    while (true) {
      let sepIdx = this.readBuf.indexOf("\r\n\r\n");
      let sepLen = 4;
      if (sepIdx === -1) {
        sepIdx = this.readBuf.indexOf("\n\n");
        sepLen = 2;
      }
      if (sepIdx === -1) break;

      const headerStr = this.readBuf.subarray(0, sepIdx).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!m) {
        // Buang header rusak sampai setelah separator
        this.readBuf = this.readBuf.subarray(sepIdx + sepLen);
        continue;
      }
      const contentLen = Number(m[1]);
      const msgEnd = sepIdx + sepLen + contentLen;
      if (this.readBuf.length < msgEnd) break;

      const bodyStr = this.readBuf.subarray(sepIdx + sepLen, msgEnd).toString("utf-8");
      this.readBuf = this.readBuf.subarray(msgEnd);

      let msg;
      try {
        msg = JSON.parse(bodyStr);
      } catch (_) {
        continue;
      }
      this._handleMessage(msg);
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== "object") return;

    // 1. Server-to-client request (wajib dibalas agar LSP seperti TS 7 / Pyright tidak macet!)
    if (msg.id !== undefined && msg.method) {
      let result = null;
      if (msg.method === "workspace/configuration") {
        const items = Array.isArray(msg.params?.items) ? msg.params.items : [];
        result = items.map((item) => {
          if (this.langCfg.id === "python" && item?.section === "python") {
            return {
              analysis: {
                autoSearchPaths: true,
                useLibraryCodeForTypes: true,
                diagnosticMode: "openFilesOnly"
              }
            };
          }
          return {};
        });
      }
      try {
        this._sendRaw({ jsonrpc: "2.0", id: msg.id, result });
      } catch (_) {}
      return;
    }

    // 2. Response untuk request kita
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `LSP error ${msg.error.code}`);
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 3. Server notification
    if (msg.method === "textDocument/publishDiagnostics" && msg.params?.uri) {
      const uri = msg.params.uri;
      const now = Date.now();
      const record = {
        uri,
        version: msg.params.version ?? null,
        diagnostics: Array.isArray(msg.params.diagnostics) ? msg.params.diagnostics : [],
        receivedAt: now
      };
      this.diagnosticsByUri.set(uri, record);
      const waiters = this.diagWaiters.get(uri);
      if (waiters && waiters.size > 0) {
        for (const w of [...waiters]) {
          if (now >= w.minTime) {
            waiters.delete(w);
            w.resolve(record);
          }
        }
      }
    }
  }

  _cleanupOnExit(err) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err || new Error("LSP terminated"));
      this.pending.delete(id);
    }
    for (const [, waiters] of this.diagWaiters.entries()) {
      for (const w of waiters) w.resolve(null);
    }
    this.diagWaiters.clear();
    if (activeClients.get(this.key) === this) {
      activeClients.delete(this.key);
    }
  }

  async syncDocument(hostFilePath, { forceNotify = false } = {}) {
    await this.ensureStarted();
    const resolved = path.resolve(hostFilePath);
    const stat = fs.statSync(resolved);
    const uri = this.toLspUri(resolved);
    const prev = this.openDocs.get(uri);

    if (prev && !forceNotify && prev.mtimeMs === stat.mtimeMs && prev.size === stat.size) {
      return { uri, changed: false, version: prev.version };
    }

    const text = fs.readFileSync(resolved, "utf-8");
    const ext = path.extname(resolved).toLowerCase();
    const languageId = typeof this.langCfg.languageIdFor === "function" ? this.langCfg.languageIdFor(ext) : this.langCfg.id;

    if (!prev) {
      const now = Date.now();
      this.openDocs.set(uri, { version: 1, text, mtimeMs: stat.mtimeMs, size: stat.size, hostPath: resolved, updatedAt: now });
      this.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text }
      });
      return { uri, changed: true, opened: true, version: 1, updatedAt: now };
    }

    if (prev.text === text && !forceNotify) {
      prev.mtimeMs = stat.mtimeMs;
      prev.size = stat.size;
      return { uri, changed: false, version: prev.version };
    }

    const nextVersion = prev.version + 1;
    const now = Date.now();
    this.openDocs.set(uri, { version: nextVersion, text, mtimeMs: stat.mtimeMs, size: stat.size, hostPath: resolved, updatedAt: now });
    this.diagnosticsByUri.delete(uri);
    this.sendNotification("textDocument/didChange", {
      textDocument: { uri, version: nextVersion },
      contentChanges: [{ text }]
    });
    this.sendNotification("textDocument/didSave", {
      textDocument: { uri },
      text
    });
    return { uri, changed: true, opened: false, version: nextVersion, updatedAt: now };
  }

  async syncAllOpenDocs() {
    if (!this.initialized || this.dead) return;
    for (const [uri, doc] of [...this.openDocs.entries()]) {
      if (!fs.existsSync(doc.hostPath)) {
        this.openDocs.delete(uri);
        this.diagnosticsByUri.delete(uri);
        try {
          this.sendNotification("textDocument/didClose", { textDocument: { uri } });
        } catch (_) {}
        continue;
      }
      try {
        await this.syncDocument(doc.hostPath);
      } catch (_) {}
    }
  }

  async notifyWatchedChange(hostFilePath, changeType = 2) {
    if (!this.initialized || this.dead || this.closing) return;
    const uri = this.toLspUri(hostFilePath);
    this.lastWorkspaceMutationAt = Date.now();
    this.diagnosticsByUri.clear();
    if (changeType === 3) {
      if (this.openDocs.has(uri)) {
        this.openDocs.delete(uri);
        try {
          this.sendNotification("textDocument/didClose", { textDocument: { uri } });
        } catch (_) {}
      }
    } else if (fs.existsSync(hostFilePath)) {
      if (this.openDocs.has(uri)) {
        await this.syncDocument(hostFilePath);
      }
    }
    try {
      this.sendNotification("workspace/didChangeWatchedFiles", {
        changes: [{ uri, type: changeType }]
      });
    } catch (_) {}
  }

  _normalizeLocations(raw) {
    if (!raw) return [];
    const arr = Array.isArray(raw) ? raw : [raw];
    const out = [];
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const uri = item.targetUri || item.uri;
      const range = item.targetSelectionRange || item.targetRange || item.range;
      if (!uri || !range?.start) continue;
      const mapped = this.fromLspUri(uri);
      out.push({
        uri,
        sandboxPath: mapped.sandboxPath,
        hostPath: mapped.hostPath,
        line1: Number(range.start.line) + 1,
        col1: Number(range.start.character) + 1,
        endLine1: Number((range.end || range.start).line) + 1
      });
    }
    return out;
  }

  async hover(hostFilePath, line1, col1) {
    await this.syncAllOpenDocs();
    const { uri } = await this.syncDocument(hostFilePath);
    this.touch();
    const res = await this.sendRequest("textDocument/hover", {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line1) - 1), character: Math.max(0, Number(col1) - 1) }
    });
    if (!res || !res.contents) return null;
    let text = "";
    if (typeof res.contents === "string") {
      text = res.contents;
    } else if (Array.isArray(res.contents)) {
      text = res.contents
        .map((c) => (typeof c === "string" ? c : c?.value || ""))
        .filter(Boolean)
        .join("\n\n");
    } else if (typeof res.contents === "object" && res.contents.value) {
      text = String(res.contents.value);
    }
    text = text.trim();
    if (!text) return null;
    return {
      contents: text,
      range: res.range || null
    };
  }

  async definition(hostFilePath, line1, col1, { implementation = false } = {}) {
    await this.syncAllOpenDocs();
    const { uri } = await this.syncDocument(hostFilePath);
    this.touch();
    const method = implementation ? "textDocument/implementation" : "textDocument/definition";
    const res = await this.sendRequest(method, {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line1) - 1), character: Math.max(0, Number(col1) - 1) }
    });
    return this._normalizeLocations(res);
  }

  async references(hostFilePath, line1, col1, { includeDeclaration = true } = {}) {
    await this.syncAllOpenDocs();
    const { uri } = await this.syncDocument(hostFilePath);
    this.touch();
    const res = await this.sendRequest("textDocument/references", {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line1) - 1), character: Math.max(0, Number(col1) - 1) },
      context: { includeDeclaration }
    });
    return this._normalizeLocations(res);
  }

  async documentSymbols(hostFilePath) {
    await this.syncAllOpenDocs();
    const { uri } = await this.syncDocument(hostFilePath);
    this.touch();
    const res = await this.sendRequest("textDocument/documentSymbol", {
      textDocument: { uri }
    });
    return Array.isArray(res) ? res : [];
  }

  async workspaceSymbols(query = "") {
    await this.ensureStarted();
    await this.syncAllOpenDocs();
    this.touch();
    const res = await this.sendRequest("workspace/symbol", { query: String(query || "") });
    if (!Array.isArray(res)) return [];
    return res
      .filter((s) => s?.name && s?.location?.uri)
      .map((s) => {
        const mapped = this.fromLspUri(s.location.uri);
        const start = s.location.range?.start || { line: 0, character: 0 };
        return {
          name: s.name,
          kind: s.kind,
          containerName: s.containerName || "",
          sandboxPath: mapped.sandboxPath,
          hostPath: mapped.hostPath,
          line1: Number(start.line) + 1,
          col1: Number(start.character) + 1
        };
      });
  }

  async callHierarchy(hostFilePath, line1, col1, direction = "incoming") {
    await this.syncAllOpenDocs();
    const { uri } = await this.syncDocument(hostFilePath);
    this.touch();
    const items = await this.sendRequest("textDocument/prepareCallHierarchy", {
      textDocument: { uri },
      position: { line: Math.max(0, Number(line1) - 1), character: Math.max(0, Number(col1) - 1) }
    });
    if (!Array.isArray(items) || items.length === 0) return { target: null, calls: [] };

    const target = items[0];
    const targetMapped = this.fromLspUri(target.uri);
    const method = direction === "outgoing" ? "callHierarchy/outgoingCalls" : "callHierarchy/incomingCalls";
    const rawCalls = await this.sendRequest(method, { item: target });
    const calls = (Array.isArray(rawCalls) ? rawCalls : []).map((c) => {
      const peer = direction === "outgoing" ? c.to : c.from;
      const mapped = this.fromLspUri(peer.uri);
      const firstRange = (Array.isArray(c.fromRanges) && c.fromRanges[0]) || peer.selectionRange || peer.range;
      return {
        name: peer.name,
        detail: peer.detail || "",
        kind: peer.kind,
        sandboxPath: mapped.sandboxPath,
        hostPath: mapped.hostPath,
        line1: Number(firstRange?.start?.line ?? 0) + 1,
        col1: Number(firstRange?.start?.character ?? 0) + 1
      };
    });
    return {
      target: {
        name: target.name,
        detail: target.detail || "",
        sandboxPath: targetMapped.sandboxPath,
        line1: Number(target.selectionRange?.start?.line ?? 0) + 1
      },
      calls
    };
  }

  async diagnostics(hostFilePath, { waitMs = 2500 } = {}) {
    await this.syncAllOpenDocs();
    const syncInfo = await this.syncDocument(hostFilePath);
    const { uri } = syncInfo;
    this.touch();

    // 1. Jika server mendukung LSP 3.17 Pull Diagnostics (mis. TypeScript 7 `tsc --lsp`), panggil langsung!
    if (this.capabilities?.diagnosticProvider) {
      try {
        const pull = await this.sendRequest("textDocument/diagnostic", {
          textDocument: { uri }
        });
        const items = Array.isArray(pull?.items) ? pull.items : [];
        return this._formatDiagnostics(uri, items);
      } catch (_) {
        // Fallback ke push diagnostics bila server menolak pull
      }
    }

    // 2. Push diagnostics (mis. Pyright): tunggu notifikasi terbaru setelah syncDocument / mutasi workspace
    const existing = this.diagnosticsByUri.get(uri);
    const latestChangeAt = Math.max(syncInfo.changed ? (syncInfo.updatedAt || Date.now()) : 0, this.lastWorkspaceMutationAt || 0);
    const minTime = latestChangeAt > 0 ? latestChangeAt - 5 : 0;
    if (existing && existing.receivedAt >= minTime) {
      return this._formatDiagnostics(uri, existing.diagnostics);
    }

    const waited = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        const set = this.diagWaiters.get(uri);
        if (set) set.delete(waiter);
        resolve(this.diagnosticsByUri.get(uri) || null);
      }, waitMs);
      if (timer.unref) timer.unref();
      const waiter = {
        minTime,
        resolve: (rec) => {
          clearTimeout(timer);
          resolve(rec);
        }
      };
      if (!this.diagWaiters.has(uri)) this.diagWaiters.set(uri, new Set());
      this.diagWaiters.get(uri).add(waiter);
    });

    return this._formatDiagnostics(uri, waited?.diagnostics || []);
  }

  _formatDiagnostics(uri, items) {
    const mapped = this.fromLspUri(uri);
    return (items || []).map((d) => ({
      sandboxPath: mapped.sandboxPath,
      hostPath: mapped.hostPath,
      severity: Number(d.severity) || 1, // 1=Error, 2=Warning, 3=Info, 4=Hint
      code: d.code !== undefined && d.code !== null ? String(d.code) : "",
      source: d.source || this.langCfg.id,
      line1: Number(d.range?.start?.line ?? 0) + 1,
      col1: Number(d.range?.start?.character ?? 0) + 1,
      message: String(d.message || "").replace(/\s+/g, " ").trim()
    }));
  }

  async shutdown() {
    if (this.dead || this.closing) return;
    this.closing = true;
    activeClients.delete(this.key);
    try {
      if (this.initialized && this.proc && !this.proc.killed) {
        await Promise.race([
          this.sendRequest("shutdown", null, 1200).catch(() => {}),
          new Promise((r) => setTimeout(r, 1200))
        ]);
        try {
          this.sendNotification("exit", null);
        } catch (_) {}
      }
    } catch (_) {}
    this.dead = true;
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill("SIGTERM");
      } catch (_) {}
      const p = this.proc;
      const killTimer = setTimeout(() => {
        try {
          if (!p.killed) p.kill("SIGKILL");
        } catch (_) {}
      }, 800);
      if (killTimer.unref) killTimer.unref();
    }
    this._cleanupOnExit(new Error("LSP shutdown"));
  }
}

// ============================================================
// CLIENT POOL, IDLE REAPER, & PUBLIC API
// ============================================================

/** key (`${safeSid}::${langId}::${rootHostPath}`) -> LspClient */
const activeClients = new Map();
let reaperTimer = null;

function ensureIdleReaper() {
  if (reaperTimer) return;
  reaperTimer = setInterval(() => {
    const now = Date.now();
    for (const client of [...activeClients.values()]) {
      if (client.dead || now - client.lastUsedAt > DEFAULT_IDLE_MS) {
        client.shutdown().catch(() => {});
      }
    }
    if (activeClients.size === 0 && reaperTimer) {
      clearInterval(reaperTimer);
      reaperTimer = null;
    }
  }, 60_000);
  if (reaperTimer.unref) reaperTimer.unref();
}

async function evictLruIfNeeded() {
  while (activeClients.size >= MAX_ACTIVE_CLIENTS) {
    let oldest = null;
    for (const c of activeClients.values()) {
      if (!oldest || c.lastUsedAt < oldest.lastUsedAt) oldest = c;
    }
    if (!oldest) break;
    await oldest.shutdown().catch(() => {});
  }
}

async function getLspClientForFile(sessionId, hostFilePath, { forceHost = false } = {}) {
  if ((process.env.NROZ_STATEFUL_LSP || "on").toLowerCase() === "off") return null;
  const langCfg = detectLanguageForFile(hostFilePath);
  if (!langCfg) return null;

  const safeSid = getSafeSessionId(sessionId);
  const wsRoot = path.resolve(getSessionWorkspace(sessionId));
  const rootHostPath = inferLspProjectRoot(hostFilePath, wsRoot, langCfg.rootMarkers);
  const inSandbox = !forceHost && isSandboxRunning(sessionId);
  const containerName = inSandbox ? getSafeContainerName(sessionId) : null;
  const key = `${safeSid}::${langCfg.id}::${inSandbox ? "sb" : "host"}::${rootHostPath}`;

  const existing = activeClients.get(key);
  if (existing && !existing.dead) {
    try {
      await existing.ensureStarted();
      return existing;
    } catch (_) {
      activeClients.delete(key);
    }
  }

  const resolvedCmd = resolveAvailableCommand(langCfg, { inSandbox, containerName });
  if (!resolvedCmd) return null;

  await evictLruIfNeeded();
  const client = new LspClient({
    key,
    sessionId,
    langCfg,
    rootHostPath,
    inSandbox,
    containerName,
    resolvedCmd
  });
  activeClients.set(key, client);
  ensureIdleReaper();

  try {
    await client.ensureStarted();
    return client;
  } catch (err) {
    activeClients.delete(key);
    return null;
  }
}

function isRelevantFileForClient(client, resolvedPath) {
  const base = path.basename(resolvedPath);
  const ext = path.extname(resolvedPath).toLowerCase();
  if (Array.isArray(client.langCfg.rootMarkers) && client.langCfg.rootMarkers.includes(base)) return true;
  if (Array.isArray(client.langCfg.extensions) && client.langCfg.extensions.includes(ext)) return true;
  return false;
}

async function notifyFileChanged(sessionId, hostFilePath) {
  if (!sessionId || !hostFilePath || activeClients.size === 0) return;
  const safeSid = getSafeSessionId(sessionId);
  const resolved = path.resolve(hostFilePath);
  for (const client of [...activeClients.values()]) {
    if (client.dead || client.closing || client.safeSessionId !== safeSid) continue;
    if (!isRelevantFileForClient(client, resolved)) continue;
    if (resolved === client.rootHostPath || resolved.startsWith(client.rootHostPath + path.sep)) {
      await client.notifyWatchedChange(resolved, 2).catch(() => {});
    }
  }
}

async function notifyFileDeleted(sessionId, hostFilePath) {
  if (!sessionId || !hostFilePath || activeClients.size === 0) return;
  const safeSid = getSafeSessionId(sessionId);
  const resolved = path.resolve(hostFilePath);
  for (const client of [...activeClients.values()]) {
    if (client.dead || client.closing || client.safeSessionId !== safeSid) continue;
    if (!isRelevantFileForClient(client, resolved)) continue;
    if (resolved === client.rootHostPath || resolved.startsWith(client.rootHostPath + path.sep)) {
      await client.notifyWatchedChange(resolved, 3).catch(() => {});
    }
  }
}

async function shutdownSessionLsp(sessionId) {
  const safeSid = getSafeSessionId(sessionId);
  const targets = [...activeClients.values()].filter((c) => c.safeSessionId === safeSid);
  await Promise.all(targets.map((c) => c.shutdown().catch(() => {})));
}

async function shutdownAllLsp() {
  const targets = [...activeClients.values()];
  await Promise.all(targets.map((c) => c.shutdown().catch(() => {})));
  if (reaperTimer) {
    clearInterval(reaperTimer);
    reaperTimer = null;
  }
}

function getLspStatus(sessionId = null) {
  const filterSid = sessionId ? getSafeSessionId(sessionId) : null;
  const now = Date.now();
  const list = [];
  for (const c of activeClients.values()) {
    if (c.dead) continue;
    if (filterSid && c.safeSessionId !== filterSid) continue;
    list.push({
      key: c.key,
      sessionId: c.sessionId,
      language: c.langCfg.id,
      label: c.langCfg.label,
      command: c.resolvedCmd.command,
      inSandbox: c.inSandbox,
      root: toSandboxPath(c.rootHostPath, c.sessionId),
      pid: c.pid,
      openDocs: c.openDocs.size,
      idleSec: Math.round((now - c.lastUsedAt) / 1000)
    });
  }
  return list;
}

process.on("exit", () => {
  for (const c of activeClients.values()) {
    try {
      if (c.proc && !c.proc.killed) c.proc.kill("SIGKILL");
    } catch (_) {}
  }
});

module.exports = {
  BUILTIN_LSP_SERVERS,
  getAllLspServerConfigs,
  detectLanguageForFile,
  inferLspProjectRoot,
  getLspClientForFile,
  notifyFileChanged,
  notifyFileDeleted,
  shutdownSessionLsp,
  shutdownAllLsp,
  getLspStatus,
  clearCommandProbeCache
};
