/**
 * lib/toolHooks.js — Deterministic Lifecycle Hooks (`PreToolUse` & `PostToolUse`) + Policy Approval Gate
 *
 * Menutup celah keamanan & otomasi siklus hidup ala Claude Code Hooks & OpenAI Codex Approval Modes:
 *   1. Built-in Security & Destructive Policy Gate (`TOOL_APPROVAL_MODE`: `smart` [default] | `strict` | `off`):
 *      - Hard-block (`block`): fork bomb, akses `/var/run/docker.sock`, & SSRF cloud metadata (`169.254.169.254`).
 *      - Interactive Approval (`ask`): `git push --force/-f`, `gh repo delete`, `rm -rf /workspace` atau `/workspace/work`
 *        (tetap mengizinkan `rm -rf node_modules`, `dist`, `/tmp/...` tanpa gangguan!), `npm/cargo/twine publish`,
 *        deploy produksi (`vercel --prod`, `wrangler deploy`, `fly deploy`), serta eksfiltrasi kredensial via shell.
 *      - Saat `ask` terpicu di sesi chat aktif, pengguna otomatis dikirimi tombol inline konfirmasi deterministik
 *        (`✅ Izinkan sekali`, `🔓 Izinkan di sesi ini`, `🛑 Tolak`). Di tugas otonom tanpa chat interaktif, aksi
 *        berisiko tinggi ditolak aman secara default.
 *   2. Scriptable & Programmatic Hooks (`PreToolUse` & `PostToolUse`):
 *      - Mendukung hook JS (`registerPreToolHook` / `registerPostToolHook`) maupun file konfigurasi host `hooks.json`
 *        (`NROZ_HOOKS_FILE`) dengan konvensi kode keluar Claude Code (`exit 0` = allow, `exit 2` = block + umpan balik stderr).
 */

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { detectPkillSelfMatch } = require("./shellSelfKillGuard");

const VALID_MODES = new Set(["smart", "strict", "off"]);

// Override mode per sesi (diatur lewat `/approval` atau API): sessionId -> "smart" | "strict" | "off"
const sessionApprovalModes = new Map();
// Daftar ruleId yang sudah diizinkan pengguna selama sesi berjalan: sessionId -> Map<ruleId, expiresAtMs>
const sessionApprovedRules = new Map();
const SESSION_RULE_TTL_MS = 12 * 3600 * 1000;

// Registry hook kustom (programatik)
const customPreHooks = [];  // [{ id, matcherRe, handler }]
const customPostHooks = []; // [{ id, matcherRe, handler }]

// Cache pembacaan file hooks.json di host (aman: tidak pernah dibaca dari repo untrusted di /workspace!)
let cachedFileHooks = { path: null, mtimeMs: -1, pre: [], post: [] };

function baseSessionId(sessionId) {
  // Subagent memakai `<sessionId>__sub_xxxx` pada sebagian scope; warisi persetujuan & mode dari sesi induk!
  const raw = String(sessionId || "default").trim();
  const idx = raw.indexOf("__sub_");
  return idx > 0 ? raw.slice(0, idx) : raw;
}

function getApprovalMode(sessionId = null) {
  if (sessionId) {
    const sid = baseSessionId(sessionId);
    if (sessionApprovalModes.has(sid)) return sessionApprovalModes.get(sid);
  }
  const envMode = String(process.env.TOOL_APPROVAL_MODE || "smart").trim().toLowerCase();
  return VALID_MODES.has(envMode) ? envMode : "smart";
}

function setSessionApprovalMode(sessionId, mode) {
  const sid = baseSessionId(sessionId);
  const clean = String(mode || "").trim().toLowerCase();
  if (clean === "default" || clean === "reset") {
    sessionApprovalModes.delete(sid);
    return getApprovalMode(sid);
  }
  if (!VALID_MODES.has(clean)) {
    throw new Error(`Mode approval '${mode}' tidak valid. Pilih: smart, strict, atau off.`);
  }
  sessionApprovalModes.set(sid, clean);
  return clean;
}

