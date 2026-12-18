# 🤖 Nroz AI Agent Telegram Bot (DeepSeek Harness Wire Edition)

Bot Telegram AI Agent otonom berfitur lengkap dengan **Native DeepSeek Harness Wire Protocol (`lib/dshClient.js` — mengikuti protokol kawat `deepseek-ai/deepseek-harness` tanpa fingerprint OpenAI JS SDK)**, **Streaming Rich Message Telegram**, **Persistent Docker Sandbox per Sesi**, **Swarm Subagent Paralel**, **Live Virtual Desktop GUI (`noVNC` + `computer_use`)**, **Remotion React Video Creator + Neural Voiceover**, **Voice Note Transcriber (Faster-Whisper)**, **Memori Multi-Lapis (PostgreSQL + `.memory/` + `pgvector` RAG)**, **Instant Web Preview (Cloudflare Tunnel)**, serta **Self-Healing Watchdog & Webhook Masuk**.

---

## ⚡ Instalasi Cepat 1 Baris (`curl | bash`)

Di VPS Debian/Ubuntu baru (otomatis memasang ke `~/.local/share/nroz`, menjalankan wizard 5 pertanyaan, menyiapkan PostgreSQL, menarik pre-built Docker sandbox, & memasang CLI `nroz`):

```bash
curl -fsSL https://raw.githubusercontent.com/cicithvs-web/nroz/main/install.sh | bash
```

- **Profil Lite** *(rekomendasi, ~2–3 menit)*: fokus Coding Agent, Stateful LSP (TypeScript 7 + Pyright), Telegram/WhatsApp, & Docker Sandbox ringan.
- **Profil Full**: tambah Remotion Video Engine, Live Desktop noVNC, Voice TTS/Whisper, & Blender. Bisa upgrade kapan saja lewat `nroz upgrade-full`.
- **Opsi kustom:** `curl -fsSL ... | bash -s -- --lite --dir=/opt/nroz` atau mode otomatis (`--non-interactive` dengan env `BOT_TOKEN`, `OWNER_ID`, `BASE_URL`, `API_KEY`, `MODEL`).
- **CLI harian (`nroz`):** `nroz status`, `nroz logs -f`, `nroz config`, `nroz update [--image]`, `nroz doctor`, `nroz restart`.

---

## 🌟 Fitur Utama

1. **⚡ Native DeepSeek Harness Wire Protocol & Multi-Mode Transport (`lib/dshClient.js`)**:
   - Menggantikan OpenAI Node.js SDK sepenuhnya dengan transport HTTP/SSE murni bergaya **DeepSeek Harness (`dsh`)** — **0 header `OpenAI/JS`, `X-Stainless-*`, maupun identitas Hermes**.
   - Mengirim identitas & header kanonik DeepSeek Harness (`user-agent: deepseek-harness/0.3.0-rc.1 (+https://github.com/deepseek-ai/deepseek-harness) dsh-profile/headless`, `x-deepseek-harness-user-id`, `x-deepseek-harness-session-id`, `x-deepseek-harness-compact: 1`, `x-deepseek-harness-session-type: subagent`, & `x-deepseek-harness-subagent-parent-session-id`).
   - **3 Mode Kawat Otomatis (`API_MODE=auto` / `/setapimode`)**:
     - `anthropic_messages` (`/v1/messages`) — protokol utama DeepSeek Messages (`https://api.deepseek.com/anthropic`) & Anthropic Messages lengkap dengan `thinking: { type: "enabled" | "disabled" }`, `output_config.effort`, replay blok `thinking` + `signature`, `system` string / `in-history`, `defer_loading`, dan refusal handling.
     - `chat_completions` (`/chat/completions`) — untuk OpenRouter, Clouvia, Qwen, Kimi, GLM, Groq, Mistral, dll.
     - `codex_responses` (`/responses`) — otomatis aktif untuk seri **GPT-5.x / GPT-6.x** (termasuk `gpt-6.1-sol`, `gpt-5.4`, Codex), xAI, serta *self-healing failover* otomatis bila endpoint menonaktifkan `/chat/completions` (`chat_completions_disabled`).
   - Sanitasi kawat & *self-healing* `routeVerdicts`: tepat **1 pesan `system` statis di indeks 0** (konteks dinamis disuntikkan via `<memory-context>` pada pesan `user` agar *prefix prompt cache* tetap hangat), auto-downgrade `stream_options` / `cache_control` / `output_config` / `reasoning`, `prompt_cache_key` `pck_<sha256>`, echo/padding `reasoning_content`, ID tool 9-karakter untuk Mistral, dan deteksi *Router Timeout Shim* (`HTTP 200` palsu).

