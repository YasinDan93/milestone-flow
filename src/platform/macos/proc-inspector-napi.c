/*
 * Licensed under the Apache License, Version 2.0.
 * Zero-dependency Darwin Node-API (v8) in-process kernel process birth & zombie inspector.
 * Uses proc_pidinfo(PROC_PIDTBSDINFO) + sysctlbyname("kern.bootsessionuuid") directly in-process
 * (~3 us, zero subprocesses) so SQLite BEGIN IMMEDIATE write fences can verify live ownership,
 * reject unreaped zombies (SZOMB == 5), and reject reused PIDs without spawning child processes.
 */
#include <ctype.h>
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/sysctl.h>
#include <unistd.h>

typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef int napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

#define NAPI_OK 0
#define NAPI_AUTO_LENGTH ((size_t)-1)

extern napi_status napi_get_cb_info(
    napi_env env,
    napi_callback_info cbinfo,
    size_t* argc,
    napi_value* argv,
    napi_value* this_arg,
    void** data);
extern napi_status napi_get_value_int32(napi_env env, napi_value value, int32_t* result);
extern napi_status napi_create_object(napi_env env, napi_value* result);
extern napi_status napi_create_int32(napi_env env, int32_t value, napi_value* result);
extern napi_status napi_create_string_utf8(
    napi_env env,
    const char* str,
    size_t length,
    napi_value* result);
extern napi_status napi_set_named_property(
    napi_env env,
    napi_value object,
    const char* utf8name,
    napi_value value);
extern napi_status napi_create_function(
    napi_env env,
    const char* utf8name,
    size_t length,
    napi_callback cb,
    void* data,
    napi_value* result);

static char cached_boot_id[128];
static bool boot_id_loaded = false;

static bool ensure_boot_id(void) {
  if (boot_id_loaded) {
    return cached_boot_id[0] != '\0';
  }
  size_t size = sizeof(cached_boot_id);
  if (sysctlbyname("kern.bootsessionuuid", cached_boot_id, &size, NULL, 0) != 0 || size == 0) {
    cached_boot_id[0] = '\0';
    return false;
  }
  cached_boot_id[sizeof(cached_boot_id) - 1] = '\0';
  for (size_t i = 0; cached_boot_id[i] != '\0'; i++) {
    cached_boot_id[i] = (char)tolower((unsigned char)cached_boot_id[i]);
  }
  boot_id_loaded = true;
  return cached_boot_id[0] != '\0';
}

static void set_str_prop(napi_env env, napi_value obj, const char* key, const char* val) {
  napi_value s = NULL;
  if (napi_create_string_utf8(env, val, NAPI_AUTO_LENGTH, &s) == NAPI_OK) {
    (void)napi_set_named_property(env, obj, key, s);
  }
}

static void set_i32_prop(napi_env env, napi_value obj, const char* key, int32_t val) {
  napi_value n = NULL;
  if (napi_create_int32(env, val, &n) == NAPI_OK) {
    (void)napi_set_named_property(env, obj, key, n);
  }
}

static napi_value inspect_pid_cb(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1] = {NULL};
  napi_value result = NULL;
  if (napi_create_object(env, &result) != NAPI_OK) {
    return NULL;
  }
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != NAPI_OK || argc < 1) {
    set_str_prop(env, result, "status", "unverified");
    set_i32_prop(env, result, "errno_code", EINVAL);
    return result;
  }

  int32_t pid_val = 0;
  if (napi_get_value_int32(env, argv[0], &pid_val) != NAPI_OK || pid_val <= 1) {
    set_str_prop(env, result, "status", "unverified");
    set_i32_prop(env, result, "errno_code", EINVAL);
    return result;
  }

  if (!ensure_boot_id()) {
    set_str_prop(env, result, "status", "unverified");
    set_i32_prop(env, result, "errno_code", EIO);
    return result;
  }

  struct proc_bsdinfo b;
  memset(&b, 0, sizeof(b));
  errno = 0;
  int bytes = proc_pidinfo((pid_t)pid_val, PROC_PIDTBSDINFO, 0, &b, (int)sizeof(b));
  if (bytes != (int)sizeof(b)) {
    int err = errno != 0 ? errno : (bytes == 0 ? ESRCH : EIO);
    if (err == ESRCH) {
      set_str_prop(env, result, "status", "absent");
      set_i32_prop(env, result, "errno_code", ESRCH);
    } else {
      set_str_prop(env, result, "status", "unverified");
      set_i32_prop(env, result, "errno_code", err);
    }
    return result;
  }

  /* SZOMB (5): process has exited and is awaiting waitpid() by its parent. */
  if (b.pbi_status == 5) {
    set_str_prop(env, result, "status", "absent");
    set_i32_prop(env, result, "errno_code", ESRCH);
    set_i32_prop(env, result, "zombie", 1);
    return result;
  }

  if (b.pbi_uid != getuid()) {
    set_str_prop(env, result, "status", "unverified");
    set_i32_prop(env, result, "errno_code", EPERM);
    return result;
  }

  char sec_buf[32];
  char usec_buf[32];
  (void)snprintf(sec_buf, sizeof(sec_buf), "%" PRIu64, (uint64_t)b.pbi_start_tvsec);
  (void)snprintf(usec_buf, sizeof(usec_buf), "%" PRIu64, (uint64_t)b.pbi_start_tvusec);

  set_str_prop(env, result, "status", "ok");
  set_i32_prop(env, result, "pid", pid_val);
  set_i32_prop(env, result, "ppid", (int32_t)b.pbi_ppid);
  set_i32_prop(env, result, "pgid", (int32_t)b.pbi_pgid);
  set_str_prop(env, result, "boot_id", cached_boot_id);
  set_str_prop(env, result, "start_sec", sec_buf);
  set_str_prop(env, result, "start_usec", usec_buf);
  return result;
}

__attribute__((visibility("default"))) int32_t node_api_module_get_api_version_v1(void) {
  return 8;
}

__attribute__((visibility("default"))) napi_value napi_register_module_v1(
    napi_env env,
    napi_value exports) {
  napi_value fn = NULL;
  if (napi_create_function(env, "inspectPid", NAPI_AUTO_LENGTH, inspect_pid_cb, NULL, &fn) ==
      NAPI_OK) {
    (void)napi_set_named_property(env, exports, "inspectPid", fn);
  }
  return exports;
}
