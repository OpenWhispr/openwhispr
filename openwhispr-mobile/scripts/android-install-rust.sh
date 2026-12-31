#!/usr/bin/env bash
# Installs Rust for TinyASR on an EAS build machine (Linux x86_64), which has none.
# scripts/build-android-speech.py finds it in ~/.cargo/bin, so no PATH change has to reach the Gradle step.
set -euo pipefail
# `eas build --local` runs on a developer's computer, which keeps its own Rust.
if [ "${EAS_BUILD_RUNNER:-}" = "local-build-plugin" ]; then exit 0; fi
RUSTUP_VERSION=1.29.4
RUSTUP_SHA256=dd881cd289f588cae10e098b675fe77e2dc66cba7246a2ef2381f33a0f363c13
RUST_VERSION=1.92.0

directory="$(mktemp -d)"
trap 'rm -rf "$directory"' EXIT
curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location --retry 3 --output "$directory/rustup-init" \
  "https://static.rust-lang.org/rustup/archive/$RUSTUP_VERSION/x86_64-unknown-linux-gnu/rustup-init"
echo "$RUSTUP_SHA256  $directory/rustup-init" | sha256sum --check --quiet
chmod +x "$directory/rustup-init"
"$directory/rustup-init" -y --no-modify-path --profile minimal \
  --default-toolchain "$RUST_VERSION" --target aarch64-linux-android
