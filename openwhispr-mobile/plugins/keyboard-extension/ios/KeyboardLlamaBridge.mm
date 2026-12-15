#import "KeyboardLlamaBridge.h"

#if __has_include(<rnllama/rn-llama.h>)
#define OW_HAS_RNLLAMA 1
#include <rnllama/common.h>
#include <rnllama/ggml-backend.h>
#include <rnllama/llama.h>
#include <rnllama/nlohmann/json.hpp>
#include <rnllama/rn-completion.h>
#include <rnllama/rn-llama.h>
#else
#define OW_HAS_RNLLAMA 0
#endif

#include <algorithm>
#include <atomic>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <vector>

static NSString *const kOWKeyboardLlamaErrorDomain = @"com.openwhispr.keyboard.llama";

static NSError *OWKeyboardLlamaError(NSInteger code, NSString *message) {
  return [NSError errorWithDomain:kOWKeyboardLlamaErrorDomain
                             code:code
                         userInfo:@{NSLocalizedDescriptionKey : message ?: @"Unknown error"}];
}

@implementation OWKeyboardLlamaCompletionResult
- (instancetype)initWithText:(NSString *)text
                   truncated:(BOOL)truncated
                 interrupted:(BOOL)interrupted
                promptTokens:(NSInteger)promptTokens
             predictedTokens:(NSInteger)predictedTokens {
  self = [super init];
  if (self) {
    _text = [text copy];
    _truncated = truncated;
    _interrupted = interrupted;
    _promptTokens = promptTokens;
    _predictedTokens = predictedTokens;
  }
  return self;
}
@end

#if OW_HAS_RNLLAMA
namespace {

std::once_flag gBackendInitOnce;

void silentLlamaLogCallback(enum ggml_log_level /*level*/, const char * /*text*/, void * /*userData*/) {}

void ensureBackendInitialized() {
  std::call_once(gBackendInitOnce, []() {
    llama_log_set(silentLlamaLogCallback, nullptr);
    llama_backend_init();
  });
}

// Excludes Metal/GPU devices so llama.cpp never submits GPU work in a keyboard extension, and
// mirrors RNLlamaJSI's device override rules by leaving CPU as the fallback rather than an
// explicit offload device.
std::vector<ggml_backend_dev_t> cpuOnlyDevices() {
  std::vector<ggml_backend_dev_t> selected;
  bool cpuPresent = false;
  const size_t count = rnllama::backend_dev_count();
  for (size_t i = 0; i < count; ++i) {
    ggml_backend_dev_t dev = rnllama::backend_dev_get(i);
    const auto type = rnllama::backend_dev_type(dev);
    if (type == GGML_BACKEND_DEVICE_TYPE_GPU || type == GGML_BACKEND_DEVICE_TYPE_IGPU) {
      continue;
    }
    if (type == GGML_BACKEND_DEVICE_TYPE_CPU) {
      cpuPresent = true;
      continue;
    }
    selected.push_back(dev);
  }
  if (!selected.empty() || cpuPresent) {
    selected.push_back(nullptr);
  }
  return selected;
}

}  // namespace
#endif

@implementation OWKeyboardLlamaContext {
  std::mutex _mutex;
  std::atomic<bool> _stopRequested;
#if OW_HAS_RNLLAMA
  std::unique_ptr<rnllama::llama_rn_context> _ctx;
  std::atomic<rnllama::llama_rn_context_completion *> _activeCompletion;
#endif
}

+ (BOOL)isAvailable {
#if OW_HAS_RNLLAMA
  return YES;
#else
  return NO;
#endif
}

