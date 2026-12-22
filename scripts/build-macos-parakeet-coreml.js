#!/usr/bin/env node

const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// CoreML/ANE Parakeet sidecar is macOS Apple Silicon (arm64) only.
if (process.platform !== "darwin") {
  process.exit(0);
}

const archIndex = process.argv.indexOf("--arch");
const targetArch =
  (archIndex !== -1 && process.argv[archIndex + 1]) || process.env.TARGET_ARCH || process.arch;

if (targetArch !== "arm64") {
  process.exit(0);
}

const ARM64_CPU_TYPE = 0x0100000c;
const FLUIDAUDIO_REPO = "https://github.com/FluidInference/FluidAudio.git";
const FLUIDAUDIO_TAG = "0.18.5";
const FLUIDAUDIO_REVISION = "84f3724aa6fd7b53cb90360270acdf0276665fb4";

const projectRoot = path.resolve(__dirname, "..");
const packageDir = path.join(projectRoot, "resources", "macos-parakeet-coreml");
const vendorFluidAudioDir = path.join(packageDir, ".vendor", "FluidAudio");
const packageManifest = path.join(packageDir, "Package.swift");
const mainSwift = path.join(packageDir, "Sources", "ParakeetCoreMLServer", "main.swift");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "parakeet-coreml-darwin-arm64");
const hashFile = path.join(outputDir, ".parakeet-coreml.arm64.hash");

const ASR_MANAGER_INIT_UNPATCHED = `    internal var vocabulary: [Int: String] = [:]
    /// Sentence-final punctuation ids resolved from \`vocabulary\` (issue #905).
    internal var punctuationTokenIds: Set<Int> = Set(ASRConstants.punctuationTokens)`;

const ASR_MANAGER_INIT_PATCHED = `    internal var vocabulary: [Int: String] = [:]
    internal var biasVocabularyPieces: [Int: String] = [:]
    internal var customVocabularyTerms: [CustomVocabularyTerm] = []
    /// Sentence-final punctuation ids resolved from \`vocabulary\` (issue #905).
    internal var punctuationTokenIds: Set<Int> = Set(ASRConstants.punctuationTokens)`;

const ASR_MANAGER_CTOR_UNPATCHED = `    public init(config: ASRConfig = .default, models: AsrModels? = nil) {
        self.config = config
        self.audioConverter = AudioConverter(resamplerQuality: config.resamplerQuality)

        if let models {
            self.asrModels = models
            self.preprocessorModel = models.preprocessor
            self.encoderModel = models.encoder
            self.encoderLadder = models.encoderLadder
            self.decoderModel = models.decoder
            self.jointModel = models.joint
            self.vocabulary = models.vocabulary
            self.punctuationTokenIds = ASRConstants.punctuationTokenIds(in: models.vocabulary)
        }`;

const ASR_MANAGER_CTOR_PATCHED = `    public init(
        config: ASRConfig = .default,
        models: AsrModels? = nil,
        customVocabularyTerms: [CustomVocabularyTerm] = []
    ) {
        self.config = config
        self.audioConverter = AudioConverter(resamplerQuality: config.resamplerQuality)
        self.customVocabularyTerms = customVocabularyTerms

        if let models {
            self.asrModels = models
            self.preprocessorModel = models.preprocessor
            self.encoderModel = models.encoder
            self.encoderLadder = models.encoderLadder
            self.decoderModel = models.decoder
            self.jointModel = models.joint
            self.vocabulary = models.vocabulary
            self.biasVocabularyPieces = models.vocabulary.mapValues {
                $0.replacingOccurrences(of: " ", with: "\\u{2581}")
            }
            self.punctuationTokenIds = ASRConstants.punctuationTokenIds(in: models.vocabulary)
        }`;

const ASR_MANAGER_CLONE_UNPATCHED = `    internal func makeWorkerClone() -> AsrManager? {
        guard let models = asrModels else { return nil }
        return AsrManager(config: config, models: models)
    }`;

const ASR_MANAGER_CLONE_PATCHED = `    public func setCustomVocabulary(_ terms: [CustomVocabularyTerm]) {
        customVocabularyTerms = terms
    }

    internal func makeWorkerClone() -> AsrManager? {
        guard let models = asrModels else { return nil }
        return AsrManager(
            config: config,
            models: models,
            customVocabularyTerms: customVocabularyTerms
        )
    }`;

