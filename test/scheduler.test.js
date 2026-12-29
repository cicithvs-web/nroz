const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

// Arahkan scheduler ke file sementara SEBELUM modul dimuat.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-sched-"));
process.env.SCHEDULER_DATA_FILE = path.join(tmpDir, "scheduler_data.json");
const s = require("../schedulerManager");

const TZ = "Asia/Jakarta";
const wib = (y, mo, d, h, mi) => Date.UTC(y, mo - 1, d, h - 7, mi); // WIB = UTC+7

test("parseAt: tanggal-jam WIB", () => {
  assert.equal(s.parseAt("2026-11-02 08:00", TZ), wib(2026, 11, 2, 8, 0));
  assert.equal(s.parseAt("2026-11-02T08:30", TZ), wib(2026, 11, 2, 8, 30));
  assert.equal(s.parseAt("2026-11-02 08:00", "Asia/Jayapura"), Date.UTC(2026, 10, 1, 23, 0));
});

test("parseAt: HH:mm berarti kejadian berikutnya", () => {
  const now = wib(2026, 11, 1, 22, 0);
  assert.equal(s.parseAt("23:15", TZ, now), wib(2026, 11, 1, 23, 15));
  assert.equal(s.parseAt("08:00", TZ, now), wib(2026, 11, 2, 8, 0));
});

test("parseAt: ISO dengan offset dan input tidak valid", () => {
  assert.equal(s.parseAt("2026-11-02T08:00:00+07:00", TZ), wib(2026, 11, 2, 8, 0));
  assert.throws(() => s.parseAt("besok pagi", TZ), /tidak dikenali/);
  assert.throws(() => s.parseAt("2026-02-30 08:00", TZ), /tidak valid/);
  assert.throws(() => s.parseAt("25:00", TZ), /tidak valid/);
});

test("nextOccurrence: harian, mingguan, hari kerja", () => {
  const mon8 = wib(2026, 11, 2, 8, 0); // Senin
  assert.equal(s.nextOccurrence(mon8, "daily", TZ, mon8), wib(2026, 11, 3, 8, 0));
  assert.equal(s.nextOccurrence(mon8, "weekly", TZ, mon8), wib(2026, 11, 9, 8, 0));
  const fri8 = wib(2026, 11, 6, 8, 0); // Jumat
  assert.equal(s.nextOccurrence(fri8, "weekdays", TZ, fri8), wib(2026, 11, 9, 8, 0));
});

test("nextOccurrence: bulanan menjaga tanggal 31 di bulan pendek", () => {
  const jan31 = wib(2027, 1, 31, 9, 0);
  const feb = s.nextOccurrence(jan31, "monthly", TZ, jan31, 31);
  assert.equal(feb, wib(2027, 2, 28, 9, 0));
  assert.equal(s.nextOccurrence(feb, "monthly", TZ, feb, 31), wib(2027, 3, 31, 9, 0));
});

test("nextOccurrence: jadwal yang terlewat saat bot mati dilompati", () => {
  const old = wib(2026, 10, 1, 8, 0);
  const now = wib(2026, 11, 1, 12, 0);
  assert.equal(s.nextOccurrence(old, "daily", TZ, now), wib(2026, 11, 2, 8, 0));
});

test("nextOccurrence menghormati DST di zona lain", () => {
  // New York: 2026-11-01 kembali ke EST. 08:00 tetap 08:00 waktu lokal.
  const before = s.parseAt("2026-10-31 08:00", "America/New_York");
  const after = s.nextOccurrence(before, "daily", "America/New_York", before);
  assert.equal(after - before, 25 * 3600_000);
  assert.equal(s.getZonedParts(after, "America/New_York").hour, 8);
});

test("splitSessionId", () => {
  assert.deepEqual(s.splitSessionId("-1001234_t56"), { chatId: "-1001234", threadId: 56 });
  assert.deepEqual(s.splitSessionId("7368157605"), { chatId: "7368157605", threadId: null });
});

