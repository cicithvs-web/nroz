#!/usr/bin/env bash
#
# install.sh — One-line installer untuk Nroz AI Agent
#
# Pemakaian:
#   curl -fsSL https://raw.githubusercontent.com/cicithvs-web/nroz/main/install.sh | bash
#
# Opsi (via argumen atau environment variable):
#   --dir=<path>         Lokasi instalasi (default: $HOME/.local/share/nroz, env: NROZ_DIR)
#   --lite | --full      Pilih profil instalasi tanpa ditanya (env: NROZ_PROFILE)
#   --non-interactive    Tanpa prompt (baca BOT_TOKEN, OWNER_ID, BASE_URL, API_KEY, MODEL dari env)
#   --branch=<branch>    Branch git yang ditarik (default: main)
#   --repo=<url>         URL repo git (default: https://github.com/cicithvs-web/nroz.git)
#   --restore=<file>     Restore backup (.tar.gz atau .sql) saat instalasi
#   --no-prebuilt        Jangan tarik image sandbox dari GHCR; build lokal
#   --no-start           Jangan langsung start PM2 setelah setup
#   --skip-docker-check  Lewati pemeriksaan awal dukungan Docker (tidak disarankan)

set -euo pipefail

REPO_URL="${NROZ_REPO:-https://github.com/cicithvs-web/nroz.git}"
BRANCH="${NROZ_BRANCH:-main}"
INSTALL_DIR="${NROZ_DIR:-$HOME/.local/share/nroz}"
PROFILE="${NROZ_PROFILE:-}"
NON_INTERACTIVE=0
NO_START=0
NO_PREBUILT=0
SKIP_DOCKER_CHECK=0
RESTORE_FILE=""

for arg in "$@"; do
  case "$arg" in
    --dir=*) INSTALL_DIR="${arg#--dir=}" ;;
    --repo=*) REPO_URL="${arg#--repo=}" ;;
    --branch=*) BRANCH="${arg#--branch=}" ;;
    --lite) PROFILE="lite" ;;
    --full) PROFILE="full" ;;
    --profile=*) PROFILE="${arg#--profile=}" ;;
    --non-interactive|-y|--yes) NON_INTERACTIVE=1 ;;
    --no-start) NO_START=1 ;;
    --no-prebuilt) NO_PREBUILT=1 ;;
    --skip-docker-check) SKIP_DOCKER_CHECK=1 ;;
    --restore=*) RESTORE_FILE="${arg#--restore=}" ;;
    -h|--help)
      sed -n '2,18p' "$0" 2>/dev/null || echo "Gunakan: curl -fsSL https://raw.githubusercontent.com/cicithvs-web/nroz/main/install.sh | bash"
      exit 0
      ;;
    *) echo "Opsi tidak dikenal: $arg" >&2; exit 2 ;;
  esac
done

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
ok() { printf '  \033[0;32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[0;33m!\033[0m %s\n' "$*"; }
err() { printf '  \033[0;31m✖\033[0m %s\n' "$*" >&2; }

SUDO=""
if [ "${EUID:-$(id -u)}" -ne 0 ]; then
  if command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  else
    err "Script ini membutuhkan akses root/sudo untuk memasang Docker & paket sistem."
    exit 1
  fi
fi

# Cek apakah TTY tersedia untuk wizard interaktif (penting saat dijalankan via `curl | bash`)
CAN_PROMPT=0
if [ "$NON_INTERACTIVE" -eq 0 ] && [ -r /dev/tty ]; then
  CAN_PROMPT=1
fi

prompt_val() {
  local prompt="$1" default_val="${2:-}" out_var="$3" secret="${4:-0}" input=""
  if [ "$CAN_PROMPT" -eq 0 ]; then
    printf -v "$out_var" '%s' "$default_val"
    return
  fi
  if [ "$secret" = "1" ]; then
    read -r -s -p "$prompt" input < /dev/tty || true
    printf '\n' > /dev/tty
  else
    read -r -p "$prompt" input < /dev/tty || true
  fi
  if [ -z "$input" ]; then
    printf -v "$out_var" '%s' "$default_val"
  else
    printf -v "$out_var" '%s' "$input"
  fi
}

