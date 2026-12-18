#!/usr/bin/env bash
#
# setup-vps.sh — Siapkan VPS kosong sampai bot Nroz siap berjalan.
#
#   bash scripts/setup-vps.sh              # pasang yang kurang (default: full), lalu jalankan bot
#   bash scripts/setup-vps.sh --lite       # mode cepat & ringan (fokus Coding Agent + Stateful LSP)
#   bash scripts/setup-vps.sh --check      # periksa saja, tidak mengubah apa pun
#   bash scripts/setup-vps.sh --restore=nroz-full-backup.tar.gz  # restore full backup/db
#
# Opsi: --lite --full --profile=<lite|full> --prebuilt --no-prebuilt --skip-cli
#       --skip-node --skip-docker --skip-npm --skip-start --swap-mb=4096 --restore=<file>
# Idempoten: aman dijalankan ulang, tiap langkah dilewati kalau sudah beres.

set -uo pipefail
cd "$(dirname "$0")/.."
ROOT_DIR="$(pwd)"

CHECK_ONLY=0
INSTALL_NODE=1
INSTALL_DOCKER=1
INSTALL_NPM=1
INSTALL_CLI=1
START_BOT=1
USE_PREBUILT=1
PROFILE=""
SWAP_MB=4096
RESTORE_FILE=""
PREBUILT_REPO="${NROZ_SANDBOX_REPO:-ghcr.io/cicithvs-web/nroz-sandbox}"

for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    --lite) PROFILE="lite" ;;
    --full) PROFILE="full" ;;
    --profile=*) PROFILE="${arg#--profile=}" ;;
    --prebuilt) USE_PREBUILT=1 ;;
    --no-prebuilt) USE_PREBUILT=0 ;;
    --skip-cli) INSTALL_CLI=0 ;;
    --skip-node) INSTALL_NODE=0 ;;
    --skip-docker) INSTALL_DOCKER=0 ;;
    --skip-npm) INSTALL_NPM=0 ;;
    --skip-start) START_BOT=0 ;;
    --swap-mb=*) SWAP_MB="${arg#--swap-mb=}" ;;
    --restore=*) RESTORE_FILE="${arg#--restore=}" ;;
    *) echo "Opsi tidak dikenal: $arg"; exit 2 ;;
  esac
done

if [ -z "$PROFILE" ]; then
  if [ -f "$ROOT_DIR/.nroz-profile" ]; then
    PROFILE="$(tr -d '[:space:]' < "$ROOT_DIR/.nroz-profile")"
  else
    PROFILE="full"
  fi
fi
case "$PROFILE" in
  lite|full) ;;
  *) echo "Profil tidak dikenal: $PROFILE (pilih: lite atau full)"; exit 2 ;;
esac

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
ok() { printf '  \033[0;32mOK\033[0m   %s\n' "$*"; }
bad() { printf '  \033[0;31mKURANG\033[0m %s\n' "$*"; }
warn() { printf '  \033[0;33mPERHATIAN\033[0m %s\n' "$*"; }

# Nama app pm2 tidak selalu sama antar server (ada yang "nroz", ada yang "nroz-bot").
# Script WAJIB memakai app yang sudah jalan, bukan membuat yang baru: dua proses bot
# dengan BOT_TOKEN sama akan saling berebut polling Telegram (error 409 dan balasan
# ganda). Dulu pengujian dan perintah start sama-sama memakai nama "nroz" secara
# hardcoded, sehingga di server dengan app "nroz-bot" doctor melaporkan bot tidak jalan
# lalu menyarankan menjalankan script ini — yang justru menambah proses kedua.
# Override manual: PM2_APP=nama bash scripts/setup-vps.sh
PM2_APP_PREFERRED="${PM2_APP:-}"
pm2_app_name() {
  if [ -n "$PM2_APP_PREFERRED" ]; then
    echo "$PM2_APP_PREFERRED"
    return
  fi
  if command -v pm2 >/dev/null 2>&1; then
    local name
    for name in nroz nroz-bot; do
      if pm2 describe "$name" >/dev/null 2>&1; then
        echo "$name"
        return
      fi
    done
  fi
  echo "nroz" # belum ada app apa pun: pakai nama baku
}
PM2_APP="$(pm2_app_name)"

