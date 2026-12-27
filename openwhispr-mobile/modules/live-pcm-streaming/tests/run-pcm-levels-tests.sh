#!/bin/sh
# Compiles the Foundation-only PCM level helper with the test executable and runs it.
set -eu
MODULE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$(mktemp -d)"
trap 'rm -rf "$OUT_DIR"' EXIT
swiftc -swift-version 5 -o "$OUT_DIR/tests" \
  "$MODULE_DIR/ios/PcmLevels.swift" \
  "$MODULE_DIR/tests/PcmLevelsTests.swift"
"$OUT_DIR/tests"