- (nullable instancetype)initWithModelPath:(NSString *)modelPath
                               contextSize:(NSInteger)contextSize
                                 batchSize:(NSInteger)batchSize
                                   threads:(NSInteger)threads
                                     error:(NSError * _Nullable * _Nullable)error {
  self = [super init];
  if (!self) {
    return nil;
  }
  _stopRequested.store(false, std::memory_order_relaxed);
#if OW_HAS_RNLLAMA
  _activeCompletion.store(nullptr, std::memory_order_relaxed);
  try {
    ensureBackendInitialized();

    common_params cparams;
    cparams.fit_params = false;
    cparams.model.path = std::string(modelPath.fileSystemRepresentation);
    cparams.n_ctx = static_cast<int32_t>(std::max<NSInteger>(512, contextSize));
    cparams.n_batch = static_cast<int32_t>(std::max<NSInteger>(32, batchSize));
    // Keep physical microbatch small (32, the minimum for BLAS) so ggml_gallocr's CPU compute
    // scratch buffer stays tiny inside the keyboard extension's ~177 MB Jetsam cap.
    cparams.n_ubatch = std::min<int32_t>(32, cparams.n_batch);
    cparams.n_parallel = 1;
    cparams.n_gpu_layers = 0;
    cparams.no_kv_offload = true;
    cparams.no_op_offload = true;
    // Clean read-only mmap pages + disabled extra buffer types (no CPU_REPACK) keep GGUF weights
    // out of dirty phys_footprint inside the keyboard extension's Jetsam budget.
    cparams.load_mode = LLAMA_LOAD_MODE_MMAP;
    cparams.no_extra_bufts = true;
    cparams.warmup = false;
    cparams.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_DISABLED;
    cparams.cache_type_k = GGML_TYPE_F16;
    cparams.cache_type_v = GGML_TYPE_F16;

    // common_cpu_get_num_math() already returns Apple's performance core count (2 on iPhone);
    // do not halve it.
    const int defaultThreads = std::clamp(common_cpu_get_num_math(), 2, 4);
    const int resolvedThreads = threads > 0 ? static_cast<int>(threads) : defaultThreads;
    cparams.cpuparams.n_threads = resolvedThreads;
    cparams.cpuparams_batch.n_threads = resolvedThreads;
    cparams.devices = cpuOnlyDevices();

    auto context = std::make_unique<rnllama::llama_rn_context>();
    // Disable the prompt-state checkpoint cache to preserve keyboard Jetsam headroom.
    context->state_cache_budget_bytes = 0;
    context->state_cache_max_checkpoints = 0;

    if (!context->loadModel(cparams)) {
      if (error) {
        *error = OWKeyboardLlamaError(1, @"Failed to load local cleanup GGUF model.");
      }
      return nil;
    }
    context->attachThreadpoolsIfAvailable();
    _ctx = std::move(context);
    return self;
  } catch (const std::exception &e) {
    if (error) {
      *error = OWKeyboardLlamaError(2, [NSString stringWithUTF8String:e.what()]);
    }
    return nil;
  } catch (...) {
    if (error) {
      *error = OWKeyboardLlamaError(2, @"Unexpected C++ exception while loading cleanup model.");
    }
    return nil;
  }
#else
  if (error) {
    *error = OWKeyboardLlamaError(100, @"rnllama.xcframework is not linked.");
  }
  return nil;
#endif
}