MISSING=0
check() { # check "label" "perintah-uji" ["cara-mengatasi"]
  local rc=0
  # grep -q keluar begitu saja saat ada tanda cocok, sehingga perintah di depan pipeline
  # (systemctl/ldconfig) kena SIGPIPE. Dengan pipefail itu terbaca sebagai kegagalan, jadi
  # pipefail dimatikan khusus untuk uji ini.
  set +o pipefail
  eval "$2" >/dev/null 2>&1 || rc=$?
  set -o pipefail
  if [ "$rc" -eq 0 ]; then
    ok "$1"
  else
    MISSING=$((MISSING + 1))
    bad "$1${3:+ — $3}"
  fi
}

if [ "$EUID" -ne 0 ] && [ "$CHECK_ONLY" -eq 0 ]; then
  echo "Jalankan sebagai root (script ini memasang paket dan menulis /etc/fstab)."
  echo "Periksa tanpa mengubah: bash scripts/setup-vps.sh --check"
  exit 1
fi

. /etc/os-release 2>/dev/null || true
OS_LABEL="${PRETTY_NAME:-linux tidak dikenal}"
OS_ARCH="$(uname -m)"
case "${ID:-}" in
  debian|ubuntu) PKG=apt-get ;;
  *) echo "Distro tidak dikenal (ID=${ID:-kosong}); script ini ditulis untuk Debian/Ubuntu."
     echo "Coba: bash scripts/setup-vps.sh --check"
     [ "$CHECK_ONLY" -eq 1 ] || exit 1
     PKG="" ;;
esac

apt_updated=0
apt_ensure_update() {
  if [ "$apt_updated" -eq 0 ]; then
    say "Meng-refresh daftar paket apt"
    apt-get update -qq
    apt_updated=1
  fi
}

# ---------------------------------------------------------------- periksa saja
if [ "$CHECK_ONLY" -eq 1 ]; then
  echo "Kondisi server saat ini ($OS_LABEL, $OS_ARCH, profil: $PROFILE):"
  check "Node.js >= 20" '[ "$(node -v 2>/dev/null | tr -d v | cut -d. -f1)" -ge 20 ]' "bash scripts/setup-vps.sh"
  check "npm" "command -v npm"
  check "Docker daemon jalan" "docker info" "bash scripts/setup-vps.sh (atau: systemctl start docker)"
  check "ripgrep (rg untuk code_search cepat)" "command -v rg" "bash scripts/setup-vps.sh"
  check "cloudflared (web preview & link unduhan)" "command -v cloudflared" "bash scripts/setup-vps.sh"
  check "python3 + venv" "python3 -m venv --help"
  if [ "$PROFILE" = "full" ]; then
    check "ffmpeg" "command -v ffmpeg"
    check "ffprobe" "command -v ffprobe"
    check "yt-dlp" "command -v yt-dlp"
    check "Virtual Desktop GUI (Xvfb, x11vnc, noVNC, xdotool, xclip)" "command -v Xvfb && command -v x11vnc && command -v websockify && command -v xdotool && command -v scrot && command -v xclip && [ -f /usr/share/novnc/index.html ]" "bash scripts/setup-vps.sh"
    check "libnss3 (dipakai Chrome headless)" "ldconfig -p | grep -q libnss3" "bash scripts/setup-vps.sh"
  fi
  check ".env terisi BOT_TOKEN" "grep -qE '^BOT_TOKEN=[A-Za-z0-9]' .env" "nroz config (atau edit .env)"
  check ".env terisi DATABASE_URL" "grep -qE '^DATABASE_URL=postgres://' .env && ! grep -q '^DATABASE_URL=postgres://user:password' .env" "dibuat otomatis oleh setup-vps.sh"
  check "PostgreSQL merespons" "node scripts/check-db.js" "bash scripts/setup-vps.sh"
  check "node_modules bot" "[ -d node_modules ]" "npm install"
  if [ "$PROFILE" = "full" ]; then
    check "node_modules remotion-engine" "[ -d remotion-engine/node_modules ]" "cd remotion-engine && npm install"
    check "Chrome Headless Shell (Remotion)" "[ -d remotion-engine/node_modules/.remotion/chrome-headless-shell ]" "cd remotion-engine && npx remotion browser ensure"
    check "Browser MCP & Desktop (Playwright Chromium)" "ls /root/.cache/ms-playwright/chromium-*/chrome-linux64/chrome >/dev/null 2>&1" "npx -y @playwright/mcp@0.0.83 install-browser --with-deps chromium"
    check "venv TTS (/opt/voice-env)" "[ -x /opt/voice-env/bin/edge-tts ]" "dibuat otomatis saat TTS pertama dipakai"
  fi
  check "image sandbox Docker v3 (profil: $PROFILE)" "[ \"\$(docker image inspect -f '{{index .Config.Labels \"nroz.image.v\"}}' nroz-sandbox:latest 2>/dev/null)\" = '3' ]" "bash scripts/setup-vps.sh --${PROFILE}"
  check "swap aktif" "[ \"\$(awk '/^SwapTotal/ {print \$2}' /proc/meminfo)\" -gt 102400 ]" "bash scripts/setup-vps.sh --swap-mb=4096"
  check "proses bot jalan di pm2" "pm2 describe $PM2_APP" "bash scripts/setup-vps.sh"
  check "auto-start saat reboot" "systemctl list-unit-files 2>/dev/null | grep -q pm2-root" "pm2 startup"
  echo
  if [ "$MISSING" -gt 0 ]; then
    echo "$MISSING item perlu dibereskan — jalankan: sudo bash scripts/setup-vps.sh --${PROFILE}"
    exit 1
  fi
  echo "Semua siap (profil: $PROFILE). Tidak ada yang perlu diubah."
  exit 0