2. **💬 Paritas Penuh Hermes Mode Bot Telegram (`bot/send.js`, `bot/agentLoop.js`, `bot/fileDelivery.js`)**:
   - **Native Rich Message & Streaming Draft**: streaming mulus di chat pribadi via `sendRichMessageDraft` lengkap dengan blok proses berpikir `<tg-thinking>` yang bisa dibuka-tutup, indikator langkah tool real-time, dan tombol **Stop** native (Bot API 10.3).
   - **Anti-Flood Budget Gabungan (`claimTelegramAiAction`)**: membatasi `sendRichMessageDraft` + `sendChatAction` maksimal **20 aksi / 5 detik** dan **40 aksi / 30 detik** per chat (persis `telegram_draft_budget.py` di Hermes) agar bot bebas error `429 Too Many Requests`.
   - **Direktif Media & Suara**: mendukung baik tag Nroz (`<<<SENDFILE:...>>>`, `<<<SENDPHOTO:...>>>`) maupun direktif native Hermes (`MEDIA:/workspace/...`, `[[audio_as_voice]]`, `[[as_document]]`).

3. **🐳 Unified Golden Docker Sandbox v3 + Browser noVNC Satu Container + `/opt/shared` (`sandboxManager.js`, `desktopManager.js`, `Dockerfile.sandbox`)**:
   - **Golden Base Image (`nroz-sandbox:latest` skema `v3`)**: sudah dilengkapi langsung (*pre-baked* di layer read-only) dengan **Python 3.12**, **Node.js 22** (`npm`, `pnpm`, `yarn`, `tsx`, `typescript`, `serve`, `playwright-core`), `ffmpeg`, `sox`, `imagemagick`, `webp`, `librsvg2-bin`, `graphviz`, `poppler-utils`, `mupdf-tools`, `qpdf`, `ghostscript`, `pandoc`, `tesseract-ocr` (eng+ind), `sqlite3`, `psql`, `redis-cli`, `ripgrep`, `fd`, `jq`, **Blender 4.2**, serta puluhan library Python (`numpy`, `scipy`, `pandas`, `matplotlib`, `seaborn`, `plotly`, `pillow`, `opencv-python`, `qrcode`, `yt-dlp`, `pypdf`, `pdfplumber`, `reportlab`, `fpdf2`, `weasyprint`, `python-docx`, `openpyxl`, `xlsxwriter`, `python-pptx`, `requests`, `httpx`, `beautifulsoup4`, `fastapi`, `uvicorn`, `flask`) — **AI langsung jalan instan tanpa buang waktu `apt-get` / `pip install`!**
   - **100% Satu Atap Browser GUI noVNC ↔ Terminal CLI**: seluruh layanan Virtual Desktop (`Xvfb :99`, `Fluxbox`, `x11vnc`, `noVNC`, & **Chromium GUI**) kini berjalan **di DALAM container sandbox sesi yang sama** dengan terminal CLI:
     - **Callback OAuth CLI Langsung Tembus (`http://localhost:<port>/callback`)**: login CLI seperti `codex`, `claude`, `gh auth login`, `wrangler`, `gcloud`, `vercel`, dan `supabase` 100% berbagi `localhost` yang sama dengan browser noVNC, ditambah wrapper `xdg-open` yang otomatis membuka URL login di layar noVNC!
     - **Tool Terminal `browser-cli`**: ekstrak instan auth key, JWT, `localStorage`, `sessionStorage`, dan `HttpOnly` cookies langsung dari tab noVNC yang sudah login (`browser-cli auth`, `browser-cli cookies --format header|netscape`, `browser-cli storage`, `browser-cli eval`) tanpa bentrok `SingletonLock`!
     - **Profil & Home Permanen**: sesi login web (`sandbox-data/browser-profiles/<sessionId>:/opt/browser-profile`, otomatis memigrasikan profil lama), konfigurasi CLI (`sandbox-data/homes/<sessionId>:/root`), dan file unduhan browser (`/workspace/Downloads`) awet permanen lintas update container.
   - **Shared Cross-Sandbox Layer (`/opt/shared` + `flock`) & Starter Templates (`/opt/templates/`)**: paket baru yang di-install di 1 sesi otomatis dibagikan ke sesi lain, lengkap dengan 4 starter template (`fastapi-starter`, `node-ts-api`, `web-tailwind-starter`, `python-data-report`) dan default hidup permanen 24/7 (`SANDBOX_IDLE_MINUTES=0` + `--restart unless-stopped`).

4. **🖥️ Live Virtual Desktop GUI & Computer Use (`desktopManager.js`, `/desktop`)**:
   - Menyediakan komputer virtual persistent `1280x720` terisolasi per sesi langsung di dalam container sandbox user (`Xvfb` + `Fluxbox` + `Chromium` CDP `127.0.0.1:9222` + `x11vnc` + `noVNC`).
   - Ketik `/desktop` untuk membuka layar virtual live lewat browser HP/PC melalui HTTPS Cloudflare Tunnel, dan AI dapat mengoperasikan layar/browser secara visual menggunakan tool `computer_use`, `@playwright/mcp` (via jembatan TCP CDP dinamis), maupun `browser-cli` di terminal.

