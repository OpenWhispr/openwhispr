#!/bin/zsh

REPO_DIR="${${(%):-%x}:A:h:h:h}"
BUILD_DIR="${LOCALWHISPR_BUILD_DIR:-$(dirname "$REPO_DIR")/localwhispr-build}"
SIGN_IDENTITY="${LOCALWHISPR_SIGN_IDENTITY:-LocalWhispr Signing}"
OAUTH_ENV="${LOCALWHISPR_OAUTH_ENV:-$HOME/.config/localwhispr/oauth.env}"
LOCK_DIR="$BUILD_DIR.lock"
BUILT_APP=""

log() { print -P "%F{cyan}==>%f $*" >&2 }
warn() { print -P "%F{yellow}warning:%f $*" >&2 }
die() { print -P "%F{red}error:%f $*" >&2; exit 1 }

acquire_build_lock() {
  if ! mkdir "$LOCK_DIR" 2>/dev/null; then
    local holder="$(cat "$LOCK_DIR/pid" 2>/dev/null)"
    if [[ -n "$holder" ]] && kill -0 "$holder" 2>/dev/null; then
      die "another local build is running (pid $holder)"
    fi
    rm -rf "$LOCK_DIR"
    mkdir "$LOCK_DIR" || die "could not take the build lock at $LOCK_DIR"
  fi
  print $$ > "$LOCK_DIR/pid"
  trap 'rm -rf "$LOCK_DIR"' EXIT
}

resolve_ref() {
  local ref="$1"
  git -C "$REPO_DIR" rev-parse --verify --quiet "$ref^{commit}" || die "unknown ref: $ref"
}

check_node() {
  local want="$(cat "$REPO_DIR/.nvmrc" 2>/dev/null)"
  local have="$(node -p 'process.versions.node.split(".")[0]')"
  [[ -z "$want" || "$want" == "$have" ]] || die "Node $want is required (found $have). Run: nvm use $want"
}

prepare_worktree() {
  local sha="$1"
  if [[ ! -e "$BUILD_DIR/.git" ]]; then
    log "Creating build worktree at $BUILD_DIR"
    git -C "$REPO_DIR" worktree add --detach "$BUILD_DIR" "$sha" >/dev/null
  else
    git -C "$BUILD_DIR" checkout --quiet --force --detach "$sha"
  fi
  git -C "$BUILD_DIR" clean -fdxq \
    -e node_modules -e resources/bin -e .local-build.log
}

copy_oauth_env() {
  if [[ -f "$OAUTH_ENV" ]]; then
    install -m 600 "$OAUTH_ENV" "$BUILD_DIR/.env" || die "could not copy $OAUTH_ENV"
    log "Building in the OAuth client IDs from $OAUTH_ENV"
  else
    warn "no $OAUTH_ENV, so this build can't connect calendars or connectors that sign in with OAuth. Put LocalWhispr's client IDs there as KEY=value lines."
  fi
}

install_dependencies() {
  local stamp="$BUILD_DIR/node_modules/.localwhispr-local-build"
  local want="$( (cat "$BUILD_DIR/package-lock.json"; ls -R "$BUILD_DIR/patches" 2>/dev/null; node -v) | shasum | cut -d' ' -f1)"
  if [[ -f "$stamp" && "$(cat "$stamp")" == "$want" ]]; then
    log "Dependencies unchanged"
    return
  fi
  log "Installing dependencies (npm ci)"
  (cd "$BUILD_DIR" && npm ci) || die "npm ci failed"
  local electron_version="$(cd "$BUILD_DIR" && node -p 'require("electron/package.json").version')"
  log "Rebuilding better-sqlite3 for Electron $electron_version"
  (cd "$BUILD_DIR" && npx --no-install electron-rebuild -f -w better-sqlite3 -v "$electron_version") \
    || die "better-sqlite3 rebuild failed"
  print "$want" > "$stamp"
}

check_sqlite_abi() {
  local addon="$1"
  local node_abi="$(node -p 'process.versions.modules')"
  [[ -f "$addon" ]] || die "better-sqlite3 addon missing: $addon"
  if nm -gU "$addon" | grep -q "node_register_module_v$node_abi\$"; then
    die "better-sqlite3 is built for plain Node (ABI $node_abi), not Electron: $addon"
  fi
}

pack_app() {
  local sha="$1"
  local short="$(git -C "$BUILD_DIR" rev-parse --short "$sha")"
  log "Packing $short (several minutes; log: $BUILD_DIR/.local-build.log)"
  (cd "$BUILD_DIR" && npm run pack -- \
    -c.mac.extendInfo.LocalWhisprGitCommit="$sha" \
    -c.mac.notarize=false) 2>&1 | tee "$BUILD_DIR/.local-build.log" | grep -E '^\s*•|^> |error|Error' >&2
  (( ${pipestatus[1]} == 0 )) || die "npm run pack failed, see $BUILD_DIR/.local-build.log"

  BUILT_APP="$(print -l "$BUILD_DIR"/dist/mac*/LocalWhispr.app(N) | head -1)"
  [[ -d "$BUILT_APP" ]] || die "no LocalWhispr.app under $BUILD_DIR/dist"
  check_sqlite_abi "$BUILT_APP/Contents/Resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node"
}

sign_app() {
  local app="$1"
  if security find-certificate -c "$SIGN_IDENTITY" >/dev/null 2>&1; then
    log "Signing with \"$SIGN_IDENTITY\""
    codesign --force --deep --timestamp=none --sign "$SIGN_IDENTITY" "$app" 2>/dev/null \
      || die "codesign with \"$SIGN_IDENTITY\" failed"
  else
    warn "no \"$SIGN_IDENTITY\" certificate; signing ad hoc. macOS will ask for mic and accessibility again after every install, and for the keychain item that encrypts API keys at launch (the app waits until you answer). Run scripts/local/setup-signing.sh once to fix that."
    codesign --force --deep --sign - "$app" 2>/dev/null || die "ad hoc codesign failed"
  fi
  codesign --verify --deep --strict "$app" || die "signature check failed for $app"
}

build_ref() {
  local sha="$1"
  check_node
  prepare_worktree "$sha"
  copy_oauth_env
  install_dependencies
  pack_app "$sha"
  sign_app "$BUILT_APP"
}

clone_app() {
  local src="$1" dest="$2"
  rm -rf "$dest"
  mkdir -p "$(dirname "$dest")"
  cp -cR "$src" "$dest" 2>/dev/null || ditto "$src" "$dest"
}