fi

# Catat profil aktif agar `nroz doctor` & `setup-vps.sh --check` tahu mode instalasi server ini
echo "$PROFILE" > "$ROOT_DIR/.nroz-profile"

# ---------------------------------------------------------------- docker (FAIL-FAST STEP 1)
# Nroz wajib membutuhkan Docker (PostgreSQL + Persistent Sandbox). Diperiksa paling awal agar
# VPS yang tidak mendukung Docker (OpenVZ, LXC tanpa nesting, dll.) langsung batal bersih!
if [ "$INSTALL_DOCKER" -eq 1 ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    say "Docker sudah jalan, lewati"
  else
    VIRT_TYPE="none"
    if command -v systemd-detect-virt >/dev/null 2>&1; then
      VIRT_TYPE="$(systemd-detect-virt 2>/dev/null || true)"
      [ -z "$VIRT_TYPE" ] && VIRT_TYPE="none"
    fi
    if [ "$VIRT_TYPE" = "openvz" ] || [ "$VIRT_TYPE" = "vz" ] || [ "$VIRT_TYPE" = "virtuozzo" ] || [ -f /proc/user_beancounters ]; then
      bad "VPS ini memakai virtualisasi OpenVZ/Virtuozzo yang tidak mendukung Docker — instalasi dibatalkan!"
      exit 1
    fi
    if [ -f /.dockerenv ] || [ "$VIRT_TYPE" = "docker" ] || [ "$VIRT_TYPE" = "podman" ]; then
      bad "Berjalan di dalam container (${VIRT_TYPE}) tanpa akses Docker daemon — instalasi dibatalkan!"
      exit 1
    fi
    if command -v unshare >/dev/null 2>&1 && ! unshare --mount --pid --fork true >/dev/null 2>&1; then
      bad "VPS ini tidak mendukung Linux container namespace (virt: ${VIRT_TYPE}, kemungkinan LXC tanpa nesting=1) — instalasi dibatalkan!"
      exit 1
    fi

    say "Memasang Docker (dipakai PostgreSQL & sandbox per user)"
    apt_ensure_update
    apt-get install -y -qq docker.io || {
      bad "Gagal memasang paket docker.io — instalasi dibatalkan!"
      exit 1
    }
    systemctl enable --now docker >/dev/null 2>&1 || service docker start >/dev/null 2>&1 || true

    docker_ready=0
    for _ in $(seq 1 10); do
      if docker info >/dev/null 2>&1; then
        docker_ready=1
        break
      fi
      sleep 1
    done
    if [ "$docker_ready" -ne 1 ]; then
      bad "Docker daemon gagal menyala di VPS ini (virt: ${VIRT_TYPE}) — instalasi dibatalkan otomatis!"
      echo "  Kemungkinan penyebab: VPS OpenVZ, LXC tanpa nesting/keyctl, atau kernel tidak mendukung overlay/cgroup." >&2
      echo "  Cek detail: journalctl -u docker -n 30 --no-pager" >&2
      exit 1
    fi
    ok "Docker daemon aktif dan terverifikasi"
  fi
  # Plugin compose dipakai untuk PostgreSQL; tidak selalu ada di paket docker.io distro.
  if ! docker compose version >/dev/null 2>&1; then
    apt_ensure_update
    apt-get install -y -qq docker-compose-v2 >/dev/null 2>&1 || true
  fi
elif ! docker info >/dev/null 2>&1; then
  bad "Docker tidak aktif/tidak tersedia padahal Nroz membutuhkan Docker — instalasi dibatalkan!"
  exit 1
fi

# ---------------------------------------------------------------- node
if [ "$INSTALL_NODE" -eq 1 ]; then
  if [ "$(node -v 2>/dev/null | tr -d v | cut -d. -f1)" -ge 20 ] 2>/dev/null; then
    say "Node.js $(node -v) sudah cukup, lewati"
  else
    say "Memasang Node.js 22 dari NodeSource"
    apt_ensure_update
    apt-get install -y -qq curl ca-certificates gnupg
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y -qq nodejs
  fi
fi

# ---------------------------------------------------------------- paket dasar
if [ "$PROFILE" = "lite" ]; then
  say "Memasang paket inti Lite (git, curl, python3-venv, python3-pip, rsync, ripgrep)"
  apt_ensure_update
  apt-get install -y -qq git curl ca-certificates python3-venv python3-pip rsync ripgrep
else
  say "Memasang ffmpeg, ffprobe, yt-dlp, python3-venv, python3-pip, ripgrep"
  apt_ensure_update
  apt-get install -y -qq git ffmpeg python3-venv python3-pip rsync ripgrep
  command -v yt-dlp >/dev/null || apt-get install -t trixie-backports -y -qq yt-dlp || apt-get install -y -qq yt-dlp || pip3 install --break-system-packages yt-dlp
  pip3 install --break-system-packages -q curl-cffi 2>/dev/null || true

  # ---------------------------------------------------------------- library chrome
  # Debian 13 menamai paketnya dengan sufiks t64, Ubuntu 22.04/24.04 tidak. Diambil
  # nama pertama yang benar-benar ada di repo, supaya satu script jalan di keduanya.
  say "Memasang library yang dibutuhkan Chrome Headless Shell"
  apt_ensure_update
  for candidates in "libnss3" "libnspr4" "libasound2t64 libasound2" "libatk1.0-0t64 libatk1.0-0" \
                    "libatk-bridge2.0-0t64 libatk-bridge2.0-0" "libatspi2.0-0t64 libatspi2.0-0" \
                    "libxkbcommon0" "libgbm1" "libdrm2" "libxshmfence1" "libcups2t64 libcups2"; do
    picked=""
    for pkg in $candidates; do
      if apt-cache show "$pkg" >/dev/null 2>&1; then picked="$pkg"; break; fi
    done
    if [ -n "$picked" ]; then
      apt-get install -y -qq "$picked"
    else
      warn "tidak ada kandidat untuk: $candidates"
    fi
  done

  say "Memasang paket Virtual Desktop GUI (Xvfb, Fluxbox, x11vnc, noVNC, xdotool, scrot, Pillow, xclip)"
  apt_ensure_update
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    xvfb x11vnc novnc python3-websockify xdotool scrot fluxbox imagemagick \
    dbus-x11 fonts-liberation x11-xserver-utils python3-pil xclip || true

  if [ -d /usr/share/novnc ] && [ ! -f /usr/share/novnc/index.html ]; then
    cat > /usr/share/novnc/index.html <<'HTML'
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Nroz Virtual Desktop</title>
  <script>
    const q = window.location.search || "?autoconnect=true&resize=scale";
    window.location.replace("/vnc.html" + q + window.location.hash);
  </script>
</head>
<body>Redirecting to Nroz Virtual Desktop...</body>
</html>
HTML
  fi
fi

# ---------------------------------------------------------------- cloudflared
# Dipakai web preview DAN link unduhan video besar. Tidak ada di repo distro,
# jadi diambil langsung dari rilis resmi Cloudflare.
if command -v cloudflared >/dev/null; then
  say "cloudflared $(cloudflared --version 2>/dev/null | awk '{print $3}') sudah ada, lewati"
else
  say "Memasang cloudflared"
  case "$(uname -m)" in
    x86_64|amd64) CF_ARCH=amd64 ;;
    aarch64|arm64) CF_ARCH=arm64 ;;
    *) echo "Arsitektur $(uname -m) tidak didukung cloudflared binary resmi — pasang manual." ; CF_ARCH="" ;;
  esac
  if [ -n "$CF_ARCH" ]; then
    curl -fsSL -o /usr/local/bin/cloudflared \
      "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${CF_ARCH}"
    chmod 755 /usr/local/bin/cloudflared
    cloudflared --version
  fi
