#!/bin/sh
# Perplexity ACP — One-command installer for macOS and Linux
# Usage: ./scripts/install.sh [--no-setup] [--skip-link] [--yes]
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"

RUN_SETUP=1
RUN_LINK=1
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --no-setup) RUN_SETUP=0 ;;
    --skip-link) RUN_LINK=0 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help)
      echo "Usage: ./scripts/install.sh [--no-setup] [--skip-link] [--yes]"
      exit 0
      ;;
  esac
done

# Subtle T3-aligned ANSI formatting (disabled on NO_COLOR or non-TTY)
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
  BOLD="$(printf '\033[1m')"
  DIM="$(printf '\033[2m')"
  OK="$(printf '\033[32m')"
  WARN="$(printf '\033[33m')"
  ERR="$(printf '\033[31m')"
  ACCENT="$(printf '\033[36m')"
  RESET="$(printf '\033[0m')"
else
  BOLD="" DIM="" OK="" WARN="" ERR="" ACCENT="" RESET=""
fi

step_ok()   { printf '  %s✓%s %s\n' "$OK" "$RESET" "$1"; }
step_info() { printf '  %s·%s %s\n' "$DIM" "$RESET" "$1"; }
step_warn() { printf '  %s!%s %s\n' "$WARN" "$RESET" "$1"; }
step_err()  { printf '  %s✗%s %s\n' "$ERR" "$RESET" "$1" >&2; }

printf '\n  %sPerplexity%s  %s·%s  %sInstall%s\n\n' "$BOLD" "$RESET" "$DIM" "$RESET" "$DIM" "$RESET"

is_node_supported() {
  "$1" -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    process.exit(maj > 22 || (maj === 22 && min >= 5) ? 0 : 1);
  ' >/dev/null 2>&1
}

NODE_BIN=""
for candidate in \
  "$(command -v node 2>/dev/null || true)" \
  "/opt/homebrew/bin/node" \
  "/usr/local/bin/node" \
  "${HOME:-}/.volta/bin/node" \
  "${HOME:-}/.fnm/current/bin/node"
do
  if [ -n "$candidate" ] && [ -x "$candidate" ] && is_node_supported "$candidate"; then
    NODE_BIN="$candidate"
    break
  fi
done

find_nvm_node() {
  nvm_root="${HOME:-}/.nvm/versions/node"
  [ -d "$nvm_root" ] || return 0
  if printf '' | sort -Vr >/dev/null 2>&1; then
    nvm_sort_flag="-Vr"
  else
    nvm_sort_flag="-r"
  fi
  (ls -1 "$nvm_root" 2>/dev/null || true) | sort "$nvm_sort_flag" | while IFS= read -r nvm_ver; do
    [ -n "$nvm_ver" ] || continue
    nvm_node="$nvm_root/$nvm_ver/bin/node"
    if [ -x "$nvm_node" ] && is_node_supported "$nvm_node"; then
      printf '%s\n' "$nvm_node"
      break
    fi
  done
}

if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(find_nvm_node || true)"
fi

if [ -z "$NODE_BIN" ]; then
  step_err "Node.js >= 22.5.0 is required (for built-in node:sqlite)."
  if [ "$(uname -s)" = "Darwin" ]; then
    printf '    Install via Homebrew: %sbrew install node%s\n' "$BOLD" "$RESET" >&2
  else
    printf '    Install via nvm: %snvm install 22 && nvm use 22%s\n' "$BOLD" "$RESET" >&2
  fi
  exit 1
fi

NODE_DIR="$(dirname -- "$NODE_BIN")"
case "${PATH:-}" in
  "$NODE_DIR"|"$NODE_DIR":*) ;;
  "") PATH="$NODE_DIR:/usr/bin:/bin"; export PATH ;;
  *) PATH="$NODE_DIR:$PATH"; export PATH ;;
esac

NODE_VER="$("$NODE_BIN" -v)"
step_ok "Node $NODE_VER ($NODE_BIN)"

cd "$REPO_DIR"
chmod +x "$REPO_DIR/run-chromium"

step_info "Installing dependencies and building…"
npm install --no-audit --no-fund >/dev/null
npm run build >/dev/null
step_ok "Built perplexity-acp"