# Pure-Bash safe .env key upsert (tidak bergantung pada Node.js dan aman untuk karakter &, /, |, $)
upsert_env_pure() {
  local env_file="$1" key="$2" val="$3"
  local tmp_file
  tmp_file="$(mktemp)"
  local replaced=0

  if [ -f "$env_file" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      if [ "$replaced" -eq 0 ] && [[ "$line" =~ ^[[:space:]]*${key}= ]]; then
        printf '%s=%s\n' "$key" "$val" >> "$tmp_file"
        replaced=1
      else
        printf '%s\n' "$line" >> "$tmp_file"
      fi
    done < "$env_file"
  fi

  if [ "$replaced" -eq 0 ]; then
    local tmp2
    tmp2="$(mktemp)"
    while IFS= read -r line || [ -n "$line" ]; do
      if [ "$replaced" -eq 0 ] && [[ "$line" =~ ^[[:space:]]*#[[:space:]]*${key}= ]]; then
        printf '%s=%s\n' "$key" "$val" >> "$tmp2"
        replaced=1
      else
        printf '%s\n' "$line" >> "$tmp2"
      fi
    done < "$tmp_file"
    mv "$tmp2" "$tmp_file"
  fi

  if [ "$replaced" -eq 0 ]; then
    printf '%s=%s\n' "$key" "$val" >> "$tmp_file"
  fi

  mv "$tmp_file" "$env_file"
  chmod 600 "$env_file"
}

read_env_val() {
  local env_file="$1" key="$2"
  [ -f "$env_file" ] || return 0
  grep -E "^${key}=" "$env_file" | head -n 1 | cut -d= -f2- || true
}

mask_val() {
  local s="${1:-}"
  if [ -z "$s" ]; then echo "kosong"; return; fi
  if [ "${#s}" -le 10 ]; then echo "********"; return; fi
  printf '%s...%s' "${s:0:6}" "${s: -4}"
}

# Pemeriksaan awal kompatibilitas OS & Docker SEBELUM clone/wizard agar VPS yang tidak
# mendukung Docker (mis. OpenVZ, container tanpa nesting/namespace) langsung batal bersih.
check_vps_docker_preflight() {
  if [ "$(uname -s)" != "Linux" ]; then
    err "Nroz installer hanya mendukung Linux (Debian/Ubuntu). Sistem terdeteksi: $(uname -s)."
    return 1
  fi

  local os_id=""
  if [ -f /etc/os-release ]; then
    os_id="$(. /etc/os-release && printf '%s' "${ID:-}")"
  fi
  case "$os_id" in
    debian|ubuntu) ;;
    *)
      err "Distro tidak didukung (ID=${os_id:-tidak dikenal}). Nroz installer dirancang untuk Debian/Ubuntu."
      return 1
      ;;
  esac

  # Jika Docker sudah terpasang dan merespons, lingkungan 100% mendukung Docker!
  if command -v docker >/dev/null 2>&1 && $SUDO docker info >/dev/null 2>&1; then
    ok "Docker sudah aktif dan siap digunakan."
    return 0
  fi

  local virt="none"
  if command -v systemd-detect-virt >/dev/null 2>&1; then
    virt="$(systemd-detect-virt 2>/dev/null || true)"
    [ -z "$virt" ] && virt="none"
  fi

  # 1. OpenVZ / Virtuozzo tidak mendukung Docker container secara native
  if [ "$virt" = "openvz" ] || [ "$virt" = "vz" ] || [ "$virt" = "virtuozzo" ] || [ -f /proc/user_beancounters ]; then
    err "VPS ini menggunakan virtualisasi OpenVZ/Virtuozzo yang TIDAK mendukung Docker."
    echo "    Nroz membutuhkan Docker (PostgreSQL + Persistent Sandbox per sesi)." >&2
    echo "    Gunakan VPS berbasis KVM / Dedicated / LXC dengan fitur nesting aktif." >&2
    return 1
  fi

  # 2. Berjalan di dalam container Docker tanpa akses Docker daemon/socket
  if [ -f /.dockerenv ] || [ "$virt" = "docker" ] || [ "$virt" = "podman" ]; then
    err "Lingkungan ini berjalan di dalam container (${virt}) tanpa akses Docker daemon."
    echo "    Instalasi dibatalkan karena Nroz membutuhkan Docker yang dapat menjalankan container sandbox." >&2
    return 1
  fi

  # 3. Cek kemampuan membuat namespace Linux (mount + pid) — gagal pada LXC tanpa nesting=1
  if command -v unshare >/dev/null 2>&1; then
    if ! $SUDO unshare --mount --pid --fork true >/dev/null 2>&1; then
      err "VPS ini tidak mengizinkan pembuatan Linux container namespace (virt: ${virt})."
      echo "    Docker tidak akan bisa berjalan di server ini (sering terjadi di LXC tanpa nesting=1 / kernel terbatas)." >&2
      echo "    Instalasi dibatalkan secara otomatis sebelum mengubah sistem." >&2
      return 1
    fi
  fi

  # 4. Pastikan cgroup tersedia
  if [ ! -d /sys/fs/cgroup ]; then
    err "Filesystem cgroup (/sys/fs/cgroup) tidak ditemukan — VPS ini tidak mendukung Docker."
    return 1
  fi

  ok "Pre-flight OS (${os_id}) & dukungan Docker (virt: ${virt}) lolos."
  return 0
}

printf '\n\033[1;36m'
cat <<'BANNER'
  _   _ ____   ___ _____     _    ___
 | \ | |  _ \ / _ \__  /    / \  |_ _|
 |  \| | |_) | | | |/ /    / _ \  | |
 | |\  |  _ <| |_| / /_   / ___ \ | |
 |_| \_|_| \_\\___/____| /_/   \_\___|
