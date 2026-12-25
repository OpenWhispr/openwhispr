#!/bin/sh
# Compiles SilenceChunker.swift with its standalone test runner and runs it.
set -eu
MODULE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$(mktemp -d)"
trap 'rm -rf "$OUT_DIR"' EXIT
swiftc -swift-version 6 -warnings-as-errors -parse-as-library -O -o "$OUT_DIR/silence-chunker-tests" \
  "$MODULE_DIR/ios/SilenceChunker.swift" \
  "$MODULE_DIR/tests/SilenceChunkerTests.swift"
"$OUT_DIR/silence-chunker-tests"
