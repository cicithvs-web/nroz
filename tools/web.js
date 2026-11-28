/**
 * tools/web.js — Tool internet kelas Hermes: web_search, Smart Markdown read_url (+ SPA Rescue & Spillover), http_request.
 *
 * read_url dan http_request memakai safeFetch, jadi tidak bisa menjangkau layanan lokal
 * VPS, jaringan Docker, atau endpoint metadata cloud (lihat lib/netGuard.js).
 */

const { truncate, truncateWithSpill } = require("./common");
const { safeFetch, BlockedUrlError } = require("../lib/netGuard");

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ""; }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ""; }
    });
}

/**
 * Konverter HTML -> Markdown Terstruktur (ala Hermes `web_tools_extract.py`):
 * Mempertahankan heading (#..######), blok kode <pre><code>, inline <code>, tautan [teks](url),
 * daftar bullet, blockquote, serta tabel Markdown pipa `| col |`!
 */
function htmlToCleanMarkdown(rawHtml, baseUrl = "") {
  if (!rawHtml) return "";

  const codeBlocks = [];
  let html = String(rawHtml)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|iframe|canvas|form|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, "");

  // Ambil <title> jika ada
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim() : "";
  html = html.replace(/<head[^>]*>[\s\S]*?<\/head>/gi, "");

  // Lindungi blok <pre> agar spasi & baris kodenya tidak rusak
  html = html.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const langMatch = inner.match(/class=["'][^"']*language-([a-z0-9_+-]+)/i);
    const lang = langMatch ? langMatch[1] : "";
    const codeText = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/^\n+|\n+$/g, "");
    const idx = codeBlocks.length;
    codeBlocks.push(`\n\n\`\`\`${lang}\n${codeText}\n\`\`\`\n\n`);
    return `__NROZ_CODEBLOCK_${idx}__`;
  });

  // Konversi <table> menjadi Markdown Table
  html = html.replace(/<table[^>]*>([\s\S]*?)<\/table>/gi, (_, tbl) => {
    const rows = [];
    const trMatches = tbl.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi);
    for (const tr of trMatches) {
      const cells = [...tr[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) =>
        decodeHtmlEntities(c[1].replace(/<[^>]+>/g, " "))
          .replace(/\s+/g, " ")
          .replace(/\|/g, "\\|")
          .trim()
      );
      if (cells.some(Boolean)) rows.push(cells);
    }
    if (rows.length === 0) return "";
    const cols = Math.max(...rows.map((r) => r.length));
    const norm = rows.map((r) => [...r, ...Array(cols - r.length).fill("")]);
    const mdRows = [
      `| ${norm[0].join(" | ")} |`,
      `| ${Array(cols).fill("---").join(" | ")} |`,
      ...norm.slice(1).map((r) => `| ${r.join(" | ")} |`)
    ];
    return `\n\n${mdRows.join("\n")}\n\n`;
  });

  // Heading, inline code, bold, italic, link, list, blockquote, paragraf
  html = html
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => {
      const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      return clean ? `\n\n${"#".repeat(Number(lvl))} ${clean}\n\n` : "";
    })
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
      const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
      return clean ? `\`${clean}\`` : "";
    })
    .replace(/<(strong|b)[^>]*>([\s\S]*?)<\/\1>/gi, (_, _tag, inner) => {
      const clean = inner.replace(/<[^>]+>/g, "").trim();
      return clean ? `**${clean}**` : "";
    })
    .replace(/<a[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
      const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      if (!label) return "";
      let resolved = href.trim();
      if (baseUrl && !/^https?:\/\//i.test(resolved) && !resolved.startsWith("mailto:") && !resolved.startsWith("javascript:")) {
        try { resolved = new URL(resolved, baseUrl).href; } catch {}
      }
      if (!/^https?:\/\//i.test(resolved)) return label;
      return `[${label}](${resolved})`;
    })
    .replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner) => {
      const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      return clean ? `\n\n> ${clean}\n\n` : "";
    })
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => {
      const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
      return clean ? `\n- ${clean}` : "";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|section|article|main|tr|ul|ol)>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");

  let text = decodeHtmlEntities(html)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // Kembalikan blok kode <pre>
  for (let i = 0; i < codeBlocks.length; i++) {
    text = text.split(`__NROZ_CODEBLOCK_${i}__`).join(codeBlocks[i]);
  }
  text = text.replace(/\n{3,}/g, "\n\n").trim();

  if (pageTitle && !text.startsWith(`# ${pageTitle}`)) {
    text = `# ${pageTitle}\n\n${text}`;
  }
  return text;
}