5. **🐝 Resumable Subagent, Git Worktree Swarm, & Programmatic Tool Calling (`subagentManager.js`, `tools/codeRpc.js`, `tools/processSession.js`)**:
   - **Resumable Subagents (`resume_id`) & Model Routing**: setiap subagent mengembalikan `agentId` (`sub_xxxxxx`) sehingga Lead Agent bisa meminta revisi lanjutan tanpa mengulang konteks dari nol, lengkap dengan akses `apply_patch`, `todo_list`, `process_session`, dan `vision_analyze`.
   - **Isolated Git Worktree Swarm (`use_worktree: true` + `manage_worktree`)**: otomatis membuat branch & worktree terisolasi di `/workspace/.worktrees/<agentId>` saat banyak subagent coder bekerja paralel agar bebas bentrok file, lengkap dengan tool `manage_worktree` (`list`, `diff`, `merge` + auto-commit + safe abort bila konflik, & `cleanup`), serta dukungan penuh `contextBudget` + `midTurnCompressor` + auto-load `AGENTS.md`/`CLAUDE.md` di dalam subagent!
   - **Mid-Turn Live Steering (`LIVE_STEERING=on`)**: kirim instruksi tambahan/revisi langsung saat AI sedang maraton tanpa perlu `/stop` atau menunggu antrean penuh — arahan disisipkan mulus ke batas ronde tool berikutnya dengan kontinuitas transkrip penuh!
   - **Interactive PTY (`process_session`) & Spillover Log Guard**: terminal interaktif berbasis PTY asli yang otomatis mendeteksi prompt konfirmasi (`[y/N]`, password, OTP) dan menerima `send_stdin` / `Ctrl+C`, ditambah penyimpanan otomatis output panjang ke `/workspace/.bg/spill_*.log`.
   - **Programmatic Tool Calling (`execute_code_rpc`)**: jalankan 1 skrip JS/Python yang memanggil puluhan tool Nroz secara paralel (`Promise.all`) lewat jembatan RPC lokal dan kembalikan hasilnya dalam 1 ronde LLM!

6. **👁️ Multimodal Vision QA, Smart Doc/Web Extractor, Voice Note TTS, & Skills Hub (`tools/visionDoc.js`, `tools/telegramActions.js`, `tools/skillsHub.js`, `tools/toolSearch.js`)**:
   - **`vision_analyze` & `extract_document`**: inspeksi visual mandiri pada gambar/grafik/halaman PDF di `/workspace` sebelum dikirim ke user, serta ekstraksi teks + tabel Markdown bersih dari `.pdf`, `.docx`, `.xlsx`, `.pptx`, & `.csv`.
   - **Smart Web Markdown (`read_url`)**: konversi HTML menjadi Markdown utuh (kode & tabel terjaga) dengan fokus `extract_goal` dan *auto-rescue* untuk halaman SPA/anti-bot.
   - **Native `tts_speak` & `react_message`**: kirim balasan sebagai **Voice Note Telegram bulat** (`.ogg` Opus Edge Neural TTS) serta pasang reaksi emoji native (`🔥`, `👍`, `❤`, `🎉`, `👀`) langsung di pesan user.
   - **Skills Hub (`skills_hub`) & `tool_search`**: cari dan pasang `SKILL.md` dari GitHub lengkap dengan pemindai keamanan anti-prompt-injection, serta penemuan katalog tool & *lazy loading* MCP (`MCP_LAZY_LOADING=on`).

7. **🎥 Remotion React Video Creator + Neural Voiceover (`remotionManager.js`, `ttsManager.js`)**:
   - Render video MP4 animasi terprogram dari kode React/TypeScript di antrean latar belakang (hingga 15 menit, `REMOTION_MAX_RENDER_SECONDS`).
   - Integrasi **Microsoft Edge Neural TTS** (`id-ID-ArdiNeural`, `id-ID-GadisNeural`, dll.) untuk narasi tunggal (`tts_text`) maupun multi-suara/dialog (`tts_lines`).
   - Hasil ≤ `TELEGRAM_SEND_MAX_MB` (48 MB) dikirim langsung sebagai video Telegram; ukuran di atasnya otomatis dibagikan lewat link unduhan HTTPS Cloudflare Tunnel (`videoShareManager.js`) dengan dukungan HTTP Range.
   - Dilengkapi tool `analyze_video_reference` untuk mengekstrak palet, ritme cut, dan tata letak dari video contoh ("bikin kayak gini").

7. **🎙️ Voice Note Transcriber (`voiceManager.js`)**:
   - Mentranskripsikan pesan suara/audio Telegram secara lokal memakai **Faster-Whisper** dan langsung menindaklanjutinya dengan AI Agent.

