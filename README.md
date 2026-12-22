# Nroz AI Agent

Self-hosted coding & automation AI Agent untuk **Telegram** dan **WhatsApp** dengan **Native DeepSeek Harness Wire Protocol (`lib/dshClient.js`)**, **Multi-Provider Fallback Cascade Interaktif**, **Persistent Docker Sandbox v3 + Stateful LSP (TypeScript & Python)**, **Live Desktop TigerVNC Adaptif (`resize=remote` + scrollbar 18px)**, **Streaming & Command Rich Message Telegram**, **3-Lapis Progress Monitor**, **Git Worktree Swarm**, **Remotion React Video Creator**, serta **One-Line Installer (`curl | bash`)**.

---

## Instalasi Cepat 1 Baris (`curl | bash`)

Di VPS Debian/Ubuntu baru (otomatis memeriksa kompatibilitas Docker lebih dulu, memasang ke `~/.local/share/nroz`, menjalankan wizard 5 pertanyaan, menyiapkan PostgreSQL + `pgvector`, menarik pre-built Docker sandbox dari GHCR, menyalakan PM2 + auto-start reboot, & memasang CLI `nroz`):

```bash
curl -fsSL https://raw.githubusercontent.com/cicithvs-web/nroz/main/install.sh | bash
```

| Profil | Estimasi | Isi Utama |
| :--- | :--- | :--- |
| **Lite** *(rekomendasi)* | ~2–3 menit | Coding Agent, Stateful LSP (TypeScript & Pyright), Telegram & WhatsApp, Docker Sandbox ringan (`ghcr.io/cicithvs-web/nroz-sandbox:lite`) |
| **Full** | ~6–10 menit | Semua fitur Lite + Remotion Video Engine, Live Desktop TigerVNC/noVNC, Voice TTS/Whisper, & Blender (`ghcr.io/cicithvs-web/nroz-sandbox:latest`) |

- **Fail-fast Docker pre-flight:** jika VPS tidak mendukung Docker (mis. OpenVZ/Virtuozzo atau LXC tanpa `nesting=1`), instalasi **otomatis batal bersih** sebelum mengunduh atau mengubah sistem.
- **Upgrade kapan saja:** dari Lite ke Full cukup jalankan `nroz upgrade-full` di server, atau langsung dari Telegram lewat `/upgradefull` (khusus Owner).
- **Opsi kustom:**
  ```bash
  # Pilih profil & direktori kustom
  curl -fsSL https://raw.githubusercontent.com/cicithvs-web/nroz/main/install.sh | bash -s -- --lite --dir=/opt/nroz

  # Mode non-interaktif (CI / provisioning otomatis)
  BOT_TOKEN=... OWNER_ID=... BASE_URL=... API_KEY=... MODEL=... \
    curl -fsSL https://raw.githubusercontent.com/cicithvs-web/nroz/main/install.sh | bash -s -- --lite --non-interactive
  ```
- **CLI harian (`nroz`):** otomatis menangani `sudo -H` untuk user non-root agar tidak pernah terjadi bentrok 2 daemon PM2.
  - `nroz status` · `nroz logs -f` · `nroz start` · `nroz stop` · `nroz restart`
  - `nroz config` · `nroz doctor` · `nroz update [--image]` · `nroz upgrade-full` · `nroz version`

---

## Fitur Utama

### 1. Native DeepSeek Harness Wire Protocol & Multi-Provider Cascade (`lib/dshClient.js`, `bot/config.js`, `bot/fallbackUi.js`)
- **Transport HTTP/SSE Murni (`dsh`)**: menggantikan OpenAI JS SDK sepenuhnya — **0 header `OpenAI/JS` maupun `X-Stainless-*`**, dengan identitas kanonik `deepseek-harness/0.3.0-rc.1` dan header `x-deepseek-harness-*`.
- **3 Mode Kawat Otomatis (`API_MODE=auto` / `/setapimode`)**:
  - `anthropic_messages` (`/v1/messages`) — DeepSeek Messages & Anthropic (`thinking`, `output_config.effort`, replay `signature`, `cache_control`).
  - `chat_completions` (`/chat/completions`) — OpenRouter, Clouvia, Qwen, Kimi, GLM, Groq, Mistral, dll.
  - `codex_responses` (`/responses`) — otomatis untuk seri **GPT-5.x / GPT-6.x**, Codex, xAI, serta *self-healing failover* otomatis bila endpoint menonaktifkan `/chat/completions`.
