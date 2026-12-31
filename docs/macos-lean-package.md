# Optional lean macOS package

Use the default build for people who regularly use semantic search. The lean profile reduces the installed app size before Qdrant first runs. It keeps yt-dlp and all other features bundled as usual. Neither profile downloads executable code to activate Qdrant.

1. Build and sign the full app as usual. Keep a copy of that signed app outside the build output directory.
2. From the same checkout, run the corresponding architecture build with the following environment. Use `build:mac:x64` with an Intel source build for x64.

```sh
OPENWHISPR_MAC_PROFILE=lean \
OPENWHISPR_SIGNED_MAC_APP="/absolute/path/to/full/OpenWhispr.app" \
npm run build:mac:arm64
```

The packaging hook verifies the app's identifier and version, the helper architecture, and the Developer ID signatures and team on both. The normal release signing and notarization steps still apply. Omit both variables for the default full build.

## Disk and startup tradeoff

On the local arm64 Qdrant fixture, Zstandard reduced 74.5 MiB to 24.2 MiB. The app saved 50.3 MiB before first use. Once semantic search activates, the local executable cache at `~/.cache/openwhispr/qdrant-data/bin/` adds 74.5 MiB. Total disk use is then about 24.2 MiB higher than a full install. The DMG and ZIP already compress binaries, so these figures describe the installed app.

Ten warm-filesystem trials on one Mac in Electron 43.8.3's Node mode took 266–632 ms for extraction and verification and 138–434 ms to verify a cached copy. The app verifies the binary against a SHA-256 digest from the signed bundle on each Qdrant launch. If the cache is damaged, the app rebuilds it offline. If verification fails, semantic search falls back to keyword search.