const ASR_MANAGER_LOAD_UNPATCHED = `        self.vocabulary = models.vocabulary
        self.punctuationTokenIds = ASRConstants.punctuationTokenIds(in: models.vocabulary)`;

const ASR_MANAGER_LOAD_PATCHED = `        self.vocabulary = models.vocabulary
        self.biasVocabularyPieces = models.vocabulary.mapValues {
            $0.replacingOccurrences(of: " ", with: "\\u{2581}")
        }
        self.punctuationTokenIds = ASRConstants.punctuationTokenIds(in: models.vocabulary)`;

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

const ASR_MANAGER_V3_CALL_UNPATCHED = `        case .v3, .redux, .ultra, .phonon2, .phonon25, .bark3, .bark3Clean:
            // Pass \`vocabulary\` unconditionally. \`TdtDecoderV3.tokenLanguageFilter\`
            // short-circuits when \`language\` is nil, so there's no cost to
            // forwarding vocab in the default path.
            let decoder = TdtDecoderV3(config: adaptedConfig)
            return try await decoder.decodeWithTimings(
                encoderOutput: encoderOutput,
                encoderSequenceLength: encoderSequenceLength,
                actualAudioFrames: actualAudioFrames,
                decoderModel: decoder_,
                jointModel: joint,
                decoderState: &decoderState,
                contextFrameAdjustment: contextFrameAdjustment,
                isLastChunk: isLastChunk,
                flushPendingTokens: flushPendingTokens,
                globalFrameOffset: globalFrameOffset,
                language: language,
                vocabulary: vocabulary,
                punctuationTokenIds: punctuationTokenIds,
                emitTokensAfterGlobalFrame: emitTokensAfterGlobalFrame,
                initialTimeIndexOverride: initialTimeIndexOverride
            )`;

const ASR_MANAGER_V3_CALL_PATCHED = `        case .v3, .redux, .ultra, .phonon2, .phonon25, .bark3, .bark3Clean:
            // Pass \`vocabulary\` unconditionally. \`TdtDecoderV3.tokenLanguageFilter\`
            // short-circuits when \`language\` is nil, so there's no cost to
            // forwarding vocab in the default path.
            let decoder = TdtDecoderV3(config: adaptedConfig)
            return try await decoder.decodeWithTimings(
                encoderOutput: encoderOutput,
                encoderSequenceLength: encoderSequenceLength,
                actualAudioFrames: actualAudioFrames,
                decoderModel: decoder_,
                jointModel: joint,
                decoderState: &decoderState,
                contextFrameAdjustment: contextFrameAdjustment,
                isLastChunk: isLastChunk,
                flushPendingTokens: flushPendingTokens,
                globalFrameOffset: globalFrameOffset,
                language: language,
                vocabulary: vocabulary,
                biasVocabularyPieces: customVocabularyTerms.isEmpty ? nil : biasVocabularyPieces,
                customVocabularyTerms: customVocabularyTerms,
                punctuationTokenIds: punctuationTokenIds,
                emitTokensAfterGlobalFrame: emitTokensAfterGlobalFrame,
                initialTimeIndexOverride: initialTimeIndexOverride
            )`;

const TDT_DECODER_SIG_UNPATCHED = `        language: Language? = nil,
        vocabulary: [Int: String]? = nil,
        punctuationTokenIds: Set<Int>? = nil,
        emitTokensAfterGlobalFrame: Int? = nil,
        initialTimeIndexOverride: Int? = nil
    ) async throws -> TdtHypothesis {
        // Early exit for very short audio (< 160ms)
        guard encoderSequenceLength > 1 else {
            return TdtHypothesis(decState: decoderState)
        }

        // Use encoder hidden size from config (512 for 110m, 1024 for 0.6B)
        let expectedEncoderHidden = config.encoderHiddenSize

        // Script-filtering consumes top-K; skip the extraction when the caller
        // didn't provide a language (default path), so v3 joint runs don't pay
        // for K-length array allocations they'll never use.
        let needsTopK = language != nil`;