8. **🧠 Memori Hybrid Sesi Nroz × Hermes & Katalog Skill (`workspaceMemoryManager.js`, `bot/midTurnCompressor.js`, `bot/knowledge.js`)**:
   - **Murni Terisolasi per Sesi (Tanpa `USER.md` Global)**: seluruh memori dikelola rapi di dalam `/workspace/<sessionId>/.memory/` (`notes.md`, `decisions.md`, `project_context.md`, `todos.json`, `last_turn.json`, `turn_traces.json`).
   - **Frozen Snapshot Memory & Auto-Discovery `AGENTS.md` / `CLAUDE.md`**: membekukan snapshot memori sesi selama giliran berjalan DAN otomatis memuat aturan repositori hierarkis (`AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`, `.claude/rules/*.md`, `.cursorrules`) dari dalam `/workspace/work/<proyek>`, dipadukan dengan **Cache-Safe Batch Micro-Compaction** (`lib/toolOutputPruner.js`) agar *prefix prompt cache* upstream tetap 100% hangat antar-ronde!
   - **Tool `memory` Terpadu + `autoMemory.js`**: mendukung operasi bedah `add`, `patch` (`old_text` -> `content`), `remove`, `read`, dan `operations` batch pada memori sesi, berdampingan dengan ekstraksi keputusan otomatis saat *background compaction*.
   - **Mid-Turn Context Compression (`bot/midTurnCompressor.js`)**: memadatkan putaran tool lama secara otomatis di tengah tugas coding maraton saat mendekati batas konteks model, sekaligus menyuntikkan ulang daftar `todo_list` aktif. Peringkas membaca output tool asli (bukan versi yang sudah dipangkas sliding window), dan ringkasan kompresi sebelumnya digabung, bukan ditumpuk.
   - **Anggaran Konteks Berbasis Token (`bot/contextBudget.js`)**: ukuran konteks diambil dari `usage.prompt_tokens` asli API (Anthropic: termasuk token cache), dengan rasio karakter/token yang dikalibrasi otomatis per model. Ambang kompresi dan anggaran riwayat dihitung dari context window model aktif (bisa dipaksa lewat `MODEL_CONTEXT_TOKENS`).
   - **Transkrip Tool Lintas Giliran (`bot/turnTranscript.js`, kolom `chat_memory.transcript`)**: pesan tool_calls + hasil tool setiap giliran disimpan bersama jawaban finalnya, lalu dimuat ulang ke riwayat giliran berikutnya (utuh, atau diringkas bila anggaran sempit). Saat konteks mendekati penuh, transkrip giliran lama dibuang lebih dulu sebelum giliran aktif diringkas.
   - **Jejak Kerja Antar Giliran (`.memory/turn_traces.json`)**: cadangan ringkas (path, perintah, hasil, ekor pesan error) untuk giliran yang transkripnya tidak muat atau tidak tersimpan (mis. giliran yang gagal di tengah jalan).
   - **Ringkasan Antar Giliran (`bot/compaction.js`)**: hanya pesan yang keluar dari anggaran riwayat yang diringkas, jadi tidak ada pesan yang muncul dua kali (mentah + ringkasan). Peringkas membaca kepala+ekor pesan panjang beserta daftar langkah tool-nya, dan ringkasan yang terlalu panjang dipadatkan ulang oleh LLM, bukan dipotong di tengah.
   - **Memori Semantik / RAG (`pgvector`) & Self-Learning Skills (`/skills`, `/learn`)**: mengindeks dokumen upload (`search_knowledge` / `save_knowledge`) serta menyimpan SOP baru menjadi skill permanen (`save_skill`).

9. **🛠️ Coding Tools Kelas Hermes × Codex (`tools/files.js`, `lib/v4aPatch.js`, `tools/todo.js`)**:
   - **`apply_patch` (Format V4A Multi-File Patch)**: edit banyak file sekaligus, buat file baru, hapus, atau rename file dalam 1 panggilan atomik (*dry-run overlay* + toleransi indentasi/kutip + terintegrasi penuh dengan `workspace_undo`!).
   - **Read-Before-Overwrite & Staleness Guard**: melindungi file lama dari timpaan buta (`file_write`) bila belum pernah di-`file_read` atau telah berubah di disk.
   - **Instant Syntax Linter Multi-Bahasa**: validasi otomatis `.js`, `.ts`, `.tsx`, `.jsx`, `.py`, `.sh`, dan `.json` sesaat setelah ditulis/di-patch.
   - **Eksplorasi, Code Intelligence Semantik (`code_intel`), & Perencanaan Cepat**: `file_list` pohon rekursif (`depth` 1–5 & filter `pattern`), `code_search` berbasis **`ripgrep` async non-blocking** (`context_lines` ±N baris + fallback JS async), **`code_intel`** (outline simbol AST file/repo `symbols`, `definition`, `references`, & *cross-file typecheck* `diagnostics` TypeScript/JS + Python), serta `todo_list` terstruktur yang tampil live di draft Telegram!
   - **Deterministic `PreToolUse` / `PostToolUse` Lifecycle Hooks & Approval Gate (`lib/toolHooks.js`, `/approval`)**: mencegat perintah destruktif/berisiko tinggi (`git push --force`, `rm -rf` root workspace, `npm publish`, deploy produksi, eksfiltrasi kredensial) secara deterministik lewat tombol konfirmasi inline Telegram (`smart` / `strict` / `off`), serta mendukung skrip eksternal `hooks.json` dengan semantik `exit 2` ala Claude Code!