fi

# ---------------------------------------------------------------- swap
TOTAL_SWAP_KB=$(awk '/^SwapTotal/ {print $2}' /proc/meminfo)
if [ "$TOTAL_SWAP_KB" -ge $((SWAP_MB * 1024)) ]; then
  say "Swap sudah $((TOTAL_SWAP_KB / 1024)) MB, lewati"
else
  say "Menyiapkan swapfile ${SWAP_MB} MB (render video panjang butuh di atas RAM 2 GB)"
  created_swapfile=0
  if [ ! -f /swapfile ]; then
    if dd if=/dev/zero of=/swapfile bs=1M count="$SWAP_MB" status=none && chmod 600 /swapfile && mkswap /swapfile >/dev/null; then
      created_swapfile=1
    else
      rm -f /swapfile
      warn "Gagal membuat /swapfile (ruang disk terbatas?) — lanjut tanpa swap."
    fi
  fi
  if [ -f /swapfile ]; then
    if swapon /swapfile 2>/dev/null || swapon -a 2>/dev/null; then
      grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw,pri=1 0 0' >> /etc/fstab
      ok "Swap ${SWAP_MB} MB aktif"
    else
      if [ "$created_swapfile" -eq 1 ]; then
        rm -f /swapfile
      fi
      warn "Kernel VPS tidak mengizinkan swapon (umum di LXC/container) — /swapfile dibersihkan, lanjut tanpa swap."
    fi
  fi
