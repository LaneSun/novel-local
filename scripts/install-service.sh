#!/usr/bin/env bash
# Install, manage, or uninstall novel-local as a systemd user or system service.
#
# Examples:
#   ./scripts/install-service.sh --user install
#   ./scripts/install-service.sh --user status
#   ./scripts/install-service.sh --user uninstall
#   sudo ./scripts/install-service.sh --system install --run-user alice
#   sudo ./scripts/install-service.sh --system uninstall

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
APP_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

SCOPE=""
ACTION="install"
SERVICE_NAME="novel-local"
CONFIG_PATH="$APP_ROOT/config.toml"
DENO_BIN=""
RUN_USER=""
RUN_GROUP=""
INIT_DATA_ROOT=""
INIT_HOST=""
INIT_PORT=""
BUILD_MODE="auto" # auto | force | skip
DO_ENABLE="1"
DO_START="1"
DRY_RUN="0"

usage() {
  cat <<'EOF'
novel-local systemd service installer

Usage:
  install-service.sh (--user | --system) [install|uninstall|status|restart|logs] [options]

Scope (required):
  --user                  Install under ~/.config/systemd/user/ (no root required)
  --system                Install under /etc/systemd/system/ (requires root/sudo)

Actions (default: install):
  install                 Build web bundle if needed, ensure config.toml, write unit, enable & start
  uninstall               Stop, disable, and remove the systemd unit (keeps config.toml & data)
  status                  Show systemd service status
  restart                 Restart the running systemd service
  logs                    Show recent journalctl logs (-n 80 --no-pager)

Options:
  --name <name>           Service unit name without .service (default: novel-local)
  --config <path>         Path to config.toml (default: <app-root>/config.toml)
  --deno <path>           Explicit path to deno executable (auto-detected by default)
  --run-user <user>       System service user (--system only; default: $SUDO_USER or current user)
  --run-group <group>     System service group (--system only; default: primary group of --run-user)
  --data-root <path>      Set storage.data_root when creating a brand-new config.toml
  --host <addr>           Set server.host when creating a brand-new config.toml
  --port <port>           Set server.port when creating a brand-new config.toml
  --rebuild               Force rebuilding dist/web before installing
  --no-build              Skip building dist/web (requires existing dist/web/index.html)
  --no-enable             Do not enable service on boot/login
  --no-start              Do not start service immediately after install
  --dry-run               Print generated systemd unit without modifying systemd or files
  -h, --help              Show this help message
EOF
}

die() {
  echo "[novel-local] ERROR: $*" >&2
  exit 1
}

info() {
  echo "[novel-local] $*"
}