/** Jika `extract_goal` diberikan, prioritaskan bagian dokumen yang relevan dengan kata kunci tujuan. */
function focusSectionsByGoal(markdown, goal) {
  if (!goal || typeof goal !== "string" || markdown.length < 3000) return markdown;
  const keywords = goal
    .toLowerCase()
    .split(/[^a-z0-9_]+/i)
    .filter((w) => w.length >= 3);
  if (keywords.length === 0) return markdown;

  const sections = markdown.split(/\n(?=##?\s)/);
  if (sections.length <= 2) return markdown;

  const scored = sections.map((sec, idx) => {
    const low = sec.toLowerCase();
    let score = idx === 0 ? 2 : 0;
    for (const kw of keywords) {
      if (low.includes(kw)) score += 3;
    }
    return { sec, idx, score };
  });

  const hits = scored.filter((s) => s.score >= 3);
  if (hits.length === 0) return markdown;

  hits.sort((a, b) => b.score - a.score || a.idx - b.idx);
  const top = hits.slice(0, 6).sort((a, b) => a.idx - b.idx);
  return `🎯 _[Difokuskan ke bagian relevan untuk: "${goal.trim()}"]_\n\n` + top.map((t) => t.sec.trim()).join("\n\n---\n\n");
}

/**
 * Tool: web_search
 */
async function toolWebSearch({ query }) {
  if (!query || typeof query !== "string") {
    return "❌ Parameter 'query' wajib berupa string.";
  }

  try {
    const encodedQuery = encodeURIComponent(query);
    const url = `https://html.duckduckgo.com/html/?q=${encodedQuery}`;

    const response = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
      },
      signal: AbortSignal.timeout(10_000)
    });

    const html = await response.text();
    const titleMatches = [...html.matchAll(/<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi)];
    const snippetMatches = [...html.matchAll(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)];

    const results = [];
    for (let i = 0; i < Math.min(6, titleMatches.length); i++) {
      const rawTitle = decodeHtmlEntities(titleMatches[i][2].replace(/<[^>]+>/g, "")).trim();
      let rawUrl = titleMatches[i][1];
      const matchUddg = rawUrl.match(/uddg=([^&]+)/);
      if (matchUddg) {
        try { rawUrl = decodeURIComponent(matchUddg[1]); } catch (_) {}
      } else if (rawUrl.startsWith("//")) {
        rawUrl = "https:" + rawUrl;
      }

      const snippet = snippetMatches[i]
        ? decodeHtmlEntities(snippetMatches[i][1].replace(/<[^>]+>/g, "")).trim()
        : "(tidak ada ringkasan)";

      results.push(`${i + 1}. ${rawTitle}\n   ${snippet}\n   🔗 ${rawUrl}`);
    }

    if (results.length === 0) {
      return `🔍 Pencarian "${query}": Tidak ditemukan hasil.`;
    }

    return `🔍 Hasil pencarian "${query}":\n\n${results.join("\n\n")}`;
  } catch (err) {
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return `⏱️ Pencarian timeout setelah 10 detik.`;
    }
    return `❌ Gagal melakukan pencarian: ${err.message}`;
  }
}

/**
 * Tool: read_url (Smart Markdown Extractor + SPA/JS Rescue + Spillover Guard)
 */