fi

# ---------------------------------------------------------------- .env
if [ -f .env ]; then
  say ".env sudah ada"
else
  say "Membuat .env dari .env.example"
  cp .env.example .env
  chmod 600 .env
  warn ".env masih berisi contoh. Isi BOT_TOKEN, API_KEY, BASE_URL, MODEL, OWNER_ID. DATABASE_URL diisi otomatis oleh script ini."
fi

# ---------------------------------------------------------------- node deps
if [ "$INSTALL_NPM" -eq 1 ]; then
  say "npm install (bot)"
  npm install --no-fund --no-audit
  if [ "$PROFILE" = "full" ]; then
    say "npm install (remotion-engine) + unduh Chrome Headless Shell"
    (cd remotion-engine && npm install --no-fund --no-audit && npx remotion browser ensure)
    say "Unduh browser Playwright Chromium untuk MCP & Virtual Desktop"
    if ls /root/.cache/ms-playwright/chromium-*/chrome-linux64/chrome >/dev/null 2>&1; then
      say "Browser Playwright Chromium sudah ada, lewati"
    else
      npx -y @playwright/mcp@0.0.83 install-browser --with-deps chromium
    fi
  else
    say "Profil Lite: melewati Remotion Chrome & Playwright Chromium host (bisa upgrade kapan saja via 'nroz upgrade-full')"
  fi
fi

