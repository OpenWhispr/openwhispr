#define _GNU_SOURCE
#include <jni.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "tinyasr.h"
#include "tinylid.h"

typedef struct {
  tinyasr_models *models;
  tinyasr_file *file;
} recognizer;

static void fail(JNIEnv *env, const char *message) {
  (*env)->ThrowNew(env, (*env)->FindClass(env, "java/lang/IllegalStateException"), message);
}

/* Steps wait for their slowest thread, so only the fastest cores run them. Returns the thread count. */
static uint32_t pin_to_big_cores(void) {
  int capacity[64], count = 0, max = 0, big = 0;
  for (; count < 64; count++) {
    char path[64];
    snprintf(path, sizeof path, "/sys/devices/system/cpu/cpu%d/cpu_capacity", count);
    FILE *f = fopen(path, "r");
    if (!f) break;
    if (fscanf(f, "%d", &capacity[count]) != 1) capacity[count] = 0;
    fclose(f);
    if (capacity[count] > max) max = capacity[count];
  }
  cpu_set_t cores;
  CPU_ZERO(&cores);
  for (int i = 0; i < count; i++)
    if (max > 0 && capacity[i] * 10 >= max * 9) {
      CPU_SET(i, &cores);
      big++;
    }
  if (big == 0 || sched_setaffinity(0, sizeof cores, &cores) != 0) return 1;
  return (uint32_t)big;
}

/* The likeliest candidate (comma-separated codes, empty for any language), or null when there is no speech.
   confidence[0] is its probability among the candidates. */
JNIEXPORT jstring JNICALL Java_com_openwhispr_dictation_TinyAsr_detect(
    JNIEnv *env, jobject self, jbyteArray model, jbyteArray vad, jfloatArray audio, jstring candidates,
    jfloatArray confidence) {
  (void)self;
  jsize model_size = (*env)->GetArrayLength(env, model);
  jsize vad_size = (*env)->GetArrayLength(env, vad);
  jsize sample_count = (*env)->GetArrayLength(env, audio);
  /* A failed call leaves an exception, and most JNI calls are not allowed after that. */
  jbyte *model_bytes = (*env)->GetByteArrayElements(env, model, NULL);
  jbyte *vad_bytes = model_bytes ? (*env)->GetByteArrayElements(env, vad, NULL) : NULL;
  jfloat *samples = vad_bytes ? (*env)->GetFloatArrayElements(env, audio, NULL) : NULL;
  const char *codes = samples ? (*env)->GetStringUTFChars(env, candidates, NULL) : NULL;
  char language[32] = "";
  float probability = 0;
  int32_t found = -1;
  if (codes) {
    TinylidModel *lid = tinylid_load((const uint8_t *)model_bytes, (size_t)model_size);
    if (lid && tinylid_set_vad(lid, (const uint8_t *)vad_bytes, (size_t)vad_size) == 0) {
      tinylid_set_threads(lid, pin_to_big_cores());
      found = tinylid_detect(lid, samples, (size_t)sample_count, codes, language, sizeof language, &probability);
    }
    tinylid_free(lid);
    (*env)->ReleaseStringUTFChars(env, candidates, codes);
  }
  if (samples) (*env)->ReleaseFloatArrayElements(env, audio, samples, JNI_ABORT);
  if (vad_bytes) (*env)->ReleaseByteArrayElements(env, vad, vad_bytes, JNI_ABORT);
  if (model_bytes) (*env)->ReleaseByteArrayElements(env, model, model_bytes, JNI_ABORT);
  if ((*env)->ExceptionCheck(env)) return NULL;
  if (found < 0) fail(env, "TinyASR could not detect the language.");
  if (found != 1) return NULL;
  (*env)->SetFloatArrayRegion(env, confidence, 0, 1, &probability);
  return (*env)->ExceptionCheck(env) ? NULL : (*env)->NewStringUTF(env, language);
}

JNIEXPORT jlong JNICALL Java_com_openwhispr_dictation_TinyAsr_open(
    JNIEnv *env, jobject self, jstring model, jstring vad, jstring language, jint beam) {
  (void)self;
  char error[512] = "Out of memory";
  recognizer *r = calloc(1, sizeof *r);
  const char *model_path = (*env)->GetStringUTFChars(env, model, NULL);
  const char *vad_path = model_path ? (*env)->GetStringUTFChars(env, vad, NULL) : NULL;
  const char *code = vad_path ? (*env)->GetStringUTFChars(env, language, NULL) : NULL;
  if (r && code) {
    r->models = tinyasr_load_file(model_path, vad_path, error, sizeof error);
    if (r->models) {
      tinyasr_set_threads(r->models, pin_to_big_cores());
      r->file = tinyasr_file_new(r->models, code, (uint32_t)beam, error, sizeof error);
    }
  }
  if (code) (*env)->ReleaseStringUTFChars(env, language, code);
  if (vad_path) (*env)->ReleaseStringUTFChars(env, vad, vad_path);
  if (model_path) (*env)->ReleaseStringUTFChars(env, model, model_path);
  if (r && r->file) return (jlong)(intptr_t)r;
  if (r) tinyasr_free(r->models);
  free(r);
  if (!(*env)->ExceptionCheck(env)) fail(env, error);
  return 0;
}

JNIEXPORT void JNICALL Java_com_openwhispr_dictation_TinyAsr_push(
    JNIEnv *env, jobject self, jlong handle, jfloatArray audio) {
  (void)self;
  jfloat *samples = (*env)->GetFloatArrayElements(env, audio, NULL);
  if (!samples) return;
  tinyasr_file_push(((recognizer *)(intptr_t)handle)->file, samples, (size_t)(*env)->GetArrayLength(env, audio));
  (*env)->ReleaseFloatArrayElements(env, audio, samples, JNI_ABORT);
}

JNIEXPORT void JNICALL Java_com_openwhispr_dictation_TinyAsr_finish(JNIEnv *env, jobject self, jlong handle) {
  (void)env;
  (void)self;
  tinyasr_file_finish(((recognizer *)(intptr_t)handle)->file);
}

/* The next recognized words as a JSON array in UTF-8, or null when the audio pushed so far is used up. */
JNIEXPORT jbyteArray JNICALL Java_com_openwhispr_dictation_TinyAsr_next(JNIEnv *env, jobject self, jlong handle) {
  (void)self;
  const char *words = tinyasr_file_next(((recognizer *)(intptr_t)handle)->file);
  if (!words) return NULL;
  jsize length = (jsize)strlen(words);
  jbyteArray result = (*env)->NewByteArray(env, length);
  if (result) (*env)->SetByteArrayRegion(env, result, 0, length, (const jbyte *)words);
  return result;
}

JNIEXPORT void JNICALL Java_com_openwhispr_dictation_TinyAsr_close(JNIEnv *env, jobject self, jlong handle) {
  (void)env;
  (void)self;
  recognizer *r = (recognizer *)(intptr_t)handle;
  tinyasr_file_free(r->file);
  tinyasr_free(r->models);
  free(r);
}