BANNER
printf '\033[0m  Self-Hosted Coding & Automation Agent (Docker Sandbox + Stateful LSP)\n'
printf '  Lokasi instalasi: \033[1m%s\033[0m\n\n' "$INSTALL_DIR"

# 0. Pre-flight check dukungan OS & Docker sebelum unduh / ubah apa pun
if [ "$SKIP_DOCKER_CHECK" -eq 0 ]; then
  say "Memeriksa kompatibilitas VPS & dukungan Docker..."
  if ! check_vps_docker_preflight; then
    echo
    err "Instalasi Nroz dibatalkan otomatis karena VPS ini tidak mendukung Docker."
    exit 1
  fi
fi

# 1. Pastikan git & curl tersedia
if ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
  say "Memasang git & curl..."
  $SUDO apt-get update -qq
  $SUDO apt-get install -y -qq git curl ca-certificates
fi

# 2. Clone atau update repository secara aman (tanpa menghapus workspace / sandbox-data bila ada)
mkdir -p "$(dirname "$INSTALL_DIR")"
if [ -d "$INSTALL_DIR/.git" ]; then
  say "Repositori Nroz sudah ada di ${INSTALL_DIR} — menarik pembaruan terbaru (${BRANCH})..."
  git -C "$INSTALL_DIR" fetch origin "$BRANCH" --quiet || true
  if git -C "$INSTALL_DIR" diff --quiet 2>/dev/null; then
    git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH" || warn "Lewati git pull otomatis (branch berbeda/lokal)."
  else
    warn "Ada perubahan lokal di ${INSTALL_DIR}; melewati git pull agar perubahanmu aman."
  fi
elif [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null)" ]; then
  say "Folder ${INSTALL_DIR} sudah berisi data (mis. workspace/sandbox-data) — inisialisasi git aman..."
  git -C "$INSTALL_DIR" init -b "$BRANCH"
  git -C "$INSTALL_DIR" remote add origin "$REPO_URL" 2>/dev/null || git -C "$INSTALL_DIR" remote set-url origin "$REPO_URL"
  git -C "$INSTALL_DIR" fetch origin "$BRANCH"
  git -C "$INSTALL_DIR" reset --mixed "origin/$BRANCH"
  git -C "$INSTALL_DIR" checkout -- .
  git -C "$INSTALL_DIR" branch -u "origin/$BRANCH" >/dev/null 2>&1 || true
else
  say "Mengunduh Nroz ke ${INSTALL_DIR}..."
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