- **Kaskade Multi-Provider + Circuit Breaker**:
  - Urutan failover deterministik: **Model Utama Default (`/setmodel`) → Fallback Default (`/setfallback`) → Provider #1 → Provider #2 → …**
  - Setiap target (`provider:model`) memiliki *circuit breaker* cooldown terpisah.
- **Pengelolaan Fallback & Urutan Provider Interaktif**:
  - `/setfallback <model>` dan `/provider fallback <nama> <model>` otomatis **menambah `+1`** (append, tidak menimpa), lengkap dengan deteksi duplikat (lokal maupun lintas-provider) dan tombol **`Tetap Tambah`** / **`Skip Duplikat`** / **`Batal`**.
  - `/setfallback` & `/provider fallback` tanpa argumen membuka panel **multi-select tombol `[ ]` / `[x]`** untuk menghapus 1 atau beberapa model sekaligus.
  - `/provider order` membuka panel tombol **`▲` / `▼`** untuk menggeser urutan prioritas provider (atau langsung via `/provider move <nama> <posisi>`).

### 2. Native Telegram Rich Message, Streaming Draft, & 3-Lapis Progress Monitor (`bot/send.js`, `bot/progressMonitor.js`)
- **Streaming Jawaban & Command Rich UI**: streaming mulus di chat pribadi via `sendRichMessageDraft` lengkap dengan blok `<tg-thinking>`, daftar langkah tool, dan tombol **Stop** native; seluruh perintah info utama (`/start`, `/help`, `/config`, `/provider`, `/status`, `/sandbox`, `/workspace`, `/skills`, `/tasks`, `/hooks`, `/approval`, `/summary`, `/burn`) memakai **Native Rich Message** (heading, blockquote, tabel, `<details>`, `<footer>`).
- **Anti-Flood Budget (`claimTelegramAiAction`)**: membatasi `sendRichMessageDraft` + `sendChatAction` maksimal **20 aksi / 5 dtk** dan **40 aksi / 30 dtk** per peer agar bebas error `429`.
- **3-Lapis Pemantau Progres Tugas Panjang (`bot/progressMonitor.js`)**:
  - **Lapis 1 (0 token):** live heartbeat fase aktif, ronde, jumlah langkah, & ekor log job background.
  - **Lapis 2 (0 token):** `/status` instan dengan tabel fase, durasi, todo, langkah terakhir, job background aktif, dan Stateful LSP.
  - **Lapis 3 (Read-Only AI Narrator):** `/status ai` & update berkala otomatis (tanpa memodifikasi konteks utama, mengikuti kaskade Default → Provider) untuk kabar progres bahasa natural.

### 3. Unified Golden Docker Sandbox v3 + Stateful LSP + `/opt/shared` (`sandboxManager.js`, `tools/codeIntel.js`, `Dockerfile.sandbox`)
- **Container Persisten per Sesi**: setiap chat/topik mendapat container Docker Ubuntu 24.04 terisolasi (`nroz-sandbox-<sessionId>`) dengan profil browser permanen (`/opt/browser-profile`), home CLI permanen (`/root`), dan workspace `/workspace`.
- **Stateful LSP (TypeScript & Python)**: server bahasa persisten untuk `code_intel` (`symbols`, `definition`, `references`, `diagnostics` lintas-file), dipadukan dengan `code_search` berbasis **`ripgrep` async** dan **`apply_patch` V4A multi-file** (`lib/v4aPatch.js`) dengan *read-before-overwrite*, *instant syntax linter*, dan `workspace_undo`.
- **Shared Cross-Sandbox Layer (`/opt/shared` + `flock`)**: paket Python/npm/apt yang di-install di satu sesi otomatis tersedia lintas sesi, ditambah 4 starter template (`/opt/templates/`).
- **1-Klik Reset Total (`/burn`)**: mereset sandbox, menghapus `/workspace`, menghentikan proses/desktop aktif, dan memulai topik baru dalam satu perintah dengan konfirmasi tombol **`Ya, Reset Semua`** / **`Tidak, Batalkan`**.

