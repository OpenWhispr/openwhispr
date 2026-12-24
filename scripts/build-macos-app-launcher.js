#!/usr/bin/env node

const { buildMacosSwiftBinary } = require("./lib/build-macos-swift-binary");

buildMacosSwiftBinary({
  label: "app-launcher",
  sourceName: "macos-app-launcher.swift",
  binaryName: "macos-app-launcher",
  frameworks: ["AppKit", "Foundation"],
});
