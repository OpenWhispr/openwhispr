# Moonshine JNI constructs transcript/option objects by their Java names and fields.
-keep class ai.moonshine.voice.** { *; }

# Sherpa (Parakeet, speaker labels) reads its config objects the same way, and its AAR ships no rules.
-keep class com.k2fsa.sherpa.onnx.** { *; }

# Exception class names reach the debug log, and Expo builds JS error codes (ERR_...) from them.
-keepnames class * extends java.lang.Throwable

# Scheduled notifications are saved as Java-serialized objects. expo-notifications has this rule but never ships it.
-keep class expo.modules.notifications.** { *; }

# The JVM creates annotation objects, so R8's optimizer sees types that are never created, takes them for null
# and cuts off the code that reads them. Expo reads @Field like this for every record passed from JS, and
# expo-sqlite fails at launch without it. Adding allowshrinking here would undo the fix.
-keep,allowobfuscation @interface **

# Native code creates these two errors by constructor, so R8 sees the constructors as unused and removes them.
-keepclassmembers class expo.modules.kotlin.exception.InvalidArgsNumberException { <init>(int, int, int); }
-keepclassmembers class com.facebook.react.common.JavascriptException { <init>(java.lang.String); }