const TDT_DECODER_SIG_PATCHED = `        language: Language? = nil,
        vocabulary: [Int: String]? = nil,
        biasVocabularyPieces: [Int: String]? = nil,
        customVocabularyTerms: [CustomVocabularyTerm] = [],
        punctuationTokenIds: Set<Int>? = nil,
        emitTokensAfterGlobalFrame: Int? = nil,
        initialTimeIndexOverride: Int? = nil
    ) async throws -> TdtHypothesis {
        // Early exit for very short audio (< 160ms)
        guard encoderSequenceLength > 1 else {
            return TdtHypothesis(decState: decoderState)
        }

        // Use encoder hidden size from config (512 for 110m, 1024 for 0.6B)
        let expectedEncoderHidden = config.encoderHiddenSize

        let vocabularyBias: NemotronVocabularyBias? =
            (!customVocabularyTerms.isEmpty && biasVocabularyPieces != nil)
            ? NemotronVocabularyBias(
                terms: customVocabularyTerms,
                pieces: biasVocabularyPieces!,
                defaultBoost: Self.defaultVocabularyBoost
            )
            : nil
        let needsTopK = language != nil || vocabularyBias != nil`;

const TDT_DECODER_OUTER_UNPATCHED = `            if Self.englishBlocklistApplies(to: language),
                let ids = decision.topKIds, let logits = decision.topKLogits, let vocab = vocabulary
            {
                Self.applyEnglishBlocklist(
                    label: &label, score: &score,
                    topKIds: ids, topKLogits: logits, vocabulary: vocab, blankId: blankId)
            }`;

const TDT_DECODER_OUTER_PATCHED = `            if Self.englishBlocklistApplies(to: language),
                let ids = decision.topKIds, let logits = decision.topKLogits, let vocab = vocabulary
            {
                Self.applyEnglishBlocklist(
                    label: &label, score: &score,
                    topKIds: ids, topKLogits: logits, vocabulary: vocab, blankId: blankId)
            }
            if let bias = vocabularyBias {
                Self.applyVocabularyBias(
                    label: &label, score: &score,
                    topKIds: decision.topKIds, topKLogits: decision.topKLogits,
                    bias: bias, language: language, vocabulary: vocabulary, blankId: blankId)
            }`;

const TDT_DECODER_INNER_UNPATCHED = `                if Self.englishBlocklistApplies(to: language),
                    let ids = innerDecision.topKIds, let logits = innerDecision.topKLogits,
                    let vocab = vocabulary
                {
                    Self.applyEnglishBlocklist(
                        label: &label, score: &score,
                        topKIds: ids, topKLogits: logits, vocabulary: vocab, blankId: blankId)
                }`;

const TDT_DECODER_INNER_PATCHED = `                if Self.englishBlocklistApplies(to: language),
                    let ids = innerDecision.topKIds, let logits = innerDecision.topKLogits,
                    let vocab = vocabulary
                {
                    Self.applyEnglishBlocklist(
                        label: &label, score: &score,
                        topKIds: ids, topKLogits: logits, vocabulary: vocab, blankId: blankId)
                }
                if let bias = vocabularyBias {
                    Self.applyVocabularyBias(
                        label: &label, score: &score,
                        topKIds: innerDecision.topKIds, topKLogits: innerDecision.topKLogits,
                        bias: bias, language: language, vocabulary: vocabulary, blankId: blankId)
                }`;

const TDT_DECODER_EMIT_UNPATCHED = `                hypothesis.lastToken = label  // Remember for next iteration`;

const TDT_DECODER_EMIT_PATCHED = `                hypothesis.lastToken = label  // Remember for next iteration
                vocabularyBias?.observe(label)`;

const TDT_DECODER_FLUSH_UNPATCHED = `                let token = decision.token
                let score = TdtDurationMapping.clampProbability(decision.probability)`;

const TDT_DECODER_FLUSH_PATCHED = `                var token = decision.token
                var score = TdtDurationMapping.clampProbability(decision.probability)
                if let bias = vocabularyBias {
                    Self.applyVocabularyBias(
                        label: &token, score: &score,
                        topKIds: decision.topKIds, topKLogits: decision.topKLogits,
                        bias: bias, language: language, vocabulary: vocabulary,
                        blankId: config.tdtConfig.blankId)
                }`;

const TDT_DECODER_FLUSH_EMIT_UNPATCHED = `                    hypothesis.lastToken = token`;

const TDT_DECODER_FLUSH_EMIT_PATCHED = `                    hypothesis.lastToken = token
                    vocabularyBias?.observe(token)`;

const TDT_DECODER_HELPER_UNPATCHED = `    private static func tokenLanguageFilter(`;