# 3. Pilih Profil Instalasi (Lite vs Full)
if [ -z "$PROFILE" ]; then
  if [ "$CAN_PROMPT" -eq 1 ]; then
    echo
    echo "Pilih profil instalasi:"
    echo "  [1] Lite (Recommended — Cepat ~2-3 menit: Coding Agent, Stateful LSP TS/Python, Telegram/WA, Docker Sandbox)"
    echo "  [2] Full (Lengkap: + Remotion Video Engine, Live Desktop noVNC, Voice TTS/Whisper, Blender)"
    prof_choice=""
    prompt_val "Pilihan [1/2] (default: 1): " "1" prof_choice
    case "$prof_choice" in
      2|full|FULL) PROFILE="full" ;;
      *) PROFILE="lite" ;;
    esac
  else
    PROFILE="lite"
  fi
fi
ok "Profil instalasi: ${PROFILE}"

# 4. Wizard Konfigurasi .env Ringkas (5 field wajib, sisanya otomatis default)
ENV_FILE="$INSTALL_DIR/.env"
if [ ! -f "$ENV_FILE" ] && [ -f "$INSTALL_DIR/.env.example" ]; then
  cp "$INSTALL_DIR/.env.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
fi

CUR_BOT="$(read_env_val "$ENV_FILE" BOT_TOKEN)"
CUR_OWNER="$(read_env_val "$ENV_FILE" OWNER_ID)"
CUR_URL="$(read_env_val "$ENV_FILE" BASE_URL)"
CUR_KEY="$(read_env_val "$ENV_FILE" API_KEY)"
CUR_MODEL="$(read_env_val "$ENV_FILE" MODEL)"

is_placeholder() {
  local v="${1:-}"
  [ -z "$v" ] || [[ "$v" == your_* ]]
}

NEED_WIZARD=1
if ! is_placeholder "$CUR_BOT" && ! is_placeholder "$CUR_KEY"; then
  if [ "$CAN_PROMPT" -eq 1 ]; then
    echo
    ok ".env sudah terkonfigurasi (BOT_TOKEN=$(mask_val "$CUR_BOT"), MODEL=${CUR_MODEL:-kosong})."
    reconf=""
    prompt_val "Pakai konfigurasi .env yang ada? [Y/n]: " "Y" reconf
    if [[ "$reconf" =~ ^[Yy]$ ]]; then
      NEED_WIZARD=0
    fi
  else
    NEED_WIZARD=0
  fi
fi