- (nullable OWKeyboardLlamaCompletionResult *)completeWithSystemPrompt:(NSString *)systemPrompt
                                                            userPrompt:(NSString *)userPrompt
                                                             maxTokens:(NSInteger)maxTokens
                                                                 error:(NSError * _Nullable * _Nullable)error {
#if OW_HAS_RNLLAMA
  std::lock_guard<std::mutex> lock(_mutex);
  if (!_ctx || !_ctx->completion) {
    if (error) {
      *error = OWKeyboardLlamaError(3, @"Cleanup context has been released.");
    }
    return nil;
  }

  _stopRequested.store(false, std::memory_order_relaxed);
  auto *completion = _ctx->completion;
  _activeCompletion.store(completion, std::memory_order_release);

  try {
    nlohmann::ordered_json messages = nlohmann::ordered_json::array();
    messages.push_back({{"role", "system"}, {"content", std::string(systemPrompt.UTF8String ?: "")}});
    messages.push_back({{"role", "user"}, {"content", std::string(userPrompt.UTF8String ?: "")}});

    const std::map<std::string, std::string> kwargs = {{"enable_thinking", "false"}};
    const common_chat_params chatParams = _ctx->getFormattedChatWithJinja(
        messages.dump(),
        "",
        "",
        "",
        false,
        "",
        false,
        "none",
        true,
        "",
        kwargs,
        false);

    completion->rewind();
    _ctx->params.prompt = chatParams.prompt.str();
    _ctx->params.n_predict = static_cast<int32_t>(std::max<NSInteger>(1, maxTokens));
    _ctx->params.sampling.temp = 0.0f;
    _ctx->params.sampling.seed = -1;
    _ctx->params.sampling.ignore_eos = false;
    _ctx->params.antiprompt = chatParams.additional_stops;

    if (!completion->initSampling()) {
      _activeCompletion.store(nullptr, std::memory_order_release);
      if (error) {
        *error = OWKeyboardLlamaError(4, @"Failed to initialize cleanup sampling.");
      }
      return nil;
    }

    completion->prefill_text.clear();
    const std::string chatParser = chatParams.parser.empty() ? std::string() : chatParams.parser.save();
    completion->beginCompletion(
        chatParams.format,
        COMMON_REASONING_FORMAT_NONE,
        chatParams.generation_prompt,
        chatParser);

    try {
      completion->loadPrompt({}, false);
    } catch (const std::exception &e) {
      completion->endCompletion();
      _activeCompletion.store(nullptr, std::memory_order_release);
      if (error) {
        *error = OWKeyboardLlamaError(5, [NSString stringWithUTF8String:e.what()]);
      }
      return nil;
    }

    if (completion->context_full) {
      completion->endCompletion();
      _activeCompletion.store(nullptr, std::memory_order_release);
      return [[OWKeyboardLlamaCompletionResult alloc] initWithText:@""
                                                         truncated:YES
                                                       interrupted:NO
                                                      promptTokens:static_cast<NSInteger>(completion->num_prompt_tokens)
                                                   predictedTokens:0];
    }

    while (completion->has_next_token && !completion->is_interrupted &&
           !_stopRequested.load(std::memory_order_acquire)) {
      const rnllama::completion_token_output tokenOutput = completion->doCompletion();
      if (tokenOutput.tok == -1 || completion->incomplete) {
        continue;
      }
      const std::string tokenText = common_token_to_piece(_ctx->ctx, tokenOutput.tok);
      const size_t stopPos = completion->findStoppingStrings(
          completion->generated_text, tokenText.size(), rnllama::STOP_FULL);
      if (stopPos != std::string::npos) {
        completion->generated_text.erase(
            completion->generated_text.begin() + static_cast<std::ptrdiff_t>(stopPos),
            completion->generated_text.end());
        break;
      }
    }

    const bool interrupted = completion->is_interrupted || _stopRequested.load(std::memory_order_acquire);
    const bool truncated = completion->stopped_limit || completion->context_full || completion->truncated;
    const NSInteger promptTokens = static_cast<NSInteger>(completion->num_prompt_tokens);
    const NSInteger predictedTokens = static_cast<NSInteger>(completion->num_tokens_predicted);
    const std::string generated = completion->generated_text;

    completion->endCompletion();
    _activeCompletion.store(nullptr, std::memory_order_release);

    NSString *resultText = [[NSString alloc] initWithBytes:generated.data()
                                                    length:generated.size()
                                                  encoding:NSUTF8StringEncoding];
    if (!resultText) {
      resultText = @"";
    }
    return [[OWKeyboardLlamaCompletionResult alloc] initWithText:resultText
                                                       truncated:truncated
                                                     interrupted:interrupted
                                                    promptTokens:promptTokens
                                                 predictedTokens:predictedTokens];
  } catch (const std::exception &e) {
    if (_ctx && _ctx->completion) {
      _ctx->completion->endCompletion();
    }
    _activeCompletion.store(nullptr, std::memory_order_release);
    if (error) {
      *error = OWKeyboardLlamaError(6, [NSString stringWithUTF8String:e.what()]);
    }
    return nil;
  } catch (...) {
    if (_ctx && _ctx->completion) {
      _ctx->completion->endCompletion();
    }
    _activeCompletion.store(nullptr, std::memory_order_release);
    if (error) {
      *error = OWKeyboardLlamaError(6, @"Unexpected C++ exception during cleanup completion.");
    }
    return nil;
  }
#else
  if (error) {
    *error = OWKeyboardLlamaError(100, @"rnllama.xcframework is not linked.");
  }
  return nil;
#endif
}

- (void)stopCompletion {
  _stopRequested.store(true, std::memory_order_release);
#if OW_HAS_RNLLAMA
  auto *completion = _activeCompletion.load(std::memory_order_acquire);
  if (completion) {
    completion->is_interrupted = true;
  }
#endif
}

- (void)invalidate {
  [self stopCompletion];
  std::lock_guard<std::mutex> lock(_mutex);
#if OW_HAS_RNLLAMA
  _activeCompletion.store(nullptr, std::memory_order_release);
  _ctx.reset();
#endif
}

- (void)dealloc {
  [self invalidate];
}

@end