# ---------------------------------------------------------------- postgres
# Memori & konfigurasi bot disimpan di PostgreSQL lokal (container nroz-postgres).
# Password dibuat acak sekali dan disimpan di .env; data bertahan di volume
# nroz-pg-data dan container hidup otomatis saat reboot (--restart unless-stopped).
if grep -qE '^DATABASE_URL=' .env && ! grep -q '^DATABASE_URL=postgres://user:password@' .env; then
  say "DATABASE_URL sudah diisi di .env, lewati pembuatan kredensial"
else
  say "Membuat kredensial PostgreSQL acak dan menuliskannya ke .env"
  PG_PASS="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  PG_URL="postgres://nroz:${PG_PASS}@localhost:5432/nroz"
  grep -qE '^POSTGRES_DB=' .env || echo 'POSTGRES_DB=nroz' >> .env
  grep -qE '^POSTGRES_USER=' .env || echo 'POSTGRES_USER=nroz' >> .env
  grep -qE '^POSTGRES_PASSWORD=' .env || echo "POSTGRES_PASSWORD=${PG_PASS}" >> .env
  if grep -qE '^DATABASE_URL=' .env; then
    sed -i "s|^DATABASE_URL=.*|DATABASE_URL=${PG_URL}|" .env
  else
    echo "DATABASE_URL=${PG_URL}" >> .env
  fi
fi

if ! grep -qE '^DATABASE_URL=.*@(localhost|127\.0\.0\.1)' .env; then
  say "DATABASE_URL menunjuk ke server lain — container PostgreSQL lokal tidak dijalankan"
elif docker ps --format '{{.Names}}' | grep -qx nroz-postgres; then
  say "Container PostgreSQL sudah jalan, lewati"
else
  if (command -v ss >/dev/null 2>&1 && ss -tln 2>/dev/null | awk '$4 ~ /:5432$/ {found=1} END {exit !found}'); then
    bad "Port 5432 sudah dipakai proses PostgreSQL lain di VPS ini — container nroz-postgres tidak bisa dimulai!"
    echo "  Pilihan solusi:" >&2
    echo "   1) Hentikan PostgreSQL host bila tidak dipakai: systemctl disable --now postgresql" >&2
    echo "   2) Atau arahkan DATABASE_URL di .env ke server PostgreSQL eksternal yang mendukung pgvector." >&2
    exit 1
  fi
  say "Menjalankan PostgreSQL (container nroz-postgres, volume nroz-pg-data)"
  if docker compose version >/dev/null 2>&1; then
    docker compose up -d postgres
  else
    # Fallback tanpa plugin compose: definisi yang sama seperti docker-compose.yml.
    docker pull pgvector/pgvector:pg16
    docker rm -f nroz-postgres >/dev/null 2>&1 || true
    PG_PASS="$(grep -E '^POSTGRES_PASSWORD=' .env | head -1 | cut -d= -f2-)"
    docker create --name nroz-postgres --restart unless-stopped \
      -e POSTGRES_DB=nroz -e POSTGRES_USER=nroz -e "POSTGRES_PASSWORD=${PG_PASS}" \
      -v nroz-pg-data:/var/lib/postgresql/data -p 127.0.0.1:5432:5432 \
      pgvector/pgvector:pg16 >/dev/null
    docker start nroz-postgres >/dev/null
  fi
fi

if grep -qE '^DATABASE_URL=.*@(localhost|127\.0\.0\.1)' .env; then
  say "Memastikan PostgreSQL merespons"
  pg_ready=0
  for _ in $(seq 1 30); do
    if node scripts/check-db.js >/dev/null 2>&1; then pg_ready=1; break; fi
    sleep 1
  done
  if [ "$pg_ready" -eq 1 ]; then
    ok "PostgreSQL siap dipakai bot"
  else
    warn "PostgreSQL belum merespons — cek: docker logs nroz-postgres"
  fi
fi

# ---------------------------------------------------------------- voice env
if [ "$PROFILE" = "full" ]; then
  say "Menyiapkan venv edge-tts dan Whisper (/opt/voice-env)"
  node -e "require('./ttsManager').ensureVoiceEnv().then(()=>console.log('  voice-env siap')).catch(e=>{console.warn('  voice-env belum siap:', e.message)})"
  [ -x /opt/voice-env/bin/pip ] && /opt/voice-env/bin/pip install --quiet faster-whisper