warn() {
  echo "[novel-local] WARN: $*" >&2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)
      SCOPE="user"
      shift
      ;;
    --system)
      SCOPE="system"
      shift
      ;;
    install|uninstall|status|restart|logs)
      ACTION="$1"
      shift
      ;;
    --name)
      [[ $# -ge 2 ]] || die "--name requires a value"
      SERVICE_NAME="$2"
      shift 2
      ;;
    --config)
      [[ $# -ge 2 ]] || die "--config requires a value"
      CONFIG_PATH="$2"
      shift 2
      ;;
    --deno)
      [[ $# -ge 2 ]] || die "--deno requires a value"
      DENO_BIN="$2"
      shift 2
      ;;
    --run-user)
      [[ $# -ge 2 ]] || die "--run-user requires a value"
      RUN_USER="$2"
      shift 2
      ;;
    --run-group)
      [[ $# -ge 2 ]] || die "--run-group requires a value"
      RUN_GROUP="$2"
      shift 2
      ;;
    --data-root)
      [[ $# -ge 2 ]] || die "--data-root requires a value"
      INIT_DATA_ROOT="$2"
      shift 2
      ;;
    --host)
      [[ $# -ge 2 ]] || die "--host requires a value"
      INIT_HOST="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || die "--port requires a value"
      INIT_PORT="$2"
      shift 2
      ;;
    --rebuild)
      BUILD_MODE="force"
      shift
      ;;
    --no-build)
      BUILD_MODE="skip"
      shift
      ;;
    --no-enable)
      DO_ENABLE="0"
      shift
      ;;
    --no-start)
      DO_START="0"
      shift
      ;;
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown argument: $1 (use --help for usage)"
      ;;
  esac
done

[[ -n "$SCOPE" ]] || {
  usage >&2
  die "Please specify --user or --system"
}

if ! [[ "$SERVICE_NAME" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "Invalid service name: $SERVICE_NAME"
fi

if ! command -v systemctl >/dev/null 2>&1; then
  die "systemctl not found. This installer requires systemd."
fi

# Resolve absolute config path (handles relative --config)
case "$CONFIG_PATH" in
  /*) ;;
  *) CONFIG_PATH="$(pwd)/$CONFIG_PATH" ;;
esac

if [[ "$SCOPE" == "system" ]]; then
  UNIT_DIR="/etc/systemd/system"
  UNIT_FILE="$UNIT_DIR/${SERVICE_NAME}.service"
  SYSTEMCTL_ARGS=()
  JOURNALCTL_ARGS=()
else
  if [[ "$EUID" -eq 0 ]]; then
    warn "Running --user mode as root is unusual; run as your normal user instead."
  fi
  UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  UNIT_FILE="$UNIT_DIR/${SERVICE_NAME}.service"
  SYSTEMCTL_ARGS=(--user)
  JOURNALCTL_ARGS=(--user)
fi

require_root_for_system() {
  if [[ "$SCOPE" == "system" && "$EUID" -ne 0 && "$DRY_RUN" != "1" ]]; then
    die "--system $ACTION requires root privileges. Re-run with sudo."
  fi
}

resolve_deno_bin() {
  if [[ -n "$DENO_BIN" ]]; then
    [[ -x "$DENO_BIN" ]] || die "Specified deno binary is not executable: $DENO_BIN"
    return
  fi

  local candidates=()
  if command -v deno >/dev/null 2>&1; then
    candidates+=("$(command -v deno)")
  fi
  if [[ -n "${RUN_USER:-}" ]]; then
    local run_home
    run_home="$(getent passwd "$RUN_USER" 2>/dev/null | cut -d: -f6 || true)"
    [[ -n "$run_home" ]] && candidates+=("$run_home/.deno/bin/deno")
  fi
  if [[ -n "${SUDO_USER:-}" ]]; then
    local sudo_home
    sudo_home="$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6 || true)"
    [[ -n "$sudo_home" ]] && candidates+=("$sudo_home/.deno/bin/deno")
  fi
  candidates+=(
    "$HOME/.deno/bin/deno"
    "/usr/local/bin/deno"
    "/usr/bin/deno"
  )

  local c
  for c in "${candidates[@]}"; do
    if [[ -n "$c" && -x "$c" ]]; then
      DENO_BIN="$c"
      return
    fi
  done
  die "Could not locate deno binary. Install Deno 2 or pass --deno /path/to/deno."
}

run_as_target_user() {
  if [[ "$SCOPE" == "system" && "$EUID" -eq 0 && -n "$RUN_USER" && "$RUN_USER" != "root" ]]; then
    if command -v runuser >/dev/null 2>&1; then
      runuser -u "$RUN_USER" -- "$@"
    else
      su -s /bin/bash "$RUN_USER" -c "$(printf '%q ' "$@")"
    fi
  else
    "$@"
  fi
}

systemd_quote() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "$s"
}

bootstrap_config_toml() {
  if [[ -f "$CONFIG_PATH" ]]; then
    info "Using existing config: $CONFIG_PATH"
    return
  fi
  if [[ "$DRY_RUN" == "1" ]]; then
    info "[dry-run] Would initialize $CONFIG_PATH from config.example.toml"
    return
  fi

  mkdir -p "$(dirname -- "$CONFIG_PATH")"
  if [[ -f "$APP_ROOT/config.example.toml" ]]; then
    cp "$APP_ROOT/config.example.toml" "$CONFIG_PATH"
  else
    die "Missing template $APP_ROOT/config.example.toml"
  fi

  # Apply optional CLI overrides into the freshly created config.toml cleanly via Deno
  if [[ -n "$INIT_DATA_ROOT" || -n "$INIT_HOST" || -n "$INIT_PORT" ]]; then
    (
      cd "$APP_ROOT"
      INIT_CONFIG_PATH="$CONFIG_PATH" \
      INIT_DATA_ROOT="$INIT_DATA_ROOT" \
      INIT_HOST="$INIT_HOST" \
      INIT_PORT="$INIT_PORT" \
      "$DENO_BIN" eval --config "$APP_ROOT/deno.json" '
        import { readConfigToml, formatConfigToml, atomicWriteTextSameDir, DEFAULT_SERVER_TOML_SECTIONS, mergeServerTomlSections } from "./server/config_toml.ts";
        import { createDefaultAppSettings } from "@shared/prefs.ts";
        const cfgPath = Deno.env.get("INIT_CONFIG_PATH")!;
        const parsed = await readConfigToml(cfgPath);
        const sections = mergeServerTomlSections(DEFAULT_SERVER_TOML_SECTIONS, parsed);
        const dataRoot = Deno.env.get("INIT_DATA_ROOT");
        const host = Deno.env.get("INIT_HOST");
        const portRaw = Deno.env.get("INIT_PORT");
        if (dataRoot) sections.storage.dataRoot = dataRoot;
        if (host) sections.server.host = host;
        if (portRaw && /^\d+$/.test(portRaw)) sections.server.port = Number(portRaw);
        const appSettings = parsed?.hasAppSettings ? parsed.appSettings : createDefaultAppSettings();
        await atomicWriteTextSameDir(cfgPath, formatConfigToml(sections, appSettings));
      '
    )
  fi

  if [[ "$SCOPE" == "system" && "$EUID" -eq 0 && -n "$RUN_USER" && -n "$RUN_GROUP" ]]; then
    chown "$RUN_USER:$RUN_GROUP" "$CONFIG_PATH" || true
  fi
  info "Created config: $CONFIG_PATH"
}

read_resolved_config() {
  (
    cd "$APP_ROOT"
    NOVEL_CONFIG="$CONFIG_PATH" "$DENO_BIN" eval --config "$APP_ROOT/deno.json" '
      import { loadServerConfig } from "./server/config.ts";
      const cfg = loadServerConfig({ configFilePath: Deno.env.get("NOVEL_CONFIG") });
      console.log(JSON.stringify({
        host: cfg.host,
        port: cfg.port,
        dataRoot: cfg.dataRoot,
        cacheDir: cfg.cacheDir,
        runtimeDir: cfg.runtimeDir,
        webDistDir: cfg.webDistDir,
        configFilePath: cfg.configFilePath,
      }));
    '
  )
}

build_web_if_needed() {
  local dist_index="$1/index.html"
  if [[ "$BUILD_MODE" == "skip" ]]; then
    [[ -f "$dist_index" ]] || warn "Skipped build, but $dist_index does not exist yet."
    return
  fi
  if [[ "$BUILD_MODE" == "auto" && -f "$dist_index" ]]; then
    info "Production web bundle already present ($dist_index)."
    return
  fi
  if [[ "$DRY_RUN" == "1" ]]; then
    info "[dry-run] Would run: $DENO_BIN task build"
    return
  fi

  info "Building production web bundle (deno task build)..."
  (
    cd "$APP_ROOT"
    run_as_target_user env PATH="$(dirname -- "$DENO_BIN"):$PATH" "$DENO_BIN" task build
  )
}

case "$ACTION" in
  status)
    systemctl "${SYSTEMCTL_ARGS[@]}" status "${SERVICE_NAME}.service" --no-pager
    exit 0
    ;;
  restart)
    require_root_for_system
    systemctl "${SYSTEMCTL_ARGS[@]}" restart "${SERVICE_NAME}.service"
    systemctl "${SYSTEMCTL_ARGS[@]}" status "${SERVICE_NAME}.service" --no-pager
    exit 0
    ;;
  logs)
    journalctl "${JOURNALCTL_ARGS[@]}" -u "${SERVICE_NAME}.service" -n 80 --no-pager
    exit 0
    ;;
  uninstall)
    require_root_for_system
    if [[ "$DRY_RUN" == "1" ]]; then
      info "[dry-run] Would stop, disable, and remove $UNIT_FILE"
      exit 0
    fi
    if systemctl "${SYSTEMCTL_ARGS[@]}" is-active --quiet "${SERVICE_NAME}.service" 2>/dev/null; then
      info "Stopping ${SERVICE_NAME}.service..."
      systemctl "${SYSTEMCTL_ARGS[@]}" stop "${SERVICE_NAME}.service"
    fi
    if systemctl "${SYSTEMCTL_ARGS[@]}" is-enabled --quiet "${SERVICE_NAME}.service" 2>/dev/null; then
      info "Disabling ${SERVICE_NAME}.service..."
      systemctl "${SYSTEMCTL_ARGS[@]}" disable "${SERVICE_NAME}.service"
    fi
    if [[ -f "$UNIT_FILE" ]]; then
      rm -f "$UNIT_FILE"
      info "Removed $UNIT_FILE"
    else
      info "Unit file not found: $UNIT_FILE"
    fi
    systemctl "${SYSTEMCTL_ARGS[@]}" daemon-reload
    systemctl "${SYSTEMCTL_ARGS[@]}" reset-failed "${SERVICE_NAME}.service" 2>/dev/null || true
    info "Uninstalled ${SERVICE_NAME}.service ($SCOPE). Config and data files were preserved."
    exit 0
    ;;
  install)
    require_root_for_system

    if [[ "$SCOPE" == "system" ]]; then
      if [[ -z "$RUN_USER" ]]; then
        if [[ -n "${SUDO_USER:-}" && "$SUDO_USER" != "root" ]]; then
          RUN_USER="$SUDO_USER"
        else
          RUN_USER="$(id -un)"
        fi
      fi
      id "$RUN_USER" >/dev/null 2>&1 || die "User does not exist: $RUN_USER"
      if [[ -z "$RUN_GROUP" ]]; then
        RUN_GROUP="$(id -gn "$RUN_USER")"
      fi
      if [[ "$RUN_USER" == "root" ]]; then
        warn "Installing system service to run as root; prefer passing --run-user <non-root-user>."
      fi
    fi

    resolve_deno_bin
    info "Using deno: $DENO_BIN"

    bootstrap_config_toml

    CONFIG_JSON="$(read_resolved_config)"
    RESOLVED_HOST="$(printf '%s' "$CONFIG_JSON" | "$DENO_BIN" eval 'const j = JSON.parse(await new Response(Deno.stdin.readable).text()); console.log(j.host);')"
    RESOLVED_PORT="$(printf '%s' "$CONFIG_JSON" | "$DENO_BIN" eval 'const j = JSON.parse(await new Response(Deno.stdin.readable).text()); console.log(j.port);')"
    RESOLVED_DATA_ROOT="$(printf '%s' "$CONFIG_JSON" | "$DENO_BIN" eval 'const j = JSON.parse(await new Response(Deno.stdin.readable).text()); console.log(j.dataRoot);')"
    RESOLVED_CACHE_DIR="$(printf '%s' "$CONFIG_JSON" | "$DENO_BIN" eval 'const j = JSON.parse(await new Response(Deno.stdin.readable).text()); console.log(j.cacheDir);')"
    RESOLVED_RUNTIME_DIR="$(printf '%s' "$CONFIG_JSON" | "$DENO_BIN" eval 'const j = JSON.parse(await new Response(Deno.stdin.readable).text()); console.log(j.runtimeDir);')"
    RESOLVED_WEB_DIST="$(printf '%s' "$CONFIG_JSON" | "$DENO_BIN" eval 'const j = JSON.parse(await new Response(Deno.stdin.readable).text()); console.log(j.webDistDir);')"

    build_web_if_needed "$RESOLVED_WEB_DIST"

    DENO_DIR="$(dirname -- "$DENO_BIN")"
    CONFIG_DIR="$(dirname -- "$CONFIG_PATH")"

    if [[ "$SCOPE" == "system" ]]; then
      # Deduplicate ReadWritePaths for systemd sandboxing
      RW_PATHS=()
      for p in "$APP_ROOT" "$CONFIG_DIR" "$RESOLVED_DATA_ROOT" "$RESOLVED_CACHE_DIR" "$RESOLVED_RUNTIME_DIR"; do
        [[ -n "$p" ]] || continue
        local_dup=0
        for existing in "${RW_PATHS[@]:-}"; do
          if [[ "$existing" == "$p" ]]; then
            local_dup=1
            break
          fi
        done
        if [[ "$local_dup" == "0" ]]; then
          RW_PATHS+=("$p")
        fi
      done
      RW_LINE=""
      for p in "${RW_PATHS[@]}"; do
        RW_LINE+="$(systemd_quote "$p") "
      done
      RW_LINE="${RW_LINE% }"

      UNIT_CONTENT="[Unit]
Description=novel-local — Self-hosted light novel library & web reader
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_GROUP}
WorkingDirectory=${APP_ROOT}
Environment=$(systemd_quote "PATH=${DENO_DIR}:/usr/local/bin:/usr/bin:/bin")
Environment=$(systemd_quote "NOVEL_CONFIG=${CONFIG_PATH}")
ExecStart=$(systemd_quote "$DENO_BIN") run -A $(systemd_quote "$APP_ROOT/server/main.ts") --config $(systemd_quote "$CONFIG_PATH")
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillSignal=SIGTERM
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=${RW_LINE}

[Install]
WantedBy=multi-user.target
"
    else
      UNIT_CONTENT="[Unit]
Description=novel-local — Self-hosted light novel library & web reader
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_ROOT}
Environment=$(systemd_quote "PATH=${DENO_DIR}:/usr/local/bin:/usr/bin:/bin")
Environment=$(systemd_quote "NOVEL_CONFIG=${CONFIG_PATH}")
ExecStart=$(systemd_quote "$DENO_BIN") run -A $(systemd_quote "$APP_ROOT/server/main.ts") --config $(systemd_quote "$CONFIG_PATH")
Restart=on-failure
RestartSec=5
TimeoutStopSec=15
KillSignal=SIGTERM

[Install]
WantedBy=default.target
"
    fi

    if [[ "$DRY_RUN" == "1" ]]; then
      echo "# --- Dry run: $UNIT_FILE ---"
      printf '%s' "$UNIT_CONTENT"
      exit 0
    fi

    if [[ "$SCOPE" == "system" ]]; then
      mkdir -p "$RESOLVED_DATA_ROOT" "$RESOLVED_CACHE_DIR" "$RESOLVED_RUNTIME_DIR"
      chown "$RUN_USER:$RUN_GROUP" "$RESOLVED_DATA_ROOT" "$RESOLVED_CACHE_DIR" "$RESOLVED_RUNTIME_DIR" 2>/dev/null || true
    fi

    mkdir -p "$UNIT_DIR"
    printf '%s' "$UNIT_CONTENT" > "$UNIT_FILE"
    chmod 644 "$UNIT_FILE"
    info "Wrote unit file: $UNIT_FILE"

    systemctl "${SYSTEMCTL_ARGS[@]}" daemon-reload

    if [[ "$DO_ENABLE" == "1" ]]; then
      systemctl "${SYSTEMCTL_ARGS[@]}" enable "${SERVICE_NAME}.service"
    fi
    if [[ "$DO_START" == "1" ]]; then
      systemctl "${SYSTEMCTL_ARGS[@]}" restart "${SERVICE_NAME}.service"
      sleep 1
      if systemctl "${SYSTEMCTL_ARGS[@]}" is-active --quiet "${SERVICE_NAME}.service"; then
        info "Service ${SERVICE_NAME}.service is ACTIVE ($SCOPE)."
      else
        warn "Service did not stay active; recent logs:"
        journalctl "${JOURNALCTL_ARGS[@]}" -u "${SERVICE_NAME}.service" -n 30 --no-pager || true
        exit 1
      fi
    fi

    if [[ "$SCOPE" == "user" ]] && command -v loginctl >/dev/null 2>&1; then
      LINGER_STATE="$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || true)"
      if [[ "$LINGER_STATE" != "yes" ]]; then
        warn "User lingering is not enabled (Linger=${LINGER_STATE:-no}). To keep the service running after logout:"
        warn "  sudo loginctl enable-linger $USER"
      fi
    fi

    info "Config file : $CONFIG_PATH"
    info "Data root   : $RESOLVED_DATA_ROOT"
    info "Listening   : http://${RESOLVED_HOST}:${RESOLVED_PORT}"
    if [[ "$SCOPE" == "user" ]]; then
      info "Logs        : journalctl --user -u ${SERVICE_NAME}.service -f"
    else
      info "Logs        : journalctl -u ${SERVICE_NAME}.service -f"
    fi
    ;;
esac