function clearSessionApprovals(sessionId) {
  const sid = baseSessionId(sessionId);
  sessionApprovedRules.delete(sid);
}

function isRuleApprovedInSession(sessionId, ruleId) {
  const sid = baseSessionId(sessionId);
  const map = sessionApprovedRules.get(sid);
  if (!map || !map.has(ruleId)) return false;
  if (Date.now() > map.get(ruleId)) {
    map.delete(ruleId);
    return false;
  }
  return true;
}

function approveRuleForSession(sessionId, ruleId) {
  const sid = baseSessionId(sessionId);
  if (!sessionApprovedRules.has(sid)) sessionApprovedRules.set(sid, new Map());
  sessionApprovedRules.get(sid).set(ruleId, Date.now() + SESSION_RULE_TTL_MS);
}

// ============================================================
// DETEKTOR PRESISI POLA PERINTAH SHELL BERISIKO
// ============================================================

/**
 * Memeriksa apakah perintah `rm` реkursif mencoba menyapu bersih root penting (`/workspace`, `/workspace/work`,
 * `/workspace/uploads`, `/root`, `~`, `/`), sembari MENGIZINKAN penuh penghapusan sub-proyek spesifik seperti
 * `rm -rf node_modules`, `rm -rf dist`, `rm -rf /workspace/work/myapp/build`, atau `rm -rf /tmp/...`.
 */
function detectMassWorkspaceWipe(command) {
  const segments = String(command || "").split(/(?:&&|\|\||;|\n|\|)/);
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!/^(?:sudo\s+)?rm\b/.test(seg)) continue;
    const tokens = seg.match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
    if (tokens.length < 2) continue;

    let hasRecursive = false;
    const targets = [];
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i].replace(/^['"]|['"]$/g, "");
      if (!tok || tok === "rm" || tok === "sudo") continue;
      if (tok.startsWith("-")) {
        if (tok === "--recursive" || /^-[a-zA-Z]*[rR]/.test(tok)) hasRecursive = true;
        continue;
      }
      targets.push(tok);
    }
    if (!hasRecursive) continue;

    for (const rawTarget of targets) {
      const norm = rawTarget.replace(/\/+$/, "") || "/";
      if (
        norm === "/" ||
        norm === "/*" ||
        norm === "~" ||
        norm === "~/*" ||
        norm === "$HOME" ||
        norm === "/root" ||
        norm === "/root/*" ||
        norm === "/workspace" ||
        norm === "/workspace/*" ||
        norm === "/workspace/work" ||
        norm === "/workspace/work/*" ||
        norm === "/workspace/uploads" ||
        norm === "/workspace/uploads/*" ||
        norm === "/workspace/.memory" ||
        norm === "." ||
        norm === ".."
      ) {
        return `rm rekursif pada zona inti '${rawTarget}'`;
      }
    }
  }
  return null;
}

const HARD_BLOCK_SHELL_RULES = [
  {
    id: "fork_bomb",
    desc: "Deteksi pola fork bomb yang melumpuhkan container/PID",
    test: (cmd) => /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/.test(cmd)
  },
  {
    id: "docker_sock_escape",
    desc: "Akses langsung ke socket daemon Docker host tidak diizinkan",
    test: (cmd) => /\/var\/run\/docker\.sock\b/i.test(cmd)
  },
  {
    id: "cloud_metadata_ssrf",
    desc: "Akses ke endpoint metadata cloud internal (169.254.169.254) diblokir demi keamanan",
    test: (cmd) => /\b(?:169\.254\.169\.254|metadata\.google\.internal)\b/i.test(cmd)
  }
];

