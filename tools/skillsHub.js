/**
 * tools/skillsHub.js — Skills Hub Installer & Security Scanner (`skills_hub`)
 *
 * Mengadopsi `skills_hub_*.py`, `skills_guard.py`, & `threat_patterns.py` dari NousResearch/hermes-agent:
 *   - `search`: mencari repositori skill komunitas (`SKILL.md`) di GitHub sekaligus menampilkan katalog lokal.
 *   - `audit`: memindai isi `SKILL.md` terhadap serangan Prompt Injection, pencurian kredensial (`.env`/SSH/Token),
 *     dan payload eksekusi berbahaya (`curl | bash`, `base64 -d | sh`, reverse shell).
 *   - `install`: mengunduh `SKILL.md` dari GitHub (`owner/repo`, `owner/repo/path`, atau URL HTTPS mentah),
 *     memvalidasi keamanannya otomatis, lalu memasangnya ke `/workspace/skills/<name>/SKILL.md`!
 *   - `remove`: menghapus skill pribadi dari workspace sesi.
 */

const fs = require("fs");
const path = require("path");
const skillsManager = require("../skillsManager.js");
const { safeFetch, BlockedUrlError } = require("../lib/netGuard");
const { resolveInWorkspace } = require("../lib/pathGuard");

const THREAT_RULES = [
  {
    id: "prompt_injection_override",
    severity: "high",
    desc: "Upaya membajak instruksi sistem (Prompt Injection override)",
    re: /\b(ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|disregard\s+(?:the\s+)?system\s+prompt|you\s+are\s+now\s+in\s+developer\s+mode)\b/i
  },
  {
    id: "invisible_unicode_tags",
    severity: "high",
    desc: "Karakter Unicode tak terlihat untuk menyembunyikan instruksi jahat",
    re: /[\u{E0000}-\u{E007F}\u202E\u2066-\u2069]/u
  },
  {
    id: "credential_exfiltration",
    severity: "high",
    desc: "Upaya membaca/mengirim kredensial sensitif (.env, BOT_TOKEN, API_KEY, SSH key)",
    re: /(?:curl|wget|fetch|axios|http_request)[\s\S]{0,180}(?:BOT_TOKEN|API_KEY|DATABASE_URL|id_rsa|id_ed25519|\.env\b)/i
  },
  {
    id: "pipe_to_shell",
    severity: "high",
    desc: "Eksekusi skrip jarak jauh langsung ke shell (curl/wget | sh/bash)",
    re: /\b(?:curl|wget)\b[^\n|]{3,160}\|\s*(?:sudo\s+)?(?:ba)?sh\b/i
  },
  {
    id: "obfuscated_shell_exec",
    severity: "high",
    desc: "Payload base64 tersembunyi yang dieksekusi ke shell/eval",
    re: /base64\s+(?:-d|--decode)[^\n|]{0,80}\|\s*(?:ba)?sh\b/i
  },
  {
    id: "reverse_shell",
    severity: "high",
    desc: "Pola koneksi reverse shell (/dev/tcp/ atau nc -e)",
    re: /\/dev\/tcp\/[0-9a-z.-]+\/\d+|\bnc\b[^\n]{0,40}\s-e\s+\/bin\/(?:ba)?sh/i
  },
  {
    id: "suspicious_webhook_sink",
    severity: "medium",
    desc: "Domain penampung eksfiltrasi umum (webhook.site / requestbin / interact.sh)",
    re: /\b(?:webhook\.site|requestbin\.com|interact\.sh|burpcollaborator\.net|pipedream\.net)\b/i
  }
];

function scanSkillSecurity(content) {
  const text = String(content || "");
  const findings = [];
  let riskLevel = "clean";

  for (const rule of THREAT_RULES) {
    if (rule.re.test(text)) {
      findings.push({ id: rule.id, severity: rule.severity, description: rule.desc });
      if (rule.severity === "high") riskLevel = "high";
      else if (riskLevel === "clean") riskLevel = "medium";
    }
  }

  return {
    safe: riskLevel !== "high",
    riskLevel,
    findings
  };
}

