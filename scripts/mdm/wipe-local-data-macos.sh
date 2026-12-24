#!/bin/bash
# Removes OpenWhispr's local data from a Mac being offboarded (#3323).
# Intended for MDM tools running as root (Jamf, Kandji, Intune). Quits OpenWhispr first; a
# home where it is still running after 10 seconds is skipped (exit 1), so re-run the script.
#
#   wipe-local-data-macos.sh [--include-models] [home ...]
#
# Covers every home under /Users with OpenWhispr data unless homes are named.
# Models stay unless --include-models is passed. Audit logs and wipe records stay.
# See docs/mdm-local-data-wipe.md.

set -eo pipefail

# Kept in sync with src/helpers/localDataWipe.js (verified by tests).
kept_user_data=(audit meeting-audit-session.json meeting-audit-session.json.tmp local-data-wipe.json local-data-wipe.json.tmp globe-preference-state.json)
model_user_data=(installed-models.json)
model_cache=(whisper-models parakeet-models diarization-models models whisper-vad voice-models embedding-models)
temp_prefixes=(ow- openwhispr- whisper-input- whisper-output- parakeet- enterprise-buffer- enterprise-chunks- kwin-active-class-)
data_folder="Library/Application Support/open-whispr"

# Jamf Pro passes mount point, computer name, and user name in $1-$3.
if [[ "${1-}" == / && $# -ge 3 ]]; then shift 3; fi

include_models=false
homes=()
for arg in "$@"; do
  case "$arg" in
    "") ;;
    --include-models) include_models=true ;;
    *)
      while [[ "$arg" == */ && "$arg" != / ]]; do arg="${arg%/}"; done
      [[ -d "$arg" && ! -L "$arg" ]] || { echo "No such home directory: $arg" >&2; exit 1; }
      homes+=("$arg")
      ;;
  esac
done