10. **⏰ Pengingat, Self-Healing Watchdog, Tugas Terjadwal, & Webhook Masuk**:
   - Pengingat satu kali / berulang (`daily`, `weekdays`, `weekly`, `monthly`), `schedule_agent_task` (membangunkan AI secara otonom sesuai jadwal), dan `create_watchdog` dengan mode **Self-Healing** (otomatis membangunkan AI untuk memperbaiki server saat terdeteksi down).
   - Webhook eksternal (`POST /h/<token>`) dalam mode `notify` atau `agent`, dibuka ke publik lewat `/webhookurl`.

---

## 📁 Struktur Proyek

```text
nroz/
├── bot.js                      # Titik masuk utama bot Telegram, inisialisasi DB, scheduler, & webhook
├── lib/
│   ├── dshClient.js            # Native DeepSeek Harness HTTP/SSE Transport (Messages, Chat, Responses)
│   ├── hermesClient.js         # Shim kompatibilitas tipis -> re-export ke lib/dshClient.js
│   ├── pathGuard.js            # Pengunci akses file agar tidak keluar dari /workspace/<sessionId>
│   ├── netGuard.js             # Anti-SSRF untuk http_request, read_url, media_download, & watchdog
│   ├── mediaBatcher.js         # Penggabung kiriman multi-media/album dari user
│   └── atomicFile.js           # Penulisan file JSON/teks secara atomik
├── bot/
│   ├── config.js               # Konfigurasi runtime AI, DSH client, & retry exponential backoff
│   ├── prompt.js               # System prompt tunggal + injeksi <memory-context> & platform hint Telegram
│   ├── agentLoop.js            # Loop tool-calling maraton (100 ronde) + streaming sendRichMessageDraft
│   ├── agentTrigger.js         # Eksekutor otonom untuk tugas terjadwal, watchdog self-heal, & webhook
│   ├── commands.js             # Seluruh perintah slash publik & khusus Owner
│   ├── handlers.js             # Handler pesan teks, foto, dokumen, & voice note
│   ├── callbacks.js            # Handler tombol inline (approval user, ask_user, stop, batal tugas)
│   ├── send.js, text.js        # Pengiriman Rich Message, pembersih tag MEDIA:/SENDFILE, & anti-flood budget
│   ├── fileDelivery.js         # Pengiriman otomatis file/foto/voice/ZIP dari workspace
│   ├── terminalStream.js       # Live tail output job background ke draft/pesan Telegram
│   ├── compaction.js           # Peringkas memori percakapan di background
│   ├── autoMemory.js           # Ekstraktor otomatis keputusan user ke .memory/decisions.md
│   ├── knowledge.js            # RAG vektor di atas PostgreSQL + pgvector
│   └── dbBackup.js             # Backup & restore database/workspace langsung via chat Telegram
├── agentTools.js               # Router eksekusi 35+ tool bawaan + integrasi MCP
├── tools/                      # Implementasi modular tool (files, shell, web, media, memory, ask, computer, ...)
├── workspaceMemoryManager.js   # Pengelola struktur /workspace/<id> & file .memory/
├── subagentManager.js          # Subagent tunggal & swarm paralel (delegate_task / delegate_parallel_tasks)
├── skillsManager.js            # Pengelola katalog skill bawaan & skill hasil belajar user
├── desktopManager.js           # Virtual Desktop GUI (Xvfb + Fluxbox + Chromium CDP + noVNC)
├── sandboxManager.js           # Manajemen container Docker Ubuntu 24.04 per sesi
├── remotionManager.js          # Engine antrean render video Remotion + integrasi TTS
├── ttsManager.js               # Generator suara Edge Neural TTS
├── voiceManager.js             # Wrapper Faster-Whisper untuk transkripsi suara lokal
├── schedulerManager.js         # Mesin pengingat, watchdog web, & tugas AI terjadwal
├── webhookManager.js           # Server HTTP lokal penerima webhook eksternal
├── webPreviewManager.js        # Pengelola Cloudflare Quick Tunnel untuk preview port web
├── videoShareManager.js        # Server link unduhan HTTPS untuk video > batas upload Telegram
├── mcpManager.js               # Klien Model Context Protocol (MCP) eksternal
├── dbHelper.js & schema.sql    # Koneksi & skema tabel PostgreSQL
├── scripts/setup-vps.sh        # Skrip instalasi otomatis satu perintah untuk VPS Debian/Ubuntu
├── test/                       # Suite unit test (`npm test`) termasuk test/dshClient.test.js
└── .env.example                # Template lengkap seluruh variabel lingkungan
```

---

## 🚀 Panduan Instalasi Cepat

### Opsi 1: Setup Otomatis di VPS Baru (Debian / Ubuntu)
```bash
git clone https://github.com/cicithvs-web/nroz.git && cd nroz
cp .env.example .env && nano .env   # Isi minimal BOT_TOKEN, OWNER_ID, API_KEY, BASE_URL, MODEL
sudo bash scripts/setup-vps.sh
```
Cek kesiapan server kapan saja tanpa mengubah sistem:
```bash
bash scripts/setup-vps.sh --check
```