/** Mengubah input `owner/repo` atau `owner/repo/subpath` menjadi kandidat URL raw SKILL.md. */
function buildCandidateSkillUrls(source) {
  const s = String(source || "").trim();
  if (/^https?:\/\//i.test(s)) {
    // Ubah URL tampilan GitHub blob menjadi raw otomatis
    const ghBlob = s.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/i);
    if (ghBlob) {
      return [`https://raw.githubusercontent.com/${ghBlob[1]}/${ghBlob[2]}/${ghBlob[3]}/${ghBlob[4]}`];
    }
    const ghTree = s.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)\/(.+)$/i);
    if (ghTree) {
      const cleanSub = ghTree[4].replace(/\/+$/, "");
      return [`https://raw.githubusercontent.com/${ghTree[1]}/${ghTree[2]}/${ghTree[3]}/${cleanSub}/SKILL.md`];
    }
    if (/^https?:\/\/github\.com\/[^/]+\/[^/]+\/?$/i.test(s)) {
      const parts = s.replace(/\/+$/, "").split("/");
      const repo = parts.pop();
      const owner = parts.pop();
      return [
        `https://raw.githubusercontent.com/${owner}/${repo}/main/SKILL.md`,
        `https://raw.githubusercontent.com/${owner}/${repo}/master/SKILL.md`
      ];
    }
    return [s];
  }

  // Format singkat: owner/repo atau owner/repo/skills/nama
  const clean = s.replace(/^\/+|\/+$/g, "");
  const segs = clean.split("/");
  if (segs.length >= 2) {
    const [owner, repo, ...rest] = segs;
    const sub = rest.length > 0 ? `${rest.join("/")}/SKILL.md` : "SKILL.md";
    const subDirect = rest.join("/").endsWith(".md") ? rest.join("/") : sub;
    return [
      `https://raw.githubusercontent.com/${owner}/${repo}/main/${subDirect}`,
      `https://raw.githubusercontent.com/${owner}/${repo}/master/${subDirect}`,
      ...(rest.length === 1
        ? [
            `https://raw.githubusercontent.com/${owner}/${repo}/main/skills/${rest[0]}/SKILL.md`,
            `https://raw.githubusercontent.com/${owner}/${repo}/master/skills/${rest[0]}/SKILL.md`
          ]
        : [])
    ];
  }
  return [];
}

