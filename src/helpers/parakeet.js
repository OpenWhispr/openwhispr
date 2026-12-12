const { canLaunchSpeechDecoder } = require("../utils/serverUtils");
const {
  runLocalModelOperation,
  isLocalModelPolicyRefusal,
  assertLocalModelOperation,
  localModelOperationSignal,
  bindLocalModelDownload,
} = require("./localModelPolicyGate");
const { EventEmitter } = require("node:events");
const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const debugLogger = require("./debugLogger");
const { listSpeechModelInventory } = require("./localTranscriptionModels");
const { runSystemTar } = require("./systemTar");
const { removeExtractDir, resetExtractDir } = require("./extractDirReset");
const {
  downloadFile,
  verifyFileSha256,
  fetchJson,
  createDownloadSignal,
  createDownloadInProgressError,
  cleanupStaleDownloads,
  checkDiskSpace,
} = require("./downloadUtils");
const { validateModelArchive, extractModelArchive } = require("./modelArchiveIntegrity");
const ParakeetServerManager = require("./parakeetServer");
const {
  INSTALL_RECEIPT_FILE,
  DESKTOP_ONNX_MODEL_UPGRADES,
  isAppleSiliconMac,
  getCoreMlModelSpec,
  getCoreMlModelDir,
  needsCoreMlBundleUpgrade,
  readInstalledOnnxSha256,
} = require("./parakeetCoreMlCatalog");
const { downloadCoreMlModel, swapDirectoryAtomically } = require("./parakeetCoreMlDownloader");
const {
  rememberInstalledModel,
  forgetInstalledModels,
  pruneInstalledModels,
} = require("./installedModels");
const { getModelsDirForService, isModelFileReadable } = require("./modelDirUtils");
const { assertParakeetSupported, getParakeetCapability } = require("./parakeetCapability");
const { parakeetDownloadSpace } = require("../models/parakeetDownload.ts");

const {
  registryData: modelRegistryData,
  getRunnableSpeechModel,
} = require("../models/registryData.js");
const {
  getModelRuntime,
  getRequiredModelFiles,
  getModelType,
  isSherpaLocalProvider,
} = require("./parakeetModelInfo");
const { installBundle, discardStaging, stagedBytes } = require("./qwen3AsrBundle");
const cohereOnnxBundle = require("./cohereOnnxBundle");

// Room a download reserves: the archive plus its unpacked model while both exist.
const PARAKEET_DISK_SPACE_FACTOR = 2.5;

function getParakeetModelConfig(modelName) {
  const modelInfo = modelRegistryData.parakeetModels[modelName];
  if (!modelInfo) return null;
  const upgrade =
    DESKTOP_ONNX_MODEL_UPGRADES?.[modelName]?.replacesDownloadUrl === modelInfo.downloadUrl
      ? DESKTOP_ONNX_MODEL_UPGRADES[modelName]
      : null;
  const expectedSizeBytes = upgrade?.expectedSizeBytes ?? modelInfo.expectedSizeBytes;
  return {
    url: upgrade?.downloadUrl ?? modelInfo.downloadUrl,
    sha256: upgrade?.sha256 ?? modelInfo.sha256,
    manifestUrl: upgrade?.manifestUrl ?? modelInfo.manifestUrl,
    size: expectedSizeBytes || modelInfo.sizeMb * 1_000_000,
    expectedSizeBytes,
    language: modelInfo.language,
    supportedLanguages: modelInfo.supportedLanguages || [],
    extractDir: upgrade?.extractDir ?? modelInfo.extractDir,
    manifestArtifact: upgrade?.manifestArtifact ?? null,
    hasDesktopUpgrade: Boolean(upgrade),
  };
}

function getValidModelNames() {
  return Object.keys(modelRegistryData.parakeetModels);
}