### Opsi 2: Instalasi Manual
```bash
# 1. Salin dan lengkapi variabel lingkungan
cp .env.example .env
nano .env

# 2. Jalankan PostgreSQL + pgvector lokal (jika belum punya DB eksternal)
docker compose up -d

# 3. Install dependensi utama & Remotion engine
npm install
cd remotion-engine && npm install && npx remotion browser ensure && cd ..

# 4. Jalankan tes & nyalakan bot (langsung atau via PM2)
npm test
pm2 start bot.js --name nroz && pm2 save
```

---

## 🔌 Contoh Konfigurasi Provider AI (DeepSeek Harness Wire)

Karena memakai `lib/dshClient.js`, kamu bisa memakai berbagai jenis gateway hanya dengan mengganti `BASE_URL`, `MODEL`, dan `API_KEY` (lewat `.env` atau perintah chat Telegram):

| Jenis Provider / Model | `BASE_URL` | Contoh `MODEL` | `API_MODE` | Catatan |
| :--- | :--- | :--- | :--- | :--- |
| **DeepSeek Official Messages** | `https://api.deepseek.com/anthropic` | `deepseek-flash` | `auto` (`anthropic_messages`) | Protokol native `dsh-llm-deepseek` (`/v1/messages`, `thinking` + `output_config.effort`, replay signature, `x-deepseek-harness-*`) |
| **OpenAI-Compatible Router** (Clouvia, LiteLLM) | `https://router.clouvia.id/v1` | `deepseek-v4.1-flash` | `auto` (`chat_completions`) | Mendukung `stream_options` & echo `reasoning_content` otomatis |
| **Responses API / GPT-5.x & GPT-6.x** (`xingchiapi`, Codex Relay, OpenAI) | `https://api.xingchiapi.com/v1` | `gpt-6.1-sol` | `auto` (`codex_responses`) | Otomatis beralih ke `/v1/responses`; set `KNOWLEDGE_INGEST_CHAT=off` bila relay tidak menyediakan `/embeddings` |
| **OpenRouter** | `https://openrouter.ai/api/v1` | `anthropic/claude-sonnet-4.6` | `auto` (`chat_completions`) | Otomatis menyertakan sticky `session_id` & 4-breakpoint `cache_control` |
| **Anthropic Native / Proxy `/anthropic`** | `https://api.anthropic.com` | `claude-sonnet-4-6` | `auto` (`anthropic_messages`) | Otomatis memakai `/v1/messages` + `anthropic-beta` thinking & tool streaming |

---

## ⚙️ Referensi Lengkap Variabel `.env`

Seluruh variabel berikut sudah tersedia di `.env.example` (yang opsional sudah memiliki nilai default di kode):

