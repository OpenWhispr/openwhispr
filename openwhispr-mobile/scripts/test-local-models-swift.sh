#!/bin/sh
# Compiles and runs Swift unit tests for ZipArchiveExtractor and FastModelDownloader directly on
# macOS without requiring an iOS simulator build.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
OUT="$TMP_DIR/local-models-swift-tests"
swiftc -swift-version 5 -parse-as-library -lz \
  "$ROOT/modules/parakeet-asr/ios/ZipArchiveExtractor.swift" \
  "$ROOT/modules/parakeet-asr/tests/ZipArchiveExtractorTests.swift" \
  -o "$OUT"
"$OUT"

DL_OUT="$TMP_DIR/fast-model-downloader-tests"
swiftc -swift-version 5 -parse-as-library \
  "$ROOT/modules/parakeet-asr/ios/FastModelDownloader.swift" \
  "$ROOT/modules/parakeet-asr/tests/FastModelDownloaderTests.swift" \
  -o "$DL_OUT"
"$DL_OUT"
