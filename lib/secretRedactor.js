/**
 * lib/secretRedactor.js — Mesin Redaksi Rahasia Otomatis (Hermes P0 Security Hardening)
 *
 * Mencegah kebocoran API key, token bot, kredensial database, private key PEM, maupun
 * secret .env di output tool, log konsol, transkrip chat_memory, jejak giliran, dan balasan Telegram.
 *
 * Aktif secara default (`SECRET_REDACTION=on`). Matikan hanya untuk debugging lokal via `SECRET_REDACTION=off`.
 */

const REDACTED = "[REDACTED]";

const RUNTIME_ENV_KEYS = [
  "BOT_TOKEN",
  "API_KEY",
  "DATABASE_URL",
  "BRAVE_API_KEY",
  "TAVILY_API_KEY",
  "EXA_API_KEY",
  "SERPER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "WEBHOOK_SECRET"
];

/** Pola regex secret umum lintas provider cloud, LLM, Git, DB, & Telegram. */
const SECRET_PATTERNS = [
  // Blok Private Key PEM (RSA, EC, OPENSSH, dll.)
  {
    name: "pem_private_key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED:PRIVATE_KEY]"
  },
  // URL database dengan password (postgres://user:pass@host, redis://:pass@host, mongodb+srv://...)
  {
    name: "db_url",
    re: /\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/[^:\s/@"']*:)\S+?(@[^\s"'<>]+)/gi,
    replace: (_, p1, p2) => `${p1}${REDACTED}${p2}`
  },
  // Telegram Bot Token (mis. 123456789:AAH...)
  {
    name: "telegram_token",
    re: /\b\d{8,12}:AA[A-Za-z0-9_-]{30,}\b/g,
    replace: () => "[REDACTED:TELEGRAM_TOKEN]"
  },
  // Anthropic, OpenRouter, OpenAI, Groq, xAI, DeepSeek API keys
  {
    name: "llm_api_key",
    re: /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-or-v1-[A-Za-z0-9]{20,}|sk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9]{20,}|xai-[A-Za-z0-9]{20,})\b/g,
    replace: () => "[REDACTED:API_KEY]"
  },
  // Google API key (AIza...)
  {
    name: "google_api_key",
    re: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => "[REDACTED:GOOGLE_KEY]"
  },
  // GitHub PAT / OAuth tokens
  {
    name: "github_token",
    re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
    replace: () => "[REDACTED:GITHUB_TOKEN]"
  },
  // Slack tokens
  {
    name: "slack_token",
    re: /\bxox[baprs]-[0-9A-Za-z-]{15,}\b/g,
    replace: () => "[REDACTED:SLACK_TOKEN]"
  },
  // AWS Access Key ID
  {
    name: "aws_access_key",
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED:AWS_KEY]"
  },
  // Stripe live/restricted keys
  {
    name: "stripe_key",
    re: /\b(?:sk_live|rk_live|whsec)_[0-9A-Za-z]{16,}\b/g,
    replace: () => "[REDACTED:STRIPE_KEY]"
  },
  // Header Authorization: Bearer <token> / Basic <base64>
  {
    name: "auth_header",
    re: /(\bAuthorization\s*:\s*(?:Bearer|Basic|Token)\s+)([A-Za-z0-9._~+/=-]{12,})/gi,
    replace: (_, prefix) => `${prefix}${REDACTED}`
  },
  // Assignment eksplisit di .env / JSON / YAML (mis. API_KEY="...", password: "...")
  {
    name: "generic_secret_kv",
    re: /(["']?(?:[A-Z0-9_]*?(?:API_KEY|API_SECRET|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|BOT_TOKEN|AUTH_TOKEN|CLIENT_SECRET|DB_PASSWORD|POSTGRES_PASSWORD)|(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|bot[_-]?token|client[_-]?secret|password|passwd))["']?\s*[:=]\s*["']?)([^\s,"'`}\]]{8,})(["']?)/gi,
    replace: (match, prefix, val, suffix) => {
      // Jangan samarkan placeholder / variabel referensi seperti $API_KEY, ${SECRET}, <token>, [REDACTED]
      if (/^(?:\$|\{|\[REDACTED|<|your[_-]|changeme|example|placeholder|xxx|null|undefined|true|false)/i.test(val)) {
        return match;
      }
      return `${prefix}${REDACTED}${suffix}`;
    }
  }
];

function isRedactionEnabled() {
  return String(process.env.SECRET_REDACTION || "on").trim().toLowerCase() !== "off";
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Mengumpulkan nilai rahasia runtime dari process.env (hanya yang panjang >= 10 karakter agar tidak false-positive).
 */
function collectRuntimeSecrets(extraSecrets = []) {
  const secrets = new Set();
  for (const key of RUNTIME_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && val.trim().length >= 10) {
      secrets.add(val.trim());
    }
  }
  // Juga tangkap pool API_KEYS (dipisah koma / spasi / baris baru)
  if (process.env.API_KEYS) {
    for (const part of String(process.env.API_KEYS).split(/[\s,]+/)) {
      const clean = part.trim();
      if (clean.length >= 10) secrets.add(clean);
    }
  }
  if (Array.isArray(extraSecrets)) {
    for (const s of extraSecrets) {
      if (typeof s === "string" && s.trim().length >= 10) secrets.add(s.trim());
    }
  }
  return Array.from(secrets);
}

/**
 * Menyensor seluruh secret pada teks mentah.
 * @param {string} text
 * @param {{ force?: boolean, extraSecrets?: string[] }} [opts]
 * @returns {string}
 */
function redactSecrets(text, { force = false, extraSecrets = [] } = {}) {
  if (text === null || text === undefined) return "";
  const input = typeof text === "string" ? text : String(text);
  if (!input || (!force && !isRedactionEnabled())) return input;

  let out = input;

  // 1. Redaksi eksak terhadap nilai rahasia runtime dari .env
  const runtimeSecrets = collectRuntimeSecrets(extraSecrets);
  for (const secret of runtimeSecrets) {
    if (out.includes(secret)) {
      out = out.replace(new RegExp(escapeRegExp(secret), "g"), "[REDACTED:ENV_SECRET]");
    }
  }

  // 2. Redaksi berbasis pola regex lintas provider
  for (const rule of SECRET_PATTERNS) {
    out = out.replace(rule.re, rule.replace);
  }

  return out;
}

/**
 * Menyensor teks di dalam struktur objek/array secara rekursif (aman terhadap circular ref).
 */
function redactObject(value, opts = {}, seen = new WeakSet()) {
  if (typeof value === "string") return redactSecrets(value, opts);
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, opts, seen));
  }
  const copy = {};
  for (const [k, v] of Object.entries(value)) {
    copy[k] = redactObject(v, opts, seen);
  }
  return copy;
}

module.exports = {
  REDACTED,
  isRedactionEnabled,
  redactSecrets,
  redactObject,
  collectRuntimeSecrets
};