test("pengingat: dikirim dulu baru dihapus, gagal sementara dicoba lagi, berulang dijadwalkan ulang", async () => {
  const sent = [];
  let failNext = 0;
  const fakeBot = {
    sendMessage: async (chatId, text, opts) => {
      if (failNext > 0) {
        failNext--;
        throw new Error("ETIMEDOUT");
      }
      sent.push({ chatId, text, opts });
      return { message_id: sent.length };
    }
  };
  s.initScheduler(fakeBot);

  const now = Date.now();
  const once = s.addReminder({ sessionId: "-100_t7", chatId: "-100", threadId: 7, message: "minum air", targetTime: now - 1000 });
  const daily = s.addReminder({ sessionId: "42", chatId: "42", message: "standup", targetTime: now - 500, repeat: "daily" });

  failNext = 1; // pengingat pertama gagal sekali
  await s.checkReminders(now);
  assert.ok(s.getTask(once.id), "pengingat yang gagal terkirim harus tetap ada");
  assert.equal(s.getTask(once.id).attempts, 1);
  const dailyAfter = s.getTask(daily.id);
  assert.ok(dailyAfter.targetTime > now, "pengingat harian dijadwalkan ulang");
  assert.equal(sent.at(-1).opts.reply_markup.inline_keyboard[0][0].callback_data, `task_cancel:${daily.id}`);

  await s.checkReminders(now);
  assert.equal(s.getTask(once.id), null, "terkirim lalu dihapus");
  const first = sent.find((m) => m.text.includes("minum air"));
  assert.equal(first.chatId, "-100");
  assert.equal(first.opts.message_thread_id, 7);

  // Data tersimpan atomik dan bisa dibaca ulang
  const saved = JSON.parse(fs.readFileSync(process.env.SCHEDULER_DATA_FILE, "utf-8"));
  assert.equal(saved.reminders.length, 1);
  assert.equal(saved.reminders[0].id, daily.id);
  assert.deepEqual(fs.readdirSync(tmpDir).filter((f) => f.endsWith(".tmp")), []);

  assert.equal(s.removeTask("lain", daily.id), false, "sesi lain tidak bisa membatalkan");
  assert.equal(s.removeTask("42", daily.id), true);
});

test("pengingat dibuang setelah error permanen", async () => {
  s.initScheduler({ sendMessage: async () => { throw new Error("ETELEGRAM: 403 Forbidden: bot was blocked by the user"); } });
  const r = s.addReminder({ sessionId: "9", chatId: "9", message: "x", targetTime: Date.now() - 1 });
  await s.checkReminders(Date.now());
  assert.equal(s.getTask(r.id), null);
});

test("file data lama (tanpa sessionId) tetap terbaca", () => {
  fs.writeFileSync(
    process.env.SCHEDULER_DATA_FILE,
    JSON.stringify({ reminders: [{ id: "rem_old", chatId: "-55_t3", message: "lama", targetTime: Date.now() + 60000 }], watchdogs: [] })
  );
  s._reloadForTests();
  const r = s.getTask("rem_old");
  assert.equal(r.sessionId, "-55_t3");
  assert.equal(r.chatId, "-55");
  assert.equal(r.threadId, 3);
  assert.equal(r.repeat, "none");
});

test("file data rusak disimpan sebagai salinan, tidak ditimpa diam-diam", () => {
  fs.writeFileSync(process.env.SCHEDULER_DATA_FILE, "{ rusak");
  s._reloadForTests();
  assert.ok(fs.readdirSync(tmpDir).some((f) => f.includes(".corrupt-")));
});

test("watchdog menolak URL internal", async () => {
  await assert.rejects(s.addWatchdog({ sessionId: "1", chatId: "1", url: "http://127.0.0.1:8080" }), /internal/);
});

test("anti-duplikat (upsert) addAgentTask mencegah 2 template self-reschedule kembar", () => {
  const sid = "sess_dedup_1";
  const now = Date.now();
  const t1 = s.addAgentTask({
    sessionId: sid,
    chatId: sid,
    task:
      "TUGAS RUTIN MECUT AI — per ronde 1 JAM, cek proses dan lapor.\n" +
      "Ronde sebelumnya (26 Des 16:40 WIB) = 4.169.684.147; laju 180 jt/jam.\n" +
      "1. pgrep -c -f mecut.py\n2. Lapor singkat ke user.",
    targetTime: now + 60 * 60_000
  });
  assert.equal(Boolean(t1.updatedExisting), false);

  // Ronde ke-2 mendaftarkan template yang sama dengan angka/jam terbaru -> WAJIB update in-place, bukan bikin kembaran!
  const t2 = s.addAgentTask({
    sessionId: sid,
    chatId: sid,
    task:
      "TUGAS RUTIN MECUT AI — per ronde 1 JAM, cek proses dan lapor.\n" +
      "Ronde sebelumnya (26 Des 17:45 WIB) = 4.420.110.000; laju 210 jt/jam.\n" +
      "1. pgrep -c -f mecut.py\n2. Lapor singkat ke user.",
    targetTime: now + 120 * 60_000
  });
  assert.equal(t2.id, t1.id, "Harus memperbarui tugas yang sudah ada, bukan membuat ID baru");
  assert.equal(t2.updatedExisting, true);
  assert.equal(s.listTasks(sid).agentTasks.length, 1);
  assert.match(s.getTask(t1.id).task, /4\.420\.110\.000/);

  // Tugas berbeda di sesi yang sama tetap boleh berdampingan
  const tOther = s.addAgentTask({
    sessionId: sid,
    chatId: sid,
    task: "Cek harga emas Antam setiap pagi dan kirim ringkasan.",
    targetTime: now + 30 * 60_000
  });
  assert.notEqual(tOther.id, t1.id);
  assert.equal(s.listTasks(sid).agentTasks.length, 2);

  assert.equal(s.removeTask(sid, t1.id), true);
  assert.equal(s.removeTask(sid, tOther.id), true);
});