const TDT_DECODER_HELPER_PATCHED = `    static let defaultVocabularyBoost: Float = 4.0

    private static func applyVocabularyBias(
        label: inout Int,
        score: inout Float,
        topKIds: [Int]?,
        topKLogits: [Float]?,
        bias: NemotronVocabularyBias,
        language: Language?,
        vocabulary: [Int: String]?,
        blankId: Int
    ) {
        guard label != blankId,
            let topKIds = topKIds,
            let topKLogits = topKLogits
        else { return }
        let count = min(topKIds.count, topKLogits.count)
        guard count > 0, let plainIdx = topKIds.prefix(count).firstIndex(of: label) else { return }
        let candidates = bias.candidates()
        guard !candidates.isEmpty else { return }

        var boostById: [Int: Float] = [:]
        boostById.reserveCapacity(candidates.count)
        for candidate in candidates {
            boostById[candidate.tokenId] = candidate.boost
        }

        var bestIdx = plainIdx
        let plainBoost = max(boostById[label] ?? 0, bias.plainHoldBoost(for: label))
        var bestBoosted = topKLogits[plainIdx] + plainBoost
        for i in 0..<count {
            let candId = topKIds[i]
            guard candId != blankId, let candBoost = boostById[candId] else { continue }
            if let language, let vocab = vocabulary, let text = vocab[candId] {
                guard TokenLanguageFilter.matches(text, language: language) else { continue }
                if englishBlocklistApplies(to: language) && englishBlocklistIds.contains(candId) {
                    continue
                }
            }
            let boosted = topKLogits[i] + candBoost
            if boosted > bestBoosted {
                bestBoosted = boosted
                bestIdx = i
            }
        }

        guard bestIdx != plainIdx else { return }
        label = topKIds[bestIdx]
        var maxLogit: Float = -.infinity
        for i in 0..<count where topKLogits[i] > maxLogit { maxLogit = topKLogits[i] }
        guard maxLogit.isFinite else { return }
        var sumExp: Float = 0
        for i in 0..<count { sumExp += expf(topKLogits[i] - maxLogit) }
        if sumExp > 0 {
            score = TdtDurationMapping.clampProbability(expf(topKLogits[bestIdx] - maxLogit) / sumExp)
        }
    }

    private static func tokenLanguageFilter(`;

const NEMOTRON_BIAS_ENTRY_UNPATCHED = `    private struct Entry {
        /// NFC scalars of the term's piece form: \`"▁steve▁jobs"\`, or the
        /// bare characters for an unanchored (CJK-initial) term.
        let pieceForm: [Unicode.Scalar]
        let boost: Float
    }`;

const NEMOTRON_BIAS_ENTRY_PATCHED = `    private struct Entry {
        /// NFC scalars of the term's piece form: \`"▁steve▁jobs"\`, or the
        /// bare characters for an unanchored (CJK-initial) term.
        let pieceForm: [Unicode.Scalar]
        let casedForm: [Unicode.Scalar]
        let boost: Float
    }`;

const NEMOTRON_BIAS_PROPS_UNPATCHED = `    private let freshStartCandidates: [Int: Float]
    /// Lowercased NFC piece text → every token id whose piece folds to it
    /// (\`"▁the"\` → ids of \`"▁The"\`, \`"▁the"\`, …).
    private let idsByPiece: [String: [Int]]
    /// Lowercased NFC piece per id, for tracking emissions. Special pieces
    /// (\`<unk>\`, lang tags) are absent — they never advance a match.
    private let pieceById: [Int: String]`;

const NEMOTRON_BIAS_PROPS_PATCHED = `    private let freshStartCandidates: [Int: Float]
    private let freshStartHoldCandidates: [Int: Float]
    /// Lowercased NFC piece text → every token id whose piece folds to it
    /// (\`"▁the"\` → ids of \`"▁The"\`, \`"▁the"\`, …).
    private let idsByPiece: [String: [Int]]
    /// Lowercased NFC piece per id, for tracking emissions. Special pieces
    /// (\`<unk>\`, lang tags) are absent — they never advance a match.
    private let pieceById: [Int: String]
    private let rawPieceById: [Int: String]`;