const SMART_ASK_SHELL_RULES = [
  {
    id: "git_force_push",
    desc: "Git force push dapat menimpa riwayat commit remote secara permanen",
    test: (cmd) => /\bgit\s+push\b[^\n;|&]*(?:\s--force\b|\s-f\b)/i.test(cmd)
  },
  {
    id: "repo_or_release_delete",
    desc: "Penghapusan repositori atau rilis di GitHub/GitLab bersifat permanen",
    test: (cmd) => /\b(?:gh|glab)\s+(?:repo|release)\s+delete\b/i.test(cmd)
  },
  {
    id: "workspace_mass_wipe",
    desc: "Penghapusan massal seluruh folder inti workspace / home",
    test: (cmd) => Boolean(detectMassWorkspaceWipe(cmd))
  },
  {
    id: "package_registry_publish",
    desc: "Publikasi paket ke registri publik (npm/PyPI/crates.io)",
    test: (cmd) => /\b(?:npm|pnpm|yarn|cargo)\s+publish\b|\btwine\s+upload\b/i.test(cmd)
  },
  {
    id: "prod_cloud_deploy",
    desc: "Deploy langsung ke lingkungan produksi cloud eksternal",
    test: (cmd) =>
      /\bvercel\b[^\n;|&]*\s--prod\b|\bwrangler\s+deploy\b|\bfly(?:ctl)?\s+deploy\b|\bsupabase\s+db\s+reset\b[^\n;|&]*--linked\b/i.test(
        cmd
      )
  },
  {
    id: "shell_credential_exfil",
    desc: "Pengiriman file kredensial/kunci sensitif ke jaringan luar lewat curl/wget",
    test: (cmd) =>
      /\b(?:curl|wget)\b[^\n;|&]*(?:-d|--data|-F|--form|-T|--upload-file)[^\n;|&]*(?:\.ssh\/|id_rsa|id_ed25519|\.env\b|cookies\.txt|\.codex|\.claude)/i.test(
        cmd
      )
  }
];

const STRICT_EXTRA_SHELL_RULES = [
  {
    id: "git_push_any",
    desc: "Mode strict: konfirmasi setiap git push ke remote",
    test: (cmd) => /\bgit\s+push\b/i.test(cmd)
  },
  {
    id: "remote_ssh_scp",
    desc: "Mode strict: koneksi SSH/SCP keluar ke server eksternal",
    test: (cmd) => /\b(?:ssh|scp|sftp)\s+\S+@\S+/i.test(cmd)
  }
];

function evaluateBuiltinPolicy(toolName, args = {}, mode = "smart") {
  if (
    toolName === "bash" ||
    toolName === "run_command" ||
    (toolName === "process_session" && String(args.action || "").toLowerCase() === "start")
  ) {
    const cmd = String(args.command || "");
    if (!cmd) return { decision: "allow" };

    for (const rule of HARD_BLOCK_SHELL_RULES) {
      if (rule.test(cmd)) {
        return { decision: "block", ruleId: rule.id, reason: rule.desc, preview: cmd.slice(0, 180) };
      }
    }

    const pkillSelfMatch = detectPkillSelfMatch(cmd);
    if (pkillSelfMatch) {
      return {
        decision: "block",
        ruleId: "pkill_f_self_match",
        gateLabel: "Shell Self-Kill Guard",
        reason: pkillSelfMatch.reason,
        preview: pkillSelfMatch.preview || cmd.slice(0, 180)
      };
    }

    if (mode === "off") return { decision: "allow" };

    for (const rule of SMART_ASK_SHELL_RULES) {
      if (rule.test(cmd)) {
        return { decision: "ask", ruleId: rule.id, reason: rule.desc, preview: cmd.slice(0, 180) };
      }
    }

    if (mode === "strict") {
      for (const rule of STRICT_EXTRA_SHELL_RULES) {
        if (rule.test(cmd)) {
          return { decision: "ask", ruleId: rule.id, reason: rule.desc, preview: cmd.slice(0, 180) };
        }
      }
    }
  }

  if (toolName === "http_request" && mode === "strict") {
    const method = String(args.method || "GET").toUpperCase();
    if (["DELETE", "PUT", "PATCH", "POST"].includes(method)) {
      return {
        decision: "ask",
        ruleId: `http_${method.toLowerCase()}`,
        reason: `Mode strict: request mutasi HTTP ${method} ke endpoint eksternal`,
        preview: `${method} ${String(args.url || "").slice(0, 140)}`
      };
    }
  }

  return { decision: "allow" };
}