test("every_minutes & repeat hourly: nextOccurrence dan formatScheduleRepeat", () => {
  const base = wib(2026, 12, 26, 10, 0);
  // every_minutes = 60 normal
  assert.equal(s.nextOccurrence(base, "none", TZ, base, null, 60), wib(2026, 12, 26, 11, 0));
  // terlewat 2.5 jam -> lompat ke slot berikutnya di masa depan (13:00), bukan burst 3x
  assert.equal(s.nextOccurrence(base, "none", TZ, wib(2026, 12, 26, 12, 30), null, 60), wib(2026, 12, 26, 13, 0));
  // repeat hourly
  assert.equal(s.nextOccurrence(base, "hourly", TZ, base), wib(2026, 12, 26, 11, 0));
  assert.equal(s.formatScheduleRepeat({ intervalMinutes: 60, repeat: "none" }), "setiap 1 jam");
  assert.equal(s.formatScheduleRepeat({ intervalMinutes: 120, repeat: "none" }), "setiap 2 jam");
  assert.equal(s.formatScheduleRepeat({ intervalMinutes: 15, repeat: "none" }), "setiap 15 menit");
  assert.equal(s.formatScheduleRepeat({ repeat: "hourly" }), "setiap jam");
});

test("anti-overlap checkAgentTasks & cancel saat sedang menunggu di antrean turnQueue", async () => {
  const triggerPath = require.resolve("../bot/agentTrigger.js");
  const prevTrigger = require.cache[triggerPath];

  let fireCount = 0;
  let releaseFirstRun = null;

  require.cache[triggerPath] = {
    id: triggerPath,
    filename: triggerPath,
    loaded: true,
    exports: {
      runAgentTask: async () => {
        fireCount++;
        await new Promise((r) => {
          releaseFirstRun = r;
        });
        return { started: true };
      }
    }
  };

  try {
    s.initScheduler({ sendMessage: async () => ({ message_id: 1 }) });
    const sid = "sess_overlap_1";
    const now = Date.now();
    const t = s.addAgentTask({
      sessionId: sid,
      chatId: sid,
      task: "Pantau kesehatan API tiap 5 menit",
      targetTime: now - 1000,
      intervalMinutes: 5
    });

    // Tick #1: mulai jalan
    await s.checkAgentTasks(now);
    assert.equal(fireCount, 1);
    assert.equal(s.isAgentTaskInFlight(t.id), true);

    // Paksa jatuh tempo lagi saat Tick #1 belum selesai -> anti-overlap harus LEWATI tanpa fire ulang!
    const nextBefore = s.getTask(t.id).targetTime;
    await s.checkAgentTasks(nextBefore + 1000);
    assert.equal(fireCount, 1, "Tick ke-2 harus dilewati karena eksekusi pertama masih berjalan");
    assert.ok(s.getTask(t.id).targetTime > nextBefore + 1000, "Jadwal harus tetap maju ke interval berikutnya");

    // Selesaikan eksekusi pertama -> in-flight bersih, tick berikutnya boleh jalan lagi
    releaseFirstRun();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.isAgentTaskInFlight(t.id), false);

    const nextAfter = s.getTask(t.id).targetTime;
    await s.checkAgentTasks(nextAfter + 1000);
    assert.equal(fireCount, 2, "Setelah eksekusi sebelumnya selesai, tick berikutnya harus jalan normal");
    releaseFirstRun();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(s.removeTask(sid, t.id), true);
  } finally {
    if (prevTrigger) require.cache[triggerPath] = prevTrigger;
    else delete require.cache[triggerPath];
  }
});

