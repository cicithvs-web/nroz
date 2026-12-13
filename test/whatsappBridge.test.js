const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-wa-bridge-test-"));
process.env.WA_DATA_DIR = tmpDir;

const {
  createWhatsAppBotProxy,
  registerIncomingMessageKey,
  resolveNumericAskOption,
  clearAskOptions
} = require("../whatsapp/botProxy");
const { toolAskUser, takePendingAskAnswer, _resetForTests: resetAsks } = require("../tools/ask");
const { toolReactMessage } = require("../tools/telegramActions");
const { startTerminalStream } = require("../bot/terminalStream");
const store = require("../whatsapp/store");

test.after(() => {
  resetAsks();
  store._resetForTests();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
});

test("botProxy: sendMessage mengubah inline_keyboard menjadi daftar bernomor & resolveNumericAskOption memetakannya", async () => {
  const sentPayloads = [];
  const fakeSock = {
    async sendMessage(jid, payload, opts) {
      sentPayloads.push({ jid, payload, opts });
      return { key: { id: `OUT_${sentPayloads.length}`, remoteJid: jid, fromMe: true }, message: payload };
    }
  };

  const sessionId = "wa_777_628123456";
  const proxy = createWhatsAppBotProxy({
    tgUserId: "777",
    sock: fakeSock,
    jid: "628123456@s.whatsapp.net",
    sessionId
  });

  await proxy.sendMessage("wa:777:628123456@s.whatsapp.net", "Pilih metode deploy:", {
    reply_markup: {
      inline_keyboard: [
        [{ text: "🖥️ Buka Layar", url: "https://novnc.example.com" }],
        [{ text: "Docker Compose", callback_data: "ask:tok:0" }],
        [{ text: "PM2 Langsung", callback_data: "ask:tok:1" }]
      ]
    }
  });

  assert.equal(sentPayloads.length, 1);
  const txt = sentPayloads[0].payload.text;
  assert.ok(txt.includes("https://novnc.example.com"));
  assert.ok(txt.includes("1. Docker Compose"));
  assert.ok(txt.includes("2. PM2 Langsung"));

  assert.equal(resolveNumericAskOption(sessionId, "2"), "PM2 Langsung");
  assert.equal(resolveNumericAskOption(sessionId, "jawaban bebas"), "jawaban bebas");
  clearAskOptions(sessionId);
});

test("botProxy + toolReactMessage: reaksi emoji dari agent loop terkirim ke Baileys dengan key asli", async () => {
  const sentPayloads = [];
  const fakeSock = {
    async sendMessage(jid, payload) {
      sentPayloads.push({ jid, payload });
      return { key: { id: "REACT_OUT_1", remoteJid: jid, fromMe: true }, message: payload };
    }
  };

  const origKey = { id: "3EB01234ABCD", remoteJid: "628999@s.whatsapp.net", fromMe: false };
  const numericId = registerIncomingMessageKey("888", origKey);
  const proxy = createWhatsAppBotProxy({
    tgUserId: "888",
    sock: fakeSock,
    jid: "628999@s.whatsapp.net",
    sessionId: "wa_888_628999"
  });

  const res = await toolReactMessage({
    emoji: "🔥",
    chatId: "wa:888:628999@s.whatsapp.net",
    messageId: numericId,
    bot: proxy
  });

  assert.ok(res.startsWith("✅"));
  assert.equal(sentPayloads.length, 1);
  assert.deepEqual(sentPayloads[0].payload, { react: { text: "🔥", key: origKey } });
});

test("botProxy + toolAskUser: pertanyaan agent terkirim ke WA dan dijawab via pilihan angka", async () => {
  resetAsks();
  const sentPayloads = [];
  const fakeSock = {
    async sendMessage(jid, payload) {
      sentPayloads.push({ jid, payload });
      return { key: { id: `ASK_${sentPayloads.length}`, remoteJid: jid, fromMe: true }, message: payload };
    }
  };

  const sessionId = "wa_999_628555";
  const proxy = createWhatsAppBotProxy({
    tgUserId: "999",
    sock: fakeSock,
    jid: "628555@s.whatsapp.net",
    sessionId
  });

  const askPromise = toolAskUser({
    question: "Lanjut ke production?",
    options: ["Ya, lanjutkan", "Tunda dulu"],
    timeout_minutes: 1,
    sessionId,
    chatId: "wa:999:628555@s.whatsapp.net",
    bot: proxy
  });

  // Tunggu sampai pesan pertanyaan terkirim
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sentPayloads.length, 1);
  assert.ok(sentPayloads[0].payload.text.includes("1. Ya, lanjutkan"));

  // User WA membalas angka "1"
  const resolved = resolveNumericAskOption(sessionId, "1");
  const took = takePendingAskAnswer(sessionId, resolved);
  assert.equal(took, true);

  const toolResult = await askPromise;
  assert.ok(toolResult.includes("Ya, lanjutkan"));
});

test("bot/terminalStream: mengabaikan chatId WhatsApp tanpa mencoba panggil Telegram API", () => {
  const res = startTerminalStream("bg999", {
    sessionId: "wa_1_6281",
    chatId: "wa:1:6281@s.whatsapp.net",
    logPath: "/tmp/nonexistent.log",
    exitPath: "/tmp/nonexistent.exit",
    command: "echo hi"
  });
  assert.equal(res, null);
});
