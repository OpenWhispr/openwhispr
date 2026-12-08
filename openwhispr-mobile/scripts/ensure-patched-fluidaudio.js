#!/usr/bin/env node
/**
 * Ensures a patched FluidAudio 0.18.5 checkout exists inside `<iosRoot>/.vendor/FluidAudio`.
 *
 * Why: OpenWhispr Ribbon 1 expands Parakeet TDT v3's 8,192-token vocabulary to 8,198 tokens
 * (blankId = 8198). Upstream FluidAudio 0.18.5 hardcodes `AsrModelVersion.v3.blankId` to 8192
 * and overwrites `config.tdtConfig.blankId` in `AsrManager.swift`, causing token 8192 to be
 * decoded as blank. Mirrors desktop's `scripts/build-macos-parakeet-coreml.js` patch.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const FLUIDAUDIO_REPO = 'https://github.com/FluidInference/FluidAudio.git';
const FLUIDAUDIO_TAG = '0.18.5';
const FLUIDAUDIO_REVISION = '84f3724aa6fd7b53cb90360270acdf0276665fb4';
const VENDOR_RELATIVE_PATH = '.vendor/FluidAudio';

const ASR_MANAGER_UNPATCHED = `        var workingConfig = config
        if config.tdtConfig.blankId != models.version.blankId {
            let adaptedTdtConfig = TdtConfig(
                includeTokenDuration: config.tdtConfig.includeTokenDuration,
                maxSymbolsPerStep: config.tdtConfig.maxSymbolsPerStep,
                durationBins: config.tdtConfig.durationBins,
                blankId: models.version.blankId,`;

const ASR_MANAGER_PATCHED = `        let modelBlankId = max(models.version.blankId, (models.vocabulary.keys.max() ?? -1) + 1)
        var workingConfig = config
        if config.tdtConfig.blankId != modelBlankId {
            let adaptedTdtConfig = TdtConfig(
                includeTokenDuration: config.tdtConfig.includeTokenDuration,
                maxSymbolsPerStep: config.tdtConfig.maxSymbolsPerStep,
                durationBins: config.tdtConfig.durationBins,
                blankId: modelBlankId,`;

function getGitRevision(dir) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : '';
}

function patchAsrManagerSource(src) {
  if (src.includes(ASR_MANAGER_PATCHED)) {
    return src;
  }
  if (!src.includes(ASR_MANAGER_UNPATCHED)) {
    throw new Error('Failed to locate blankId adaptation block in FluidAudio AsrManager.swift');
  }
  return src.replace(ASR_MANAGER_UNPATCHED, ASR_MANAGER_PATCHED);
}

function ensurePatchedFluidAudio(iosRoot) {
  const vendorDir = path.join(iosRoot, '.vendor', 'FluidAudio');
  const asrManagerPath = path.join(
    vendorDir,
    'Sources',
    'FluidAudio',
    'ASR',
    'Parakeet',
    'SlidingWindow',
    'TDT',
    'AsrManager.swift',
  );

  if (!fs.existsSync(asrManagerPath) || getGitRevision(vendorDir) !== FLUIDAUDIO_REVISION) {
    fs.rmSync(vendorDir, { recursive: true, force: true });
    fs.mkdirSync(vendorDir, { recursive: true });

    for (const args of [
      ['init', '-q'],
      ['remote', 'add', 'origin', FLUIDAUDIO_REPO],
      ['fetch', '--depth', '1', 'origin', FLUIDAUDIO_REVISION],
      ['checkout', '-q', 'FETCH_HEAD'],
    ]) {
      const step = spawnSync('git', args, { cwd: vendorDir, stdio: 'inherit' });
      if (step.status !== 0) {
        throw new Error(
          `[fluidaudio] Failed to fetch FluidAudio ${FLUIDAUDIO_TAG} (${args.join(' ')})`,
        );
      }
    }

    const fetchedRev = getGitRevision(vendorDir);
    if (fetchedRev !== FLUIDAUDIO_REVISION) {
      throw new Error(
        `[fluidaudio] FluidAudio ${FLUIDAUDIO_TAG} resolved to unexpected commit ${fetchedRev} (expected ${FLUIDAUDIO_REVISION})`,
      );
    }
  }

  const src = fs.readFileSync(asrManagerPath, 'utf8');
  const patched = patchAsrManagerSource(src);
  if (patched !== src) {
    fs.chmodSync(asrManagerPath, 0o644);
    fs.writeFileSync(asrManagerPath, patched, 'utf8');
  }
  return vendorDir;
}

if (require.main === module) {
  const iosRoot = process.argv[2] || path.resolve(__dirname, '..', 'ios');
  ensurePatchedFluidAudio(iosRoot);
}

module.exports = {
  FLUIDAUDIO_REPO,
  FLUIDAUDIO_TAG,
  FLUIDAUDIO_REVISION,
  VENDOR_RELATIVE_PATH,
  ASR_MANAGER_UNPATCHED,
  ASR_MANAGER_PATCHED,
  patchAsrManagerSource,
  ensurePatchedFluidAudio,
};