const NEMOTRON_BIAS_INIT_UNPATCHED = `            for surface in Self.usableSurfaces(of: term, defaultBoost: defaultBoost) {
                let form = Self.pieceForm(surface)
                entries.append(Entry(pieceForm: form, boost: boost))
                maxLen = max(maxLen, form.count)
            }
        }
        guard !entries.isEmpty else { return nil }
        self.entries = entries
        self.tailCap = maxLen

        var idsByPiece: [String: [Int]] = [:]
        var pieceById: [Int: String] = [:]
        for (id, piece) in pieces {
            // Special tokens (\`<unk>\`, \`<en-US>\`, …) are not text the
            // decoder spells words with; letting one into the index would
            // boost it, and letting one into the tail would corrupt the
            // match position.
            if piece.hasPrefix("<") && piece.hasSuffix(">") { continue }
            let folded = piece.lowercased().precomposedStringWithCanonicalMapping
            idsByPiece[folded, default: []].append(id)
            pieceById[id] = folded
        }
        self.idsByPiece = idsByPiece
        self.pieceById = pieceById

        let root = TrieNode()
        for (index, entry) in entries.enumerated() {
            var node = root
            for scalar in entry.pieceForm {
                let next =
                    node.children[scalar.value]
                    ?? {
                        let created = TrieNode()
                        node.children[scalar.value] = created
                        return created
                    }()
                next.entryIndices.append(index)
                node = next
            }
        }
        self.trieRoot = root

        var fresh: [Int: Float] = [:]
        for entry in entries {
            Self.accumulate(from: entry, offset: 0, idsByPiece: idsByPiece, into: &fresh)
        }
        self.freshStartCandidates = fresh`;

const NEMOTRON_BIAS_INIT_PATCHED = `            for surface in Self.usableSurfaces(of: term, defaultBoost: defaultBoost) {
                let form = Self.pieceForm(surface)
                let cased = Self.casedPieceForm(surface)
                entries.append(Entry(pieceForm: form, casedForm: cased, boost: boost))
                maxLen = max(maxLen, form.count)
            }
        }
        guard !entries.isEmpty else { return nil }
        self.entries = entries
        self.tailCap = maxLen

        var idsByPiece: [String: [Int]] = [:]
        var pieceById: [Int: String] = [:]
        var rawPieceById: [Int: String] = [:]
        for (id, piece) in pieces {
            // Special tokens (\`<unk>\`, \`<en-US>\`, …) are not text the
            // decoder spells words with; letting one into the index would
            // boost it, and letting one into the tail would corrupt the
            // match position.
            if piece.hasPrefix("<") && piece.hasSuffix(">") { continue }
            let cased = piece.precomposedStringWithCanonicalMapping
            let folded = cased.lowercased()
            idsByPiece[folded, default: []].append(id)
            pieceById[id] = folded
            rawPieceById[id] = cased
        }
        self.idsByPiece = idsByPiece
        self.pieceById = pieceById
        self.rawPieceById = rawPieceById

        let root = TrieNode()
        for (index, entry) in entries.enumerated() {
            var node = root
            for scalar in entry.pieceForm {
                let next =
                    node.children[scalar.value]
                    ?? {
                        let created = TrieNode()
                        node.children[scalar.value] = created
                        return created
                    }()
                next.entryIndices.append(index)
                node = next
            }
        }
        self.trieRoot = root

        var fresh: [Int: Float] = [:]
        var hold: [Int: Float] = [:]
        for entry in entries {
            Self.accumulate(
                from: entry, offset: 0, idsByPiece: idsByPiece, rawPieceById: rawPieceById,
                into: &fresh, holdInto: &hold)
        }
        self.freshStartCandidates = fresh
        self.freshStartHoldCandidates = hold`;

const NEMOTRON_BIAS_FORM_UNPATCHED = `    private static func pieceForm(_ text: String) -> [Unicode.Scalar] {`;

const NEMOTRON_BIAS_FORM_PATCHED = `    func plainHoldBoost(for tokenId: Int) -> Float {
        freshStartHoldCandidates[tokenId] ?? 0
    }

    private static func casedPieceForm(_ text: String) -> [Unicode.Scalar] {
        let normalized = text.precomposedStringWithCanonicalMapping
        let anchored = !(normalized.unicodeScalars.first.map(isCJK) ?? false)
        var form: [Unicode.Scalar] = []
        var atBoundary = true
        for ch in normalized {
            if ch.isWhitespace {
                atBoundary = true
                continue
            }
            if atBoundary {
                if anchored { form.append(marker) }
                atBoundary = false
            }
            form.append(contentsOf: ch.unicodeScalars)
        }
        return form
    }

    private static func pieceForm(_ text: String) -> [Unicode.Scalar] {`;

