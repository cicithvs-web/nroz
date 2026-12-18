#!/usr/bin/env bash
#
# nroz-cli.sh — CLI pendamping harian untuk Nroz AI Agent
# Dipasang otomatis ke ~/.local/bin/nroz & /usr/local/bin/nroz oleh install.sh / setup-vps.sh.

set -euo pipefail

resolve_nroz_dir() {
  if [ -n "${NROZ_DIR:-}" ] && [ -f "${NROZ_DIR}/bot.js" ]; then
    printf '%s\n' "$NROZ_DIR"
    return
  fi
  if [ -f "$HOME/.config/nroz/install_dir" ]; then
    local saved
    saved="$(tr -d '\r\n' < "$HOME/.config/nroz/install_dir")"
    if [ -n "$saved" ] && [ -f "$saved/bot.js" ]; then
      printf '%s\n' "$saved"
      return
    fi
  fi
  local self_path self_dir parent_dir
  self_path="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"
  self_dir="$(dirname "$self_path")"
  parent_dir="$(cd "$self_dir/.." 2>/dev/null && pwd || true)"
  if [ -n "$parent_dir" ] && [ -f "$parent_dir/bot.js" ]; then
    printf '%s\n' "$parent_dir"
    return
  fi
  for cand in "$HOME/.local/share/nroz" "$HOME/.local/nroz" "/opt/nroz" "/opt/2009/nroz"; do
    if [ -f "$cand/bot.js" ]; then
      printf '%s\n' "$cand"
      return
    fi
  done
  printf '%s\n' "${NROZ_DIR:-$HOME/.local/share/nroz}"
}

APP_DIR="$(resolve_nroz_dir)"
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
  echo "nroz"
}

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
ok() { printf '  \033[0;32m✔\033[0m %s\n' "$*"; }
warn() { printf '  \033[0;33m!\033[0m %s\n' "$*"; }
err() { printf '  \033[0;31m✖\033[0m %s\n' "$*" >&2; }

git_app() {
  git -c safe.directory="$APP_DIR" -C "$APP_DIR" "$@"
}

# setup-vps.sh menjalankan PM2 & Docker di bawah root (pm2-root.service).
# Jika user non-root (mis. ubuntu) memanggil perintah manajemen tanpa sudo,
# naikkan otomatis lewat sudo -H sambil mempertahankan APP_DIR agar tidak
# pernah muncul 2 daemon PM2 (root + non-root) yang bentrok 409 di Telegram.
ensure_root() {
  if [ "${EUID:-$(id -u)}" -ne 0 ]; then
    if command -v sudo >/dev/null 2>&1; then
      local script_real
      script_real="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"
      exec sudo -H env NROZ_DIR="$APP_DIR" PM2_APP="${PM2_APP_PREFERRED:-}" bash "$script_real" "$@"
    else
      err "Perintah ini membutuhkan akses root/sudo agar terhubung ke PM2 daemon & Docker."
      exit 1
    fi
  fi
}

ensure_pm2() {
  if command -v pm2 >/dev/null 2>&1; then
    return 0
  fi
  if [ "${1:-}" = "--install" ] && command -v npm >/dev/null 2>&1; then
    say "PM2 belum terpasang — memasang PM2 secara global..."
    npm install -g pm2 --no-fund --no-audit
    return 0
  fi
  err "PM2 belum terpasang. Jalankan 'nroz start' (otomatis memasang PM2) atau 'sudo bash ${APP_DIR}/scripts/setup-vps.sh'."
  exit 1
}