test("bot/agentTrigger: notif Rich Message Masuk Antrean vs Mulai Dikerjakan dan skip jika dibatalkan saat antre", async () => {
  const { turnQueue } = require("../bot/turnQueue");
  const sendMod = require("../bot/send");
  const dbMod = require("../dbHelper");
  const loopMod = require("../bot/agentLoop");

  const origSendRichSafe = sendMod.sendRichSafe;
  const origStartTyping = sendMod.startTyping;
  const origStopTyping = sendMod.stopTyping;
  const origIsPaused = dbMod.isChatPaused;
  const origGetHistory = dbMod.getHistoryForAI;
  const origSaveMemory = dbMod.saveMemory;
  const origExecLoop = loopMod.executeAICompletionAndReply;

  const triggerPath = require.resolve("../bot/agentTrigger.js");
  const prevTrigger = require.cache[triggerPath];
  delete require.cache[triggerPath];

  const notices = [];
  let executedPrompts = [];

  try {
    sendMod.sendRichSafe = async (_chatId, richMd) => {
      notices.push(richMd);
      return { message_id: notices.length };
    };
    sendMod.startTyping = () => null;
    sendMod.stopTyping = () => {};
    dbMod.isChatPaused = async () => false;
    dbMod.getHistoryForAI = async () => [];
    dbMod.saveMemory = async () => {};
    loopMod.executeAICompletionAndReply = async ({ userPromptForFiles }) => {
      executedPrompts.push(userPromptForFiles);
    };

    const { runAgentTask, buildTriggerStartRich } = require("../bot/agentTrigger.js");
    const sid = `sess_trig_${process.pid}`;

    // Verifikasi kartu Rich Message untuk prompt panjang berisi **bold** dan `inline code` tidak terpotong rusak
    const longPrompt =
      "TUGAS RUTIN MECUT AI — TUTUP **29 Des 2026**\n" +
      "Jalankan `pkill -f mecut.py` lalu `cd /workspace/work && bash run_fleet.sh` " +
      "x".repeat(900) +
      " `--models dkey/gpt-6`";
    const card = buildTriggerStartRich({ sourceLabel: "Tugas Terjadwal", prompt: longPrompt });
    assert.match(card, /^### Tugas Agent Mulai Dikerjakan/);
    assert.match(card, /<details><summary>Lihat detail instruksi<\/summary>/);
    assert.match(card, /```text\n/);
    assert.match(card, /<footer>/);
    assert.equal((card.match(/```/g) || []).length, 2, "Code fence harus selalu tertutup rapi");

    // 1. Sibukkan sesi lebih dulu di turnQueue
    let releaseBusy;
    const busyPromise = turnQueue.run(
      sid,
      () =>
        new Promise((r) => {
          releaseBusy = r;
        })
    );

    // 2. Masukkan tugas A (akan antre & jalan) dan tugas B (akan antre lalu dibatalkan)
    let cancelB = false;
    const taskA = runAgentTask({
      sessionId: sid,
      chatId: sid,
      sourceLabel: "Tugas Terjadwal",
      prompt: "Kerjakan laporan jam ini",
      notify: true
    });
    const taskB = runAgentTask({
      sessionId: sid,
      chatId: sid,
      sourceLabel: "Tugas Terjadwal",
      prompt: "Tugas yang akan dibatalkan saat antre",
      notify: true,
      shouldSkip: () => cancelB
    });

    await new Promise((r) => setTimeout(r, 25));
    // Sebelum busy selesai, HARUS muncul notif Masuk Antrean dan BELUM boleh muncul Mulai Dikerjakan!
    assert.ok(notices.some((n) => n.includes("### Tugas Agent Masuk Antrean") && n.includes("urutan #1")));
    assert.ok(notices.some((n) => n.includes("### Tugas Agent Masuk Antrean") && n.includes("urutan #2")));
    assert.equal(notices.some((n) => n.includes("Mulai Dikerjakan")), false, "Belum boleh bilang mulai sebelum giliran tiba");

    // Batalkan task B sebelum gilirannya tiba
    cancelB = true;
    releaseBusy();
    const [resA, resB] = await Promise.all([taskA, taskB, busyPromise]);

    assert.equal(resA.started, true);
    assert.equal(resA.queued, true);
    assert.equal(resB.started, false);
    assert.equal(resB.skipped, true);
    assert.equal(executedPrompts.length, 1, "Hanya tugas A yang boleh tereksekusi; tugas B harus dilewati");
    assert.match(executedPrompts[0], /Kerjakan laporan jam ini/);
    assert.equal(notices.filter((n) => n.includes("### Tugas Agent Mulai Dikerjakan")).length, 1);
  } finally {
    sendMod.sendRichSafe = origSendRichSafe;
    sendMod.startTyping = origStartTyping;
    sendMod.stopTyping = origStopTyping;
    dbMod.isChatPaused = origIsPaused;
    dbMod.getHistoryForAI = origGetHistory;
    dbMod.saveMemory = origSaveMemory;
    loopMod.executeAICompletionAndReply = origExecLoop;
    if (prevTrigger) require.cache[triggerPath] = prevTrigger;
    else delete require.cache[triggerPath];
  }
});

