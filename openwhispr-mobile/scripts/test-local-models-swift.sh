#!/bin/sh
# Compiles and runs Swift unit tests for ZipArchiveExtractor, CohereBsgzUnpacker, and
# CohereAudioPipeline directly on macOS without requiring an iOS simulator build.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
OUT="$TMP_DIR/local-models-swift-tests"
swiftc -swift-version 5 -parse-as-library -lz \
  "$ROOT/modules/parakeet-asr/ios/ZipArchiveExtractor.swift" \
  "$ROOT/modules/cohere-asr/ios/CohereBsgzUnpacker.swift" \
  "$ROOT/modules/cohere-asr/ios/CohereAudioPipeline.swift" \
  "$ROOT/modules/cohere-asr/tests/LocalModelsSwiftTests.swift" \
  -o "$OUT"
"$OUT"
