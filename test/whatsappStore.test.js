const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Gunakan direktori data sementara yang terisolasi agar tidak menyentuh whatsapp-data/ proyek
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-wa-store-test-"));
process.env.WA_DATA_DIR = tmpDir;

const config = require("../whatsapp/config");
const store = require("../whatsapp/store");

test.after(() => {
  store._resetForTests();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch (_) {}
});

test("whatsapp/config: build/parse chatId & sessionId konsisten dan aman", () => {
  const chatId = config.buildWaChatId("7368157605", "6281234567890@s.whatsapp.net");
  assert.equal(chatId, "wa:7368157605:6281234567890@s.whatsapp.net");
  assert.equal(config.isWhatsAppChatId(chatId), true);
  assert.equal(config.isWhatsAppChatId("7368157605"), false);

  const parsed = config.parseWaChatId(chatId);
  assert.deepEqual(parsed, { tgUserId: "7368157605", jid: "6281234567890@s.whatsapp.net" });

  const sid = config.buildWaSessionId("7368157605", "6281234567890");
  assert.equal(sid, "wa_7368157605_6281234567890");
  assert.match(sid, /^[a-zA-Z0-9_-]+$/);
});

test("whatsapp/config: normalizePhone menangani format Indonesia & internasional", () => {
  assert.deepEqual(config.normalizePhone("0812-3456-7890"), { ok: true, phone: "6281234567890" });
  assert.deepEqual(config.normalizePhone("+62 812 3456 7890"), { ok: true, phone: "6281234567890" });
  assert.deepEqual(config.normalizePhone("006281234567890"), { ok: true, phone: "6281234567890" });
  assert.equal(config.normalizePhone("123").ok, false);
  assert.equal(config.normalizePhone("0212345678").ok, false);
  assert.equal(config.normalizePhone("").ok, false);
});

test("whatsapp/store: default aiEnabled=false saat user baru, update & mute tersimpan atomik", () => {
  store._resetForTests();
  const st0 = store.loadUserState("10001");
  assert.equal(st0.aiEnabled, false);
  assert.equal(st0.richUi, true);
  assert.equal(st0.selfChatEnabled, false);

  store.updateUserState("10001", { aiEnabled: true, phone: "6281111111" });
  store.setContactMuted("10001", "6282222222", true);
  store.recordContactActivity("10001", {
    contactKey: "6282222222",
    replyJid: "6282222222@s.whatsapp.net",
    name: "Budi"
  });

  // Muat ulang dari disk untuk memastikan persistensi atomik benar-benar tertulis
  store._resetForTests();
  const st1 = store.loadUserState("10001");
  assert.equal(st1.aiEnabled, true);
  assert.equal(st1.phone, "6281111111");
  assert.equal(store.isContactMuted("10001", "6282222222"), true);
  const contacts = store.listContacts("10001");
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].name, "Budi");
  assert.equal(contacts[0].sessionId, "wa_10001_6282222222");
});

test("whatsapp/store: anti-duplikat persisten & sent message cache (anti-echo + getMessage)", () => {
  store._resetForTests();
  assert.equal(store.isDuplicateMessage("10002", "MSG_ABC"), false);
  assert.equal(store.isDuplicateMessage("10002", "MSG_ABC"), true);
  store.flushProcessedMsgs("10002");

  // Simulasikan restart proses
  store._resetForTests();
  assert.equal(store.isDuplicateMessage("10002", "MSG_ABC"), true);
  assert.equal(store.isDuplicateMessage("10002", "MSG_NEW"), false);

  const sentMsg = { key: { id: "BOT_SENT_1" }, message: { conversation: "halo" } };
  store.rememberSentMessage("10002", sentMsg);
  assert.equal(store.wasSentByBot("10002", "BOT_SENT_1"), true);
  assert.equal(store.wasSentByBot("10002", "OTHER"), false);
  assert.deepEqual(store.getCachedMessage("10002", { id: "BOT_SENT_1" }), { conversation: "halo" });
});

test("whatsapp/store: resolveCanonicalContact menyatukan @lid dan @s.whatsapp.net ke 1 sessionId", async () => {
  store._resetForTests();
  const sockMock = { signalRepository: { lidMapping: {} } };

  // Pesan 1 tiba sebagai @lid disertai remoteJidAlt berupa @s.whatsapp.net
  const c1 = await store.resolveCanonicalContact("10003", sockMock, {
    key: {
      remoteJid: "9988776655@lid",
      remoteJidAlt: "628123456789@s.whatsapp.net"
    }
  });
  assert.equal(c1.contactKey, "628123456789");
  assert.equal(c1.sessionId, "wa_10003_628123456789");

  // Pesan 2 tiba sebagai @lid TANPA remoteJidAlt -> tetap terpetakan ke PN yang sama
  const c2 = await store.resolveCanonicalContact("10003", sockMock, {
    key: { remoteJid: "9988776655@lid" }
  });
  assert.equal(c2.contactKey, "628123456789");
  assert.equal(c2.sessionId, "wa_10003_628123456789");
});
