#!/usr/bin/env node

const { buildMacosSwiftBinary } = require("./lib/build-macos-swift-binary");

buildMacosSwiftBinary({
  label: "meeting-chat",
  sourceName: "macos-meeting-chat.swift",
  binaryName: "macos-meeting-chat",
});
