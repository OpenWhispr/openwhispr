# Android EAS builds

Run Android EAS commands from `openwhispr-mobile` with Node 24:

```sh
node scripts/eas-android.mjs build --profile android-production --non-interactive
```

`android-production` is the Android release profile: the production package, Play signing and a store AAB. It was called `android-play-test` until 27 November 2026, so older notes and receipts use that name; its update channel was renamed with it. It still reads its keys from the EAS `preview` environment, which holds the Android RevenueCat and Superwall keys.

The command uses EAS CLI 25.1.1 and selects Android. Use `android-billing-test` when that separate billing environment is intended. The existing EAS profiles, signing credentials and update channels still control the build. Building does not submit a release unless an explicit EAS submission option is supplied.

Release builds run R8, which removes unused code, optimizes it and renames classes. `plugins/android-r8` turns the optimization step on and pins an Android Gradle Plugin whose scores Google Play can read and a patched R8. The scores are in the AAB, in `BUNDLE-METADATA/com.android.tools/r8.json`, as the percentage that is **not** covered: Play wants each `no…Percentage` at 75 or below. Code that is only reached by reflection can break in a release build alone, so test a library update on a release build and add any keep rule to `modules/android-dictation/android/consumer-rules.pro`. The AAB carries the mapping file that Play uses to show readable crash names, and the build also uploads it to Sentry beside the JS source map. `SENTRY_ALLOW_FAILURE` in `android-production` lets a build finish when either upload fails, for example because Sentry is down or the token has expired. The failure is then only in the build log, so search it for `sentry` if Sentry shows renamed classes.

The `eas-build-pre-install` hook runs before the npm install on the build machine. For Android it installs CMake and, with `scripts/android-install-rust.sh`, a fixed Rust version for [TinyASR](tinyasr.md). `export` in a hook does not reach later steps, so `build-android-speech.py` looks for cargo in `~/.cargo/bin` itself. With `--local` the hook does not install Rust: install it as in [tinyasr.md](tinyasr.md).

To inspect the archive without starting a remote build:

```sh
node scripts/eas-android.mjs build:inspect --profile android-production --stage archive --output /absolute/path/android-archive
```

EAS archive inspection still uses the CLI's normal authentication/configuration flow. Output paths are resolved from the directory where the command is invoked. Local builds keep their default artifacts in that invoking directory; explicit local artifact and working-directory environment paths are resolved there too. Other EAS options pass through; omit `--platform`/`-p`, and keep short options separate from their values.

The Android archive rules live in `config/easignore.android`. The command copies the current working tree, including local dependencies and configuration inputs, into a temporary Git clone outside the checkout. It uses copy-on-write where the filesystem supports it, preserves the source commit/index and adds `.easignore` only inside that clone. EAS then applies the same mobile-only archive rules, including the five licensed fonts. Fetch those fonts through the existing `npm run download:brand-fonts` step before a build that requires them.

The command removes its temporary clone after success, failure or a handled interruption. On macOS/Linux it stops the CLI's process group, escalating after five seconds if needed. An uncatchable termination such as `SIGKILL` or a machine crash may leave an `android-eas-stage-*` directory in the operating system's temporary directory. Check that its build process has stopped before removing such a directory. CLI changes made inside the clone, such as local version-file edits, remain inside that temporary snapshot; remote version increments still use the existing EAS configuration.

Use the ordinary EAS command for iOS. There is no repository-root `.easignore`, so iOS uses the upstream `.gitignore` archive rules. Calling EAS directly for Android also uses those default rules; use this Android command to retain the smaller Android archive and font inclusion.

Run the command's local tests without contacting EAS:

```sh
node --test scripts/__tests__/eas-android.test.mjs
```

The tests use synthetic project/configuration files and a fake CLI. Actual EAS archive-copy equivalence is verified separately; these tests do not establish cloud signing, native-build or physical-device acceptance. The Windows launch/termination branches require Windows-host verification.