| Kategori | Variabel | Default | Fungsi |
| :--- | :--- | :--- | :--- |
| **Bot Utama** | `BOT_TOKEN` | *(wajib)* | Token bot Telegram dari `@BotFather` |
| | `OWNER_ID` | *(wajib)* | User ID Telegram pemilik bot |
| | `TURN_QUEUE_MAX` | `5` | Maksimal antrean pesan per sesi saat AI sibuk |
| | `MEDIA_BATCH_DEBOUNCE_MS` | `1200` | Jeda penggabungan album/multi-file kiriman user (ms) |
| | `MAX_TOOL_ROUNDS` | `0` *(unlimited)* | Default tanpa batas langkah selama produktif (dilindungi *Smart Doom-Loop Guard*: tegur `3x`, rem `6x` identik) |
| | `MODEL_CONTEXT_TOKENS` | *(tebak dari nama model)* | Paksa ukuran context window model (token) |
| | `CONTEXT_MAX_TOKENS` | `128000` | Plafon window efektif untuk anggaran konteks |
| | `MID_TURN_COMPRESS_RATIO` | `0.7` | Kompresi tengah-giliran mulai saat prompt (token asli API) mencapai rasio ini dari window efektif |
| | `MID_TURN_COMPRESS_CHARS` | *(kosong)* | Ambang karakter tetap (perilaku lama); jika diisi mengalahkan rasio |
| | `HISTORY_BUDGET_RATIO` | `0.15` | Porsi window efektif untuk riwayat chat mentah (maks `HISTORY_MAX_MESSAGES`=40, min `HISTORY_MIN_MESSAGES`=4) |
| | `TRANSCRIPT_BUDGET_RATIO` | `0.2` | Porsi window efektif untuk transkrip tool giliran lalu (`0` = matikan) |
| | `SUMMARY_TARGET_CHARS` / `SUMMARY_MAX_CHARS` | `3000` / `6000` | Target panjang ringkasan antar giliran / batas sebelum dipadatkan ulang |
| | `TURN_TRACE_KEEP` | `3` | Jumlah giliran terakhir yang jejak tool-nya disisipkan (batas `TURN_TRACE_INJECT_CHARS`=4000) |
| | `FILE_READ_MAX_CHARS` | `12000` | Kuota karakter maksimal sekali baca di `file_read` |
| | `TELEGRAM_SEND_MAX_MB` | `48` | Batas MB upload langsung sebelum beralih ke link Tunnel |
| **Rich UI** | `USE_RICH_MESSAGE` | `on` | Aktifkan `sendRichMessage` & streaming draft native |
| | `RICH_DRAFT_MS` | `320` | Interval update streaming draft jawaban AI (ms) |
| | `RICH_SHOW_THINKING` | `on` | Tampilkan blok berpikir `<tg-thinking>` |
| | `RICH_SHOW_STEPS` | `on` | Tampilkan daftar langkah eksekusi tool |
| | `RICH_FOOTER` | `on` | Tampilkan footer model, jumlah tool, & waktu |
| **DSH LLM** | `API_KEY` | *(wajib)* | API key utama penyedia LLM |
| | `BASE_URL` | *(wajib)* | Endpoint dasar API (contoh: `https://api.deepseek.com/anthropic`) |
| | `MODEL` | *(wajib)* | ID model utama (contoh: `deepseek-flash` atau `gpt-6.1-sol`) |
| | `FALLBACK_MODEL` | `""` | Daftar model cadangan (dipisah spasi/koma) |
| | `API_MODE` | `auto` | `auto`, `chat_completions`, `anthropic_messages`, `codex_responses` |
| | `REASONING_EFFORT` | `auto` | `auto`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| | `DSH_PROVIDER` | `""` | Paksa profil provider (`deepseek-official`, `deepseek-account`, `anthropic`, `openai-codex`, dll.) |
| | `DSH_VERSION` | `0.3.0-rc.1` | Versi pada `user-agent: deepseek-harness/<versi> (+...) dsh-profile/<profil>` |
| | `DSH_PROFILE` | `headless` | Nama profil `dsh-profile/<profil>` pada header `user-agent` |
| | `DSH_USER_AGENT` | `""` | Override penuh string `user-agent` |
| | `DSH_HARNESS_HEADERS` | `auto` | `auto`, `always`, atau `off` untuk header `x-deepseek-harness-*` |
| | `DSH_PLUGIN_PACKAGES` | `auto` | `auto`, `on`, atau `off` untuk ekstensi body `dsh_plugin_packages` |
| | `DSH_SYSTEM_PROMPT_UPDATE` | `""` | Set `in-history` untuk mengirim update system prompt di tengah messages |
| | `DSH_PROMPT_CACHING` | `auto` | `auto`, `on`, atau `off` (injeksi `cache_control` Claude/Qwen) |
| | `DSH_OPENROUTER_CACHE` | `""` | Set `true` untuk mengaktifkan `x-openrouter-cache` |
| | `DSH_OPENROUTER_CACHE_TTL` | `""` | TTL cache OpenRouter dalam detik (`1`–`86400`) |
| | `DSH_SESSION_AFFINITY_HEADER` | `""` | Nama header sticky session kustom (mis. LiteLLM) |
| | `DSH_EXTRA_HEADERS` | `""` | JSON objek header HTTP tambahan kustom |
| **Database** | `DATABASE_URL` | *(wajib)* | Connection string PostgreSQL |
| | `POSTGRES_DB` / `POSTGRES_USER` | `nroz` | Nama DB & user untuk `docker-compose.yml` |
| | `POSTGRES_PASSWORD` | — | Password container PostgreSQL lokal |
| | `POSTGRES_CONTAINER` | `nroz-postgres` | Nama container DB untuk `/backup` & `/restore` |
| **RAG Vektor** | `EMBED_MODEL` | `text-embedding-3-small` | Nama model embedding untuk `search_knowledge` |
| | `EMBED_DIM` | `1536` | Dimensi vektor `pgvector` |
| | `KNOWLEDGE_INGEST_CHAT` | `on` | Set `off` bila endpoint tidak mendukung `/embeddings` |
| **Sandbox v3** | `SANDBOX_IMAGE` | `nroz-sandbox:latest` | Nama image Unified Golden Sandbox Docker v3 |
| | `SANDBOX_MEMORY` / `SANDBOX_CPUS` | `2048m` / `2.0` | Batas RAM & CPU per container sandbox |
| | `SANDBOX_PIDS` / `SANDBOX_SHM_SIZE` | `512` / `1g` | Batas proses & ukuran `/dev/shm` untuk Chromium GUI |
| | `SANDBOX_IDLE_MINUTES` | `0` | Default `0` (nonaktif, hidup 24/7 + `unless-stopped`); isi `>0` bila ingin auto-stop idle |
| **Terminal** | `TERMINAL_STREAM` | `on` | Live tail job background di Telegram |
| | `TERMINAL_STREAM_STOP` | `on` | Tombol Stop native pada live tail |
| | `TERMINAL_STREAM_DRAFT_MS` | `1500` | Interval update draft terminal di chat pribadi (ms) |
| | `TERMINAL_STREAM_EDIT_MS` | `5000` | Interval edit pesan terminal di grup (ms) |
| **Desktop** | `DESKTOP_IDLE_MINUTES` | `60` | Auto-sleep layar virtual GUI bila idle (menit) |
| | `DESKTOP_VNC_PASSWORD` | *(otomatis)* | Password kustom VNC `/desktop` |
| **Jadwal & Hook** | `SCHEDULER_DATA_FILE` | `./scheduler_data.json` | File penyimpanan pengingat & watchdog |
| | `AGENT_TASK_MAX_PER_SESSION` | `20` | Maksimal tugas agent terjadwal per sesi |
| | `ASK_USER_DEFAULT_MINUTES` | `10` | Timeout tunggu jawaban `ask_user` (menit) |
| | `WEBHOOK_PORT` | `4790` | Port lokal server webhook masuk |
| | `WEBHOOK_TUNNEL_HOURS` | `720` | Durasi aktif tunnel `/webhookurl` (jam) |
| **Video & Ref** | `REMOTION_MAX_RENDER_SECONDS` | `900` | Durasi maksimal render video Remotion (detik) |
| | `REMOTION_FRAME_SECONDS` | `0.35` | Estimasi detik render per frame |
| | `REMOTION_RENDER_TIMEOUT_MS` | *(otomatis)* | Override batas timeout render video (ms) |
| | `REMOTION_QUEUE_FILE` | `remotion-engine/render_queue.json` | File persistensi antrean render |
| | `RENDER_PROGRESS_MESSAGE` | `on` | Tampilkan pesan progres persentase render |
| | `VIDEO_SHARE_PORT` / `VIDEO_SHARE_TTL_HOURS` | `4789` / `72` | Port lokal & masa aktif link unduhan video besar |
| | `VIDEO_REF_MAX_SECONDS` | `120` | Durasi video contoh yang dianalisis |
| | `VIDEO_REF_VISION_TIMEOUT_MS` | `120000` | Timeout panggilan vision analisis video (ms) |
| | `VIDEO_REF_MAX_REPORT_CHARS` | `8000` | Maksimal karakter hasil laporan analisis video |
| **Eksternal** | `TAVILY_API_KEY` | `""` | Kunci opsional integrasi MCP/eksternal |

