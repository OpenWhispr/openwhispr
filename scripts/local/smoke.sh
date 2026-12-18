#!/bin/zsh
source "${0:A:h}/common.sh"

usage() {
  cat <<EOF
Build a branch and run it on a throwaway profile, leaving your installed app and data alone.

Usage: npm run local:smoke -- [REF] [options] [-- extra app arguments]

  REF              branch, tag or commit to build (default: HEAD of this checkout)
  --profile DIR    use (and keep) this profile folder instead of a new one in /private/tmp
  --solo           quit the installed LocalWhispr while the smoke build runs, so hotkeys
                   don't clash; it is reopened when the smoke build exits
  --rebuild        build again even if this commit was built before
  --debug-port N   open Chrome DevTools Protocol on port N

Only committed changes are built. The app runs in the foreground; Ctrl-C quits it.
EOF
}

REF=""
PROFILE=""
SOLO=0
REBUILD=0
APP_ARGS=()
while (( $# )); do
  case "$1" in
    --profile) PROFILE="${2:a}"; shift ;;
    --solo) SOLO=1 ;;
    --rebuild) REBUILD=1 ;;
    --debug-port) APP_ARGS+=("--remote-debugging-port=$2"); shift ;;
    -h|--help) usage; exit 0 ;;
    --) shift; APP_ARGS+=("$@"); break ;;
    -*) usage; die "unknown option: $1" ;;
    *) [[ -z "$REF" ]] || die "only one REF"; REF="$1" ;;
  esac
  shift
done

SMOKE_ROOT="${LOCALWHISPR_SMOKE_DIR:-$HOME/.localwhispr-smoke}"
INSTALL_PATH="${LOCALWHISPR_INSTALL_PATH:-/Applications/LocalWhispr.app}"
KEEP_APPS=3

if [[ -z "$REF" ]]; then
  REF=HEAD
  if [[ -n "$(git -C "$REPO_DIR" status --porcelain --untracked-files=no)" ]]; then
    warn "you have uncommitted changes; they are not in the build"
  fi
fi
SHA="$(resolve_ref "$REF")" || exit 1
LABEL="$(git -C "$REPO_DIR" rev-parse --abbrev-ref "$REF" 2>/dev/null)"
[[ "$LABEL" == HEAD || -z "$LABEL" ]] && LABEL="$REF"
APP="$SMOKE_ROOT/apps/${SHA:0:12}/LocalWhispr.app"

if [[ -d "$APP" ]] && (( ! REBUILD )); then
  log "Reusing the build of ${SHA:0:9} ($LABEL)"
else
  acquire_build_lock
  log "Building $LABEL (${SHA:0:9}): $(git -C "$REPO_DIR" log -1 --format=%s "$SHA")"
  build_ref "$SHA"
  clone_app "$BUILT_APP" "$APP" || die "could not copy the build to $APP"
  rm -rf "$LOCK_DIR"
  old_apps=("$SMOKE_ROOT"/apps/*(N/om))
  (( ${#old_apps} > KEEP_APPS )) && rm -rf "${old_apps[KEEP_APPS+1,-1]}"
fi

if [[ -n "$PROFILE" ]]; then
  mkdir -p "$PROFILE"
else
  PROFILE="$(mktemp -d /private/tmp/localwhispr-smoke.XXXXXX)"
fi

installed_pids() {
  pgrep -f "^$INSTALL_PATH/Contents/MacOS/LocalWhispr( |\$)"
}

REOPEN_INSTALLED=0
if (( SOLO )) && [[ -n "$(installed_pids)" ]]; then
  log "Quitting the installed LocalWhispr for the smoke run"
  kill -TERM $(installed_pids) 2>/dev/null
  for _ in {1..30}; do [[ -z "$(installed_pids)" ]] && break; sleep 0.5; done
  [[ -z "$(installed_pids)" ]] || die "the installed LocalWhispr didn't quit"
  REOPEN_INSTALLED=1
elif [[ -n "$(installed_pids)" ]]; then
  warn "the installed LocalWhispr is running, so the smoke build's hotkeys fall back to F8/F9. Use --solo to avoid that."
fi

log "Profile: $PROFILE"
log "Logs:    $PROFILE/logs"
LOCALWHISPR_LOG_LEVEL=debug "$APP/Contents/MacOS/LocalWhispr" --user-data-dir="$PROFILE" "${APP_ARGS[@]}"
STATUS=$?

if (( REOPEN_INSTALLED )); then
  log "Reopening the installed LocalWhispr"
  open "$INSTALL_PATH"
fi
log "Smoke run ended (exit $STATUS). Profile kept at $PROFILE"
exit 0