### 4. Live Virtual Desktop GUI TigerVNC Adaptif & Computer Use (`desktopManager.js`, `tools/computer.js`, `/desktop`)
- **Satu Container dengan CLI**: seluruh layanan desktop (**TigerVNC `Xvnc`** + `Fluxbox` + `noVNC` + **Chromium GUI** CDP `127.0.0.1:9222`) berjalan di dalam container sandbox yang sama — sehingga callback OAuth CLI (`http://localhost:<port>/callback`), `xdg-open`, dan `browser-cli` 100% menyatu.
- **Adaptif HP & Laptop (`resize=remote`)**: resolusi layar `:99` dan ukuran jendela Chromium (via *auto-fit watcher*) otomatis menyesuaikan layar HP portrait maupun desktop, dilengkapi ekstensi **scrollbar tebal 18px** agar mudah ditarik di layar sentuh.
- **Akurasi AI Visual (`computer_use`)**: mendukung Set-of-Mark (`element_id`), `click_text`, `scrollViaCDP` (`Input.dispatchMouseEvent` + fallback scroll container/modal + resolusi dinamis), serta koneksi `@playwright/mcp` via jembatan CDP dinamis.

### 5. WhatsApp AI Agent Multi-Sesi (`whatsapp/`, `/whatsapp` / `/wa`)
- Hubungkan beberapa akun WhatsApp sekaligus lewat **QR Code** maupun **Pairing Code** langsung dari Telegram.
- Setiap chat WhatsApp mendapat isolasi sesi, workspace, memori, dan antrean giliran AI Agent penuh layaknya Telegram.

### 6. Subagent v3: DeepSeek Harness Control Plane, Live Swarm Bus, & Git Worktree (`subagentManager.js`, `lib/swarmBoard.js`, `tools/codeRpc.js`)
- **Dynamic Live Capacity (`MAX_ACTIVE_SUBAGENTS`, default `8` / `0` = unlimited)**: subagent tidak lagi terkunci di angka 4 dan tanpa antrean tersembunyi — bila slot penuh ditolak eksplisit dengan `ACTIVATION_LIMIT_REACHED`.
- **Async Background Spawn (`background: true`) + 4 Control Tools (`list_agents`, `send_message`, `wait_agent`, `interrupt_agent`)**: luncurkan subagent non-blocking, kirim arahan langsung mid-turn (`<direct-message>`) atau bangunkan subagent idle otomatis, tunggu hasil mode `any`/`all`, dan hentikan 1 subagent selektif tanpa mengganggu saudara lain.
- **Live Swarm Message Bus (`swarm_post` & `swarm_read` + Auto-Injection `<swarm-updates>`)**: subagent paralel tidak lagi buta satu sama lain — setiap perubahan endpoint/schema (`artifact`), keputusan (`decision`), pertanyaan, atau `blocker` otomatis disuntikkan ke ronde berikutnya subagent saudara!
- **Unlimited Adaptive Loop + Self-Verification Gate (`verify_command`)**: subagent bebas self-correction panjang (dijaga *Smart Doom-Loop Guard*), dan sebelum pulang otomatis menjalankan `verify_command` — bila gagal, traceback disuapkan balik untuk auto-fix hingga 3× sampai hijau.
- **Role `planner` & `reviewer` + Compact Resumable Subagents (`resume_id`)**: peran khusus perencana kontrak & auditor lintas-subagent, serta pemangkasan output lama otomatis saat `resume_id` agar lanjutan lebih cepat & hemat token.
- **Isolated Git Worktree Swarm (`use_worktree: true` + `manage_worktree`)**: branch & worktree paralel di `/workspace/.worktrees/<agentId>` untuk multi-agent coding bebas konflik file.
- **Mid-Turn Live Steering (`LIVE_STEERING=on`)**: sisipkan arahan baru di tengah giliran maraton tanpa `/stop`.
- **Interactive PTY (`process_session`) & Programmatic RPC (`execute_code_rpc`)**: eksekusi terminal interaktif (deteksi `[y/N]`, OTP) serta pemanggilan puluhan tool paralel dalam 1 ronde LLM.