fi

# ---------------------------------------------------------------- sandbox image v3 + /opt/shared
mkdir -p workspace sandbox-data/shared/.locks sandbox-data/shared/bin sandbox-data/shared/pyuser \
         sandbox-data/shared/npm sandbox-data/shared/cache/pip sandbox-data/shared/cache/npm \
         sandbox-data/shared/cache/uv sandbox-data/shared/apt/deb-pool \
         sandbox-data/browser-profiles sandbox-data/homes

CURRENT_SANDBOX_VER="$(docker image inspect -f '{{index .Config.Labels "nroz.image.v"}}' nroz-sandbox:latest 2>/dev/null || true)"
CURRENT_SANDBOX_PROF="$(docker image inspect -f '{{index .Config.Labels "nroz.image.profile"}}' nroz-sandbox:latest 2>/dev/null || true)"
NEED_SANDBOX_IMAGE=1
if [ "$CURRENT_SANDBOX_VER" = "3" ]; then
  if [ "$PROFILE" = "lite" ] || [ "$CURRENT_SANDBOX_PROF" != "lite" ]; then
    NEED_SANDBOX_IMAGE=0
    say "Image sandbox Docker v3 (${CURRENT_SANDBOX_PROF:-full}) sudah siap, lewati"
  fi
fi

if [ "$NEED_SANDBOX_IMAGE" -eq 1 ]; then
  PREBUILT_TAG="latest"
  DOCKERFILE_USE="Dockerfile.sandbox"
  if [ "$PROFILE" = "lite" ] && [ -f "$ROOT_DIR/Dockerfile.sandbox.lite" ]; then
    PREBUILT_TAG="lite"
    DOCKERFILE_USE="Dockerfile.sandbox.lite"
  fi

  PULLED_OK=0
  if [ "$USE_PREBUILT" -eq 1 ] && [ -n "$PREBUILT_REPO" ]; then
    PREBUILT_REF="${PREBUILT_REPO}:${PREBUILT_TAG}"
    say "Mencoba tarik pre-built sandbox image (${PREBUILT_REF})..."
    if docker pull "$PREBUILT_REF" >/dev/null 2>&1; then
      docker tag "$PREBUILT_REF" nroz-sandbox:latest
      ok "Pre-built image ${PREBUILT_REF} berhasil ditarik & dipasang sebagai nroz-sandbox:latest"
      PULLED_OK=1
    else
      warn "Pre-built image belum tersedia/publik di ${PREBUILT_REF}; membangun lokal dari ${DOCKERFILE_USE}..."
    fi
  fi

  if [ "$PULLED_OK" -eq 0 ]; then
    say "Membangun image sandbox Docker v3 (${PROFILE}) dari ${DOCKERFILE_USE}..."
    docker build -f "$ROOT_DIR/$DOCKERFILE_USE" -t nroz-sandbox:latest "$ROOT_DIR"
  fi
fi

# ---------------------------------------------------------------- CLI shortcut `nroz`
if [ "$INSTALL_CLI" -eq 1 ] && [ -f "$ROOT_DIR/scripts/nroz-cli.sh" ]; then
  say "Memasang perintah CLI 'nroz' (~/.local/bin/nroz & /usr/local/bin/nroz)"
  chmod +x "$ROOT_DIR/scripts/nroz-cli.sh"
  mkdir -p "$HOME/.local/bin" "$HOME/.config/nroz"
  printf '%s\n' "$ROOT_DIR" > "$HOME/.config/nroz/install_dir"
  ln -sf "$ROOT_DIR/scripts/nroz-cli.sh" "$HOME/.local/bin/nroz"
  ln -sf "$ROOT_DIR/scripts/nroz-cli.sh" /usr/local/bin/nroz 2>/dev/null || true
  ok "CLI 'nroz' siap dipakai dari mana saja"
fi

