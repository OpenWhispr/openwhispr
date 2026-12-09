#!/usr/bin/env node
/**
 * Ensures a patched FluidAudio 0.18.5 checkout exists inside `<iosRoot>/.vendor/FluidAudio`.
 *
 * Why: OpenWhispr Ribbon 1 expands Parakeet TDT v3's 8,192-token vocabulary to 8,198 tokens
 * (blankId = 8198). Upstream FluidAudio 0.18.5 hardcodes `AsrModelVersion.v3.blankId` to 8192
 * and overwrites `config.tdtConfig.blankId` in `AsrManager.swift`, causing token 8192 to be
 * decoded as blank. The patch keeps a larger blank ID the caller configured for a v3-family
 * model, which only the Ribbon 1 wrappers do; every other model decodes exactly as upstream.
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

const ASR_MANAGER_PATCHED = `        let modelBlankId =
            models.version.isV3Family && config.tdtConfig.blankId > models.version.blankId
            ? config.tdtConfig.blankId : models.version.blankId
        var workingConfig = config
        if config.tdtConfig.blankId != modelBlankId {
            let adaptedTdtConfig = TdtConfig(
                includeTokenDuration: config.tdtConfig.includeTokenDuration,
                maxSymbolsPerStep: config.tdtConfig.maxSymbolsPerStep,
                durationBins: config.tdtConfig.durationBins,
                blankId: modelBlankId,`;

function getGitRevision(dir) {
  const gitDir = path.join(dir, '.git');
  if (!fs.existsSync(gitDir)) {
    return '';
  }
  const res = spawnSync('git', ['--git-dir', gitDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : '';
}

function asrManagerFilePath(rootDir) {
  return path.join(
    rootDir,
    'Sources',
    'FluidAudio',
    'ASR',
    'Parakeet',
    'SlidingWindow',
    'TDT',
    'AsrManager.swift',
  );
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

function applyPatchAt(rootDir) {
  const asrManagerPath = asrManagerFilePath(rootDir);
  const src = fs.readFileSync(asrManagerPath, 'utf8');
  fs.chmodSync(asrManagerPath, 0o644);
  fs.writeFileSync(asrManagerPath, patchAsrManagerSource(src), 'utf8');
}

function ensurePatchedFluidAudio(iosRoot) {
  const vendorDir = path.join(iosRoot, VENDOR_RELATIVE_PATH);
  const asrManagerPath = asrManagerFilePath(vendorDir);

  // A checkout carrying any other patch text (an earlier version of this script) is fetched again.
  if (
    fs.existsSync(asrManagerPath) &&
    getGitRevision(vendorDir) === FLUIDAUDIO_REVISION &&
    fs.readFileSync(asrManagerPath, 'utf8').includes(ASR_MANAGER_PATCHED)
  ) {
    return vendorDir;
  }

  fs.mkdirSync(path.dirname(vendorDir), { recursive: true });
  const tmpDir = `${vendorDir}.tmp-${process.pid}`;
  const backupDir = `${vendorDir}.bak-${process.pid}`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(backupDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    for (const args of [
      ['init', '-q'],
      ['remote', 'add', 'origin', FLUIDAUDIO_REPO],
      ['fetch', '--depth', '1', 'origin', FLUIDAUDIO_REVISION],
      ['checkout', '-q', 'FETCH_HEAD'],
    ]) {
      const step = spawnSync('git', args, { cwd: tmpDir, stdio: 'inherit' });
      if (step.status !== 0) {
        throw new Error(
          `[fluidaudio] Failed to fetch FluidAudio ${FLUIDAUDIO_TAG} (${args.join(' ')})`,
        );
      }
    }

    const fetchedRev = getGitRevision(tmpDir);
    if (fetchedRev !== FLUIDAUDIO_REVISION) {
      throw new Error(
        `[fluidaudio] FluidAudio ${FLUIDAUDIO_TAG} resolved to unexpected commit ${fetchedRev} (expected ${FLUIDAUDIO_REVISION})`,
      );
    }

    applyPatchAt(tmpDir);

    const hadExisting = fs.existsSync(vendorDir);
    if (hadExisting) {
      fs.renameSync(vendorDir, backupDir);
    }
    try {
      fs.renameSync(tmpDir, vendorDir);
    } catch (swapErr) {
      if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(vendorDir)) {
        fs.renameSync(backupDir, vendorDir);
      }
      throw swapErr;
    }
    if (hadExisting) {
      fs.rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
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