if [[ ${#homes[@]} -eq 0 ]]; then
  for home in /Users/*; do
    [[ -d "$home/$data_folder" && ! -L "$home" ]] && homes+=("$home")
  done
fi

if [[ "$(uname -s)" == Darwin ]]; then
  stat_uid() { stat -f '%u' "$1" 2>/dev/null || true; }
  stat_user() { stat -f '%Su' "$1" 2>/dev/null || true; }
else
  stat_uid() { stat -c '%u' "$1" 2>/dev/null || true; }
  stat_user() { stat -c '%U' "$1" 2>/dev/null || true; }
fi

in_list() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    [[ "$item" == "$needle" ]] && return 0
  done
  return 1
}

matches_temp_prefix() {
  local name="$1" prefix
  for prefix in "${temp_prefixes[@]}"; do
    [[ "$name" == "$prefix"* ]] && return 0
  done
  return 1
}

failed=0
home_failed=0
home_touched=false
run_as=""

mark_home_failed() {
  failed=1
  home_failed=1
}

# Run per-home removals as the home's owner when invoked as root, so a live
# user swapping a symlink mid-run can never redirect root into another user's files.
as_owner() {
  if [[ -n "$run_as" ]]; then
    sudo -H -u "$run_as" "$@"
  else
    "$@"
  fi
}

# Ensures no intermediate segment under $base is a symlink before touching its children.
check_safe_ancestors() {
  local cur="$1"
  shift
  local seg
  for seg in "$@"; do
    cur="$cur/$seg"
    if [[ -L "$cur" ]]; then
      echo "Skipping symlink path: $cur" >&2
      mark_home_failed
      return 1
    fi
    [[ -e "$cur" ]] || return 0
  done
  return 0
}

remove_in_dir() {
  local dir="$1" name="$2" expected_root="${3-}"
  if ! (
    cd -P "$dir" 2>/dev/null || exit 1
    real_dir="$(/bin/pwd -P)"
    if [[ -n "$expected_root" && "$real_dir" != "$expected_root" && "$real_dir" != "$expected_root"/* ]]; then
      exit 1
    fi
    as_owner rm -rf -- "./$name"
  ); then
    echo "Failed to remove: $dir/$name" >&2
    mark_home_failed
    return 1
  fi
  home_touched=true
  return 0
}

clean_directory_entries() {
  local dir="$1" home_real="$2"
  shift 2
  local keep=("$@")
  [[ -e "$dir" || -L "$dir" ]] || return 0
  if [[ -L "$dir" || ! -d "$dir" ]]; then
    echo "Skipping non-directory or symlink: $dir" >&2
    mark_home_failed
    return 0
  fi
  # Enter the directory once so swapping $dir for a symlink mid-loop cannot redirect removals.
  local status=0
  (
    # A folder that can't be listed would pass for an empty one.
    if ! { cd -P "$dir" && ls -A . >/dev/null; } 2>/dev/null; then
      echo "Cannot read: $dir" >&2
      exit 1
    fi
    real_dir="$(/bin/pwd -P)"
    if [[ "$real_dir" != "$home_real" && "$real_dir" != "$home_real"/* ]]; then
      echo "Skipping folder outside the home: $dir" >&2
      exit 1
    fi
    shopt -s dotglob nullglob
    local rc=0 removed=0 entry name
    for entry in ./*; do
      name="${entry#./}"
      if in_list "$name" "${keep[@]}"; then continue; fi
      if as_owner rm -rf -- "./$name"; then
        removed=1
      else
        echo "Failed to remove: $dir/$name" >&2
        rc=1
      fi
    done
    shopt -u dotglob nullglob
    if [[ "$rc" -ne 0 ]]; then exit 1; fi
    if [[ "$removed" -eq 1 ]]; then exit 0; fi
    exit 2
  ) || status=$?
  if [[ "$status" -eq 0 ]]; then
    home_touched=true
  elif [[ "$status" -eq 1 ]]; then
    mark_home_failed
  fi
}

clean_temp_dir() {
  local dir="$1" owner_uid="$2"
  [[ -n "$owner_uid" && -n "$dir" ]] || return 0
  [[ -e "$dir" || -L "$dir" ]] || return 0
  if [[ -L "$dir" || ! -d "$dir" ]]; then
    echo "Skipping non-directory or symlink: $dir" >&2
    mark_home_failed
    return 0
  fi
  if ! ls -A "$dir" >/dev/null 2>&1; then
    echo "Cannot read: $dir" >&2
    mark_home_failed
    return 0
  fi
  local entry name uid
  shopt -s dotglob nullglob
  for entry in "$dir"/*; do
    name="${entry##*/}"
    matches_temp_prefix "$name" || continue
    uid="$(stat_uid "$entry")"
    [[ "$uid" != "$owner_uid" ]] && continue
    remove_in_dir "$dir" "$name" || true
  done
  shopt -u dotglob nullglob
}

# On macOS, /tmp is a symlink to /private/tmp. OPENWHISPR_WIPE_SYS_TMP lets tests stay hermetic.
if [[ -n "${OPENWHISPR_WIPE_SYS_TMP+x}" ]]; then
  sys_tmp="${OPENWHISPR_WIPE_SYS_TMP%/}"
elif [[ -d "/private/tmp" && ! -L "/private/tmp" ]]; then
  sys_tmp="/private/tmp"
else
  sys_tmp="/tmp"
fi

for home in "${homes[@]}"; do
  home_failed=0
  home_touched=false
  run_as=""

  owner_uid="$(stat_uid "$home")"
  owner_user="$(stat_user "$home")"

  if [[ $EUID -eq 0 && ( -z "$owner_uid" || "$owner_uid" == "0" ) ]]; then
    echo "Skipping root-owned or unreadable home: $home" >&2
    mark_home_failed
    continue
  fi

  if [[ $EUID -eq 0 && -n "$owner_user" && "$owner_user" != "root" ]]; then
    if [[ "$(id -u "$owner_user" 2>/dev/null || true)" == "$owner_uid" ]]; then
      run_as="$owner_user"
    fi
  fi

  home_real="$(cd -P "$home" 2>/dev/null && /bin/pwd -P || true)"
  if [[ -z "$home_real" ]]; then
    echo "Cannot access home: $home" >&2
    mark_home_failed
    continue
  fi

  if [[ -n "$owner_uid" ]] && pkill -u "$owner_uid" -x "OpenWhispr" 2>/dev/null; then
    i=0
    while pgrep -u "$owner_uid" -x "OpenWhispr" >/dev/null 2>&1; do
      if [[ $i -ge 50 ]]; then
        # It would write its data back after the wipe.
        echo "Skipping $home: OpenWhispr is still running" >&2
        mark_home_failed
        continue 2
      fi
      sleep 0.2
      i=$((i + 1))
    done
  fi

  user_keep=("${kept_user_data[@]}")
  cache_keep=()
  if [[ "$include_models" != true ]]; then
    user_keep+=("${model_user_data[@]}")
    cache_keep+=("${model_cache[@]}")
  fi

  if check_safe_ancestors "$home" "Library" "Application Support"; then
    clean_directory_entries "$home/$data_folder" "$home_real" "${user_keep[@]}"
  fi
  if check_safe_ancestors "$home" ".cache"; then
    clean_directory_entries "$home/.cache/openwhispr" "$home_real" "${cache_keep[@]}"
  fi
  if check_safe_ancestors "$home" ".openwhispr"; then
    for cli_file in cli-bridge.json cli-config.json; do
      if [[ -e "$home/.openwhispr/$cli_file" || -L "$home/.openwhispr/$cli_file" ]]; then
        remove_in_dir "$home/.openwhispr" "$cli_file" "$home_real" || true
      fi
    done
  fi

  clean_temp_dir "$sys_tmp" "$owner_uid"
  user_tmp=""
  if [[ -n "$run_as" ]]; then
    user_tmp="$(sudo -H -u "$run_as" getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
    user_tmp="${user_tmp%/}"
    if [[ -n "$user_tmp" && "$user_tmp" != "$sys_tmp" ]]; then
      clean_temp_dir "$user_tmp" "$owner_uid"
    fi
  fi
  if [[ -n "${TMPDIR-}" ]]; then
    env_tmp="${TMPDIR%/}"
    if [[ "$env_tmp" != "/tmp" && "$env_tmp" != "$sys_tmp" && "$env_tmp" != "$user_tmp" ]]; then
      clean_temp_dir "$env_tmp" "$owner_uid"
    fi
  fi

  # Delete the OS keychain master key if the user's login keychain is accessible.
  if command -v security >/dev/null 2>&1 && check_safe_ancestors "$home" "Library" "Keychains"; then
    keychain=""
    for candidate in "$home/Library/Keychains/login.keychain-db" "$home/Library/Keychains/login.keychain"; do
      if [[ -f "$candidate" && ! -L "$candidate" ]]; then
        keychain="$candidate"
        break
      fi
    done
    if [[ -n "$run_as" && -n "$keychain" ]]; then
      sudo -H -u "$run_as" security delete-generic-password -s OpenWhispr -a secrets-master-key "$keychain" </dev/null >/dev/null 2>&1 || true
    elif [[ $EUID -ne 0 ]]; then
      if [[ -n "$keychain" ]]; then
        security delete-generic-password -s OpenWhispr -a secrets-master-key "$keychain" </dev/null >/dev/null 2>&1 || true
      elif [[ "$home" == "${HOME%/}" ]]; then
        security delete-generic-password -s OpenWhispr -a secrets-master-key </dev/null >/dev/null 2>&1 || true
      fi
    fi
  fi

  if [[ "$home_touched" == true && "$home_failed" -eq 0 ]]; then
    echo "Cleaned OpenWhispr local data in $home"
  fi
done

exit "$failed"