if [ "$NEED_WIZARD" -eq 1 ]; then
  if [ "$CAN_PROMPT" -eq 1 ]; then
    echo
    say "Wizard Konfigurasi Cepat (cukup 5 info — PostgreSQL & sisanya otomatis!)"
    echo

    # 1) BOT_TOKEN
    def_bot=""
    is_placeholder "$CUR_BOT" || def_bot="$CUR_BOT"
    IN_BOT=""
    prompt_val "1/5 Telegram BOT_TOKEN (dari @BotFather) [$(mask_val "$def_bot")]: " "$def_bot" IN_BOT

    # 2) OWNER_ID
    def_owner=""
    is_placeholder "$CUR_OWNER" || def_owner="$CUR_OWNER"
    IN_OWNER=""
    prompt_val "2/5 Telegram OWNER_ID (angka user ID dari @userinfobot) [${def_owner:-opsional}]: " "$def_owner" IN_OWNER

    # 3) Preset Provider LLM -> BASE_URL & default MODEL
    echo
    echo "3/5 Pilih Provider LLM Utama:"
    echo "  [1] DeepSeek Official  (https://api.deepseek.com/anthropic)"
    echo "  [2] OpenRouter         (https://openrouter.ai/api/v1)"
    echo "  [3] NVIDIA NIM         (https://integrate.api.nvidia.com/v1)"
    echo "  [4] Clouvia Router     (https://router.clouvia.id/v1)"
    echo "  [5] Custom Base URL"
    prov_pick=""
    prompt_val "Provider [1-5] (default: 1): " "1" prov_pick
    IN_URL=""
    DEF_MODEL="deepseek-chat"
    case "$prov_pick" in
      2) IN_URL="https://openrouter.ai/api/v1"; DEF_MODEL="deepseek/deepseek-chat" ;;
      3) IN_URL="https://integrate.api.nvidia.com/v1"; DEF_MODEL="moonshotai/kimi-k3.1-pro" ;;
      4) IN_URL="https://router.clouvia.id/v1"; DEF_MODEL="deepseek/deepseek-chat" ;;
      5)
        def_u=""
        is_placeholder "$CUR_URL" || def_u="$CUR_URL"
        prompt_val "    Masukkan BASE_URL (contoh: https://api.openai.com/v1) [${def_u:-kosong}]: " "$def_u" IN_URL
        DEF_MODEL="${CUR_MODEL:-gpt-4o}"
        ;;
      *) IN_URL="https://api.deepseek.com/anthropic"; DEF_MODEL="deepseek-chat" ;;
    esac

    # 4) API_KEY
    def_key=""
    is_placeholder "$CUR_KEY" || def_key="$CUR_KEY"
    IN_KEY=""
    prompt_val "4/5 LLM API_KEY (ketik lalu Enter, input disembunyikan) [$(mask_val "$def_key")]: " "$def_key" IN_KEY 1

    # 5) MODEL
    IN_MODEL=""
    prompt_val "5/5 Nama MODEL utama [${DEF_MODEL}]: " "$DEF_MODEL" IN_MODEL
  else
    IN_BOT="${BOT_TOKEN:-$CUR_BOT}"
    IN_OWNER="${OWNER_ID:-$CUR_OWNER}"
    IN_URL="${BASE_URL:-$CUR_URL}"
    IN_KEY="${API_KEY:-$CUR_KEY}"
    IN_MODEL="${MODEL:-$CUR_MODEL}"
  fi

  [ -n "${IN_BOT:-}" ] && ! is_placeholder "$IN_BOT" && upsert_env_pure "$ENV_FILE" BOT_TOKEN "$IN_BOT"
  [ -n "${IN_OWNER:-}" ] && ! is_placeholder "$IN_OWNER" && upsert_env_pure "$ENV_FILE" OWNER_ID "$IN_OWNER"
  [ -n "${IN_URL:-}" ] && ! is_placeholder "$IN_URL" && upsert_env_pure "$ENV_FILE" BASE_URL "${IN_URL%/}"
  [ -n "${IN_KEY:-}" ] && ! is_placeholder "$IN_KEY" && upsert_env_pure "$ENV_FILE" API_KEY "$IN_KEY"
  [ -n "${IN_MODEL:-}" ] && ! is_placeholder "$IN_MODEL" && upsert_env_pure "$ENV_FILE" MODEL "$IN_MODEL"
  ok "Konfigurasi .env tersimpan aman (chmod 600)."
fi

# 5. Jalankan scripts/setup-vps.sh dengan profil pilihan
SETUP_ARGS=("--profile=${PROFILE}")
[ "$NO_START" -eq 1 ] && SETUP_ARGS+=("--skip-start")
[ "$NO_PREBUILT" -eq 1 ] && SETUP_ARGS+=("--no-prebuilt")
[ -n "$RESTORE_FILE" ] && SETUP_ARGS+=("--restore=${RESTORE_FILE}")

say "Menjalankan setup sistem & sandbox (profil: ${PROFILE})..."
$SUDO bash "$INSTALL_DIR/scripts/setup-vps.sh" "${SETUP_ARGS[@]}"

# Pastikan symlink CLI juga tersedia di $HOME user saat ini (bila dipanggil via non-root + sudo)
mkdir -p "$HOME/.local/bin" "$HOME/.config/nroz"
printf '%s\n' "$INSTALL_DIR" > "$HOME/.config/nroz/install_dir"
ln -sf "$INSTALL_DIR/scripts/nroz-cli.sh" "$HOME/.local/bin/nroz"
if [ -n "$SUDO" ]; then
  $SUDO ln -sf "$INSTALL_DIR/scripts/nroz-cli.sh" /usr/local/bin/nroz 2>/dev/null || true
fi

echo
printf '\033[1;32m🎉 Nroz AI Agent berhasil dipasang!\033[0m\n\n'
echo "  Lokasi   : $INSTALL_DIR"
echo "  Profil   : $PROFILE"
echo "  Perintah : nroz status | nroz logs -f | nroz config | nroz update | nroz doctor"
if [ "$PROFILE" = "lite" ]; then
  echo "  Upgrade  : nroz upgrade-full   (kapan saja ingin tambah Remotion, noVNC, Voice, Blender)"
fi
echo
echo "Buka bot Telegram kamu dan kirim /start 🚀"