upsert_env_var() {
  local env_file="$1" key="$2" val="$3"
  node -e '
const fs = require("fs");
const [file, key, val] = process.argv.slice(1);
let content = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
const lines = content ? content.split(/\r?\n/) : [];
const lineVal = `${key}=${val}`;
const activeRe = new RegExp(`^\\s*${key}=`);
const commentedRe = new RegExp(`^\\s*#\\s*${key}=`);
let replaced = false;
for (let i = 0; i < lines.length; i++) {
  if (activeRe.test(lines[i])) {
    lines[i] = lineVal;
    replaced = true;
    break;
  }
}
if (!replaced) {
  for (let i = 0; i < lines.length; i++) {
    if (commentedRe.test(lines[i])) {
      lines[i] = lineVal;
      replaced = true;
      break;
    }
  }
}
if (!replaced) lines.push(lineVal);
fs.writeFileSync(file, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
' "$env_file" "$key" "$val"
}

read_env_var() {
  local env_file="$1" key="$2"
  [ -f "$env_file" ] || return 0
  grep -E "^${key}=" "$env_file" | head -n 1 | cut -d= -f2- || true
}

mask_secret() {
  local s="${1:-}"
  if [ -z "$s" ]; then echo "(kosong)"; return; fi
  if [ "${#s}" -le 10 ]; then echo "********"; return; fi
  printf '%s...%s\n' "${s:0:6}" "${s: -4}"
}

cmd_help() {
  cat <<EOF
🤖 Nroz AI Agent CLI

Lokasi instalasi: ${APP_DIR}

Perintah:
  nroz status              Lihat status PM2, PostgreSQL, & container sandbox
  nroz logs [baris|-f]     Lihat log bot (default 60 baris, -f untuk live tail)
  nroz start | stop        Mulai atau hentikan proses bot di PM2
  nroz restart             Restart bot (muat ulang .env terbaru)
  nroz config              Wizard interaktif ubah BOT_TOKEN / OWNER_ID / LLM di .env
  nroz doctor              Periksa kesehatan VPS & dependensi (--check)
  nroz update [--image]    Tarik kode terbaru dari GitHub, npm install, & reload bot
  nroz upgrade-full        Upgrade profil Lite -> Full (Remotion, noVNC, Voice, Sandbox Full)
  nroz dir                 Cetak lokasi folder instalasi Nroz
  nroz version             Tampilkan versi / commit aktif
  nroz help                Tampilkan bantuan ini
EOF
}

cmd_status() {
  local profile="full"
  [ -f "$APP_DIR/.nroz-profile" ] && profile="$(tr -d '[:space:]' < "$APP_DIR/.nroz-profile")"
  local commit="unknown"
  [ -d "$APP_DIR/.git" ] && commit="$(git_app rev-parse --short HEAD 2>/dev/null || echo unknown)"
  local app
  app="$(pm2_app_name)"

  printf '\033[1;36m🤖 Nroz AI Agent\033[0m (%s · profil: %s · %s)\n\n' "$APP_DIR" "$profile" "$commit"

  if command -v pm2 >/dev/null 2>&1; then
    if pm2 describe "$app" >/dev/null 2>&1; then
      pm2 list
    else
      warn "Proses PM2 '${app}' belum berjalan. Jalankan: nroz start"
    fi
  else
    warn "pm2 belum terpasang."
  fi

  echo
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    local pg_status sb_count sb_ver sb_prof sb_img
    pg_status="$(docker inspect -f '{{.State.Status}}' nroz-postgres 2>/dev/null || echo 'belum ada')"
    sb_count="$(docker ps --filter 'name=^nroz-sandbox-' --format '{{.Names}}' | wc -l | tr -d ' ')"
    sb_ver="$(docker image inspect -f '{{index .Config.Labels "nroz.image.v"}}' nroz-sandbox:latest 2>/dev/null || true)"
    sb_prof="$(docker image inspect -f '{{index .Config.Labels "nroz.image.profile"}}' nroz-sandbox:latest 2>/dev/null || true)"
    if [ -n "$sb_ver" ]; then
      sb_img="v${sb_ver} (${sb_prof:-full})"
    else
      sb_img="belum ada"
    fi
    ok "PostgreSQL (nroz-postgres): ${pg_status}"
    ok "Sandbox image: ${sb_img} | Container aktif: ${sb_count}"
  else
    warn "Docker daemon tidak aktif."
  fi
}

cmd_logs() {
  ensure_pm2
  local app
  app="$(pm2_app_name)"
  local arg="${1:-60}"
  if [ "$arg" = "-f" ] || [ "$arg" = "--follow" ]; then
    exec pm2 logs "$app"
  else
    exec pm2 logs "$app" --nostream --lines "$arg"
  fi
}

cmd_start() {
  ensure_pm2 --install
  cd "$APP_DIR"
  local app
  app="$(pm2_app_name)"
  if pm2 describe "$app" >/dev/null 2>&1; then
    pm2 restart "$app" --update-env
  else
    pm2 start bot.js --name "$app"
  fi
  pm2 save
  ok "Bot '${app}' berjalan."
}

cmd_stop() {
  ensure_pm2
  local app
  app="$(pm2_app_name)"
  pm2 stop "$app"
  ok "Bot '${app}' dihentikan."
}

cmd_restart() {
  ensure_pm2
  local app
  app="$(pm2_app_name)"
  pm2 restart "$app" --update-env
  ok "Bot '${app}' direstart."
}

cmd_doctor() {
  exec bash "$APP_DIR/scripts/setup-vps.sh" --check "$@"
}

cmd_update() {
  local pull_image=0
  for a in "$@"; do
    case "$a" in
      --image|--pull-image) pull_image=1 ;;
    esac
  done

  cd "$APP_DIR"
  say "Menarik pembaruan dari GitHub (${APP_DIR})..."
  git_app pull --ff-only
  say "Memperbarui dependensi npm (bot)..."
  npm install --no-fund --no-audit

  local profile="full"
  [ -f "$APP_DIR/.nroz-profile" ] && profile="$(tr -d '[:space:]' < "$APP_DIR/.nroz-profile")"
  if [ -d "$APP_DIR/remotion-engine" ] && { [ "$profile" = "full" ] || [ -d "$APP_DIR/remotion-engine/node_modules" ]; }; then
    say "Memperbarui dependensi npm (remotion-engine)..."
    (cd "$APP_DIR/remotion-engine" && npm install --no-fund --no-audit)
  fi

  if [ "$pull_image" -eq 1 ]; then
    local repo="${NROZ_SANDBOX_REPO:-ghcr.io/cicithvs-web/nroz-sandbox}"
    local tag="latest"
    [ "$profile" = "lite" ] && tag="lite"
    say "Menarik image sandbox terbaru (${repo}:${tag})..."
    if docker pull "${repo}:${tag}"; then
      docker tag "${repo}:${tag}" nroz-sandbox:latest
      ok "Image nroz-sandbox:latest diperbarui."
    else
      warn "Gagal pull ${repo}:${tag}; lewati pembaruan image."
    fi
  fi

  local app
  app="$(pm2_app_name)"
  if command -v pm2 >/dev/null 2>&1 && pm2 describe "$app" >/dev/null 2>&1; then
    say "Memuat ulang bot (${app})..."
    pm2 reload "$app" --update-env
  fi
  ok "Update selesai! Commit aktif: $(git_app rev-parse --short HEAD)"
}

