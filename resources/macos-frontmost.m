#import <AppKit/AppKit.h>
#include <node_api.h>

static napi_value FrontmostPid(napi_env env, napi_callback_info info) {
  (void)info;
  pid_t pid = 0;
  @autoreleasepool {
    @try {
      if ([NSThread isMainThread]) {
        NSRunningApplication *app = NSWorkspace.sharedWorkspace.frontmostApplication;
        if (app && !app.terminated) pid = app.processIdentifier;
      }
    } @catch (NSException *exception) {
      (void)exception;
      pid = 0;
    }
  }

  napi_value result;
  napi_status status = pid > 0 ? napi_create_int32(env, pid, &result) : napi_get_null(env, &result);
  return status == napi_ok ? result : NULL;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  if (napi_create_function(env, "frontmostPid", NAPI_AUTO_LENGTH, FrontmostPid, NULL, &fn) !=
      napi_ok) {
    return NULL;
  }
  if (napi_set_named_property(env, exports, "frontmostPid", fn) != napi_ok) {
    return NULL;
  }
  return exports;
}