// ============================================================
// EXTERNAL / PROGRAMMATIC HOOK RUNNERS (CLAUDE CODE CONVENTION)
// ============================================================

function toMatcherRegex(matcher) {
  if (!matcher || matcher === "*") return null;
  if (matcher instanceof RegExp) return matcher;
  try {
    return new RegExp(String(matcher));
  } catch (_) {
    return new RegExp(`^${String(matcher).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  }
}

function registerPreToolHook({ id = "custom_pre", matcher = "*", handler }) {
  if (typeof handler !== "function") throw new Error("handler PreToolUse wajib berupa fungsi.");
  customPreHooks.push({ id: String(id), matcherRe: toMatcherRegex(matcher), handler });
}

function registerPostToolHook({ id = "custom_post", matcher = "*", handler }) {
  if (typeof handler !== "function") throw new Error("handler PostToolUse wajib berupa fungsi.");
  customPostHooks.push({ id: String(id), matcherRe: toMatcherRegex(matcher), handler });
}

function clearCustomToolHooks() {
  customPreHooks.length = 0;
  customPostHooks.length = 0;
}

function resolveHostHooksFilePath() {
  const custom = (process.env.NROZ_HOOKS_FILE || "").trim();
  if (custom) return path.resolve(custom);
  return path.join(__dirname, "..", "hooks.json");
}

function loadHostFileHooks() {
  const filePath = resolveHostHooksFilePath();
  if (!fs.existsSync(filePath)) {
    return { pre: [], post: [] };
  }
  try {
    const st = fs.statSync(filePath);
    if (cachedFileHooks.path === filePath && cachedFileHooks.mtimeMs === st.mtimeMs) {
      return { pre: cachedFileHooks.pre, post: cachedFileHooks.post };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    const normalize = (arr) =>
      (Array.isArray(arr) ? arr : [])
        .filter((h) => h && typeof h.command === "string" && h.command.trim())
        .map((h, i) => ({
          id: String(h.id || `file_hook_${i + 1}`),
          matcherRe: toMatcherRegex(h.matcher || "*"),
          command: h.command.trim(),
          timeoutMs: Math.min(Math.max(Number(h.timeoutMs) || 5000, 500), 30_000)
        }));
    cachedFileHooks = {
      path: filePath,
      mtimeMs: st.mtimeMs,
      pre: normalize(parsed.PreToolUse),
      post: normalize(parsed.PostToolUse)
    };
    return { pre: cachedFileHooks.pre, post: cachedFileHooks.post };
  } catch (err) {
    console.warn(`[ToolHooks] Gagal membaca ${filePath}:`, err.message);
    return { pre: [], post: [] };
  }
}

function runShellHookCommand(hookDef, payload) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("bash", ["-c", hookDef.command], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NROZ_HOOK_EVENT: payload.event, NROZ_TOOL_NAME: payload.toolName }
      });
    } catch (err) {
      return resolve({ code: 1, stdout: "", stderr: err.message });
    }

    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch (_) {}
    }, hookDef.timeoutMs);

    child.stdout.on("data", (c) => {
      if (stdout.length < 16_000) stdout += c.toString("utf-8");
    });
    child.stderr.on("data", (c) => {
      if (stderr.length < 16_000) stderr += c.toString("utf-8");
    });
    child.stdin.on("error", () => {});
    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (_) {}

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 0, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

/**
 * Menjalankan seluruh pipeline `PreToolUse` sebelum tool dieksekusi:
 *   1. Custom programmatic & host `hooks.json` `PreToolUse` hooks (`exit 2` = block, `updatedArgs` didukung).
 *   2. Built-in Security & Destructive Policy Gate (`block` / `ask` via inline Telegram confirmation).
 *
 * @returns {Promise<{ allowed: boolean, args: object, blockedMessage?: string }>}
 */
async function runPreToolUseHooks({ toolName, args = {}, context = {}, askUserFn = null }) {
  let effectiveArgs = typeof args === "object" && args !== null ? { ...args } : {};
  const sessionId = String(context.sessionId || "default");

  // Jangan pernah mengintersep ask_user sendiri agar tidak rekursif
  if (toolName === "ask_user") {
    return { allowed: true, args: effectiveArgs };
  }

  // 1. Jalankan custom PreToolUse hooks (programatik)
  for (const h of customPreHooks) {
    if (h.matcherRe && !h.matcherRe.test(toolName)) continue;
    try {
      const res = await h.handler({ event: "PreToolUse", sessionId, toolName, args: effectiveArgs, context });
      if (res && typeof res === "object") {
        if (res.decision === "block" || res.allowed === false) {
          return {
            allowed: false,
            args: effectiveArgs,
            blockedMessage: `⛔ [PreToolUse Hook '${h.id}']: ${res.reason || "Eksekusi tool diblokir oleh hook."}`
          };
        }
        if (res.updatedArgs && typeof res.updatedArgs === "object") {
          effectiveArgs = { ...effectiveArgs, ...res.updatedArgs };
        }
      }
    } catch (err) {
      console.warn(`[ToolHooks] Error pada PreToolUse hook '${h.id}':`, err.message);
    }
  }

  // 2. Jalankan host file PreToolUse hooks (hooks.json) — exit code 2 memblokir eksekusi ala Claude Code!
  const fileHooks = loadHostFileHooks();
  for (const fh of fileHooks.pre) {
    if (fh.matcherRe && !fh.matcherRe.test(toolName)) continue;
    const shRes = await runShellHookCommand(fh, {
      event: "PreToolUse",
      sessionId,
      toolName,
      args: effectiveArgs
    });
    if (shRes.code === 2) {
      const reason = shRes.stderr || shRes.stdout || `Diblokir oleh hook '${fh.id}' (exit 2).`;
      return {
        allowed: false,
        args: effectiveArgs,
        blockedMessage: `⛔ [PreToolUse Hook '${fh.id}']: ${reason.slice(0, 600)}`
      };
    }
    if (shRes.code === 0 && shRes.stdout.startsWith("{")) {
      try {
        const j = JSON.parse(shRes.stdout);
        if (j.decision === "block") {
          return {
            allowed: false,
            args: effectiveArgs,
            blockedMessage: `⛔ [PreToolUse Hook '${fh.id}']: ${j.reason || "Diblokir oleh kebijakan hook."}`
          };
        }
        if (j.updatedArgs && typeof j.updatedArgs === "object") {
          effectiveArgs = { ...effectiveArgs, ...j.updatedArgs };
        }
      } catch (_) {}
    }
  }

  // 3. Evaluasi Built-in Security & Destructive Policy Gate
  const mode = getApprovalMode(sessionId);
  const verdict = evaluateBuiltinPolicy(toolName, effectiveArgs, mode);

  if (verdict.decision === "block") {
    const label = verdict.gateLabel || "Security Policy Gate";
    return {
      allowed: false,
      args: effectiveArgs,
      blockedMessage: `⛔ [${label} — ${verdict.ruleId}]: ${verdict.reason}\nDetail: \`${verdict.preview}\``
    };
  }

  if (verdict.decision === "ask") {
    if (isRuleApprovedInSession(sessionId, verdict.ruleId)) {
      return { allowed: true, args: effectiveArgs };
    }

    const canInteractiveAsk =
      typeof askUserFn === "function" &&
      Boolean(context.chatId) &&
      Boolean(context.bot || context._hasBot);

    if (!canInteractiveAsk) {
      return {
        allowed: false,
        args: effectiveArgs,
        blockedMessage:
          `⛔ [PreToolUse Approval Gate — ${verdict.ruleId}]: Operasi berisiko tinggi tidak dapat dijalankan tanpa konfirmasi interaktif pengguna (${verdict.reason}).\n` +
          `• Perintah/Target: \`${verdict.preview}\`\n` +
          `• Gunakan alternatif non-destruktif (mis. branch baru / folder sub-proyek spesifik), atau minta user menjalankan perintah ini / mengubah mode via \`/approval off\`.`
      };
    }

    const question =
      `🛡️ *Konfirmasi Keamanan (PreToolUse Gate)*\n\n` +
      `• *Tool:* \`${toolName}\`\n` +
      `• *Alasan:* ${verdict.reason}\n` +
      `• *Detail:* \`${verdict.preview.replace(/`/g, "'")}\`\n\n` +
      `Izinkan AI mengeksekusi tindakan ini?`;

    const askReply = await askUserFn({
      question,
      options: ["✅ Izinkan sekali", "🔓 Izinkan di sesi ini", "🛑 Tolak eksekusi"],
      timeout_minutes: 5,
      sessionId: baseSessionId(sessionId),
      chatId: context.chatId,
      threadId: context.threadId,
      bot: context.bot
    });

    const normReply = String(askReply || "").toLowerCase();
    if (normReply.includes("izinkan di sesi ini")) {
      approveRuleForSession(sessionId, verdict.ruleId);
      return { allowed: true, args: effectiveArgs };
    }
    if (
      normReply.includes("izinkan sekali") ||
      /user menjawab:\s*"?(?:ya|yes|ok|lanjut|izinkan|boleh)"?$/i.test(normReply.trim())
    ) {
      return { allowed: true, args: effectiveArgs };
    }

    return {
      allowed: false,
      args: effectiveArgs,
      blockedMessage:
        `⛔ [PreToolUse Approval Gate]: Eksekusi \`${toolName}\` (${verdict.ruleId}) tidak disetujui pengguna (${askReply}). ` +
        `Jangan mengulangi perintah destruktif yang sama; gunakan pendekatan aman lainnya.`
    };
  }

  return { allowed: true, args: effectiveArgs };
}