---

## 📋 Daftar Perintah Bot di Telegram

### Perintah Umum (Pengguna yang Disetujui)
- `/start` — Menampilkan menu utama dan fitur bot
- `/newtopic` — Memulai topik / sesi baru (membersihkan konteks obrolan aktif)
- `/stop` — Menghentikan pekerjaan AI yang sedang berjalan beserta antrean giliran
- `/approval [smart|strict|off|reset]` — Melihat atau mengatur mode gerbang keamanan tool (`PreToolUse`; `/approval off` khusus Owner)
- `/workspace` — Melihat daftar file dan ukuran di `/workspace` kamu
- `/desktop` & `/stopdesktop` — Membuka / menutup layar komputer virtual live (`noVNC` via HTTPS Tunnel)
- `/sandbox` & `/resetsandbox` — Memeriksa status atau mereset container Docker sandbox pribadi
- `/tasks` & `/canceltask <id>` — Melihat serta membatalkan pengingat, watchdog, atau tugas AI terjadwal
- `/summary` — Melihat ringkasan memori percakapan jangka panjang sesi ini
- `/skills` & `/learn` — Melihat katalog keahlian AI atau menyimpan solusi terakhir menjadi skill baru
- `/clean` — Menghapus seluruh isi folder workspace sesi kamu
- `/pause` & `/resume` — Menjeda atau mengaktifkan kembali respons bot di ruang chat

### Perintah Khusus Owner (`OWNER_ID`)
- `/config` — Melihat konfigurasi aktif (Model, Fallback, Base URL, API Mode, Reasoning, User-Agent Hermes, API Key ter-masking)
- `/setmodel <nama_model>` — Mengganti model AI utama secara live (tersimpan di PostgreSQL)
- `/setfallback <model1 model2 ... | off>` — Mengatur daftar model cadangan berantai
- `/setbaseurl <url>` — Mengganti `BASE_URL` endpoint API secara live
- `/setapikey <key>` — Mengganti `API_KEY` secara live (pesan perintah otomatis dihapus demi keamanan)
- `/setapimode <auto|chat_completions|anthropic_messages|codex_responses>` — Mengatur mode protokol kawat Hermes
- `/setreasoning <auto|none|minimal|low|medium|high|xhigh|max>` — Mengatur tingkat kedalaman berpikir model
- `/resetconfig` — Mengembalikan seluruh pengaturan AI ke nilai bawaan `.env`
- `/approve <user_id>` & `/reject <user_id>` — Menyetujui atau mencabut akses pengguna
- `/cleanall` — Membersihkan file workspace berusia > 3 hari di seluruh sesi
- `/backup`, `/backupfull`, & `/restore` — Backup/restore database `.sql` atau paket penuh `.tar.gz` via Telegram
- `/addhook <nama> [notify|agent]`, `/hooks`, `/delhook <nama>`, `/webhookurl` — Mengelola endpoint webhook masuk & membuka URL publiknya