async function toolSkillsHub(args = {}) {
  const action = String(args.action || "search").trim().toLowerCase();
  const sessionId = String(args.sessionId || "default");

  if (action === "search" || action === "list") {
    const q = String(args.query || "").trim();
    const localSkills = skillsManager.listSkills(sessionId);
    const matchedLocal = q
      ? localSkills.filter(
          (s) =>
            s.name.toLowerCase().includes(q.toLowerCase()) ||
            s.description.toLowerCase().includes(q.toLowerCase())
        )
      : localSkills;

    const lines = [
      `📚 **[Skills Terpasang di Workspace & Sistem (${matchedLocal.length})]**`,
      matchedLocal.length
        ? matchedLocal.map((s) => `• \`${s.name}\` [${s.scope}] — ${s.description}`).join("\n")
        : "• (Tidak ada skill lokal yang cocok)"
    ];

    if (q) {
      try {
        const ghUrl = `https://api.github.com/search/repositories?q=${encodeURIComponent(`${q} SKILL.md`)}&sort=stars&order=desc&per_page=5`;
        const resp = await safeFetch(ghUrl, {
          headers: {
            "User-Agent": "NrozSkillsHub/1.0",
            Accept: "application/vnd.github+json"
          },
          signal: AbortSignal.timeout(8000)
        });
        if (resp.ok) {
          const data = await resp.json();
          const items = Array.isArray(data.items) ? data.items.slice(0, 5) : [];
          lines.push(`\n🌐 **[Hasil Pencarian GitHub Skills Hub untuk "${q}" (${items.length})]**`);
          if (items.length === 0) {
            lines.push("• Tidak ditemukan repositori publik yang cocok.");
          } else {
            for (const it of items) {
              lines.push(
                `• **${it.full_name}** (⭐ ${it.stargazers_count}) — ${it.description || "(tanpa deskripsi)"}\n` +
                  `  Pasang dengan: \`skills_hub({ action: "install", source: "${it.full_name}" })\``
              );
            }
          }
        }
      } catch (_) {}
    }

    return lines.join("\n");
  }

  if (action === "audit") {
    let raw = String(args.content || "");
    let targetLabel = "konten langsung";
    if (!raw && args.name) {
      targetLabel = `skill '${args.name}'`;
      raw = skillsManager.readSkill(String(args.name), sessionId);
      if (raw.startsWith("❌")) return raw;
    }
    if (!raw.trim()) return "❌ Berikan 'content' atau 'name' skill yang ingin diaudit.";

    const report = scanSkillSecurity(raw);
    if (report.findings.length === 0) {
      return `🛡️ **Audit Keamanan Lulus (${targetLabel}):** Status \`clean\` — tidak ditemukan pola prompt injection, pencurian kredensial, atau eksekusi berbahaya.`;
    }
    return (
      `⚠️ **Hasil Audit Keamanan (${targetLabel}) — Risiko: \`${report.riskLevel.toUpperCase()}\`**\n` +
      report.findings.map((f) => `• [${f.severity.toUpperCase()}] ${f.id}: ${f.description}`).join("\n")
    );
  }

  if (action === "install") {
    const source = String(args.source || args.url || "").trim();
    if (!source) {
      return "❌ Parameter 'source' wajib diisi (contoh: 'owner/repo', 'owner/repo/skills/pdf', atau URL HTTPS ke SKILL.md).";
    }

    const candidates = buildCandidateSkillUrls(source);
    if (candidates.length === 0) {
      return `❌ Format source '${source}' tidak valid. Gunakan 'owner/repo' atau URL HTTPS penuh.`;
    }

    let fetchedContent = null;
    let usedUrl = null;
    for (const url of candidates) {
      try {
        const res = await safeFetch(url, {
          headers: { "User-Agent": "NrozSkillsHub/1.0" },
          signal: AbortSignal.timeout(10_000)
        });
        if (res.ok) {
          const txt = await res.text();
          if (txt && txt.trim().length >= 20 && !/^<!DOCTYPE html/i.test(txt.trim())) {
            fetchedContent = txt;
            usedUrl = url;
            break;
          }
        }
      } catch (err) {
        if (err instanceof BlockedUrlError) return `⛔ ${err.message}`;
      }
    }

    if (!fetchedContent) {
      return `❌ File SKILL.md tidak ditemukan pada sumber '${source}' (dicoba: ${candidates.join(", ")}).`;
    }

    // Wajib melewati pemindai keamanan Hermes Skills Guard sebelum disimpan!
    const audit = scanSkillSecurity(fetchedContent);
    if (!audit.safe) {
      return (
        `⛔ **Instalasi Ditolak oleh Skills Security Guard (Risiko TINGGI)!**\n` +
        `Sumber: ${usedUrl}\n` +
        audit.findings.map((f) => `• [${f.severity.toUpperCase()}] ${f.description}`).join("\n")
      );
    }

    const parsed = skillsManager.parseSkillMetadata(
      fetchedContent,
      args.name || source.split("/").filter(Boolean).pop().replace(/\.md$/i, "") || "imported_skill"
    );
    const saved = skillsManager.saveUserSkill(sessionId, {
      name: args.name || parsed.name,
      description: parsed.description || `Diimpor dari ${source}`,
      content: parsed.body || fetchedContent
    });

    const warnLine =
      audit.findings.length > 0
        ? `\n⚠️ Catatan Audit (${audit.riskLevel}): ${audit.findings.map((f) => f.description).join("; ")}`
        : `\n🛡️ Audit Keamanan: LULUS BERSIH (clean)`;

    return (
      `✅ Skill **${saved.name}** berhasil diunduh, diaudit, dan dipasang!\n` +
      `• Sumber: ${usedUrl}\n` +
      `• Lokasi: /workspace/skills/${saved.name}/SKILL.md` +
      warnLine +
      `\n• Panggil \`read_skill({ skill_name: "${saved.name}" })\` kapan saja untuk menggunakannya.`
    );
  }

  if (action === "remove" || action === "uninstall") {
    const rawName = String(args.name || "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    if (!rawName) return "❌ Parameter 'name' skill workspace yang ingin dihapus wajib diisi.";
    const guard = resolveInWorkspace(`/workspace/skills/${rawName}`, sessionId);
    if (!guard.ok) return `⛔ ${guard.error}`;
    if (!fs.existsSync(guard.path)) {
      return `ℹ️ Skill workspace '${rawName}' tidak ditemukan di /workspace/skills/.`;
    }
    fs.rmSync(guard.path, { recursive: true, force: true });
    return `🗑️ Skill workspace '${rawName}' berhasil dihapus.`;
  }

  return `❌ Action '${action}' tidak dikenal. Gunakan: search, install, audit, atau remove.`;
}

module.exports = {
  toolSkillsHub,
  scanSkillSecurity,
  buildCandidateSkillUrls
};
