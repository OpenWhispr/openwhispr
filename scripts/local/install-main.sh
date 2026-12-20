#!/bin/zsh
source "${0:A:h}/common.sh"

usage() {
  cat <<EOF
Build a branch (origin/main by default) and replace the installed LocalWhispr with it.

Usage: npm run local:install -- [options]

  --ref REF      build REF instead of origin/main (a branch, tag or commit)
  --no-fetch     don't fetch origin first
  --force        rebuild and reinstall even if this commit is already installed
  --no-launch    don't open the app afterwards

Your profile is copied to $HOME/Library/Application Support/localwhispr-backups
before each install, and the replaced app is kept there as previous-app/.
EOF
}

REF="origin/main"
FETCH=1
FORCE=0
LAUNCH=1
while (( $# )); do
  case "$1" in
    --ref) REF="$2"; shift ;;
    --no-fetch) FETCH=0 ;;
    --force) FORCE=1 ;;
    --no-launch) LAUNCH=0 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown option: $1" ;;
  esac
  shift
done

INSTALL_PATH="${LOCALWHISPR_INSTALL_PATH:-/Applications/LocalWhispr.app}"
PROFILE_DIR="$HOME/Library/Application Support/localwhispr"
BACKUP_ROOT="$HOME/Library/Application Support/localwhispr-backups"
KEEP_BACKUPS=10

installed_pids() {
  pgrep -f "^$INSTALL_PATH/Contents/MacOS/LocalWhispr( |\$)"
}

quit_installed() {
  local pids=($(installed_pids))
  (( ${#pids} )) || return 0
  log "Quitting the running LocalWhispr"
  kill -TERM $pids 2>/dev/null
  for _ in {1..30}; do
    [[ -z "$(installed_pids)" ]] && return 0
    sleep 0.5
  done
  warn "LocalWhispr didn't quit within 15 s; killing it"
  kill -KILL $(installed_pids) 2>/dev/null
  sleep 1
}

backup_profile() {
  [[ -d "$PROFILE_DIR" ]] || return 0
  local label="$(defaults read "$INSTALL_PATH/Contents/Info.plist" LocalWhisprGitCommit 2>/dev/null | cut -c1-9)"
  [[ -n "$label" ]] || label="$(defaults read "$INSTALL_PATH/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null)"
  local dest="$BACKUP_ROOT/$(date +%Y%m%d-%H%M%S)-${label:-unknown}"
  log "Backing up your profile to $dest"
  mkdir -p "$dest"
  cp -cR "$PROFILE_DIR" "$dest/" 2>/dev/null || ditto "$PROFILE_DIR" "$dest/localwhispr" \
    || die "profile backup failed; nothing was replaced"
  local backups=("$BACKUP_ROOT"/<->-<->-*(N/On))
  (( ${#backups} > KEEP_BACKUPS )) && rm -rf "${backups[KEEP_BACKUPS+1,-1]}"
}

replace_app() {
  local staged="${INSTALL_PATH:h}/.LocalWhispr-installing.app"
  log "Installing to $INSTALL_PATH"
  clone_app "$BUILT_APP" "$staged" || die "could not copy the new app next to $INSTALL_PATH"
  if [[ -d "$INSTALL_PATH" ]]; then
    rm -rf "$BACKUP_ROOT/previous-app"
    mkdir -p "$BACKUP_ROOT/previous-app"
    mv "$INSTALL_PATH" "$BACKUP_ROOT/previous-app/" || { rm -rf "$staged"; die "could not move the old app aside"; }
  fi
  mv "$staged" "$INSTALL_PATH" || die "could not move the new app into place; the old one is in $BACKUP_ROOT/previous-app"
}

acquire_build_lock
if (( FETCH )); then
  log "Fetching origin"
  git -C "$REPO_DIR" fetch --quiet origin || die "git fetch failed"
fi
SHA="$(resolve_ref "$REF")" || exit 1
INSTALLED_SHA="$(defaults read "$INSTALL_PATH/Contents/Info.plist" LocalWhisprGitCommit 2>/dev/null)"
if [[ "$SHA" == "$INSTALLED_SHA" ]] && (( ! FORCE )); then
  log "$REF (${SHA:0:9}) is already installed. Use --force to reinstall."
  exit 0
fi

log "Building $REF (${SHA:0:9}): $(git -C "$REPO_DIR" log -1 --format=%s "$SHA")"
build_ref "$SHA"

quit_installed
backup_profile
replace_app

log "Installed ${SHA:0:9} at $INSTALL_PATH"
(( LAUNCH )) && open "$INSTALL_PATH"
exit 0
