const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const ROOT = path.join(__dirname, "..");

test("Installer & CLI scripts: sintaks bash valid, executable, & metadata Lite/GHCR lengkap", () => {
  for (const rel of ["install.sh", "scripts/setup-vps.sh", "scripts/nroz-cli.sh"]) {
    const full = path.join(ROOT, rel);
    assert.ok(fs.existsSync(full), `File tidak ditemukan: ${rel}`);
    execFileSync("bash", ["-n", full], { stdio: "pipe" });
    const mode = fs.statSync(full).mode;
    assert.ok((mode & 0o111) !== 0, `${rel} harus executable (+x)`);
  }

  const liteDf = fs.readFileSync(path.join(ROOT, "Dockerfile.sandbox.lite"), "utf-8");
  assert.match(liteDf, /LABEL nroz\.image\.v="3"/);
  assert.match(liteDf, /nroz\.image\.profile="lite"/);
  assert.match(liteDf, /typescript/);
  assert.match(liteDf, /pyright/);
  assert.match(liteDf, /COPY sandbox-scripts\/pip \/usr\/local\/sbin\/pip/);

  const wf = fs.readFileSync(path.join(ROOT, ".github/workflows/build-sandbox.yml"), "utf-8");
  assert.match(wf, /ghcr\.io/);
  assert.match(wf, /Dockerfile\.sandbox\.lite/);
  assert.match(wf, /Dockerfile\.sandbox/);
  assert.match(wf, /nroz-sandbox:lite/);
  assert.match(wf, /nroz-sandbox:latest/);
});

test("nroz-cli.sh: help, version, dan dir bekerja dengan NROZ_DIR override", () => {
  const cli = path.join(ROOT, "scripts/nroz-cli.sh");
  const env = { ...process.env, NROZ_DIR: ROOT };

  const helpOut = execFileSync("bash", [cli, "help"], { encoding: "utf-8", env });
  assert.match(helpOut, /nroz status/);
  assert.match(helpOut, /nroz update/);
  assert.match(helpOut, /nroz upgrade-full/);
  assert.match(helpOut, /nroz config/);

  const dirOut = execFileSync("bash", [cli, "dir"], { encoding: "utf-8", env }).trim();
  assert.equal(dirOut, ROOT);

  const verOut = execFileSync("bash", [cli, "version"], { encoding: "utf-8", env }).trim();
  assert.match(verOut, /^nroz v\d+\.\d+\.\d+/);
});

