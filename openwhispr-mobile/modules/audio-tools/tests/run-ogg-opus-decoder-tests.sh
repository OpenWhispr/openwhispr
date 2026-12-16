#!/bin/sh
# Compiles OggOpusDecoder.swift with its standalone round-trip test runner and runs it.
set -eu
MODULE_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$(mktemp -d)"
trap 'rm -rf "$OUT_DIR"' EXIT
swiftc -swift-version 6 -warnings-as-errors -parse-as-library -o "$OUT_DIR/ogg-opus-tests" \
  "$MODULE_DIR/ios/OggOpusDecoder.swift" \
  "$MODULE_DIR/tests/OggOpusDecoderTests.swift"
"$OUT_DIR/ogg-opus-tests"
