# Changing the model list

Keep each change small: one model or one correction.

## Setup

Use Node 24. From the repository root:

```sh
npm ci --ignore-scripts              # once; the registry uses the app's dependencies
npm run model-registry:sync          # after every change here: updates the app's bundled copy
npm run model-registry:verify        # the bundled copy matches, and the catalog is valid
node --test "model-registry/test/*.test.cjs"
node model-registry/scripts/check-artifacts.cjs   # needs network
```

Commit the files `model-registry:sync` changes under `src/models/` with your change; the checks fail when they differ. To try it in the app, build it (`npm run local:smoke`): the app only ever uses the catalog it was built with.

## Adding a model

1. Add it to the matching file in `registry/` (see the README for which file holds what). `name` and `description` are required, in English.
2. Use an existing provider and its existing transport. A new provider, endpoint, request format or native engine needs an app change too.
   - A new provider goes at the end of its file and in `test/seed.json`. Providers can't be removed or reordered.
3. Local downloads need:
   - a `sha256` for every file, including a draft file if there is one;
   - for GGUF models, the full 40-character Hugging Face commit in `revision` (and `draftRevision`);
   - for Whisper or Parakeet, a download URL pinned to a commit, i.e. `/resolve/<commit>/`.
   `check-artifacts.cjs` checks these against the real files.
4. Files from a Hugging Face organisation not yet in `registry/trusted-publishers.json` need the organisation added there first, in its own change.

## Retiring or correcting a model

Never delete an entry. Set `"retired": true` and, when there is a successor in the same provider, `"replacement": "<id>"`. To hide an old model but keep it working for people already using it, set `"legacy": true`. The README explains how to correct a download URL or hash.

## When the app needs to change too

Some models need code in the app (a new reasoning control, a new adapter). Put both in one change: the data here, the code in the app, and the bundled copy from `npm run model-registry:sync`.

## Changing the catalog reader

`lib/schema.cjs` and `lib/registrySelection.js` are copied into the app as `src/models/registrySchema.cjs` and `src/models/registrySelection.js`. Change them here, then run `npm run model-registry:sync`.
