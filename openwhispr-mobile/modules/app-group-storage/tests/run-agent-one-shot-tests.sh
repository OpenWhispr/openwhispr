#!/usr/bin/env bash
# Compiles the Foundation-only agent one-shot freshness check with its tests and runs them.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
build_dir="$(mktemp -d)"
trap 'rm -rf "$build_dir"' EXIT
swiftc -swift-version 5 -o "$build_dir/agent-one-shot-tests" \
  "$here/../ios/AgentOneShotFreshness.swift" \
  "$here/AgentOneShotFreshnessTests.swift"
"$build_dir/agent-one-shot-tests"