/**
 * Menjalankan pipeline `PostToolUse` setelah tool selesai dieksekusi.
 * Hook dapat menyuntikkan catatan audit / peringatan tambahan ke output tool.
 */
async function runPostToolUseHooks({ toolName, args = {}, result = "", context = {} }) {
  if (toolName === "ask_user") return result;
  const sessionId = String(context.sessionId || "default");
  let finalResult = typeof result === "string" ? result : String(result);
  const notes = [];

  for (const h of customPostHooks) {
    if (h.matcherRe && !h.matcherRe.test(toolName)) continue;
    try {
      const out = await h.handler({ event: "PostToolUse", sessionId, toolName, args, result: finalResult, context });
      if (typeof out === "string" && out.trim()) {
        notes.push(out.trim());
      } else if (out && typeof out === "object") {
        if (typeof out.replaceResult === "string") finalResult = out.replaceResult;
        if (typeof out.additionalContext === "string" && out.additionalContext.trim()) {
          notes.push(out.additionalContext.trim());
        }
      }
    } catch (err) {
      console.warn(`[ToolHooks] Error pada PostToolUse hook '${h.id}':`, err.message);
    }
  }

  const fileHooks = loadHostFileHooks();
  for (const fh of fileHooks.post) {
    if (fh.matcherRe && !fh.matcherRe.test(toolName)) continue;
    const shRes = await runShellHookCommand(fh, {
      event: "PostToolUse",
      sessionId,
      toolName,
      args,
      resultPreview: finalResult.slice(0, 4000)
    });
    if (shRes.code === 0 && shRes.stdout) {
      notes.push(`[Hook ${fh.id}]: ${shRes.stdout.slice(0, 800)}`);
    }
  }

  if (notes.length > 0) {
    finalResult = `${finalResult}\n\n🪝 ${notes.join("\n🪝 ")}`;
  }
  return finalResult;
}

module.exports = {
  getApprovalMode,
  setSessionApprovalMode,
  clearSessionApprovals,
  isRuleApprovedInSession,
  approveRuleForSession,
  detectMassWorkspaceWipe,
  detectPkillSelfMatch,
  evaluateBuiltinPolicy,
  registerPreToolHook,
  registerPostToolHook,
  clearCustomToolHooks,
  runPreToolUseHooks,
  runPostToolUseHooks
};