const NEMOTRON_BIAS_CANDS_UNPATCHED = `                for index in node.entryIndices {
                    Self.accumulate(
                        from: entries[index], offset: offset, idsByPiece: idsByPiece, into: &best)
                }`;

const NEMOTRON_BIAS_CANDS_PATCHED = `                for index in node.entryIndices {
                    Self.accumulate(
                        from: entries[index], offset: offset, idsByPiece: idsByPiece,
                        rawPieceById: rawPieceById, into: &best)
                }`;

const NEMOTRON_BIAS_ACCUM_UNPATCHED = `    private static func accumulate(
        from entry: Entry, offset: Int, idsByPiece: [String: [Int]], into best: inout [Int: Float]
    ) {
        let form = entry.pieceForm
        guard offset < form.count else { return }
        var piece = ""
        var letters = 0
        for scalar in form[offset...] {
            piece.unicodeScalars.append(scalar)
            if scalar != marker { letters += 1 }
            // The bare \`▁\` piece is a prefix of every word and narrows
            // nothing; a standing boost on it would sprinkle stray
            // word-boundary tokens through unrelated speech.
            guard piece != String(marker), let ids = idsByPiece[piece] else {
                continue
            }
            // Entry evidence: opening a fresh word needs at least two
            // letters. Single-letter word-initial pieces ("▁a", "▁n") are
            // among the vocab's most common tokens, and a standing boost on
            // one inserts stray word starts through unrelated speech —
            // every step of every utterance is a fresh-start opportunity.
            // A continuation (offset > 0) may still narrow an open match
            // one letter at a time, and an unanchored CJK term's single
            // characters stay (each is a selective full syllable).
            if offset == 0, form.first == marker, letters < 2 { continue }
            for id in ids where entry.boost > best[id, default: -.infinity] {
                best[id] = entry.boost
            }
        }
    }`;

const NEMOTRON_BIAS_ACCUM_PATCHED = `    private static func accumulate(
        from entry: Entry,
        offset: Int,
        idsByPiece: [String: [Int]],
        rawPieceById: [Int: String],
        into best: inout [Int: Float],
        holdInto: UnsafeMutablePointer<[Int: Float]>? = nil
    ) {
        let form = entry.pieceForm
        let casedForm = entry.casedForm
        guard offset < form.count else { return }
        var piece = ""
        var letters = 0
        var scalarCount = 0
        for scalar in form[offset...] {
            piece.unicodeScalars.append(scalar)
            scalarCount += 1
            if scalar != marker { letters += 1 }
            guard piece != String(marker), let ids = idsByPiece[piece] else {
                continue
            }
            let targetEnd = min(casedForm.count, offset + scalarCount)
            let targetSlice =
                offset < targetEnd ? Array(casedForm[offset..<targetEnd]) : []
            if offset == 0, form.first == marker, letters < 2 {
                if let holdInto, !targetSlice.isEmpty {
                    for id in ids {
                        let rawScalars = Array((rawPieceById[id] ?? piece).unicodeScalars)
                        if rawScalars == targetSlice {
                            let holdBoost = entry.boost + 0.05
                            if holdBoost > holdInto.pointee[id, default: -.infinity] {
                                holdInto.pointee[id] = holdBoost
                            }
                        }
                    }
                }
                continue
            }
            let targetHasUpper = targetSlice.contains { CharacterSet.uppercaseLetters.contains($0) }
            for id in ids {
                let rawScalars = Array((rawPieceById[id] ?? piece).unicodeScalars)
                // Skip mid-word uppercase continuations ("I", "H", "A") when the
                // hotword spells those letters in lowercase ("Piha"), preventing
                // ALL-CAPS continuation glitches while preserving CamelCase ("Whispr").
                if offset > 0,
                    rawScalars.first != marker,
                    rawScalars.count == targetSlice.count
                {
                    var shoutyMismatch = false
                    for k in 0..<rawScalars.count {
                        if CharacterSet.uppercaseLetters.contains(rawScalars[k])
                            && CharacterSet.lowercaseLetters.contains(targetSlice[k])
                        {
                            shoutyMismatch = true
                            break
                        }
                    }
                    if shoutyMismatch { continue }
                }
                let exactCaseTieBreak: Float =
                    (targetHasUpper && rawScalars == targetSlice) ? 0.05 : 0
                let candBoost = entry.boost + exactCaseTieBreak
                if candBoost > best[id, default: -.infinity] {
                    best[id] = candBoost
                }
            }
        }
    }`;