### 7. Memori Hybrid Sesi, Skills Hub, & Lifecycle Hooks (`workspaceMemoryManager.js`, `bot/midTurnCompressor.js`, `lib/toolHooks.js`)
- **Memori Terisolasi per Sesi**: `/workspace/<sessionId>/.memory/` (`notes.md`, `decisions.md`, `project_context.md`, `todos.json`, `turn_traces.json`) + *auto-discovery* `AGENTS.md` / `CLAUDE.md` + RAG vektor PostgreSQL (`pgvector`).
- **Anggaran Konteks Berbasis Token (`bot/contextBudget.js`)**: kalibrasi dari `usage.prompt_tokens` asli API, transkrip tool lintas-giliran (`bot/turnTranscript.js`), *cache-safe micro-compaction*, dan kompresi tengah-giliran (`bot/midTurnCompressor.js`).
- **PreToolUse / PostToolUse Hooks & Approval Gate (`/approval`)**: gerbang konfirmasi tombol inline (`smart` / `strict` / `off`) untuk mencegah perintah destruktif, plus dukungan `hooks.json` (`exit 2`).
- **Self-Learning Skills (`/skills`, `/learn`, `skills_hub`)**: simpan alur kerja terbaik sebagai SOP permanen atau pasang `SKILL.md` dari GitHub dengan pemindai anti-prompt-injection.

### 8. Remotion Video Creator, Voice Note, Vision QA, Watchdog, & Webhook
- **Remotion React Video + Edge Neural TTS (`remotionManager.js`, `ttsManager.js`)**: render video MP4 animasi React (hingga 15 menit) dengan narasi multi-suara; otomatis kirim via HTTPS Cloudflare Tunnel (`videoShareManager.js`) bila > 48 MB. *(Otomatis memberi panduan `nroz upgrade-full` bila dijalankan di profil Lite.)*
- **Voice Note Transcriber (`voiceManager.js`) & `tts_speak`**: transkripsi suara lokal (Faster-Whisper) dan balasan Voice Note `.ogg` Opus.
- **Vision QA & Dokumen (`vision_analyze`, `extract_document`, `read_url`)**: inspeksi gambar/PDF, ekstraksi `.pdf`/`.docx`/`.xlsx`/`.pptx`/`.csv`, dan pembaca web Markdown.
- **Pengingat, Tugas Terjadwal, Self-Healing Watchdog, & Webhook Masuk (`schedulerManager.js`, `webhookManager.js`)**: jadwal berulang, pemantau server yang otomatis membangunkan AI saat down, serta webhook `POST /h/<token>` (`notify` / `agent`) lewat `/webhookurl`.

---

## Struktur Proyek