cmd_upgrade_full() {
  say "Meng-upgrade Nroz dari Lite ke Full (Remotion, noVNC, Voice TTS/Whisper, Sandbox Full)..."
  exec bash "$APP_DIR/scripts/setup-vps.sh" --full "$@"
}

cmd_config() {
  local env_file="$APP_DIR/.env"
  if [ ! -f "$env_file" ] && [ -f "$APP_DIR/.env.example" ]; then
    cp "$APP_DIR/.env.example" "$env_file"
    chmod 600 "$env_file"
  fi

  local cur_bot cur_owner cur_url cur_key cur_model
  cur_bot="$(read_env_var "$env_file" BOT_TOKEN)"
  cur_owner="$(read_env_var "$env_file" OWNER_ID)"
  cur_url="$(read_env_var "$env_file" BASE_URL)"
  cur_key="$(read_env_var "$env_file" API_KEY)"
  cur_model="$(read_env_var "$env_file" MODEL)"

  echo "⚙️  Konfigurasi Cepat Nroz (${env_file})"
  echo "   Tekan Enter untuk mempertahankan nilai saat ini."
  echo

  local in_bot in_owner in_url in_key in_model
  read -r -p "1) Telegram BOT_TOKEN [$(mask_secret "$cur_bot")]: " in_bot < /dev/tty
  read -r -p "2) Telegram OWNER_ID [${cur_owner:-kosong}]: " in_owner < /dev/tty
  read -r -p "3) LLM BASE_URL [${cur_url:-https://api.deepseek.com/anthropic}]: " in_url < /dev/tty
  read -r -s -p "4) LLM API_KEY [$(mask_secret "$cur_key")] (tersembunyi): " in_key < /dev/tty
  echo
  read -r -p "5) LLM MODEL [${cur_model:-deepseek-chat}]: " in_model < /dev/tty

  [ -n "$in_bot" ] && upsert_env_var "$env_file" BOT_TOKEN "$in_bot"
  [ -n "$in_owner" ] && upsert_env_var "$env_file" OWNER_ID "$in_owner"
  [ -n "$in_url" ] && upsert_env_var "$env_file" BASE_URL "${in_url%/}"
  [ -n "$in_key" ] && upsert_env_var "$env_file" API_KEY "$in_key"
  [ -n "$in_model" ] && upsert_env_var "$env_file" MODEL "$in_model"
  chmod 600 "$env_file"

  ok "Konfigurasi tersimpan di ${env_file}"
  local app
  app="$(pm2_app_name)"
  if command -v pm2 >/dev/null 2>&1 && pm2 describe "$app" >/dev/null 2>&1; then
    local ans
    read -r -p "Restart bot '${app}' sekarang agar perubahan aktif? [Y/n]: " ans < /dev/tty
    if [ -z "$ans" ] || [[ "$ans" =~ ^[Yy]$ ]]; then
      pm2 restart "$app" --update-env
      ok "Bot '${app}' telah direstart."
    fi
  fi
}

