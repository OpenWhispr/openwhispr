# Moonshine JNI constructs transcript/option objects by their Java names and fields.
-keep class ai.moonshine.voice.** { *; }

# Sherpa (Parakeet, speaker labels) reads its config objects the same way, and its AAR ships no rules.
-keep class com.k2fsa.sherpa.onnx.** { *; }

# Exception class names reach the debug log, and Expo builds JS error codes (ERR_...) from them.
-keepnames class * extends java.lang.Throwable

# Scheduled notifications are saved as Java-serialized objects. expo-notifications has this rule but never ships it.
-keep class expo.modules.notifications.** { *; }