```text
nroz/
├── install.sh                       # One-line installer (fail-fast Docker check, wizard 5 pertanyaan, Lite/Full)
├── bot.js                           # Titik masuk utama bot, inisialisasi DB, scheduler, WA, & webhook
├── Dockerfile.sandbox               # Unified Golden Sandbox v3 Full (TigerVNC, Chromium, LSP, Blender, Python/Node)
├── Dockerfile.sandbox.lite          # Sandbox v3 Lite (~1 GB, Node 22, Python 3.12, TS/Pyright LSP, /opt/shared)
├── .github/workflows/
│   └── build-sandbox.yml            # Auto-build & publish image sandbox (:lite & :latest) ke GHCR
├── scripts/
│   ├── setup-vps.sh                 # Provisioning idempoten VPS (Docker fail-fast, Node 22, Postgres, PM2, CLI)
│   └── nroz-cli.sh                  # CLI harian `nroz` (auto sudo -H non-root, status/logs/config/update/doctor)
├── lib/
│   ├── dshClient.js                 # Native DeepSeek Harness HTTP/SSE Transport (Messages, Chat, Responses)
│   ├── v4aPatch.js                  # Parser & executor apply_patch V4A multi-file atomik
│   ├── toolHooks.js                 # Deterministic PreToolUse / PostToolUse hooks & approval gate
│   ├── swarmBoard.js                # Live Swarm Message Bus & auto-injection <swarm-updates> antar subagent
│   ├── profileGuard.js              # Detektor profil Lite/Full, guard fitur Full-only, & runner /upgradefull
│   ├── pathGuard.js & netGuard.js   # Isolasi path /workspace & proteksi anti-SSRF
│   └── atomicFile.js, mediaBatcher.js, secretRedactor.js
├── bot/
│   ├── config.js                    # Konfigurasi runtime, multi-provider cascade, reorder, & circuit breaker
│   ├── fallbackUi.js                # Panel interaktif fallback (+1 append, cek duplikat, multi-select, urutan ▲/▼)
│   ├── commands.js                  # Seluruh perintah slash publik & Owner (Rich Message UI + /burn)
│   ├── callbacks.js                 # Router tombol inline (burn, fb, task_cancel, ask, wa, terminal, access)
│   ├── progressMonitor.js           # Pemantau progres 3-lapis (heartbeat, /status, & read-only AI narrator)
│   ├── send.js & text.js            # Native sendRichMessage, replyRich, streaming draft, & anti-flood budget
│   ├── agentLoop.js & agentTrigger.js
│   ├── prompt.js, handlers.js, fileDelivery.js, terminalStream.js
│   ├── contextBudget.js, midTurnCompressor.js, turnTranscript.js, compaction.js, autoMemory.js
│   └── knowledge.js, dbBackup.js
├── sandbox-scripts/
│   ├── start-sandbox-desktop        # Launcher TigerVNC Xvnc (resize=remote), Fluxbox, auto-fit, noVNC, & Chromium
│   ├── nroz-chromium                # Wrapper Chromium native container (--version check + --no-sandbox)
│   ├── nroz-scrollbar-ext/          # Ekstensi CSS scrollbar tebal 18px untuk Chromium noVNC
│   └── browser-cli, xdg-open, pip, npm, apt-get, sync-shared-apt
├── tools/                           # 35+ tool modular (files, codeIntel, shell, computer, media, web, memory, ...)
├── whatsapp/                        # Konektor WhatsApp Multi-Sesi (Baileys, QR/Pairing, formatter, store)
├── desktopManager.js                # Manajer Virtual Desktop TigerVNC/noVNC, CDP proxy, & scrollViaCDP
├── sandboxManager.js                # Manajer container Docker sandbox v3 & bind-mount /opt/shared
├── subagentManager.js               # Resumable subagent & Git worktree swarm paralel
├── remotionManager.js & ttsManager.js
├── voiceManager.js, schedulerManager.js, webhookManager.js, webPreviewManager.js, videoShareManager.js
├── skillsManager.js, workspaceMemoryManager.js, mcpManager.js, dbHelper.js, schema.sql
├── test/                            # 40+ suite unit & E2E test (`npm test`)
└── .env.example                     # Template lengkap seluruh variabel lingkungan
```

---

## Panduan Instalasi Alternatif

### Opsi A: Setup VPS dari Repo Lokal
```bash
git clone https://github.com/cicithvs-web/nroz.git && cd nroz
cp .env.example .env && nano .env   # Isi minimal BOT_TOKEN, OWNER_ID, API_KEY, BASE_URL, MODEL
sudo bash scripts/setup-vps.sh --lite   # atau --full
```
Periksa kesiapan server kapan saja tanpa mengubah apa pun:
```bash
nroz doctor   # atau: bash scripts/setup-vps.sh --check
```

