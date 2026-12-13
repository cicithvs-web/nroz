/**
 * whatsapp/richFormatter.js — Format & pengiriman balasan AI ke WhatsApp:
 *   1. Pembersihan Markdown (GFM/Telegram -> WhatsApp) di luar code block
 *   2. AI Rich Response Baileys v7 (code block syntax-highlighted + tabel responsif)
 *   3. Fallback aman ke teks biasa dengan pemecahan pesan panjang (<= 4000 char, code-fence aware)
 *
 * Diadaptasi bersih dari `cicithvs-web/wa` v5.0.0 (`src/ui.js` & `src/ai.js`).
 */

const crypto = require("crypto");
const { loadBaileys } = require("./baileysLoader");

const TEXT_ENCODER = new TextEncoder();
const MAX_RICH_LEN = 12_000;
const WA_CHUNK_LIMIT = 4_000;

// Nilai enum standar proto.AIRichResponseSubMessageType & CodeHighlightType di Baileys v7
const DEFAULT_SUB_TYPE = {
  AI_RICH_RESPONSE_TEXT: 1,
  AI_RICH_RESPONSE_CODE: 2,
  AI_RICH_RESPONSE_TABLE: 4
};

const DEFAULT_CODE_HL = {
  AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT: 0,
  AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD: 1,
  AI_RICH_RESPONSE_CODE_HIGHLIGHT_METHOD: 2,
  AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING: 3,
  AI_RICH_RESPONSE_CODE_HIGHLIGHT_NUMBER: 4,
  AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT: 5
};

const LANG_KEYWORDS = {
  javascript: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete",
    "do", "else", "export", "extends", "false", "finally", "for", "from", "function", "if", "import",
    "in", "instanceof", "let", "new", "null", "of", "return", "static", "super", "switch", "this",
    "throw", "true", "try", "typeof", "undefined", "var", "void", "while", "yield"
  ]),
  typescript: new Set([
    "any", "as", "async", "await", "boolean", "break", "case", "catch", "class", "const", "continue",
    "default", "delete", "else", "enum", "export", "extends", "false", "finally", "for", "from",
    "function", "if", "implements", "import", "in", "interface", "keyof", "let", "new", "null",
    "number", "of", "private", "protected", "public", "readonly", "return", "static", "string",
    "super", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "unknown",
    "var", "void", "while"
  ]),
  python: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
    "else", "except", "False", "finally", "for", "from", "global", "if", "import", "in", "is",
    "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True", "try", "while",
    "with", "yield"
  ]),
  bash: new Set([
    "case", "do", "done", "echo", "elif", "else", "esac", "export", "fi", "for", "function", "if",
    "in", "local", "return", "then", "until", "while"
  ]),
  sql: new Set([
    "SELECT", "FROM", "WHERE", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE",
    "TABLE", "DROP", "ALTER", "JOIN", "LEFT", "RIGHT", "INNER", "ON", "GROUP", "BY", "ORDER",
    "LIMIT", "AS", "AND", "OR", "NOT", "NULL", "PRIMARY", "KEY",
    "select", "from", "where", "insert", "into", "values", "update", "set", "delete", "create",
    "table", "drop", "alter", "join", "left", "right", "inner", "on", "group", "by", "order",
    "limit", "as", "and", "or"
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "for",
    "func", "go", "goto", "if", "import", "interface", "map", "package", "range", "return", "select",
    "struct", "switch", "type", "var"
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "else", "enum", "extern", "false",
    "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref",
    "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use",
    "where", "while"
  ])
};

const LANG_ALIASES = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  py: "python",
  sh: "bash",
  shell: "bash",
  zsh: "bash"
};