STOP_RC=0
STOP_OUT="$(NO_COLOR=1 "$NODE_BIN" "$REPO_DIR/dist/cli.js" stop --if-idle 2>/dev/null)" || STOP_RC=$?
case "$STOP_RC" in
  0)
    case "$STOP_OUT" in
      *"Stopped Perplexity ACP daemon"*)
        step_ok "Stopped previous idle daemon so the new version starts cleanly"
        ;;
      *"skipped stop"*)
        step_warn "Previous daemon is active — run \`perplexity-acp stop\` when idle"
        ;;
    esac
    ;;
  3)
    LEGACY_VER="$(printf '%s\n' "$STOP_OUT" | sed -n 's/.*Legacy daemon v\([^ ]*\).*/\1/p' | head -n 1)"
    LEGACY_VER="${LEGACY_VER:-older}"
    if [ "$ASSUME_YES" -eq 1 ]; then
      if "$NODE_BIN" "$REPO_DIR/dist/cli.js" stop >/dev/null 2>&1; then
        step_ok "Stopped legacy v${LEGACY_VER} daemon so the new version starts cleanly"
      else
        step_warn "Could not stop legacy v${LEGACY_VER} daemon — run \`perplexity-acp stop\` to finish upgrading"
      fi
    elif [ -t 0 ]; then
      printf '  %s!%s A running v%s daemon must be restarted to finish the upgrade; any in-progress Perplexity answer will be interrupted. Restart it now? %s[Y/n]%s ' "$WARN" "$RESET" "$LEGACY_VER" "$DIM" "$RESET"
      read -r RESTART_REPLY || RESTART_REPLY=""
      case "$RESTART_REPLY" in
        n|N|no|NO)
          step_warn "Kept running v${LEGACY_VER} daemon — run \`perplexity-acp stop\` to finish upgrading"
          ;;
        *)
          if "$NODE_BIN" "$REPO_DIR/dist/cli.js" stop >/dev/null 2>&1; then
            step_ok "Stopped legacy v${LEGACY_VER} daemon so the new version starts cleanly"
          else
            step_warn "Could not stop legacy v${LEGACY_VER} daemon — run \`perplexity-acp stop\` to finish upgrading"
          fi
          ;;
      esac
    else
      step_warn "A running v${LEGACY_VER} daemon must be restarted — run \`perplexity-acp stop\` to finish upgrading"
    fi
    ;;
  4)
    step_warn "Daemon present but not responding; skipped stop — run \`perplexity-acp stop\` to reset it"
    ;;
  5)
    step_warn "Daemon present but untrusted (rejected by security check); skipped stop — inspect socket permissions or run \`perplexity-acp doctor\`"
    ;;
  *)
    step_warn "Could not inspect running daemon (exit $STOP_RC) — run \`perplexity-acp stop\` to finish upgrading"
    ;;
esac

if [ "$RUN_LINK" -eq 1 ]; then
  if npm link >/dev/null 2>&1; then
    LINKED_BIN="$(command -v perplexity-acp 2>/dev/null || true)"
    if [ -n "$LINKED_BIN" ]; then
      step_ok "Linked CLI ($LINKED_BIN)"
    else
      step_ok "Linked perplexity-acp globally"
    fi
  else
    step_warn "Could not run \`npm link\` globally (you can still use $REPO_DIR/run-chromium)"
  fi
fi

# On Linux, proactively check whether key Chromium runtime libraries are present
if [ "$(uname -s)" = "Linux" ] && command -v ldconfig >/dev/null 2>&1; then
  MISSING_HINT=""
  for lib in libnss3.so libgbm.so libasound.so; do
    if ! ldconfig -p 2>/dev/null | grep -q "$lib"; then
      MISSING_HINT="${MISSING_HINT}${MISSING_HINT:+, }${lib}"
    fi
  done
  if [ -n "$MISSING_HINT" ]; then
    step_warn "Linux Chromium shared libs may be missing ($MISSING_HINT)"
    printf '    Run once: %snpx playwright-core install-deps chromium%s\n' "$BOLD" "$RESET"
  fi
fi

printf '\n  %sT3 Code Setup%s\n' "$BOLD" "$RESET"
printf '  %sSettings → Providers → Local ACP command%s\n\n' "$DIM" "$RESET"
printf '    %sName%s     %sPerplexity%s\n' "$DIM" "$RESET" "$BOLD" "$RESET"
printf '    %sCommand%s  %s%s/run-chromium%s\n\n' "$DIM" "$RESET" "$ACCENT" "$REPO_DIR" "$RESET"

if [ "$RUN_SETUP" -eq 1 ] && [ -t 0 ] && [ -t 1 ]; then
  printf '  Run interactive sign-in & setup now? %s[Y/n]%s ' "$DIM" "$RESET"
  read -r REPLY || REPLY=""
  case "$REPLY" in
    n|N|no|NO)
      printf '  %sRun `perplexity-acp setup` whenever you are ready to sign in.%s\n\n' "$DIM" "$RESET"
      ;;
    *)
      exec "$NODE_BIN" "$REPO_DIR/dist/cli.js" setup
      ;;
  esac
fi