test("install.sh upsert_env_pure: aman terhadap karakter spesial (&, /, |, $, :) & jaga chmod 600", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-inst-test-"));
  const envFile = path.join(tmpDir, ".env");
  fs.writeFileSync(
    envFile,
    [
      "# Header komentar",
      "BOT_TOKEN=your_telegram_bot_token_here",
      "#API_MODE=auto",
      "BASE_URL=https://api.deepseek.com/anthropic",
      ""
    ].join("\n"),
    "utf-8"
  );

  // Ekstrak fungsi upsert_env_pure dari install.sh lalu uji langsung di bash
  const installSrc = fs.readFileSync(path.join(ROOT, "install.sh"), "utf-8");
  const fnMatch = installSrc.match(/upsert_env_pure\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "Fungsi upsert_env_pure harus ada di install.sh");

  try {
    const specialKey = "sk-test_a&b/c|d$1:xyz";
    execFileSync(
      "bash",
      [
        "-c",
        `${fnMatch[0]}
upsert_env_pure "$1" BOT_TOKEN "123456:AAH_real_token"
upsert_env_pure "$1" API_KEY "$2"
upsert_env_pure "$1" API_MODE "chat_completions"
upsert_env_pure "$1" MODEL "deepseek/deepseek-r1:free"
`,
        "_",
        envFile,
        specialKey
      ],
      { stdio: "pipe" }
    );

    const out = fs.readFileSync(envFile, "utf-8");
    assert.match(out, /^# Header komentar/m);
    assert.match(out, /^BOT_TOKEN=123456:AAH_real_token$/m);
    assert.match(out, /^API_MODE=chat_completions$/m);
    assert.match(out, /^MODEL=deepseek\/deepseek-r1:free$/m);
    assert.ok(out.includes(`API_KEY=${specialKey}`), `Karakter spesial harus utuh, dapat:\n${out}`);
    assert.equal(fs.statSync(envFile).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("install.sh & setup-vps.sh: fail-fast batalkan instalasi bila VPS tidak mendukung Docker", () => {
  const installSrc = fs.readFileSync(path.join(ROOT, "install.sh"), "utf-8");
  const setupSrc = fs.readFileSync(path.join(ROOT, "scripts/setup-vps.sh"), "utf-8");

  // 1. Pastikan pre-flight Docker dipanggil sebelum git clone / wizard di install.sh
  const preflightCallIdx = installSrc.indexOf("if ! check_vps_docker_preflight");
  const gitCloneIdx = installSrc.indexOf("git clone");
  assert.ok(preflightCallIdx > 0, "check_vps_docker_preflight harus dipanggil di install.sh");
  assert.ok(preflightCallIdx < gitCloneIdx, "Pre-flight Docker harus berjalan sebelum git clone");

  // 2. Pastikan blok Docker fail-fast di setup-vps.sh berada sebelum blok Node.js
  const dockerBlockIdx = setupSrc.indexOf("# ---------------------------------------------------------------- docker (FAIL-FAST STEP 1)");
  const nodeBlockIdx = setupSrc.indexOf("# ---------------------------------------------------------------- node");
  assert.ok(dockerBlockIdx > 0 && nodeBlockIdx > 0, "Blok Docker dan Node harus ada di setup-vps.sh");
  assert.ok(dockerBlockIdx < nodeBlockIdx, "Verifikasi/install Docker harus berjalan sebelum Node.js");
  assert.match(setupSrc, /docker_ready" -ne 1[\s\S]{0,400}exit 1/);
  assert.match(setupSrc, /elif ! docker info[\s\S]{0,200}exit 1/);

  // 3. Ekstrak fungsi check_vps_docker_preflight dan uji berbagai skenario VPS
  const fnMatch = installSrc.match(/check_vps_docker_preflight\(\)\s*\{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "Fungsi check_vps_docker_preflight harus ada di install.sh");

  const helperStubs = `
set -euo pipefail
SUDO=""
ok() { echo "OK: $*"; }
err() { echo "ERR: $*" >&2; }
${fnMatch[0]}
`;

  // 3a. Lolos di server nyata saat ini (Docker aktif)
  const liveOut = execFileSync("bash", ["-c", `${helperStubs}\ncheck_vps_docker_preflight`], { encoding: "utf-8" });
  assert.match(liveOut, /Docker sudah aktif|lolos/);

  // Helper untuk mensimulasikan VPS baru (tanpa docker binary) via PATH palsu
  const makeFakeBin = (virtScript, unshareScript) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-virt-test-"));
    const writeExe = (name, body) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    };
    writeExe("uname", "echo Linux");
    writeExe("systemd-detect-virt", virtScript);
    writeExe("unshare", unshareScript);
    return dir;
  };

  // 3b. OpenVZ harus otomatis gagal (batal)
  const openvzBin = makeFakeBin("echo openvz; exit 0", "exit 0");
  try {
    let failed = false;
    try {
      execFileSync("/bin/bash", ["-c", `${helperStubs}\ncheck_vps_docker_preflight`], {
        env: { PATH: openvzBin },
        stdio: "pipe"
      });
    } catch (e) {
      failed = true;
      assert.match(String(e.stderr || ""), /OpenVZ\/Virtuozzo/i);
    }
    assert.ok(failed, "VPS OpenVZ wajib membatalkan instalasi");
  } finally {
    fs.rmSync(openvzBin, { recursive: true, force: true });
  }

  // 3c. LXC tanpa nesting (unshare gagal) harus otomatis gagal (batal)
  const lxcNoNestBin = makeFakeBin("echo lxc; exit 0", "exit 1");
  try {
    let failed = false;
    try {
      execFileSync("/bin/bash", ["-c", `${helperStubs}\ncheck_vps_docker_preflight`], {
        env: { PATH: lxcNoNestBin },
        stdio: "pipe"
      });
    } catch (e) {
      failed = true;
      assert.match(String(e.stderr || ""), /namespace/i);
    }
    assert.ok(failed, "VPS LXC tanpa nesting (unshare gagal) wajib membatalkan instalasi");
  } finally {
    fs.rmSync(lxcNoNestBin, { recursive: true, force: true });
  }

  // 3d. Bare-metal (systemd-detect-virt mencetak 'none' & exit 1) + unshare sukses harus LOLOS bersih
  const bareMetalBin = makeFakeBin("echo none; exit 1", "exit 0");
  try {
    const out = execFileSync("/bin/bash", ["-c", `${helperStubs}\ncheck_vps_docker_preflight`], {
      env: { PATH: bareMetalBin },
      encoding: "utf-8"
    });
    assert.match(out, /virt: none\)/);
  } finally {
    fs.rmSync(bareMetalBin, { recursive: true, force: true });
  }
});

test("/start Rich Message mencantumkan semua perintah PUBLIC_COMMANDS & OWNER_COMMANDS secara rapi", () => {
  const { buildStartMessage, PUBLIC_COMMANDS, OWNER_COMMANDS } = require("../bot/commands");
  const { richMarkdownToLegacyFallback } = require("../bot/send");

  const allCommands = [
    ...new Set([...PUBLIC_COMMANDS.map((c) => c.command), ...OWNER_COMMANDS.map((c) => c.command)])
  ].filter((c) => c !== "start");

  assert.ok(allCommands.includes("whatsapp"), "PUBLIC_COMMANDS harus memuat whatsapp");
  assert.ok(allCommands.includes("provider"), "OWNER_COMMANDS harus memuat provider");

  const ownerStart = buildStartMessage({ owner: true });
  const publicStart = buildStartMessage({ owner: false });

  assert.doesNotMatch(ownerStart, /Nroz AI Agent/i, "/start tidak perlu judul Nroz AI Agent");
  assert.match(ownerStart, /^> \*\*Self-Hosted/);
  assert.match(ownerStart, /\| Perintah \| Fungsi \|/);
  assert.match(ownerStart, /<details><summary>\*\*Perintah Tambahan\*\*/);
  assert.match(ownerStart, /<details><summary>\*\*Menu Khusus Owner\*\*/);
  assert.doesNotMatch(publicStart, /Menu Khusus Owner/, "Menu Owner hanya boleh muncul untuk Owner");
  assert.match(ownerStart, /<footer>[\s\S]+<\/footer>/);

  for (const cmd of allCommands) {
    assert.ok(
      ownerStart.includes(`/${cmd}`),
      `Perintah /${cmd} belum tercantum di teks respons /start (bot/commands.js)`
    );
  }
  assert.ok(ownerStart.includes("/wa"), "Alias /wa sebaiknya tercantum di /start");

  const legacy = richMarkdownToLegacyFallback(ownerStart);
  assert.doesNotMatch(legacy, /<\/?(?:details|summary|footer)/i, "Fallback legacy harus bersih dari tag Rich HTML");
});

test("/burn: terdaftar di Perintah Utama, kartu konfirmasi Ya/Tidak, & validasi pengirim", async () => {
  const ctx = require("../bot/context");
  const {
    buildStartMessage,
    buildBurnConfirmMessage,
    handleBurnCallback,
    pendingBurns,
    PUBLIC_COMMANDS
  } = require("../bot/commands");

  assert.ok(PUBLIC_COMMANDS.some((c) => c.command === "burn"), "/burn wajib terdaftar di PUBLIC_COMMANDS");
  const startMsg = buildStartMessage({ owner: false });
  const mainSection = startMsg.split("<details>")[0];
  assert.ok(mainSection.includes("| /burn |"), "/burn wajib masuk di tabel Perintah Utama /start");

  const confirm = buildBurnConfirmMessage({
    token: "deadbeef",
    sandboxInfo: { exists: true, containerName: "nroz-sandbox-test" },
    workspaceCount: 5,
    activeTurn: true
  });
  assert.match(confirm.richText, /### Konfirmasi Burn Sesi/);
  assert.match(confirm.richText, /nroz-sandbox-test/);
  assert.match(confirm.richText, /5 item/);
  assert.match(confirm.richText, /Proses AI Aktif/);
  assert.equal(confirm.keyboard[0][0].callback_data, "burn:yes:deadbeef");
  assert.equal(confirm.keyboard[0][1].callback_data, "burn:no:deadbeef");

  // Uji handler callback dengan bot mock (validasi orang lain ditolak, lalu batal via burn:no)
  const prevBot = ctx.bot;
  const answers = [];
  const clearedMarkups = [];
  const sentRich = [];
  ctx.bot = {
    answerCallbackQuery: async (id, opts) => answers.push({ id, opts }),
    editMessageReplyMarkup: async (markup, opts) => clearedMarkups.push({ markup, opts }),
    _request: async (method, payload) => {
      sentRich.push({ method, payload });
      return { message_id: 999 };
    },
    sendMessage: async (chatId, text) => {
      sentRich.push({ method: "sendMessage", chatId, text });
      return { message_id: 999 };
    }
  };

  const token = "t1234567";
  try {
    pendingBurns.set(token, {
      sessionId: "111222",
      chatId: 111222,
      threadId: null,
      requesterId: "111222",
      createdAt: Date.now()
    });

    // User lain tidak boleh menekan tombol konfirmasi
    await handleBurnCallback({
      id: "q1",
      data: `burn:yes:${token}`,
      from: { id: 999888 },
      message: { chat: { id: 111222, type: "private" }, message_id: 50 }
    });
    assert.ok(pendingBurns.has(token), "Token tidak boleh terhapus jika ditekan user lain");
    assert.equal(answers[0].opts.show_alert, true);

    // Pengirim asli menekan Tidak -> tombol dihapus, token dihapus, balasan Burn Dibatalkan
    await handleBurnCallback({
      id: "q2",
      data: `burn:no:${token}`,
      from: { id: 111222 },
      message: { chat: { id: 111222, type: "private" }, message_id: 50 }
    });
    assert.equal(pendingBurns.has(token), false, "Token harus dihapus setelah dibatalkan");
    assert.equal(clearedMarkups.length, 1);
    assert.equal(answers[1].opts.text, "Burn dibatalkan.");
    assert.ok(sentRich.length >= 1, "Harus mengirim konfirmasi Burn Dibatalkan");

    // Klik ulang token yang sudah selesai -> peringatan kedaluwarsa
    await handleBurnCallback({
      id: "q3",
      data: `burn:yes:${token}`,
      from: { id: 111222 },
      message: { chat: { id: 111222, type: "private" }, message_id: 50 }
    });
    assert.match(answers[2].opts.text, /kedaluwarsa|diproses/i);
  } finally {
    pendingBurns.delete(token);
    ctx.bot = prevBot;
  }

  const cbSrc = fs.readFileSync(path.join(ROOT, "bot/callbacks.js"), "utf-8");
  assert.match(cbSrc, /query\.data\.startsWith\("burn:"\)/);
  assert.match(cbSrc, /query\.data\.startsWith\("upg:"\)/);
});

test("Profile Guard (Lite vs Full): guard ramah semua fitur Full-only, /start Lite notice, & /upgradefull konfirmasi", async () => {
  const { checkFeatureReady, formatLiteUpgradeNotice, getInstallProfile } = require("../lib/profileGuard");
  const {
    buildStartMessage,
    buildUpgradeFullConfirmMessage,
    handleUpgradeFullCallback,
    pendingUpgrades,
    OWNER_COMMANDS
  } = require("../bot/commands");
  const ctx = require("../bot/context");
  const { OWNER_ID } = require("../bot/config");

  assert.ok(OWNER_COMMANDS.some((c) => c.command === "upgradefull"), "/upgradefull wajib ada di OWNER_COMMANDS");

  // 1. Pesan seragam menyertakan `nroz upgrade-full` di server & `/upgradefull`
  const sampleMsg = formatLiteUpgradeNotice("Live Desktop");
  assert.match(sampleMsg, /nroz upgrade-full` di server/);
  assert.match(sampleMsg, /\/upgradefull/);

  // 2. Semua 5 fitur Full-only mengembalikan guard ramah saat mode Lite / binary absen
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-lite-guard-"));
  try {
    fs.writeFileSync(path.join(emptyDir, ".nroz-profile"), "lite\n");
    assert.equal(getInstallProfile({ rootDir: emptyDir }), "lite");

    const dRes = checkFeatureReady("desktop", { rootDir: emptyDir, sandboxImageLite: true });
    assert.equal(dRes.ready, false);
    assert.match(dRes.reason, /Live Desktop/);
    assert.match(dRes.reason, /nroz upgrade-full` di server/);

    const rRes = checkFeatureReady("remotion", { rootDir: emptyDir, remotionDir: emptyDir });
    assert.equal(rRes.ready, false);
    assert.match(rRes.reason, /Remotion/);

    const vRes = checkFeatureReady("voice_transcribe", { rootDir: emptyDir, voicePythonBin: path.join(emptyDir, "missing") });
    assert.equal(vRes.ready, false);
    assert.match(vRes.reason, /Voice Note Transcriber/);

    const tRes = checkFeatureReady("voice_tts", { rootDir: emptyDir, edgeTtsBin: path.join(emptyDir, "missing"), hasFfmpeg: false });
    assert.equal(tRes.ready, false);
    assert.match(tRes.reason, /Voice Note TTS/);

    const mRes = checkFeatureReady("media_download", { rootDir: emptyDir, hasYtDlp: false });
    assert.equal(mRes.ready, false);
    assert.match(mRes.reason, /Media Downloader/);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }

  // 3. `/start` menampilkan catatan Profil Server: Lite HANYA pada mode Lite
  const startLite = buildStartMessage({ owner: true, profile: "lite" });
  const startFull = buildStartMessage({ owner: true, profile: "full" });
  assert.match(startLite, /Profil Server: Lite/);
  assert.match(startLite, /\/upgradefull/);
  assert.match(startLite, /nroz upgrade-full` di server/);
  assert.doesNotMatch(startFull, /Profil Server: Lite/);

  // 4. Kartu konfirmasi `/upgradefull` & handler tombol Batal + proteksi non-owner
  const upgView = buildUpgradeFullConfirmMessage("u1234567");
  assert.match(upgView.richText, /Konfirmasi Upgrade ke Profil Full/);
  assert.equal(upgView.keyboard[0][0].callback_data, "upg:yes:u1234567");
  assert.equal(upgView.keyboard[0][1].callback_data, "upg:no:u1234567");

  if (OWNER_ID) {
    const prevBot = ctx.bot;
    const answers = [];
    const sent = [];
    ctx.bot = {
      answerCallbackQuery: async (id, opts) => answers.push({ id, opts }),
      editMessageReplyMarkup: async () => {},
      _request: async (method, payload) => { sent.push({ method, payload }); return { message_id: 77 }; },
      sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return { message_id: 77 }; }
    };
    const ownerNum = Number(OWNER_ID);
    try {
      pendingUpgrades.set("u1234567", { chatId: ownerNum, threadId: null, createdAt: Date.now() });
      // Non-owner ditolak
      await handleUpgradeFullCallback({
        id: "uq1",
        data: "upg:yes:u1234567",
        from: { id: ownerNum + 555 },
        message: { chat: { id: ownerNum, type: "private" }, message_id: 80 }
      });
      assert.ok(pendingUpgrades.has("u1234567"));
      assert.equal(answers[0].opts.show_alert, true);

      // Owner klik Batal
      await handleUpgradeFullCallback({
        id: "uq2",
        data: "upg:no:u1234567",
        from: { id: ownerNum },
        message: { chat: { id: ownerNum, type: "private" }, message_id: 80 }
      });
      assert.equal(pendingUpgrades.has("u1234567"), false);
      assert.equal(answers[1].opts.text, "Upgrade dibatalkan.");
      assert.ok(sent.length >= 1);
    } finally {
      pendingUpgrades.delete("u1234567");
      ctx.bot = prevBot;
    }
  }
});

test("setup-vps.sh & nroz-cli.sh: tahan skenario PM2, non-root sudo, swap LXC, port 5432, & remotion update", () => {
  const setupSrc = fs.readFileSync(path.join(ROOT, "scripts/setup-vps.sh"), "utf-8");
  const cliSrc = fs.readFileSync(path.join(ROOT, "scripts/nroz-cli.sh"), "utf-8");

  // 1. PM2 harus dipasang SEBELUM blok START_BOT (agar --no-start tetap punya pm2)
  const pm2InstallIdx = setupSrc.indexOf("npm install -g pm2");
  const startBotIdx = setupSrc.indexOf('if [ "$START_BOT" -eq 1 ]; then');
  assert.ok(pm2InstallIdx > 0 && startBotIdx > 0, "Blok install PM2 dan START_BOT harus ada");
  assert.ok(pm2InstallIdx < startBotIdx, "PM2 wajib dipasang sebelum kondisi START_BOT=1");

  // 2. Swap: /etc/fstab hanya ditulis setelah swapon berhasil, dan gagal swapon harus bersihkan /swapfile
  const swaponIdx = setupSrc.indexOf("if swapon /swapfile");
  const fstabIdx = setupSrc.indexOf("echo '/swapfile none swap");
  assert.ok(swaponIdx > 0 && fstabIdx > swaponIdx, "Entri /etc/fstab hanya boleh ditulis setelah swapon berhasil");
  assert.match(setupSrc, /created_swapfile" -eq 1[\s\S]{0,120}rm -f \/swapfile/);

  // 3. Cek bentrok port 5432 sebelum menjalankan container nroz-postgres
  const portCheckIdx = setupSrc.indexOf(":5432$/");
  const composeUpIdx = setupSrc.indexOf("docker compose up -d postgres");
  assert.ok(portCheckIdx > 0 && composeUpIdx > portCheckIdx, "Deteksi bentrok port 5432 harus sebelum start nroz-postgres");

  // 4. pm2 startup menangani systemd & kondisi ketika unit sudah terbuat langsung
  assert.match(setupSrc, /\[ -d \/run\/systemd\/system \]/);
  assert.match(setupSrc, /startup_out="\$\(pm2 startup systemd/);

  // 5. nroz-cli.sh: auto sudo -H dengan NROZ_DIR, git safe.directory, ensure_pm2, & update remotion-engine
  assert.match(cliSrc, /ensure_root\(\)\s*\{[\s\S]*?sudo -H env NROZ_DIR="\$APP_DIR"/);
  assert.match(cliSrc, /git -c safe\.directory="\$APP_DIR" -C "\$APP_DIR"/);
  assert.match(cliSrc, /cmd_start\(\)\s*\{[\s\S]*?ensure_pm2 --install/);
  assert.match(cliSrc, /cmd_update\(\)\s*\{[\s\S]*?remotion-engine[\s\S]*?npm install/);
  for (const sub of ["status|st", "logs|log", "start", "stop", "restart|reload", "doctor|check", "update|upgrade", "upgrade-full|full", "config|configure"]) {
    assert.ok(
      cliSrc.includes(`${sub}) ensure_root "$SUB" "$@";`),
      `Subperintah ${sub} di nroz-cli.sh wajib memanggil ensure_root`
    );
  }
});

test("remotionManager checkRemotionReady: deteksi profil Lite dengan pesan upgrade yang jelas", () => {
  const { checkRemotionReady } = require("../remotionManager.js");
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-lite-remotion-"));
  const readyDir = fs.mkdtempSync(path.join(os.tmpdir(), "nroz-full-remotion-"));
  try {
    const liteRes = checkRemotionReady(emptyDir);
    assert.equal(liteRes.ready, false);
    assert.match(liteRes.reason, /nroz upgrade-full/);

    fs.mkdirSync(path.join(readyDir, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(readyDir, "node_modules", ".bin", "remotion"), "#!/bin/sh\n");
    const fullRes = checkRemotionReady(readyDir);
    assert.equal(fullRes.ready, true);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(readyDir, { recursive: true, force: true });
  }
});