function log(message) {
  console.log(`[parakeet-coreml] ${message}`);
}

function verifyArm64MachO(binaryPath) {
  try {
    const fd = fs.openSync(binaryPath, "r");
    const header = Buffer.alloc(8);
    fs.readSync(fd, header, 0, 8, 0);
    fs.closeSync(fd);
    return header.readUInt32LE(0) === 0xfeedfacf && header.readInt32LE(4) === ARM64_CPU_TYPE;
  } catch {
    return false;
  }
}

function computeSourceHash() {
  const hash = crypto.createHash("sha256");
  for (const file of [__filename, packageManifest, mainSwift]) {
    if (fs.existsSync(file)) {
      hash.update(fs.readFileSync(file, "utf8"));
    }
  }
  return hash.digest("hex");
}

function getGitRevision(dir) {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
}

function applySourcePatches(filePath, patches, label) {
  let src = fs.readFileSync(filePath, "utf8");
  let changed = false;
  for (const [unpatched, patched] of patches) {
    if (src.includes(patched)) continue;
    if (!src.includes(unpatched)) {
      console.error(`[parakeet-coreml] Failed to locate patch block (${label}) in ${filePath}.`);
      process.exit(1);
    }
    src = src.replace(unpatched, patched);
    changed = true;
  }
  if (changed) {
    fs.chmodSync(filePath, 0o644);
    fs.writeFileSync(filePath, src, "utf8");
    log(`Applied ${label} patches to ${path.basename(filePath)}`);
  }
}

function ensurePatchedFluidAudio() {
  const parakeetDir = path.join(vendorFluidAudioDir, "Sources", "FluidAudio", "ASR", "Parakeet");
  const tdtDir = path.join(parakeetDir, "SlidingWindow", "TDT");
  const asrManagerPath = path.join(tdtDir, "AsrManager.swift");
  const tdtDecoderV3Path = path.join(tdtDir, "Decoder", "TdtDecoderV3.swift");
  const nemotronBiasPath = path.join(
    parakeetDir,
    "Streaming",
    "Nemotron",
    "NemotronVocabularyBias.swift"
  );

  if (
    !fs.existsSync(asrManagerPath) ||
    !fs.existsSync(tdtDecoderV3Path) ||
    !fs.existsSync(nemotronBiasPath) ||
    getGitRevision(vendorFluidAudioDir) !== FLUIDAUDIO_REVISION
  ) {
    log(`Fetching FluidAudio ${FLUIDAUDIO_TAG} (${FLUIDAUDIO_REVISION.slice(0, 10)})...`);
    fs.rmSync(vendorFluidAudioDir, { recursive: true, force: true });
    fs.mkdirSync(vendorFluidAudioDir, { recursive: true });

    for (const args of [
      ["init", "-q"],
      ["remote", "add", "origin", FLUIDAUDIO_REPO],
      ["fetch", "--depth", "1", "origin", FLUIDAUDIO_REVISION],
      ["checkout", "-q", "FETCH_HEAD"],
    ]) {
      const step = spawnSync("git", args, { cwd: vendorFluidAudioDir, stdio: "inherit" });
      if (step.status !== 0) {
        console.error(
          `[parakeet-coreml] Failed to fetch FluidAudio ${FLUIDAUDIO_TAG} (${args.join(" ")}).`
        );
        process.exit(step.status ?? 1);
      }
    }

    const fetchedRev = getGitRevision(vendorFluidAudioDir);
    if (fetchedRev !== FLUIDAUDIO_REVISION) {
      console.error(
        `[parakeet-coreml] FluidAudio ${FLUIDAUDIO_TAG} resolved to unexpected commit ${fetchedRev} (expected ${FLUIDAUDIO_REVISION}).`
      );
      process.exit(1);
    }
  }

  const asrPatches = [
    [ASR_MANAGER_INIT_UNPATCHED, ASR_MANAGER_INIT_PATCHED],
    [ASR_MANAGER_CTOR_UNPATCHED, ASR_MANAGER_CTOR_PATCHED],
    [ASR_MANAGER_CLONE_UNPATCHED, ASR_MANAGER_CLONE_PATCHED],
    [ASR_MANAGER_LOAD_UNPATCHED, ASR_MANAGER_LOAD_PATCHED],
    [ASR_MANAGER_UNPATCHED, ASR_MANAGER_PATCHED],
    [ASR_MANAGER_V3_CALL_UNPATCHED, ASR_MANAGER_V3_CALL_PATCHED],
  ];
  const decoderPatches = [
    [TDT_DECODER_SIG_UNPATCHED, TDT_DECODER_SIG_PATCHED],
    [TDT_DECODER_OUTER_UNPATCHED, TDT_DECODER_OUTER_PATCHED],
    [TDT_DECODER_INNER_UNPATCHED, TDT_DECODER_INNER_PATCHED],
    [TDT_DECODER_EMIT_UNPATCHED, TDT_DECODER_EMIT_PATCHED],
    [TDT_DECODER_FLUSH_UNPATCHED, TDT_DECODER_FLUSH_PATCHED],
    [TDT_DECODER_FLUSH_EMIT_UNPATCHED, TDT_DECODER_FLUSH_EMIT_PATCHED],
    [TDT_DECODER_HELPER_UNPATCHED, TDT_DECODER_HELPER_PATCHED],
  ];
  const biasPatches = [
    [NEMOTRON_BIAS_ENTRY_UNPATCHED, NEMOTRON_BIAS_ENTRY_PATCHED],
    [NEMOTRON_BIAS_PROPS_UNPATCHED, NEMOTRON_BIAS_PROPS_PATCHED],
    [NEMOTRON_BIAS_INIT_UNPATCHED, NEMOTRON_BIAS_INIT_PATCHED],
    [NEMOTRON_BIAS_FORM_UNPATCHED, NEMOTRON_BIAS_FORM_PATCHED],
    [NEMOTRON_BIAS_CANDS_UNPATCHED, NEMOTRON_BIAS_CANDS_PATCHED],
    [NEMOTRON_BIAS_ACCUM_UNPATCHED, NEMOTRON_BIAS_ACCUM_PATCHED],
  ];

  // Always start from clean pinned FluidAudio sources before applying patches.
  for (const targetPath of [asrManagerPath, tdtDecoderV3Path, nemotronBiasPath]) {
    const rel = path.relative(vendorFluidAudioDir, targetPath);
    spawnSync("git", ["checkout", "-q", "--", rel], { cwd: vendorFluidAudioDir });
  }

  applySourcePatches(asrManagerPath, asrPatches, "dynamic blankId + custom vocabulary");
  applySourcePatches(tdtDecoderV3Path, decoderPatches, "TDT v3 top-K vocabulary shallow fusion");
  applySourcePatches(nemotronBiasPath, biasPatches, "case-preserving hotword shallow fusion");
}