### Opsi B: Instalasi Manual
```bash
cp .env.example .env && nano .env
docker compose up -d
npm install
# Opsional (untuk mode Full / Remotion):
cd remotion-engine && npm install && npx remotion browser ensure && cd ..
npm test
pm2 start bot.js --name nroz && pm2 save
```

---

## Contoh Konfigurasi Provider AI (DeepSeek Harness Wire)

Semua gateway berikut didukung langsung via `.env` maupun perintah chat `/config` & `/provider`:

| Jenis Provider / Model | `BASE_URL` | Contoh `MODEL` | `API_MODE` | Catatan |
| :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Official Messages** | `https://api.deepseek.com/anthropic` | `deepseek-chat` | `auto` (`anthropic_messages`) | Protokol native `/v1/messages`, `thinking` + `output_config.effort`, replay signature |
| **OpenAI-Compatible Router** (Clouvia, LiteLLM, NVIDIA NIM) | `https://router.clouvia.id/v1` | `deepseek/deepseek-chat` | `auto` (`chat_completions`) | Mendukung `stream_options` & echo `reasoning_content` otomatis |
| **Responses API / GPT-5.x & GPT-6.x** (Codex Relay, OpenAI) | `https://api.openai.com/v1` | `gpt-5.4` | `auto` (`codex_responses`) | Otomatis beralih ke `/v1/responses`; set `KNOWLEDGE_INGEST_CHAT=off` bila tanpa `/embeddings` |
| **OpenRouter** | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4.6` | `auto` (`chat_completions`) | Sticky `session_id` & 4-breakpoint `cache_control` otomatis |
| **Anthropic Native / Proxy `/anthropic`** | `https://api.anthropic.com` | `claude-sonnet-4-6` | `auto` (`anthropic_messages`) | Otomatis memakai `/v1/messages` + `anthropic-beta` thinking & tool streaming |

---

## Referensi Lengkap Variabel `.env`

Seluruh variabel tersedia di [.env.example](.env.example):