const LEXER_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\b([A-Za-z_$][\w$]*)(?=\s*\()|\b([A-Za-z_$][\w$]*)\b|\b(\d+(?:\.\d+)?)\b|([^\s\w"'`/]+|\s+|.)/g;

/**
 * Konversi format GFM/Telegram ke gaya WhatsApp HANYA di luar fenced code block:
 * - Strip `<tg-thinking>...</tg-thinking>` & tag `<details>`/`<summary>`
 * - Heading `### Judul` -> `*Judul*`
 * - `**bold**` -> `*bold*`
 * - `~~strike~~` -> `~strike~`
 * - Link `[label](url)` -> `label (url)`
 */
function cleanMarkdownForWhatsApp(text) {
  const parts = String(text || "").split(/(```[\s\S]*?```)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part; // isi fenced code block tetap utuh
      return part
        .replace(/<tg-thinking>[\s\S]*?<\/tg-thinking>/gi, "")
        .replace(/<\/?details>/gi, "")
        .replace(/<summary>([\s\S]*?)<\/summary>/gi, "*$1*\n")
        .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
        .replace(/\*\*([^*\n]+)\*\*/g, "*$1*")
        .replace(/~~([^~\n]+)~~/g, "~$1~")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)");
    })
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function tokenizeCode(code, language = "javascript", codeHlEnum = DEFAULT_CODE_HL) {
  const normLang = LANG_ALIASES[String(language || "").toLowerCase()] || String(language || "").toLowerCase() || "javascript";
  const keywords = LANG_KEYWORDS[normLang] || LANG_KEYWORDS.javascript;
  const blocks = [];

  LEXER_RE.lastIndex = 0;
  let match;
  while ((match = LEXER_RE.exec(code)) !== null) {
    if (match[1]) {
      blocks.push({ highlightType: codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT, codeContent: match[1] });
    } else if (match[2]) {
      blocks.push({ highlightType: codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING, codeContent: match[2] });
    } else if (match[3]) {
      blocks.push({
        highlightType: keywords.has(match[3])
          ? codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD
          : codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_METHOD,
        codeContent: match[3]
      });
    } else if (match[4]) {
      blocks.push({
        highlightType: keywords.has(match[4])
          ? codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD
          : codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT,
        codeContent: match[4]
      });
    } else if (match[5]) {
      blocks.push({ highlightType: codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_NUMBER, codeContent: match[5] });
    } else if (match[6]) {
      blocks.push({ highlightType: codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT, codeContent: match[6] });
    }
  }

  return blocks.length
    ? blocks
    : [{ highlightType: codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT, codeContent: code }];
}

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableSeparator(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTextAndTables(textChunk, subTypeEnum = DEFAULT_SUB_TYPE) {
  const lines = textChunk.split("\n");
  const out = [];
  let textBuf = [];
  let hasTable = false;

  const flushText = () => {
    const joined = textBuf.join("\n").trim();
    textBuf = [];
    if (joined) {
      out.push({
        messageType: subTypeEnum.AI_RICH_RESPONSE_TEXT,
        messageText: joined
      });
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const next = lines[i + 1];

    if (line.includes("|") && next && isTableSeparator(next)) {
      const headers = splitTableRow(line);
      if (headers.length >= 2) {
        flushText();
        hasTable = true;
        const rows = [{ isHeading: true, items: headers }];
        i += 2;
        while (i < lines.length && lines[i].trim().includes("|") && !lines[i].trim().startsWith("```")) {
          const cells = splitTableRow(lines[i]);
          if (cells.length >= 2) {
            while (cells.length < headers.length) cells.push("");
            rows.push({ isHeading: false, items: cells.slice(0, headers.length) });
          }
          i++;
        }
        out.push({
          messageType: subTypeEnum.AI_RICH_RESPONSE_TABLE,
          tableMetadata: { title: "", rows }
        });
        continue;
      }
    }

    textBuf.push(line);
    i++;
  }

  flushText();
  return { items: out, hasTable };
}

function parseMarkdownToRichSubmessages(
  markdown,
  { subTypeEnum = DEFAULT_SUB_TYPE, codeHlEnum = DEFAULT_CODE_HL } = {}
) {
  const raw = String(markdown || "");
  const codeFenceRe = /```([a-zA-Z0-9_+#.-]*)\r?\n([\s\S]*?)```/g;
  const submessages = [];
  let lastIndex = 0;
  let hasRichBlocks = false;
  let match;

  while ((match = codeFenceRe.exec(raw)) !== null) {
    const before = raw.slice(lastIndex, match.index);
    if (before.trim()) {
      const parsed = parseTextAndTables(before, subTypeEnum);
      if (parsed.hasTable) hasRichBlocks = true;
      submessages.push(...parsed.items);
    }

    const lang = (match[1] || "text").trim() || "text";
    const code = match[2].replace(/\r?\n$/, "");
    if (code.trim()) {
      hasRichBlocks = true;
      submessages.push({
        messageType: subTypeEnum.AI_RICH_RESPONSE_CODE,
        codeMetadata: {
          codeLanguage: lang,
          codeBlocks: tokenizeCode(code, lang, codeHlEnum)
        }
      });
    }

    lastIndex = match.index + match[0].length;
  }

  const after = raw.slice(lastIndex);
  if (after.trim()) {
    const parsed = parseTextAndTables(after, subTypeEnum);
    if (parsed.hasTable) hasRichBlocks = true;
    submessages.push(...parsed.items);
  }

  return { hasRichBlocks, submessages };
}

/**
 * Pecah pesan panjang WhatsApp (<= limit char) tanpa memutus blok kode ```lang ... ```.
 */
function splitWhatsAppMessage(text, limit = WA_CHUNK_LIMIT) {
  const str = String(text || "");
  if (str.length <= limit) return [str];

  const lines = str.split("\n");
  const chunks = [];
  let current = "";
  let codeBlockOpen = false;
  let codeLang = "";

  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      codeBlockOpen = !codeBlockOpen;
      codeLang = codeBlockOpen ? line.trim().replace(/`/g, "") : "";
    }

    // Jika satu baris tunggal lebih panjang dari limit, potong aman
    if (line.length > limit - 20) {
      if (current.trim()) {
        if (codeBlockOpen) current += "\n```";
        chunks.push(current.trimEnd());
        current = codeBlockOpen ? "```" + codeLang + "\n" : "";
      }
      for (let pos = 0; pos < line.length; pos += limit - 40) {
        const piece = line.slice(pos, pos + (limit - 40));
        chunks.push(codeBlockOpen ? "```" + codeLang + "\n" + piece + "\n```" : piece);
      }
      continue;
    }

    if (current.length + line.length + 1 > limit) {
      if (codeBlockOpen) current += "\n```";
      chunks.push(current.trimEnd());
      current = codeBlockOpen ? "```" + codeLang + "\n" + line + "\n" : line + "\n";
    } else {
      current += line + "\n";
    }
  }

  if (current.trim().length > 0) chunks.push(current.trimEnd());
  return chunks.length ? chunks : [str.slice(0, limit)];
}

function buildUnifiedResponse(submessages, uuid, subTypeEnum, codeHlNames) {
  return {
    response_id: uuid,
    sections: submessages.map((sub) => {
      if (sub.messageType === subTypeEnum.AI_RICH_RESPONSE_CODE) {
        const cm = sub.codeMetadata;
        return {
          view_model: {
            primitive: {
              language: cm.codeLanguage || "text",
              code_blocks: (cm.codeBlocks || []).map((b) => ({
                content: b.codeContent,
                type: codeHlNames[b.highlightType] || "DEFAULT"
              })),
              __typename: "GenAICodeUXPrimitive"
            },
            __typename: "GenAISingleLayoutViewModel"
          }
        };
      }
      if (sub.messageType === subTypeEnum.AI_RICH_RESPONSE_TABLE) {
        const tm = sub.tableMetadata;
        return {
          view_model: {
            primitive: {
              title: tm.title || "",
              rows: (tm.rows || []).map((row) => ({
                is_header: Boolean(row.isHeading),
                cells: row.items || [],
                markdown_cells: (row.items || []).map((item) => ({ text: String(item) }))
              })),
              __typename: "GenATableUXPrimitive"
            },
            __typename: "GenAISingleLayoutViewModel"
          }
        };
      }
      return {
        view_model: {
          primitive: {
            text: sub.messageText || "",
            inline_entities: [],
            __typename: "GenAIMarkdownTextUXPrimitive"
          },
          __typename: "GenAISingleLayoutViewModel"
        }
      };
    })
  };
}

function createBotMetadataProof() {
  const sig = crypto.randomBytes(64);
  const makeCert = (len) => {
    const cert = crypto.randomBytes(len);
    cert[0] = 48;
    cert[1] = 130;
    return cert;
  };
  return {
    certificateChain: [makeCert(685), makeCert(892)],
    version: 1,
    useCase: 1,
    signature: sig
  };
}

async function trySendRichResponse(sock, jid, markdownText, { disclaimerText = "", quoted = null, rememberSent = null } = {}) {
  if (!markdownText || markdownText.length > MAX_RICH_LEN || typeof sock?.relayMessage !== "function") {
    return null;
  }

  try {
    const baileys = await loadBaileys();
    const { proto, generateWAMessageFromContent, generateMessageIDV2, normalizeMessageContent, getContentType, jidNormalizedUser } = baileys;
    const subTypeEnum = proto?.AIRichResponseSubMessageType || DEFAULT_SUB_TYPE;
    const codeHlEnum = proto?.AIRichResponseCodeHighlightType || DEFAULT_CODE_HL;
    const codeHlNames = {
      [codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_DEFAULT]: "DEFAULT",
      [codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_KEYWORD]: "KEYWORD",
      [codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_METHOD]: "METHOD",
      [codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_STRING]: "STRING",
      [codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_NUMBER]: "NUMBER",
      [codeHlEnum.AI_RICH_RESPONSE_CODE_HIGHLIGHT_COMMENT]: "COMMENT"
    };

    const { hasRichBlocks, submessages } = parseMarkdownToRichSubmessages(markdownText, { subTypeEnum, codeHlEnum });
    if (!hasRichBlocks || !submessages.length) return null;

    const uuid = crypto.randomUUID();
    const unified = buildUnifiedResponse(submessages, uuid, subTypeEnum, codeHlNames);
    const userJid = sock.authState?.creds?.me?.id || sock.user?.id || "";

    let quotedCtx = {};
    if (quoted?.key && quoted?.message) {
      try {
        const participant = quoted.key.fromMe
          ? userJid
          : quoted.participant || quoted.key.participant || quoted.key.remoteJid;
        let quotedMsg = normalizeMessageContent(quoted.message);
        const msgType = getContentType(quotedMsg);
        if (msgType) {
          quotedMsg = proto.Message.create({ [msgType]: quotedMsg[msgType] });
          const inner = quotedMsg[msgType];
          if (inner && typeof inner === "object" && "contextInfo" in inner) {
            delete inner.contextInfo;
          }
          quotedCtx = {
            stanzaId: quoted.key.id,
            participant: jidNormalizedUser(participant),
            quotedMessage: quotedMsg,
            ...(jid !== quoted.key.remoteJid ? { remoteJid: quoted.key.remoteJid } : {})
          };
        }
      } catch (_) {}
    }

    const richResponseMessage = proto.AIRichResponseMessage.create({
      messageType: proto.AIRichResponseMessageType.AI_RICH_RESPONSE_TYPE_STANDARD,
      submessages,
      unifiedResponse: {
        data: TEXT_ENCODER.encode(JSON.stringify(unified))
      },
      contextInfo: {
        ...quotedCtx,
        isForwarded: true,
        forwardingScore: 1,
        forwardedAiBotMessageInfo: { botJid: "867051314767696@bot" },
        forwardOrigin: 4
      }
    });

    const botMetadata = {
      botResponseId: uuid,
      verificationMetadata: {
        proofs: [createBotMetadataProof()]
      },
      ...(disclaimerText ? { messageDisclaimerText: disclaimerText } : {})
    };

    const rawMessage = {
      messageContextInfo: { botMetadata },
      botForwardedMessage: {
        message: { richResponseMessage }
      }
    };

    const fullMsg = generateWAMessageFromContent(jid, rawMessage, {
      userJid,
      messageId: generateMessageIDV2(userJid),
      timestamp: new Date()
    });

    await sock.relayMessage(jid, fullMsg.message, { messageId: fullMsg.key.id });
    if (typeof rememberSent === "function") rememberSent(fullMsg);
    return fullMsg;
  } catch (err) {
    console.warn(`[WhatsApp RichUI] Gagal kirim AIRichResponse (${err.message}), fallback ke teks biasa.`);
    return null;
  }
}

/**
 * Kirim jawaban final AI ke WhatsApp: coba AI Rich Response jika `richUi` aktif &
 * ada code block/tabel; jika tidak/gagal, kirim teks WhatsApp (auto-split <= 4000 char).
 */
async function sendWhatsAppFormattedAnswer(
  sock,
  jid,
  rawMarkdown,
  { richUi = true, disclaimerText = "", quoted = null, rememberSent = null } = {}
) {
  const cleaned = cleanMarkdownForWhatsApp(rawMarkdown);
  if (!cleaned) return null;

  if (richUi) {
    const richSent = await trySendRichResponse(sock, jid, cleaned, {
      disclaimerText,
      quoted,
      rememberSent
    });
    if (richSent) return richSent;
  }

  const chunks = splitWhatsAppMessage(cleaned, WA_CHUNK_LIMIT);
  let lastSent = null;
  for (let i = 0; i < chunks.length; i++) {
    const suffix = i < chunks.length - 1 ? "\n\n_...bersambung_" : "";
    const opts = i === 0 && quoted ? { quoted } : {};
    const res = await sock.sendMessage(jid, { text: chunks[i] + suffix }, opts);
    if (res && typeof rememberSent === "function") rememberSent(res);
    lastSent = res || lastSent;
    if (i < chunks.length - 1) {
      await new Promise((r) => setTimeout(r, 450));
    }
  }
  return lastSent;
}

module.exports = {
  cleanMarkdownForWhatsApp,
  tokenizeCode,
  parseMarkdownToRichSubmessages,
  splitWhatsAppMessage,
  sendWhatsAppFormattedAnswer
};