if (!fs.existsSync(packageManifest) || !fs.existsSync(mainSwift)) {
  console.error(`[parakeet-coreml] Swift package sources not found in ${packageDir}`);
  process.exit(1);
}

fs.mkdirSync(outputDir, { recursive: true });

const currentHash = computeSourceHash();
const savedHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, "utf8").trim() : "";

if (
  fs.existsSync(outputBinary) &&
  verifyArm64MachO(outputBinary) &&
  savedHash === currentHash &&
  !process.argv.includes("--force")
) {
  process.exit(0);
}

ensurePatchedFluidAudio();

log(`Building macOS arm64 CoreML Parakeet sidecar (FluidAudio ${FLUIDAUDIO_TAG})...`);
const result = spawnSync("swift", ["build", "-c", "release", "--arch", "arm64"], {
  cwd: packageDir,
  stdio: "inherit",
});

if (result.status !== 0) {
  console.error("[parakeet-coreml] Failed to build parakeet-coreml-darwin-arm64.");
  process.exit(result.status ?? 1);
}

const builtBinary = path.join(
  packageDir,
  ".build",
  "arm64-apple-macosx",
  "release",
  "parakeet-coreml"
);
const fallbackBinary = path.join(packageDir, ".build", "release", "parakeet-coreml");
const sourceBinary = fs.existsSync(builtBinary) ? builtBinary : fallbackBinary;

if (!fs.existsSync(sourceBinary)) {
  console.error(`[parakeet-coreml] Built binary not found at ${builtBinary}`);
  process.exit(1);
}

fs.copyFileSync(sourceBinary, outputBinary);
fs.chmodSync(outputBinary, 0o755);

if (!verifyArm64MachO(outputBinary)) {
  console.error("[parakeet-coreml] FATAL: Compiled binary is not arm64 Mach-O.");
  process.exit(1);
}

fs.writeFileSync(hashFile, currentHash);
log(`Successfully built ${outputBinary}`);