async function toolReadUrl({ url, extract_goal, max_chars, sessionId } = {}) {
  if (!url || typeof url !== "string") {
    return "❌ Parameter 'url' wajib berupa string URL yang valid.";
  }
  if (!/^https?:\/\//i.test(url)) {
    return "❌ URL harus dimulai dengan http:// atau https://";
  }

  const charLimit = Math.min(Math.max(Number(max_chars) || 8000, 1500), 25_000);

  const tryReaderRescue = async () => {
    try {
      const rescueResp = await safeFetch(`https://r.jina.ai/${url}`, {
        headers: {
          Accept: "text/markdown,text/plain;q=0.9,*/*;q=0.8",
          "X-Return-Format": "markdown"
        },
        signal: AbortSignal.timeout(14_000)
      });
      if (!rescueResp.ok) return null;
      const md = (await rescueResp.text()).trim();
      return md.length >= 80 ? md : null;
    } catch (_) {
      return null;
    }
  };

  try {
    const response = await safeFetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/markdown,text/html,application/xhtml+xml,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.7"
      },
      signal: AbortSignal.timeout(12_000)
    });

    if (response.status === 403 || response.status === 429 || response.status === 503) {
      const rescued = await tryReaderRescue();
      if (rescued) {
        const focused = focusSectionsByGoal(rescued, extract_goal);
        return truncateWithSpill(focused, { sessionId, label: "url", limit: charLimit });
      }
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const rawBody = await response.text();

    if (!contentType.includes("html")) {
      return truncateWithSpill(rawBody, { sessionId, label: "url_raw", limit: charLimit });
    }

    let markdown = htmlToCleanMarkdown(rawBody, url);
    const looksLikeEmptySpa =
      markdown.replace(/^# .+\n+/, "").trim().length < 120 &&
      /(id=["'](?:root|app|__next)["']|enable javascript|just a moment)/i.test(rawBody);

    if (looksLikeEmptySpa) {
      const rescued = await tryReaderRescue();
      if (rescued) markdown = rescued;
    }

    if (!markdown.trim()) {
      return "⚠️ Halaman berhasil diambil tapi tidak mengandung konten teks (kemungkinan SPA penuh — gunakan `browser_navigate` untuk merender JS).";
    }

    const focused = focusSectionsByGoal(markdown, extract_goal);
    return truncateWithSpill(focused, { sessionId, label: "url", limit: charLimit });
  } catch (err) {
    if (err instanceof BlockedUrlError) return `⛔ ${err.message}`;
    const rescued = await tryReaderRescue();
    if (rescued) {
      const focused = focusSectionsByGoal(rescued, extract_goal);
      return truncateWithSpill(focused, { sessionId, label: "url", limit: charLimit });
    }
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return `⏱️ Request ke URL timeout setelah 12 detik.`;
    }
    return `❌ Gagal membaca URL: ${err.message}`;
  }
}

/**
 * Tool: http_request
 */
async function toolHttpRequest({ method, url, headers, body, sessionId }) {
  if (!method || !url) {
    return "❌ Parameter 'method' dan 'url' wajib diisi.";
  }
  if (!/^https?:\/\//i.test(url)) {
    return "❌ URL harus dimulai dengan http:// atau https://";
  }

  const upperMethod = String(method).trim().toUpperCase();

  try {
    const options = {
      method: upperMethod,
      headers: {
        "User-Agent": "NrozBot/1.0",
        ...(headers || {})
      },
      signal: AbortSignal.timeout(15_000)
    };

    if (body && (upperMethod === "POST" || upperMethod === "PUT" || upperMethod === "PATCH" || upperMethod === "DELETE")) {
      options.body = body;
      if (!options.headers["Content-Type"] && !options.headers["content-type"]) {
        try {
          JSON.parse(body);
          options.headers["Content-Type"] = "application/json";
        } catch (_) {
          options.headers["Content-Type"] = "text/plain";
        }
      }
    }

    const response = await safeFetch(url, options);
    const responseText = await response.text();

    const statusLine = `${response.status} ${response.statusText}`;
    const respHeaders = {};
    response.headers.forEach((value, key) => {
      respHeaders[key] = value;
    });

    const result = [
      `📡 ${upperMethod} ${url}`,
      `Status: ${statusLine}`,
      `Content-Type: ${respHeaders["content-type"] || "(tidak ada)"}`,
      ``,
      `Response Body:`,
      responseText
    ].join("\n");

    return truncateWithSpill(result, { sessionId, label: "http", limit: 6000 });
  } catch (err) {
    if (err instanceof BlockedUrlError) return `⛔ ${err.message}`;
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      return `⏱️ HTTP request timeout setelah 15 detik.`;
    }
    return `❌ Gagal melakukan HTTP request: ${err.message}`;
  }
}

module.exports = {
  toolWebSearch,
  toolReadUrl,
  toolHttpRequest,
  htmlToCleanMarkdown,
  focusSectionsByGoal
};