test("sendRichSafe: kirim sendRichMessage native bila bot mendukung _request & fallback aman bila gagal", async () => {
  const { sendRichSafe } = require("../bot/send");
  const richCalls = [];
  const legacyCalls = [];

  const richBot = {
    _request: async (method, payload) => {
      richCalls.push({ method, payload });
      return { message_id: 101 };
    },
    sendMessage: async (chatId, text, opts) => {
      legacyCalls.push({ chatId, text, opts });
      return { message_id: 102 };
    }
  };

  await sendRichSafe("12345", "### Judul\n\n> Isi **tebal**\n\n<footer>catatan</footer>", { message_thread_id: 9 }, { bot: richBot });
  assert.equal(richCalls.length, 1);
  assert.equal(richCalls[0].method, "sendRichMessage");
  assert.equal(richCalls[0].payload.form.message_thread_id, 9);
  const parsed = JSON.parse(richCalls[0].payload.form.rich_message);
  assert.match(parsed.markdown, /^### Judul/);
  assert.equal(legacyCalls.length, 0);

  // Jika sendRichMessage gagal, fallback otomatis ke sendMessage legacy tanpa simbol ### / <footer>
  const failingRichBot = {
    _request: async () => {
      throw new Error("Bad Request: method unavailable");
    },
    sendMessage: async (chatId, text, opts) => {
      legacyCalls.push({ chatId, text, opts });
      return { message_id: 103 };
    }
  };
  await sendRichSafe("12345", "### Judul\n\n> Isi **tebal**\n\n<footer>catatan</footer>", {}, { bot: failingRichBot });
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0].opts.parse_mode, "Markdown");
  assert.doesNotMatch(legacyCalls[0].text, /###|<footer>|\*\*/);
  assert.match(legacyCalls[0].text, /\*Judul\*/);
});

test("tools: schedule_agent_task(every_minutes), list_tasks, & cancel_task via agentTools", async () => {
  const { executeTool, TOOL_DEFINITIONS } = require("../agentTools");
  const { autoActivateDeferredToolsForText, getActiveBuiltinToolDefinitions } = require("../tools/definitions");
  const sid = `sess_tools_sched_${process.pid}`;

  const names = TOOL_DEFINITIONS.map((t) => t.function?.name);
  assert.ok(names.includes("list_tasks"));
  assert.ok(names.includes("cancel_task"));

  // Auto-aktivasi kata kunci jadwal langsung mengaktifkan list_tasks & cancel_task
  autoActivateDeferredToolsForText(sid, "Tolong cek daftar tugas terjadwal rutin tiap 60 menit");
  const activeNames = new Set(getActiveBuiltinToolDefinitions(sid).map((t) => t.function.name));
  assert.equal(activeNames.has("schedule_agent_task"), true);
  assert.equal(activeNames.has("list_tasks"), true);
  assert.equal(activeNames.has("cancel_task"), true);

  const created = await executeTool(
    "schedule_agent_task",
    { task: "Cek kesehatan layanan produksi setiap jam", every_minutes: 60 },
    { sessionId: sid, chatId: sid }
  );
  assert.match(created, /setiap 1 jam/);
  assert.match(created, /anti-overlap/i);

  const idMatch = created.match(/ID:\s*(agt_\S+)/);
  assert.ok(idMatch, "Output schedule_agent_task harus mencantumkan ID");
  const taskId = idMatch[1];

  // Panggil lagi dengan tugas sama -> harus update (anti-duplikat)
  const updated = await executeTool(
    "schedule_agent_task",
    { task: "Cek kesehatan layanan produksi setiap jam", every_minutes: 30 },
    { sessionId: sid, chatId: sid }
  );
  assert.match(updated, /anti-duplikat/i);
  assert.match(updated, /setiap 30 menit/);

  const listed = await executeTool("list_tasks", {}, { sessionId: sid });
  assert.match(listed, new RegExp(taskId));
  assert.match(listed, /Tugas Agent Terjadwal \(1\)/);

  const cancelled = await executeTool("cancel_task", { task_id: taskId }, { sessionId: sid });
  assert.match(cancelled, /berhasil dibatalkan/);

  const listedAfter = await executeTool("list_tasks", {}, { sessionId: sid });
  assert.match(listedAfter, /Tidak ada tugas terjadwal/);
});
