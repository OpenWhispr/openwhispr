# LocalWhispr model registry

The list of models LocalWhispr offers, kept as reviewed data in this folder. The app bundles it at build time and never fetches a newer list, so a change here reaches the app with the next build. Provider integrations and native engines ship in the app, so some models need app code as well; that code goes in the same change (see [CONTRIBUTING.md](CONTRIBUTING.md)).

The registry started as OpenWhispr's, which signed and published it to installed apps. LocalWhispr keeps the data and its checks and dropped the publishing.

## Files

- `registry/cloud-providers.json`: reasoning models for the existing cloud providers.
- `registry/transcription-providers.json`: transcription models and their streaming flag.
- `registry/enterprise-providers.json`: suggested models for Bedrock, Azure and Vertex, independent of tenant deployments.
- `registry/local-gguf.json`: local reasoning models and optional draft models.
- `registry/whisper.json` / `registry/parakeet.json`: local transcription models.
- `registry/legacy.json`: preserved compatibility data, not editable.
- `registry/trusted-publishers.json`: Hugging Face organisations allowed to supply files.
- `test/seed.json`: the oldest catalog the checks compare against (the floor every catalog must keep).
- `../src/models/`: the copy the app bundles, generated from this folder by `npm run model-registry:sync` at the repository root. The checks fail when it differs.

## A model's lifecycle

| State | How | What the app does |
|---|---|---|
| Active | default | Listed and usable. |
| Legacy | `"legacy": true` | Still works. Hidden from pickers unless it is the user's current choice or, for a local model, still downloaded. Can be set and cleared. |
| Retired | `"retired": true`, optional `"replacement": "<id>"` | No longer works (the provider shut it down, or a file was withdrawn). Never listed. Selections move to the replacement, or the provider default, and the user is told. One way only. |

Models are never deleted: retire them, so a saved selection learns what happened. `minAppVersion` hides a model from a build too old to use it.

Each provider names its `defaultModel`, which must be active. List order is display order only.

## Correcting a model

Names, descriptions, lifecycle flags, defaults and order can change freely.

A downloadable file is located by its URL or Hugging Face revision and proven by its SHA-256. Change one at a time, so the other still vouches for the bytes:

- **Move a file** (for example, a repository is renamed) while keeping its `sha256`. Moves to Hugging Face must be pinned to a 40-character commit.
- **Fix a wrong `sha256`** while the file stays at the same pinned revision.
- **Changing both** means it is a different file: add it under a new model ID and retire the old one.

A file without a hash can be given one first, then moved. File name, folder, engine type, quantization and context length identify the artifact and cannot change.

Request settings (`tokenParam`, `supportsTemperature`, `supportsThinking`, `disableThinking`, `supportsVision`, `supportsTools`, `reasoningEffort`, `thinkingFloor`, `thinkingOff`) can change, but a wrong one breaks every request: check each one against the provider's documentation.

## Checks

`npm run model-registry:verify` (part of `npm run quality-check`) checks that the app's bundled copy equals this folder and that the catalog is valid against `test/seed.json`. `npm test` runs this folder's tests with the app's.

`node model-registry/scripts/check-artifacts.cjs [ref]` is an online check to run by hand before committing a change that adds or moves a download: every download new or changed since `ref` (default `origin/main`) exists at its source with the declared hash and size. GGUF files must start with the GGUF header, and Hugging Face files must come from a trusted publisher.

## How the app reads the catalog

At launch the app reads its bundled copy through `acceptCatalog` (`lib/schema.cjs`), keeps models the user already downloaded even if their entry is gone, and refuses downloads from publishers not in `registry/trusted-publishers.json`. Provider endpoints and membership always come from the app.
