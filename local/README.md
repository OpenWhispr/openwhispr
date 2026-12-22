# My OpenWhispr build

The app is built from the branch `chore/local-build-and-updates`. `main` on the fork mirrors the original project.

| Task | Command (from the repo folder) |
| --- | --- |
| Get the latest upstream commits and build | `powershell -ExecutionPolicy Bypass -File local\update.ps1` |
| Install the build that is waiting | `powershell -ExecutionPolicy Bypass -File local\install.ps1` |
| Install it even while the app is in use | `powershell -ExecutionPolicy Bypass -File local\install.ps1 -Force` |

- Updates are merged and built in `..\openwhispr-update`. The branch only moves if the build succeeds.
- The app's own auto-update is off (`isUpdaterSupported` in `src/updater.js`), so it can't replace your features with the official release.
- Adding a feature: make the change on this branch, commit it, then run `update.ps1` and `install.ps1`.