function resolveFailedOnnxGpuBackends(value) {
  return String(value || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

class ParakeetManager extends EventEmitter {
  constructor() {
    super();
    this.currentDownloadProcess = null;
    this.backgroundUpgradeProcess = null;
    this.isInitialized = false;
    this.serverManager = new ParakeetServerManager();
    this._onnxCudaManager = null;
    this._sessionOnnxGpuFailures = new Map();
    this.serverManager.setOnnxGpuOptionsResolver?.(() => this.resolveOnnxGpuStartOptions());
    this.serverManager.cohereOnnxServer?.on?.(
      "onnx-gpu-fallback",
      ({ backend, proven, reason } = {}) => {
        if (proven && backend) {
          this._sessionOnnxGpuFailures.set(backend, reason || null);
        }
      }
    );
  }

  setOnnxGpuManager(onnxCudaManager) {
    this._onnxCudaManager = onnxCudaManager || null;
  }

  getFailedOnnxGpuBackends() {
    return [
      ...new Set([
        ...resolveFailedOnnxGpuBackends(process.env.ONNX_GPU_FAILED),
        ...this._sessionOnnxGpuFailures.keys(),
      ]),
    ];
  }

  getSessionOnnxGpuFailureReason(backend) {
    return this._sessionOnnxGpuFailures.get(backend) ?? null;
  }

  forgetSessionOnnxGpuFailures(backend) {
    if (backend) this._sessionOnnxGpuFailures.delete(backend);
    else this._sessionOnnxGpuFailures.clear();
  }

  resolveOnnxGpuStartOptions() {
    const failed = this.getFailedOnnxGpuBackends();

    const cudaEnabled = (process.env.ONNX_CUDA_ENABLED || "").toLowerCase() !== "false";
    const cudaLibDir = this._onnxCudaManager?.getCudaLibDir?.() || null;
    if (cudaEnabled && !failed.includes("cuda") && cudaLibDir) {
      return {
        provider: "cuda",
        cudaLibDir,
        gpuUuid: process.env.TRANSCRIPTION_GPU_UUID || null,
      };
    }

    const dmlEnabled = (process.env.ONNX_DML_ENABLED || "").toLowerCase() === "true";
    const dmlBundled = !!this._onnxCudaManager?.isDirectMlBundled?.();
    if (dmlEnabled && !failed.includes("dml") && dmlBundled) {
      return {
        provider: "dml",
        cudaLibDir: null,
        gpuUuid: null,
      };
    }

    return { provider: "cpu", cudaLibDir: null, gpuUuid: null };
  }

  resolveOnnxGpuPackInUse() {
    const { provider } = this.resolveOnnxGpuStartOptions();
    if (provider === "cuda") return "cuda";
    if (provider === "dml") return "dml";
    const failed = this.getFailedOnnxGpuBackends();
    const cudaEnabled = (process.env.ONNX_CUDA_ENABLED || "").toLowerCase() !== "false";
    if (cudaEnabled && failed.includes("cuda") && this._onnxCudaManager?.isDownloaded?.()) {
      return "cuda";
    }
    const dmlEnabled = (process.env.ONNX_DML_ENABLED || "").toLowerCase() === "true";
    if (dmlEnabled && failed.includes("dml") && this._onnxCudaManager?.isDirectMlBundled?.()) {
      return "dml";
    }
    return null;
  }

  async restartCohereOnnxWithGpuPreference(modelName) {
    const targetModel =
      modelName ||
      this.serverManager.cohereOnnxServer.modelName ||
      this.serverManager.cohereOnnxServer.starting?.modelName ||
      null;
    if (!targetModel || !this.serverManager.shouldUseCohereOnnx(targetModel)) {
      return { success: true, restarted: false };
    }
    await this.serverManager.cohereOnnxServer.stop();
    const result = await this.startServer(targetModel);
    return { ...result, restarted: true };
  }

  getModelsDir() {
    return getModelsDirForService("parakeet");
  }

  validateModelName(modelName) {
    if (!getRunnableSpeechModel("parakeetModels", modelName)) {
      const validModels = getValidModelNames();
      throw new Error(
        `Invalid Parakeet model: ${modelName}. Valid models: ${validModels.join(", ")}`
      );
    }
    return true;
  }

  getModelPath(modelName) {
    this.validateModelName(modelName);
    return path.join(this.getModelsDir(), modelName);
  }

  isModelDownloaded(modelName) {
    this.validateModelName(modelName);
    return this.serverManager.isModelDownloaded(modelName, isModelFileReadable);
  }

  _getDirectorySize(dirPath) {
    let total = 0;
    try {
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const full = path.join(dirPath, entry.name);
        if (entry.isDirectory()) total += this._getDirectorySize(full);
        else if (entry.isFile()) total += fs.statSync(full).size;
      }
    } catch {}
    return total;
  }

  // Cohere models keep their weights in encoder.int8.onnx.data; transducers in
  // encoder.int8.onnx; Apple Silicon CoreML bundles live in coreml/.
  _getModelWeightsSize(modelDir) {
    const name = path.basename(modelDir);
    const modelType = getModelType(name);
    if (modelType === "qwen3-asr" || modelType === "cohere-transcribe-v2") {
      return getRequiredModelFiles(name).reduce(
        (bytes, file) =>
          bytes + (fs.statSync(path.join(modelDir, file), { throwIfNoEntry: false })?.size || 0),
        0
      );
    }
    for (const file of ["encoder.int8.onnx.data", "encoder.int8.onnx"]) {
      try {
        return fs.statSync(path.join(modelDir, file)).size;
      } catch {}
    }
    const coreMlDir = getCoreMlModelDir(modelDir);
    if (fs.existsSync(coreMlDir)) {
      return this._getDirectorySize(coreMlDir);
    }
    return 0;
  }

  async _preWarmServer(settings) {
    const { localTranscriptionProvider, parakeetModel, language } = settings;
    const capability = getParakeetCapability();

    if (
      capability.supported &&
      isSherpaLocalProvider(localTranscriptionProvider) &&
      parakeetModel &&
      getRunnableSpeechModel("parakeetModels", parakeetModel) &&
      this.serverManager.isAvailable(getModelRuntime(parakeetModel), parakeetModel)
    ) {
      if (this.serverManager.isModelDownloaded(parakeetModel)) {
        debugLogger.info("Pre-warming parakeet server", { model: parakeetModel });

        try {
          const serverStartTime = Date.now();
          await runLocalModelOperation(
            this,
            "transcription",
            parakeetModel,
            () => this.serverManager.startServer(parakeetModel, language),
            { memoryOnly: true, onAbort: () => this.stopServer() }
          );
          debugLogger.info("Parakeet server pre-warmed successfully", {
            model: parakeetModel,
            startupTimeMs: Date.now() - serverStartTime,
          });
        } catch (err) {
          debugLogger.warn("Parakeet server pre-warm failed (will start on first use)", {
            error: err.message,
            model: parakeetModel,
          });
          if (err.code === "POLICY_UNRESOLVABLE") {
            this.localModelPolicy?.runOnceVerdictSettles(() => {
              // A dictation in the meantime already started what it needs.
              const { running, starting } = this.getServerStatus();
              if (running || starting) return;
              this._preWarmServer(settings).catch((error) => {
                debugLogger.warn("Resumed parakeet pre-warm failed", { error: error.message });
              });
            });
          }
        }
      } else {
        debugLogger.debug("Skipping parakeet server pre-warm: model not downloaded", {
          model: parakeetModel,
        });
      }
    } else {
      debugLogger.debug("Skipping parakeet server pre-warm", {
        reason: !capability.supported
          ? capability.message
          : !isSherpaLocalProvider(localTranscriptionProvider)
            ? "provider not sherpa-based"
            : !parakeetModel
              ? "no model selected"
              : "server binary not available",
      });
    }
  }

  async initializeAtStartup(settings = {}) {
    const startTime = Date.now();

    try {
      this.isInitialized = true;

      await cleanupStaleDownloads(this.getModelsDir());

      await this.logDependencyStatus();

      await this._preWarmServer(settings);

      this._scheduleBackgroundUpgrades(settings);
    } catch (error) {
      debugLogger.warn("Parakeet initialization error", { error: error.message });
      this.isInitialized = true;
    }

    debugLogger.info("Parakeet initialization complete", {
      totalTimeMs: Date.now() - startTime,
      binaryAvailable: this.serverManager.hasAnyWsBinary(),
    });
  }

  async logDependencyStatus() {
    const coreMlPath = this.serverManager?.coreMlServer?.getBinaryPath() || null;
    const status = {
      sherpaOnnx: {
        available: this.serverManager.hasAnyWsBinary(),
        path:
          this.serverManager.getBinaryPath("offline") || this.serverManager.getBinaryPath("online"),
      },
      coreMl: {
        available: Boolean(coreMlPath),
        path: coreMlPath,
      },
      models: [],
    };

    for (const modelName of getValidModelNames()) {
      const modelPath = this.getModelPath(modelName);
      if (this.serverManager.isModelDownloaded(modelName)) {
        status.models.push({
          name: modelName,
          size: `${Math.round(this._getModelWeightsSize(modelPath) / (1024 * 1024))}MB`,
        });
      }
    }

    debugLogger.info("Parakeet dependency check", status);

    const binaryStatus = status.sherpaOnnx.available
      ? `✓ ${status.sherpaOnnx.path}`
      : "✗ Not found";
    const modelsStatus =
      status.models.length > 0
        ? status.models.map((m) => `${m.name}`).join(", ")
        : "None downloaded";

    debugLogger.info(`[Parakeet] sherpa-onnx: ${binaryStatus}`);
    debugLogger.info(`[Parakeet] Models: ${modelsStatus}`);
  }

  async checkInstallation(verifyRuntime) {
    const offlinePath = this.serverManager.getBinaryPath("offline");
    const onlinePath = this.serverManager.getBinaryPath("online");
    const binaryPath = offlinePath || onlinePath;
    const capability = getParakeetCapability();

    if (!capability.supported) {
      return {
        installed: !!binaryPath,
        working: false,
        ...capability,
      };
    }

    const cohereOnnxSupported = Boolean(this.serverManager?.cohereOnnxServer?.isAvailable());
    if (!binaryPath) {
      return { installed: false, working: false, supported: true, cohereOnnxSupported };
    }

    const runtimes = { offline: Boolean(offlinePath), online: Boolean(onlinePath) };
    if (verifyRuntime === "offline" || verifyRuntime === "online") {
      runtimes[verifyRuntime] = await canLaunchSpeechDecoder(
        verifyRuntime === "offline" ? offlinePath : onlinePath
      );
    }
    return {
      installed: true,
      working: runtimes.offline || runtimes.online,
      supported: true,
      cohereOnnxSupported,
      runtimes,
      path: binaryPath,
    };
  }

  async startServer(modelName, language) {
    try {
      return await runLocalModelOperation(
        this,
        "transcription",
        modelName,
        () => this._policyAllowedStartServer(modelName, language),
        { onAbort: () => this.stopServer() }
      );
    } catch (error) {
      if (isLocalModelPolicyRefusal(error))
        return { success: false, reason: error.message, code: error.code };
      throw error;
    }
  }

  async _policyAllowedStartServer(modelName, language) {
    this.validateModelName(modelName);
    const capability = getParakeetCapability();
    if (!capability.supported) {
      return { success: false, code: capability.code, reason: capability.message };
    }
    return this.serverManager.startServer(modelName, language);
  }

  async stopServer() {
    await this._cancelBackgroundUpgrade();
    await this.serverManager?.stopServer?.();
  }

  getServerStatus() {
    return this.serverManager.getServerStatus();
  }

  setDictionaryProvider(provider) {
    this.serverManager.setDictionaryProvider(provider);
  }

  refreshHotwordsSoon() {
    this.serverManager.refreshHotwordsSoon();
  }

  supportsOnlineStreaming(modelName) {
    return getModelRuntime(modelName) === "online";
  }

  async createOnlineStream(modelName, options = {}) {
    return runLocalModelOperation(
      this,
      "transcription",
      modelName,
      () => this._policyAllowedCreateOnlineStream(modelName, options),
      {}
    );
  }

  async _policyAllowedCreateOnlineStream(modelName, options = {}) {
    this.validateModelName(modelName);
    assertParakeetSupported();
    const started = await this.serverManager.startServer(modelName);
    if (!started.success) {
      throw Object.assign(
        new Error(started.reason || "Failed to start parakeet streaming server"),
        { code: started.code }
      );
    }
    return this.serverManager.createOnlineStream(options);
  }

  async transcribeLocalParakeet(audioBlob, options = {}) {
    return runLocalModelOperation(
      this,
      "transcription",
      options.model ?? "",
      () =>
        this._policyAllowedTranscribeLocalParakeet(audioBlob, {
          ...options,
          signal: localModelOperationSignal(this, options.signal),
        }),
      { onAbort: () => this.stopServer() }
    );
  }

  async _policyAllowedTranscribeLocalParakeet(audioBlob, options = {}) {
    const model = options.model || "parakeet-tdt-0.6b-v3";
    assertParakeetSupported();
    // An unknown model has no engine metadata; guessing one could run the wrong decoder.
    this.validateModelName(model);
    const serverAvailable = this.serverManager.isAvailable(getModelRuntime(model), model);

    debugLogger.logSTTPipeline("transcribeLocalParakeet - start", {
      options,
      audioBlobType: audioBlob?.constructor?.name,
      audioBlobSize: audioBlob?.byteLength || audioBlob?.size || 0,
      serverAvailable,
    });

    if (!serverAvailable) {
      throw new Error(
        getModelType(model) === "cohere-transcribe-v2"
          ? "Cohere Transcribe 2 requires ONNX Runtime, which is unavailable on this architecture."
          : "sherpa-onnx binary not found. Please ensure the app is installed correctly."
      );
    }

    if (!this.serverManager.isModelDownloaded(model)) {
      throw new Error(
        `Parakeet model "${model}" not downloaded. Please download it from Settings.`
      );
    }

    let audioBuffer;
    if (Buffer.isBuffer(audioBlob)) {
      audioBuffer = audioBlob;
    } else if (ArrayBuffer.isView(audioBlob)) {
      audioBuffer = Buffer.from(audioBlob.buffer, audioBlob.byteOffset, audioBlob.byteLength);
    } else if (audioBlob instanceof ArrayBuffer) {
      audioBuffer = Buffer.from(audioBlob);
    } else if (typeof audioBlob === "string") {
      audioBuffer = Buffer.from(audioBlob, "base64");
    } else if (audioBlob && audioBlob.buffer && typeof audioBlob.byteLength === "number") {
      audioBuffer = Buffer.from(audioBlob.buffer, audioBlob.byteOffset || 0, audioBlob.byteLength);
    } else {
      throw new Error(`Unsupported audio data type: ${typeof audioBlob}`);
    }

    if (!audioBuffer || audioBuffer.length === 0) {
      throw new Error("Audio buffer is empty - no audio data received");
    }

    debugLogger.logSTTPipeline("transcribeLocalParakeet - processing", {
      bufferSize: audioBuffer.length,
      model,
    });

    const startTime = Date.now();
    const result = await this.serverManager.transcribe(audioBuffer, {
      modelName: model,
      language: options.language,
      signal: options.signal,
      onProgress: options.onProgress,
    });
    const elapsed = Date.now() - startTime;

    debugLogger.logSTTPipeline("transcribeLocalParakeet - completed", {
      elapsed,
      textLength: result.text?.length || 0,
    });

    return this.parseParakeetResult(result);
  }

  parseParakeetResult(output) {
    debugLogger.debug("parseParakeetResult", {
      hasOutput: !!output,
      hasText: !!output?.text,
      textLength: output?.text?.length || 0,
    });

    // Missing or entirely truncated output is a broken decode. Only a completed
    // empty transcript is a no-speech outcome.
    if (!output || typeof output.text !== "string" || (output.truncated && !output.text.trim())) {
      return {
        success: false,
        error: "invalid_response",
        message: "Transcription engine returned an unexpected response",
      };
    }

    const text = output.text.trim();

    if (!text) {
      return { success: false, code: "NO_SPEECH_DETECTED", message: "No audio detected" };
    }

    // Surfaced by the renderer as a partial-transcription warning toast.
    const sentenceTimings =
      Array.isArray(output.sentenceTimings) && output.sentenceTimings.length > 0
        ? output.sentenceTimings
        : undefined;
    return {
      success: true,
      text,
      ...(output.truncated ? { warning: "truncated" } : {}),
      ...(sentenceTimings ? { sentenceTimings } : {}),
    };
  }

  async downloadParakeetModel(modelName, progressCallback = null) {
    return runLocalModelOperation(this, "transcription", modelName, () =>
      this._policyAllowedDownloadParakeetModel(modelName, progressCallback)
    );
  }

  async _policyAllowedDownloadParakeetModel(modelName, progressCallback = null) {
    this.validateModelName(modelName);
    assertParakeetSupported();
    const modelConfig = getParakeetModelConfig(modelName);
    if (!modelConfig) throw new Error(`Parakeet model "${modelName}" is retired.`);

    const modelPath = this.getModelPath(modelName);
    const modelsDir = this.getModelsDir();

    if (this.serverManager.isModelDownloaded(modelName, isModelFileReadable)) {
      rememberInstalledModel("parakeetModels", "", modelName);
      return { model: modelName, downloaded: true, path: modelPath, success: true };
    }

    if (this.currentDownloadProcess) {
      throw createDownloadInProgressError(modelName, this.currentDownloadProcess.model);
    }

    await this._cancelBackgroundUpgrade();

    // On macOS Apple Silicon, prefer native CoreML/ANE bundles when the sidecar
    // binary and CoreML catalog entry exist; all other platforms use ONNX.
    const coreMlSpec =
      isAppleSiliconMac() && this.serverManager?.coreMlServer?.isAvailable()
        ? getCoreMlModelSpec(modelName)
        : null;
    if (coreMlSpec) {
      return this._downloadCoreMlParakeetModel(modelName, modelPath, coreMlSpec, progressCallback);
    }

    const modelType = getModelType(modelName);
    if (
      modelType === "cohere-transcribe-v2" &&
      !this.serverManager.cohereOnnxServer.isAvailable()
    ) {
      throw new Error(
        "Cohere Transcribe 2 requires ONNX Runtime, which is unavailable on this architecture."
      );
    }

    const archivePath = path.join(modelsDir, `${modelName}.tar.bz2`);
    const { signal, abort } = createDownloadSignal();
    const unbindPolicy = bindLocalModelDownload(this, abort);
    const downloadProcess = {
      abort,
      model: modelName,
      phase: "progress",
      percentage: 0,
      downloadedBytes: 0,
      totalBytes: 0,
    };
    this.currentDownloadProcess = downloadProcess;
    let archiveRejected = false;

    try {
      await fsPromises.mkdir(modelsDir, { recursive: true });

      // A bundle resumes from what an earlier attempt verified, so only the rest needs room.
      const alreadyStaged =
        modelType === "qwen3-asr"
          ? await stagedBytes(modelPath)
          : modelType === "cohere-transcribe-v2"
            ? await cohereOnnxBundle.stagedBytes(modelPath)
            : 0;
      const requiredSpace = Math.max(
        0,
        parakeetDownloadSpace(modelConfig.size, modelType, PARAKEET_DISK_SPACE_FACTOR) -
          alreadyStaged
      );
      const spaceCheck = await checkDiskSpace(modelsDir, requiredSpace);
      if (!spaceCheck.ok) {
        throw new Error(
          `Not enough disk space to download and extract model. Need ~${Math.round(requiredSpace / 1_000_000)}MB, ` +
            `only ${Math.round(spaceCheck.availableBytes / 1_000_000)}MB available.`
        );
      }

      const onProgress = (downloadedBytes, totalBytes) => {
        downloadProcess.percentage =
          totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0;
        downloadProcess.downloadedBytes = downloadedBytes;
        downloadProcess.totalBytes = totalBytes;
        if (progressCallback) {
          progressCallback({
            type: "progress",
            model: modelName,
            downloaded_bytes: downloadedBytes,
            total_bytes: totalBytes,
            percentage: totalBytes > 0 ? Math.round((downloadedBytes / totalBytes) * 100) : 0,
          });
        }
      };
      let archiveReady = false;
      if (modelType === "qwen3-asr" || modelType === "cohere-transcribe-v2") {
        const bundleInstaller =
          modelType === "cohere-transcribe-v2" ? cohereOnnxBundle.installBundle : installBundle;
        await bundleInstaller(modelConfig, modelPath, {
          download: downloadFile,
          signal,
          onProgress,
          beforePublish: () => {
            assertLocalModelOperation(this);
            downloadProcess.phase = "installing";
            progressCallback?.({ type: "installing", model: modelName, percentage: 100 });
          },
        });
      } else {
        try {
          const stats = await fsPromises.stat(archivePath);
          // A visibly truncated leftover would just fail extraction forever.
          if (stats.size >= modelConfig.size * 0.9) {
            if (modelConfig.sha256) await verifyFileSha256(archivePath, modelConfig.sha256, signal);
            archiveReady = true;
            debugLogger.info("Reusing existing archive from previous attempt", {
              archivePath,
              size: stats.size,
            });
          } else if (stats.size > 0) {
            await fsPromises.unlink(archivePath).catch(() => {});
          }
        } catch {
          await fsPromises.unlink(archivePath).catch(() => {});
        }

        if (!archiveReady) {
          await downloadFile(modelConfig.url, archivePath, {
            expectedSha256: modelConfig.sha256,
            timeout: 600000,
            signal,
            onProgress,
          });
        }

        // Checking a large archive takes minutes; show its progress, still cancellable.
        const archiveBytes = (await fsPromises.stat(archivePath)).size;
        const verifying = (bytesRead) =>
          progressCallback?.({
            type: "verifying",
            model: modelName,
            percentage: Math.min(100, Math.round((bytesRead / archiveBytes) * 100)),
          });
        verifying(0);
        try {
          await validateModelArchive(
            archivePath,
            modelConfig.extractDir,
            signal,
            modelConfig.size,
            verifying
          );
        } catch (validationError) {
          if (!validationError.isAbort && !signal.aborted) archiveRejected = true;
          throw validationError;
        }
        if (signal.aborted) throw Object.assign(new Error("Download cancelled"), { isAbort: true });
        downloadProcess.phase = "installing";
        downloadProcess.percentage = 100;
        if (progressCallback) {
          progressCallback({ type: "installing", model: modelName, percentage: 100 });
        }

        const MAX_EXTRACT_RETRIES = 2;
        for (let attempt = 1; attempt <= MAX_EXTRACT_RETRIES; attempt++) {
          try {
            await this._extractModel(archivePath, modelName, modelConfig);
            break;
          } catch (extractError) {
            // A revocation isn't a bad archive: no retry, and the finished file stays.
            if (isLocalModelPolicyRefusal(extractError)) throw extractError;
            debugLogger.warn("Model extraction failed", {
              attempt,
              maxAttempts: MAX_EXTRACT_RETRIES,
              error: extractError.message,
            });
            if (attempt >= MAX_EXTRACT_RETRIES) {
              // The archive is the prime suspect; drop it so the next attempt re-downloads.
              await fsPromises.unlink(archivePath).catch(() => {});
              const err = new Error(`Model installation failed: ${extractError.message}`);
              err.code = "EXTRACTION_FAILED";
              throw err;
            }
          }
        }
        await fsPromises.unlink(archivePath).catch(() => {});
      }
      if (progressCallback) {
        assertLocalModelOperation(this);
        progressCallback({ type: "complete", model: modelName, percentage: 100 });
      }

      // Pre-warm the downloaded model, but never hijack a server that is already
      // serving (or starting) another model — e.g. mid-dictation.
      const serverStatus = this.serverManager.getServerStatus();
      if (
        this.serverManager.isAvailable(getModelRuntime(modelName), modelName) &&
        !serverStatus.running &&
        !serverStatus.starting
      ) {
        this.serverManager.startServer(modelName).catch((err) => {
          debugLogger.warn("Post-download server pre-warm failed (non-fatal)", {
            error: err.message,
            model: modelName,
          });
        });
      }

      // Optional provenance: one request after a fresh install, never on model load.
      // Hugging Face counts this JSON request (config.json by default, or any JSON for NeMo).
      if (!archiveReady && !signal.aborted && modelConfig.manifestUrl) {
        this._saveModelManifest(modelConfig, modelPath).catch((error) => {
          debugLogger.debug("Optional model manifest unavailable", {
            modelName,
            error: error.message,
          });
        });
      }

      rememberInstalledModel("parakeetModels", "", modelName);
      return { model: modelName, downloaded: true, path: modelPath, success: true };
    } catch (caught) {
      let error = caught;
      // A revocation reaches the transfer and the archive check as an abort.
      if (error.isAbort || signal.aborted) {
        try {
          assertLocalModelOperation(this);
        } catch (policyRefusal) {
          if (isLocalModelPolicyRefusal(policyRefusal)) error = policyRefusal;
        }
      }
      // A policy revocation says nothing about the archive, and it may be allowed again.
      if (isLocalModelPolicyRefusal(error)) throw error;
      if (error.isAbort || signal.aborted) {
        await fsPromises.unlink(archivePath).catch(() => {});
        if (modelType === "qwen3-asr") {
          await discardStaging(modelPath).catch(() => {});
        } else if (modelType === "cohere-transcribe-v2") {
          await cohereOnnxBundle.discardStaging(modelPath).catch(() => {});
        }
        throw Object.assign(new Error("Download interrupted by user"), {
          code: "DOWNLOAD_CANCELLED",
        });
      }
      // A bad archive is never reused (extraction drops its own); one that never got that far,
      // such as after a disk-space refusal, is kept for the next attempt.
      if (archiveRejected) await fsPromises.unlink(archivePath).catch(() => {});
      throw error;
    } finally {
      unbindPolicy();
      if (this.currentDownloadProcess === downloadProcess) {
        this.currentDownloadProcess = null;
      }
    }
  }

  async _downloadCoreMlParakeetModel(modelName, modelPath, spec, progressCallback = null) {
    const modelsDir = this.getModelsDir();
    const { signal, abort } = createDownloadSignal();
    const unbindPolicy = bindLocalModelDownload(this, abort);
    const downloadProcess = {
      abort,
      model: modelName,
      phase: "progress",
      percentage: 0,
      downloadedBytes: 0,
      totalBytes: spec.expectedSizeBytes || 0,
    };
    this.currentDownloadProcess = downloadProcess;

    try {
      await fsPromises.mkdir(modelsDir, { recursive: true });
      const spaceCheck = await checkDiskSpace(
        modelsDir,
        (spec.expectedSizeBytes || 600_000_000) * PARAKEET_DISK_SPACE_FACTOR
      );
      if (!spaceCheck.ok) {
        throw new Error(
          `Not enough disk space to download and install CoreML model. Need ~${Math.round(((spec.expectedSizeBytes || 600_000_000) * PARAKEET_DISK_SPACE_FACTOR) / 1_000_000)}MB, ` +
            `only ${Math.round(spaceCheck.availableBytes / 1_000_000)}MB available.`
        );
      }

      await downloadCoreMlModel({
        modelName,
        modelDir: modelPath,
        spec,
        signal,
        onProgress: (downloadedBytes, totalBytes) => {
          const pct =
            totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
          downloadProcess.percentage = pct;
          downloadProcess.downloadedBytes = downloadedBytes;
          downloadProcess.totalBytes = totalBytes;
          if (progressCallback) {
            progressCallback({
              type: "progress",
              model: modelName,
              downloaded_bytes: downloadedBytes,
              total_bytes: totalBytes,
              percentage: pct,
            });
          }
        },
      });

      if (progressCallback) {
        assertLocalModelOperation(this);
        progressCallback({ type: "complete", model: modelName, percentage: 100 });
      }

      const serverStatus = this.serverManager.getServerStatus();
      if (
        this.serverManager.isAvailable(getModelRuntime(modelName), modelName) &&
        !serverStatus.running &&
        !serverStatus.starting
      ) {
        this.serverManager.startServer(modelName).catch((err) => {
          debugLogger.warn("Post-download CoreML server pre-warm failed (non-fatal)", {
            error: err.message,
            model: modelName,
          });
        });
      }

      // Optional provenance: one request after a fresh install, never on model load.
      const modelConfig = getParakeetModelConfig(modelName);
      if (
        !signal.aborted &&
        spec.manifestArtifact &&
        (spec.manifestUrl || modelConfig?.manifestUrl)
      ) {
        this._saveModelManifest(modelConfig, modelPath, spec).catch((error) => {
          debugLogger.debug("Optional model manifest unavailable", {
            modelName,
            error: error.message,
          });
        });
      }

      rememberInstalledModel("parakeetModels", "", modelName);
      return {
        model: modelName,
        downloaded: true,
        path: modelPath,
        success: true,
        backend: "coreml-ane",
      };
    } catch (caught) {
      let error = caught;
      if (error.isAbort || signal.aborted) {
        try {
          assertLocalModelOperation(this);
        } catch (policyRefusal) {
          if (isLocalModelPolicyRefusal(policyRefusal)) error = policyRefusal;
        }
      }
      if (isLocalModelPolicyRefusal(error)) throw error;
      if (error.isAbort || signal.aborted) {
        throw Object.assign(new Error("Download interrupted by user"), {
          code: "DOWNLOAD_CANCELLED",
        });
      }
      debugLogger.error("CoreML Parakeet model download failed", {
        modelName,
        error: error.message,
        code: error.code,
      });
      throw error;
    } finally {
      unbindPolicy();
      if (this.currentDownloadProcess === downloadProcess) {
        this.currentDownloadProcess = null;
      }
    }
  }

  async _saveModelManifest(
    modelConfig,
    modelPath,
    coreMlSpec = null,
    { overwriteSidecar = false } = {}
  ) {
    const manifestUrl = coreMlSpec?.manifestUrl || modelConfig?.manifestUrl;
    const manifest = await fetchJson(manifestUrl, {
      // Keep the default session's cookies off a third-party host, and make sure
      // the request reaches the network — a cache hit would not be counted.
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.timeout(3000),
    });
    const entry = coreMlSpec
      ? manifest?.artifacts?.coreml?.[coreMlSpec.manifestArtifact]
      : modelConfig?.manifestArtifact
        ? manifest?.artifacts?.onnx?.[modelConfig.manifestArtifact]
        : manifest;
    const expectedArchive = path.posix.basename(
      new URL(coreMlSpec ? coreMlSpec.archiveUrl : modelConfig.url).pathname
    );
    const expectedExtractDir = coreMlSpec ? coreMlSpec.archiveRoot : modelConfig.extractDir;
    const expectedBytes = coreMlSpec ? coreMlSpec.expectedSizeBytes : modelConfig.expectedSizeBytes;
    const expectedSha256 = coreMlSpec ? coreMlSpec.sha256 : modelConfig.sha256;
    if (
      entry?.archive !== expectedArchive ||
      entry.extract_dir !== expectedExtractDir ||
      // Only `expectedSizeBytes` is the archive's true size; `sizeMb` describes the
      // extracted model, so a model without it simply skips this comparison.
      (expectedBytes && entry.archive_bytes !== expectedBytes) ||
      !/^[a-f0-9]{64}$/.test(entry.archive_sha256) ||
      (expectedSha256 && entry.archive_sha256 !== expectedSha256)
    ) {
      throw new Error("Manifest does not match the installed model");
    }
    if (overwriteSidecar && !fs.existsSync(modelPath)) {
      throw new Error("Model directory no longer exists");
    }
    // Never recreate a deleted model directory or overwrite an existing sidecar unless upgrading.
    await fsPromises.writeFile(
      path.join(modelPath, "download-manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      { flag: overwriteSidecar ? "w" : "wx" }
    );
  }

  async _cancelBackgroundUpgrade(modelName = null) {
    const active = this.backgroundUpgradeProcess;
    if (!active || (modelName && active.model !== modelName)) return;
    active.abort();
    await active.promise.catch(() => {});
  }

  _findModelsNeedingBackgroundUpgrade(settings = {}) {
    const modelsDir = this.getModelsDir();
    if (!fs.existsSync(modelsDir)) return [];
    const useCoreMl = Boolean(
      isAppleSiliconMac() && this.serverManager?.coreMlServer?.isAvailable()
    );
    const preferred = settings?.parakeetModel;
    const ordered = [
      ...(preferred && getRunnableSpeechModel("parakeetModels", preferred) ? [preferred] : []),
      ...getValidModelNames().filter((name) => name !== preferred),
    ];
    const candidates = [];
    for (const modelName of ordered) {
      if (!getRunnableSpeechModel("parakeetModels", modelName)) continue;
      const modelPath = path.join(modelsDir, modelName);
      if (!fs.existsSync(modelPath)) continue;
      const coreMlSpec = useCoreMl ? getCoreMlModelSpec(modelName) : null;
      if (coreMlSpec) {
        if (needsCoreMlBundleUpgrade?.(modelName, modelPath)) {
          candidates.push({ modelName, backend: "coreml", coreMlSpec });
        }
        continue;
      }
      const modelConfig = getParakeetModelConfig(modelName);
      if (
        modelConfig?.hasDesktopUpgrade &&
        modelConfig.sha256 &&
        this.serverManager.isModelDownloaded(modelName, isModelFileReadable) &&
        readInstalledOnnxSha256?.(modelPath, modelConfig.manifestArtifact) !== modelConfig.sha256
      ) {
        candidates.push({ modelName, backend: "onnx", modelConfig });
      }
    }
    return candidates;
  }

  _scheduleBackgroundUpgrades(settings = {}) {
    if (this.backgroundUpgradeProcess || this.currentDownloadProcess) return;
    const candidates = this._findModelsNeedingBackgroundUpgrade(settings);
    if (candidates.length === 0) return;

    (async () => {
      for (const candidate of candidates) {
        if (this.currentDownloadProcess) break;
        await this._runBackgroundModelUpgrade(candidate, settings);
      }
    })().catch((error) => {
      debugLogger.debug("Background Parakeet upgrade loop stopped", { error: error.message });
    });
  }

  async _runBackgroundModelUpgrade(candidate, settings = {}) {
    const { modelName, backend, coreMlSpec, modelConfig } = candidate;
    const modelPath = this.getModelPath(modelName);
    const modelsDir = this.getModelsDir();
    const { signal, abort } = createDownloadSignal();
    let unbindPolicy = () => {};
    let resolveDone;
    const promise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const upgradeProcess = { model: modelName, abort, promise };
    this.backgroundUpgradeProcess = upgradeProcess;

    try {
      await runLocalModelOperation(this, "transcription", modelName, async () => {
        unbindPolicy = bindLocalModelDownload(this, abort);
        if (backend === "coreml") {
          const requiredBytes =
            (coreMlSpec.expectedSizeBytes || 600_000_000) * PARAKEET_DISK_SPACE_FACTOR;
          const spaceCheck = await checkDiskSpace(modelsDir, requiredBytes);
          if (!spaceCheck.ok) {
            debugLogger.warn("Skipping background CoreML upgrade due to low disk space", {
              modelName,
              availableBytes: spaceCheck.availableBytes,
              requiredBytes,
            });
            return;
          }
          await downloadCoreMlModel({
            modelName,
            modelDir: modelPath,
            spec: coreMlSpec,
            signal,
            beforeActivate: async () => {
              assertLocalModelOperation(this);
              await this.serverManager?.coreMlServer?.startupPromise?.catch(() => {});
            },
          });
          this.serverManager?.reloadCoreMlSoon?.(modelName);
          const cfg = getParakeetModelConfig(modelName);
          if (
            !signal.aborted &&
            coreMlSpec.manifestArtifact &&
            (coreMlSpec.manifestUrl || cfg?.manifestUrl)
          ) {
            this._saveModelManifest(cfg, modelPath, coreMlSpec, { overwriteSidecar: true }).catch(
              (error) => {
                debugLogger.debug("Optional model manifest unavailable after upgrade", {
                  modelName,
                  error: error.message,
                });
              }
            );
          }
          debugLogger.info("Completed background CoreML model upgrade", { modelName });
          return;
        }

        const requiredBytes = parakeetDownloadSpace(
          modelConfig.size,
          getModelType(modelName),
          PARAKEET_DISK_SPACE_FACTOR
        );
        const spaceCheck = await checkDiskSpace(modelsDir, requiredBytes);
        if (!spaceCheck.ok) {
          debugLogger.warn("Skipping background ONNX upgrade due to low disk space", {
            modelName,
            availableBytes: spaceCheck.availableBytes,
            requiredBytes,
          });
          return;
        }

        const archivePath = path.join(modelsDir, `${modelName}-upgrade.tar.bz2`);
        const extractDir = path.join(modelsDir, `temp-extract-upgrade-${modelName}`);
        const backupDir = path.join(modelsDir, `.onnx-previous-${modelName}`);
        try {
          await downloadFile(modelConfig.url, archivePath, {
            expectedSha256: modelConfig.sha256,
            timeout: 600000,
            signal,
          });
          await validateModelArchive(archivePath, modelConfig.extractDir, signal, modelConfig.size);
          if (signal.aborted) {
            throw Object.assign(new Error("Upgrade cancelled"), { isAbort: true });
          }

          const stagedModelDir = await this._stageExtractedModel(
            archivePath,
            extractDir,
            modelName,
            modelConfig
          );
          const wsServer = this.serverManager?.wsServer;
          let wasServingModel = false;
          while (
            wsServer &&
            (wsServer.process || wsServer.startupPromise) &&
            (wsServer.modelName === modelName || wsServer.starting?.modelName === modelName)
          ) {
            await this._waitForIdleWsServer(modelName, signal);
            if (signal.aborted) {
              throw Object.assign(new Error("Upgrade cancelled"), { isAbort: true });
            }
            assertLocalModelOperation(this);
            wasServingModel = true;
            await wsServer.stop();
          }
          if (!wasServingModel) {
            assertLocalModelOperation(this);
          }

          await swapDirectoryAtomically(stagedModelDir, modelPath, backupDir);

          if (
            wasServingModel &&
            !signal.aborted &&
            !this.serverManager.getServerStatus().running &&
            !this.serverManager.getServerStatus().starting
          ) {
            this.serverManager.startServer(modelName, settings?.language).catch((error) => {
              debugLogger.warn("Post-upgrade WS server warm failed (non-fatal)", {
                modelName,
                error: error.message,
              });
            });
          }

          if (!signal.aborted && modelConfig.manifestUrl) {
            this._saveModelManifest(modelConfig, modelPath, null, { overwriteSidecar: true }).catch(
              (error) => {
                debugLogger.debug("Optional model manifest unavailable after upgrade", {
                  modelName,
                  error: error.message,
                });
              }
            );
          }
          debugLogger.info("Completed background ONNX model upgrade", { modelName });
        } finally {
          await fsPromises.unlink(archivePath).catch(() => {});
          await removeExtractDir(extractDir).catch(() => {});
          await fsPromises.rm(backupDir, { recursive: true, force: true }).catch(() => {});
        }
      });
    } catch (error) {
      if (error?.code === "POLICY_UNRESOLVABLE") {
        this.localModelPolicy?.runOnceVerdictSettles(() => {
          this._scheduleBackgroundUpgrades(settings);
        });
        return;
      }
      if (!error?.isAbort && !signal.aborted && !isLocalModelPolicyRefusal(error)) {
        debugLogger.warn("Background Parakeet model upgrade failed (keeping existing model)", {
          modelName,
          backend,
          error: error.message,
        });
      }
    } finally {
      unbindPolicy();
      if (this.backgroundUpgradeProcess === upgradeProcess) {
        this.backgroundUpgradeProcess = null;
      }
      resolveDone();
    }
  }

  async _waitForIdleWsServer(modelName, signal) {
    const wsServer = this.serverManager?.wsServer;
    while (
      wsServer &&
      (wsServer.modelName === modelName || wsServer.starting?.modelName === modelName) &&
      (wsServer.startupPromise ||
        wsServer.stoppingPromise ||
        wsServer.activeTranscriptions.size > 0)
    ) {
      if (signal?.aborted) {
        throw Object.assign(new Error("Upgrade cancelled"), { isAbort: true });
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 500);
        timer.unref?.();
      });
    }
  }

  async _stageExtractedModel(archivePath, extractDir, modelName, modelConfig) {
    await resetExtractDir(extractDir);
    debugLogger.info("Extracting parakeet archive", { archivePath, extractDir });
    assertLocalModelOperation(this);
    await this._runTarExtract(archivePath, extractDir);
    assertLocalModelOperation(this);
    debugLogger.info("Tar extraction completed", { extractDir });

    let resolvedDir = path.join(extractDir, modelConfig.extractDir);
    if (!fs.existsSync(resolvedDir)) {
      const entries = await fsPromises.readdir(extractDir);
      debugLogger.warn("Expected extract directory not found, searching alternatives", {
        expected: modelConfig.extractDir,
        found: entries,
      });
      let foundEntry = null;
      for (const entry of entries) {
        const entryPath = path.join(extractDir, entry);
        const stat = await fsPromises.stat(entryPath);
        if (
          stat.isDirectory() &&
          getRequiredModelFiles(modelName).every((file) =>
            fs.existsSync(path.join(entryPath, file))
          )
        ) {
          foundEntry = entry;
          break;
        }
      }
      if (!foundEntry) {
        throw new Error(
          `Could not find model directory in extracted archive. ` +
            `Expected "${modelConfig.extractDir}", found: [${entries.join(", ")}]`
        );
      }
      resolvedDir = path.join(extractDir, foundEntry);
    }

    const missing = getRequiredModelFiles(modelName).filter(
      (f) => !fs.existsSync(path.join(resolvedDir, f))
    );
    if (missing.length > 0) {
      throw new Error(`Extracted model is missing required files: ${missing.join(", ")}`);
    }

    if (modelConfig?.sha256 && INSTALL_RECEIPT_FILE) {
      await fsPromises.writeFile(
        path.join(resolvedDir, INSTALL_RECEIPT_FILE),
        JSON.stringify({ sha256: modelConfig.sha256 }) + "\n"
      );
    }
    return resolvedDir;
  }

  async _extractModel(archivePath, modelName, modelConfig = getParakeetModelConfig(modelName)) {
    const modelsDir = this.getModelsDir();
    const extractDir = path.join(modelsDir, `temp-extract-${modelName}`);

    try {
      const resolvedDir = await this._stageExtractedModel(
        archivePath,
        extractDir,
        modelName,
        modelConfig
      );
      const targetDir = this.getModelPath(modelName);
      if (fs.existsSync(targetDir)) {
        await fsPromises.rm(targetDir, { recursive: true, force: true });
      }
      await fsPromises.rename(resolvedDir, targetDir);
      debugLogger.info("Parakeet model extracted", { modelName, targetDir });
    } finally {
      await removeExtractDir(extractDir).catch((cleanupError) => {
        debugLogger.warn("Could not remove parakeet extract directory", {
          extractDir,
          error: cleanupError.message,
        });
      });
    }
  }

  async _runTarExtract(archivePath, extractDir) {
    try {
      await this._runSystemTar(archivePath, extractDir);
      return;
    } catch (err) {
      assertLocalModelOperation(this);
      debugLogger.debug("System tar failed, falling back to JS extraction", {
        error: err.message,
      });
    }

    // Start the fallback from an empty directory too, not from what tar left.
    await resetExtractDir(extractDir);
    try {
      await extractModelArchive(archivePath, extractDir, localModelOperationSignal(this));
    } catch (err) {
      // A revoked lease ends the worker; report that, not a bad archive to retry.
      assertLocalModelOperation(this);
      throw err;
    }
  }

  _runSystemTar(archivePath, extractDir) {
    return runSystemTar(archivePath, extractDir, { signal: localModelOperationSignal(this) });
  }

  async cancelDownload() {
    if (this.currentDownloadProcess) {
      if (this.currentDownloadProcess.phase === "installing") {
        return {
          success: false,
          error: "Model installation cannot be cancelled once extraction has started",
          code: "INSTALLATION_IN_PROGRESS",
        };
      }
      this.currentDownloadProcess.abort();
      return { success: true, message: "Download cancelled" };
    }
    return { success: false, error: "No active download to cancel" };
  }

  async checkModelStatus(modelName) {
    const modelPath = this.getModelPath(modelName);
    const activeDownload = this.currentDownloadProcess?.model === modelName;
    const downloadStatus = {
      isDownloading: activeDownload,
      isInstalling: activeDownload && this.currentDownloadProcess.phase === "installing",
      downloadProgress: activeDownload ? this.currentDownloadProcess.percentage : 0,
      downloadedBytes: activeDownload ? this.currentDownloadProcess.downloadedBytes : 0,
      totalBytes: activeDownload ? this.currentDownloadProcess.totalBytes : 0,
    };

    if (this.serverManager.isModelDownloaded(modelName, isModelFileReadable)) {
      const sizeBytes = this._getModelWeightsSize(modelPath);
      return {
        model: modelName,
        downloaded: true,
        path: modelPath,
        size_bytes: sizeBytes,
        size_mb: Math.round(sizeBytes / (1024 * 1024)),
        success: true,
        ...downloadStatus,
      };
    }

    return { model: modelName, downloaded: false, success: true, ...downloadStatus };
  }

  async listParakeetModels() {
    return listSpeechModelInventory(this, getValidModelNames());
  }

  async deleteParakeetModel(modelName) {
    await this._cancelBackgroundUpgrade(modelName);
    const modelPath = this.getModelPath(modelName);
    for (const server of [
      this.serverManager?.cohereOnnxServer,
      this.serverManager?.wsServer,
      this.serverManager?.coreMlServer,
    ]) {
      if (server && (server.modelName === modelName || server.starting?.modelName === modelName)) {
        await server.stop();
      }
    }

    if (fs.existsSync(modelPath)) {
      try {
        const freedBytes = this._getModelWeightsSize(modelPath);

        fs.rmSync(modelPath, { recursive: true, force: true });
        forgetInstalledModels("parakeetModels", "", modelName);

        return {
          model: modelName,
          deleted: true,
          freed_bytes: freedBytes,
          freed_mb: Math.round(freedBytes / (1024 * 1024)),
          success: true,
        };
      } catch (error) {
        return { model: modelName, deleted: false, error: error.message, success: false };
      }
    }

    // Already absent counts as deleted, so the renderer refreshes its stale list.
    forgetInstalledModels("parakeetModels", "", modelName);
    return { model: modelName, deleted: false, freed_bytes: 0, freed_mb: 0, success: true };
  }

  async deleteAllParakeetModels() {
    const modelsDir = this.getModelsDir();
    let totalFreed = 0;
    let deletedCount = 0;
    let failed = false;

    try {
      await this._cancelBackgroundUpgrade();
      await this.stopServer();
      if (!fs.existsSync(modelsDir)) {
        return { success: true, deleted_count: 0, freed_bytes: 0, freed_mb: 0 };
      }

      const entries = fs.readdirSync(modelsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          const dirPath = path.join(modelsDir, entry.name);
          try {
            const size = this._getModelWeightsSize(dirPath);
            fs.rmSync(dirPath, { recursive: true, force: true });
            totalFreed += size;
            deletedCount++;
          } catch (error) {
            if (error?.code === "ENOENT") continue;
            failed = true;
            debugLogger.error(
              "Failed to delete Parakeet model",
              { model: entry.name, error: error?.message },
              "parakeet"
            );
          }
        }
      }

      pruneInstalledModels("parakeetModels", (id) => fs.existsSync(path.join(modelsDir, id)));
      return {
        success: !failed,
        deleted_count: deletedCount,
        freed_bytes: totalFreed,
        freed_mb: Math.round(totalFreed / (1024 * 1024)),
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  }

  async getDiagnostics() {
    const coreMlPath = this.serverManager?.coreMlServer?.getBinaryPath() || null;
    const diagnostics = {
      platform: process.platform,
      arch: process.arch,
      resourcesPath: process.resourcesPath || null,
      isPackaged: !!process.resourcesPath && !process.resourcesPath.includes("node_modules"),
      sherpaOnnx: { available: false, path: null },
      coreMl: { available: Boolean(coreMlPath), path: coreMlPath },
      cohereOnnx: { available: Boolean(this.serverManager?.cohereOnnxServer?.isAvailable()) },
      modelsDir: this.getModelsDir(),
      models: [],
    };
    const binaryPath =
      this.serverManager.getBinaryPath("offline") || this.serverManager.getBinaryPath("online");
    if (binaryPath) {
      diagnostics.sherpaOnnx = { available: true, path: binaryPath };
    }

    try {
      const modelsDir = this.getModelsDir();
      if (fs.existsSync(modelsDir)) {
        const entries = fs.readdirSync(modelsDir, { withFileTypes: true });
        diagnostics.models = entries
          .filter((e) => e.isDirectory() && this.serverManager.isModelDownloaded(e.name))
          .map((e) => e.name);
      }
    } catch {}

    return diagnostics;
  }
}

module.exports = ParakeetManager;
module.exports.PARAKEET_DISK_SPACE_FACTOR = PARAKEET_DISK_SPACE_FACTOR;
module.exports.resolveFailedOnnxGpuBackends = resolveFailedOnnxGpuBackends;