# ---------------------------------------------------------------- restore backup (opsional)
if [ -n "$RESTORE_FILE" ]; then
  if [ ! -f "$RESTORE_FILE" ]; then
    bad "File restore tidak ditemukan: $RESTORE_FILE"
    exit 1
  fi
  say "Me-restore data dari: $RESTORE_FILE"
  case "$RESTORE_FILE" in
    *.tar.gz|*.tgz)
      TMP_RESTORE="$(mktemp -d)"
      tar -xzf "$RESTORE_FILE" -C "$TMP_RESTORE"
      if [ -f "$TMP_RESTORE/db.sql" ]; then
        say "  -> Restore database PostgreSQL (db.sql)"
        docker exec -i nroz-postgres psql -U nroz -d nroz -v ON_ERROR_STOP=1 < "$TMP_RESTORE/db.sql" >/dev/null
      fi
      if [ -d "$TMP_RESTORE/workspace" ]; then
        say "  -> Menyalin folder workspace/"
        cp -a "$TMP_RESTORE/workspace/." "$ROOT_DIR/workspace/"
      fi
      for f in scheduler_data.json webhooks.json config.json; do
        if [ -f "$TMP_RESTORE/$f" ]; then
          say "  -> Menyalin $f"
          cp -a "$TMP_RESTORE/$f" "$ROOT_DIR/$f"
        fi
      done
      rm -rf "$TMP_RESTORE"
      ok "Full backup (.tar.gz) berhasil di-restore!"
      ;;
    *.sql)
      say "  -> Restore database PostgreSQL ($RESTORE_FILE)"
      docker exec -i nroz-postgres psql -U nroz -d nroz -v ON_ERROR_STOP=1 < "$RESTORE_FILE" >/dev/null
      ok "Database (.sql) berhasil di-restore!"
      ;;
    *)
      bad "Format file restore harus .tar.gz atau .sql"
      exit 1
      ;;
  esac
fi

# ---------------------------------------------------------------- pm2
# Pasang PM2 selalu (meski --skip-start atau BOT_TOKEN belum diisi) agar `nroz start` siap dipakai.
if ! command -v pm2 >/dev/null 2>&1; then
  say "Memasang PM2 secara global (process manager bot)"
  npm install -g pm2 --no-fund --no-audit || {
    bad "Gagal memasang PM2 secara global."
    exit 1
  }
fi

# ---------------------------------------------------------------- jalankan
if [ "$START_BOT" -eq 1 ]; then
  if ! grep -qE '^BOT_TOKEN=[A-Za-z0-9]' .env; then
    echo
    warn "BOT_TOKEN belum diisi di .env — bot belum dijalankan."
    echo "Isi .env (atau jalankan 'nroz config'), lalu jalankan: nroz start"
    exit 0
  fi
  # pm2 baru terpasang? hitung ulang nama app-nya.
  PM2_APP="$(pm2_app_name)"
  say "Menjalankan bot lewat pm2 (app: $PM2_APP)"
  if pm2 describe "$PM2_APP" >/dev/null 2>&1; then
    pm2 reload "$PM2_APP" --update-env
  else
    pm2 start bot.js --name "$PM2_APP"
  fi
  pm2 save

  # Konfigurasi auto-start saat reboot (tangani dua perilaku PM2: langsung buat unit atau cetak perintah).
  if [ ! -e /etc/systemd/system/pm2-root.service ]; then
    if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
      say "Mengaktifkan auto-start bot saat server reboot"
      startup_out="$(pm2 startup systemd -u root --hp /root 2>&1 || true)"
      if [ ! -e /etc/systemd/system/pm2-root.service ]; then
        startup_cmd="$(printf '%s\n' "$startup_out" | grep -m1 -E '^(sudo )?env PATH=' | sed 's/^sudo //' || true)"
        if [ -n "$startup_cmd" ]; then
          eval "$startup_cmd" >/dev/null 2>&1 || warn "auto-start perlu diatur manual: $startup_cmd"
        else
          warn "tidak menemukan perintah startup dari pm2 — cek: pm2 startup"
        fi
      fi
      if [ -e /etc/systemd/system/pm2-root.service ]; then
        ok "Auto-start systemd (pm2-root.service) aktif"
      fi
    else
      warn "systemd tidak aktif di VPS ini — lewati auto-start reboot (bot tetap jalan di PM2)."
    fi
  fi
fi

echo
say "Laporan akhir"
bash "$(dirname "$0")/setup-vps.sh" --check