| Kategori | Variabel | Default | Fungsi |
| :--- | :--- | :--- | :--- |
| **Bot Utama** | `BOT_TOKEN` | *(wajib)* | Token bot Telegram dari `@BotFather` |
| | `OWNER_ID` | *(wajib)* | User ID Telegram pemilik bot |
| | `TURN_QUEUE_MAX` | `5` | Maksimal antrean pesan per sesi saat AI sibuk |
| | `MEDIA_BATCH_DEBOUNCE_MS` | `1200` | Jeda penggabungan album/multi-file kiriman user (ms) |
| | `MAX_TOOL_ROUNDS` | `0` *(unlimited)* | Tanpa batas langkah selama produktif (*Smart Doom-Loop Guard*: tegur `3x`, rem `6x`) |
| | `MODEL_CONTEXT_TOKENS` / `CONTEXT_MAX_TOKENS` | *(otomatis)* / `128000` | Override ukuran context window model / plafon anggaran konteks |
| | `MID_TURN_COMPRESS_RATIO` | `0.7` | Ambang token asli API untuk memulai kompresi tengah-giliran |
| | `HISTORY_BUDGET_RATIO` / `TRANSCRIPT_BUDGET_RATIO` | `0.15` / `0.2` | Porsi anggaran konteks untuk riwayat chat mentah & transkrip tool |
| | `FILE_READ_MAX_CHARS` / `TELEGRAM_SEND_MAX_MB` | `12000` / `48` | Kuota baca `file_read` / batas MB upload langsung sebelum link Tunnel |
| **Rich UI & Monitor** | `USE_RICH_MESSAGE` | `on` | Aktifkan `sendRichMessage` & streaming draft native |
| | `RICH_DRAFT_MS` | `320` | Interval update streaming draft jawaban AI (ms) |
| | `RICH_SHOW_THINKING` / `RICH_SHOW_STEPS` / `RICH_FOOTER` | `on` | Tampilkan `<tg-thinking>`, langkah tool, & footer statistik |
| | `STATUS_NARRATOR` | `on` | Aktifkan Lapis 3 Read-Only AI Progress Narrator untuk tugas maraton |
| | `STATUS_NARRATOR_START_MS` / `STATUS_NARRATOR_INTERVAL_MS` | `90000` / `150000` | Waktu mulai & interval kabar progres otomatis (ms) |
| **DSH LLM & Provider** | `API_KEY` / `BASE_URL` / `MODEL` | *(wajib)* | Kredensial, endpoint, & model utama Default |
| | `FALLBACK_MODEL` | `""` | Daftar model cadangan Default (sebelum pindah provider) |
| | `PROVIDERS_JSON` | `{}` | Daftar provider cadangan (umumnya diatur via `/provider add`) |
| | `API_MODE` | `auto` | `auto`, `chat_completions`, `anthropic_messages`, `codex_responses` |
| | `REASONING_EFFORT` | `auto` | `auto`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| | `DSH_PROVIDER` / `DSH_VERSION` / `DSH_PROFILE` / `DSH_USER_AGENT` | `auto` / `0.3.0-rc.1` / `headless` | Profil & atribusi RFC 9110 User-Agent DeepSeek Harness |
| | `DSH_HARNESS_HEADERS` / `DSH_PROMPT_CACHING` | `auto` | Header `x-deepseek-harness-*` & 4-breakpoint `cache_control` |
| **Database & RAG** | `DATABASE_URL` | *(wajib)* | Connection string PostgreSQL (dibuat otomatis oleh `setup-vps.sh`) |
| | `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `nroz` / `nroz` / *(acak)* | Kredensial container `nroz-postgres` (`pgvector/pgvector:pg16`) |
| | `EMBED_MODEL` / `EMBED_DIM` / `KNOWLEDGE_INGEST_CHAT` | `text-embedding-3-small` / `1536` / `on` | Pengaturan RAG vektor `pgvector` |
| **Sandbox v3 & Desktop** | `SANDBOX_IMAGE` | `nroz-sandbox:latest` | Image Unified Golden Sandbox Docker v3 |
| | `SANDBOX_MEMORY` / `SANDBOX_CPUS` / `SANDBOX_PIDS` / `SANDBOX_SHM_SIZE` | `2048m` / `2.0` / `512` / `1g` | Batas sumber daya per container sandbox |
| | `SANDBOX_IDLE_MINUTES` | `0` | `0` = hidup permanen 24/7 (`unless-stopped`); `>0` = auto-stop saat idle |
| | `DESKTOP_VNC_PASSWORD` | *(acak per sesi)* | Password kustom VNC `/desktop` |
| **Terminal & Hook** | `TERMINAL_STREAM` / `TERMINAL_STREAM_STOP` | `on` / `on` | Live tail job background & tombol Stop native |
| | `WEBHOOK_PORT` / `WEBHOOK_TUNNEL_HOURS` | `4790` / `720` | Port lokal & masa aktif tunnel webhook masuk |
| **Video & Media** | `REMOTION_MAX_RENDER_SECONDS` / `REMOTION_FRAME_SECONDS` | `900` / `0.35` | Batas durasi render video & kalibrasi estimasi per frame |
| | `VIDEO_SHARE_PORT` / `VIDEO_SHARE_TTL_HOURS` | `4789` / `72` | Port lokal & masa aktif link unduhan video > 48 MB |
| **WhatsApp** | `WA_ENABLED` / `WA_MAX_SESSIONS` / `WA_MAX_CONCURRENT_TURNS` | `on` / `10` / `4` | Pengaturan konektor WhatsApp Multi-Sesi |
| **Eksternal / MCP** | `MCP_LAZY_LOADING` / `TAVILY_API_KEY` | `off` / `""` | Lazy-load skema MCP via `tool_search` & kunci Tavily opsional |

---

## Daftar Perintah Bot di Telegram

### Perintah Utama & Umum (Pengguna yang Disetujui)

| Perintah | Fungsi |
| :--- | :--- |
| `/start` · `/help` | Panduan utama & daftar perintah (Rich Message) |
| `/newtopic` | Mulai topik baru & kosongkan konteks obrolan |
| `/status` · `/status ai` | Pantau progres live AI (instan 0-token atau ringkasan bahasa natural) |
| `/stop` | Hentikan proses AI atau antrean pesan yang sedang berjalan |
| `/desktop` · `/stopdesktop` | Buka / tutup layar komputer virtual live (`TigerVNC` + `noVNC` `resize=remote`) |
| `/sandbox` · `/resetsandbox` | Cek status atau buat ulang container Docker sandbox dari kondisi bersih |
| `/workspace` · `/clean` | Lihat daftar file & ukuran, atau hapus seluruh isi workspace sesi ini |
| `/burn` | Reset total sesi sekaligus (`/resetsandbox` + `/clean` + `/newtopic`) dengan konfirmasi tombol Ya/Tidak |
| `/whatsapp` *(alias `/wa`)* | Hubungkan & kelola sesi WhatsApp AI Agent (QR Code / Pairing Code) |
| `/approval [smart\|strict\|off\|reset]` | Lihat atau atur mode gerbang keamanan `PreToolUse` (`/approval off` khusus Owner) |
| `/tasks` · `/canceltask <id>` | Lihat & batalkan pengingat, tugas agent terjadwal, atau pemantau web |
| `/skills` · `/learn [topik]` | Lihat katalog keahlian AI atau simpan solusi terakhir sebagai skill permanen |
| `/summary` | Baca ringkasan memori percakapan topik aktif |
| `/pause` · `/resume` | Jeda atau aktifkan kembali respons bot di chat/topik ini |

### Perintah Khusus Owner (`OWNER_ID`)

| Perintah | Fungsi |
| :--- | :--- |
| `/config` | Lihat seluruh pengaturan Default, urutan Fallback, & daftar Provider Cadangan |
| `/setmodel <model>` | Ganti model AI utama Default secara live |
| `/setfallback [model...]` | Tanpa argumen: cek/hapus via tombol multi-select; dengan model: tambah `+1` (cek duplikat); `set ...` untuk timpa penuh; `off` untuk kosongkan |
| `/setbaseurl <url>` · `/setapikey <key>` | Ganti Base URL & API Key Default (pesan API key otomatis dihapus di grup) |
| `/setapimode <mode>` | Atur wire protokol (`auto`, `chat_completions`, `anthropic_messages`, `codex_responses`) |
| `/setreasoning <level>` | Atur tingkat penalaran (`auto`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) |
| `/resetconfig` | Kembalikan seluruh pengaturan Default ke nilai `.env` |
| `/provider` | Lihat daftar provider cadangan, detail endpoint, & panduan subperintah |
| `/provider add <nama> <url> <key> [mode] [reasoning]` | Tambah atau perbarui provider cadangan lintas-URL/API Key |
| `/provider fallback [nama] [model...]` | Tanpa argumen: pilih provider & hapus model via tombol; dengan model: tambah `+1` (cek duplikat); `set ...` / `off` |
| `/provider order` · `/provider move <nama> <pos>` | Ubah urutan prioritas provider via tombol `▲`/`▼` atau pindahkan langsung (mis. `/provider move prov3 1`) |
| `/provider key\|url\|mode\|reasoning\|test\|del` | Ubah kredensial/opsi, uji koneksi model, atau hapus provider cadangan |
| `/hooks` · `/addhook` · `/delhook` · `/webhookurl` | Kelola endpoint webhook masuk (`notify` / `agent`) & buka tautan HTTPS publik |
| `/approve <id>` · `/reject <id>` | Setujui atau cabut akses pengguna berdasarkan Telegram User ID |
| `/cleanall` | Bersihkan seluruh file workspace lama (> 3 hari) di semua sesi |
| `/backup` · `/backupfull` · `/restore` | Backup database `.sql`, backup penuh `.tar.gz`, & restore langsung via Telegram |
| `/upgradefull` | Upgrade server dari profil Lite ke Full langsung lewat bot (konfirmasi tombol + auto-reload) |

---

## Pengujian

Jalankan seluruh suite pengujian otomatis:

```bash
npm test
```
