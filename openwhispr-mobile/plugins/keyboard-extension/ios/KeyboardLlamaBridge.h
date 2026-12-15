#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface OWKeyboardLlamaCompletionResult : NSObject
@property(nonatomic, readonly, copy) NSString *text;
@property(nonatomic, readonly) BOOL truncated;
@property(nonatomic, readonly) BOOL interrupted;
@property(nonatomic, readonly) NSInteger promptTokens;
@property(nonatomic, readonly) NSInteger predictedTokens;
@end

/// Minimal CPU-only, mmap + no-extra-bufts bridge to rnllama.xcframework for running
/// OpenWhispr Text Edit GGUF models directly inside the iOS keyboard extension without
/// Metal GPU work or weight repacking.
@interface OWKeyboardLlamaContext : NSObject
+ (BOOL)isAvailable;

- (nullable instancetype)initWithModelPath:(NSString *)modelPath
                               contextSize:(NSInteger)contextSize
                                 batchSize:(NSInteger)batchSize
                                   threads:(NSInteger)threads
                                     error:(NSError * _Nullable * _Nullable)error;

- (nullable OWKeyboardLlamaCompletionResult *)completeWithSystemPrompt:(NSString *)systemPrompt
                                                            userPrompt:(NSString *)userPrompt
                                                             maxTokens:(NSInteger)maxTokens
                                                                 error:(NSError * _Nullable * _Nullable)error;

- (void)stopCompletion;
- (void)invalidate;
@end

NS_ASSUME_NONNULL_END