cmd_version() {
  local ver commit profile
  ver="$(node -e "try{console.log(require('${APP_DIR}/package.json').version)}catch{console.log('unknown')}" 2>/dev/null || echo unknown)"
  commit="$(git_app rev-parse --short HEAD 2>/dev/null || echo unknown)"
  profile="full"
  [ -f "$APP_DIR/.nroz-profile" ] && profile="$(tr -d '[:space:]' < "$APP_DIR/.nroz-profile")"
  printf 'nroz v%s (%s, profile=%s, dir=%s)\n' "$ver" "$commit" "$profile" "$APP_DIR"
}

SUB="${1:-help}"
shift || true

case "$SUB" in
  status|st) ensure_root "$SUB" "$@"; cmd_status "$@" ;;
  logs|log) ensure_root "$SUB" "$@"; cmd_logs "$@" ;;
  start) ensure_root "$SUB" "$@"; cmd_start "$@" ;;
  stop) ensure_root "$SUB" "$@"; cmd_stop "$@" ;;
  restart|reload) ensure_root "$SUB" "$@"; cmd_restart "$@" ;;
  doctor|check) ensure_root "$SUB" "$@"; cmd_doctor "$@" ;;
  update|upgrade) ensure_root "$SUB" "$@"; cmd_update "$@" ;;
  upgrade-full|full) ensure_root "$SUB" "$@"; cmd_upgrade_full "$@" ;;
  config|configure) ensure_root "$SUB" "$@"; cmd_config "$@" ;;
  dir) printf '%s\n' "$APP_DIR" ;;
  version|-v|--version) cmd_version ;;
  help|-h|--help) cmd_help ;;
  *)
    err "Perintah tidak dikenal: $SUB"
    echo
    cmd_help
    exit 1
    ;;
esac
