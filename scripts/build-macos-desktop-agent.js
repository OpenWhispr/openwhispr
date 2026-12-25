#!/usr/bin/env node

const { buildMacosSwiftBinary } = require("./lib/build-macos-swift-binary");

buildMacosSwiftBinary({
  label: "macos-desktop-agent",
  sourceName: "macos-desktop-agent.swift",
  binaryName: "macos-desktop-agent",
  minMacosVersion: "13.0",
  frameworks: [
    "AppKit",
    "ApplicationServices",
    "Carbon",
    "CoreGraphics",
    "CoreMedia",
    "CoreVideo",
    "Foundation",
    "ImageIO",
    "ScreenCaptureKit",
  ],
});
