#!/usr/bin/env bash

set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "This script will stop LocalWhispr, remove the installed app, and delete caches, databases, and preferences."
read -r -p "Continue with the full uninstall? [y/N]: " confirm
if [[ ! "$confirm" =~ ^[Yy]$ ]]; then
  echo "Aborted."
  exit 0
fi

remove_target() {
  local target="$1"
  if [[ -e "$target" ]]; then
    echo "Removing $target"
    rm -rf "$target" 2>/dev/null || sudo rm -rf "$target"
  fi
}

echo "Stopping running LocalWhispr processes..."
pkill -f "LocalWhispr" 2>/dev/null || true
pkill -f "Electron Helper.*LocalWhispr" 2>/dev/null || true

echo "Removing /Applications/LocalWhispr.app (requires admin)..."
remove_target "/Applications/LocalWhispr.app"

echo "Purging Application Support data..."
remove_target "$HOME/Library/Application Support/localwhispr"
remove_target "$HOME/Library/Application Support/LocalWhispr-development"
remove_target "$HOME/Library/Application Support/LocalWhispr-staging"

echo "Removing caches, logs, and saved state..."
remove_target "$HOME/Library/Caches/localwhispr"
remove_target "$HOME/Library/Caches/com.localwhispr"
remove_target "$HOME/Library/HTTPStorages/com.localwhispr"
remove_target "$HOME/Library/Preferences/com.localwhispr.plist"
remove_target "$HOME/Library/Saved Application State/com.localwhispr.savedState"
remove_target "$HOME/Library/Logs/LocalWhispr"

echo "Removing the keychain item that encrypts saved API keys..."
while security delete-generic-password -s "LocalWhispr" >/dev/null 2>&1; do :; done

echo "Cleaning temporary files..."
shopt -s nullglob
for tmp in /tmp/localwhispr* "${TMPDIR:-/tmp}"/localwhispr*; do
  remove_target "$tmp"
done
for crash in "$HOME/Library/Application Support/CrashReporter"/LocalWhispr_*; do
  remove_target "$crash"
done
shopt -u nullglob

read -r -p "Remove downloaded models and the local search index (~/.cache/localwhispr)? [y/N]: " wipe_models
if [[ "$wipe_models" =~ ^[Yy]$ ]]; then
  remove_target "$HOME/.cache/localwhispr"
fi

ENV_FILE="$PROJECT_ROOT/.env"
if [[ -f "$ENV_FILE" ]]; then
  read -r -p "Remove the local environment file at $ENV_FILE? [y/N]: " wipe_env
  if [[ "$wipe_env" =~ ^[Yy]$ ]]; then
    echo "Removing $ENV_FILE"
    rm -f "$ENV_FILE"
  fi
fi

cat <<'EOF'
macOS keeps microphone, screen recording, and accessibility approvals even after files are removed.
Reset them if you want a truly fresh start:
  tccutil reset Microphone com.localwhispr
  tccutil reset Accessibility com.localwhispr
  tccutil reset ScreenCapture com.localwhispr

Full uninstall complete. Reboot if you removed permissions, then reinstall or run npm scripts on a clean tree.
EOF
