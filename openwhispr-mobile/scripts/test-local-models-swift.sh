#!/bin/sh
# Compiles and runs Swift unit tests for ZipArchiveExtractor, CohereBsgzUnpacker, and
# CohereAudioPipeline directly on macOS without requiring an iOS simulator build.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

swiftc -swift-version 5 -parse-as-library -lz \
  "$ROOT/modules/parakeet-asr/ios/ZipArchiveExtractor.swift" \
  "$ROOT/modules/parakeet-asr/tests/ZipArchiveExtractorTests.swift" \
  -o "$TMP_DIR/zip-archive-extractor-tests"
"$TMP_DIR/zip-archive-extractor-tests"

swiftc -swift-version 5 -parse-as-library -lz \
  "$ROOT/modules/cohere-asr/ios/CohereBsgzUnpacker.swift" \
  "$ROOT/modules/cohere-asr/ios/CohereAudioPipeline.swift" \
  "$ROOT/modules/cohere-asr/tests/CohereSwiftTests.swift" \
  -o "$TMP_DIR/cohere-swift-tests"
"$TMP_DIR/cohere-swift-tests"
