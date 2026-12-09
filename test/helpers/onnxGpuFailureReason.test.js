const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const {
  ONNX_GPU_FAILURE_REASON_KEYS,
  extractOnnxGpuFailureReason,
  sanitizeReason,
} = require("../../src/helpers/onnxGpuFailureReason");

test("ONNX_GPU_FAILURE_REASON_KEYS maps cuda and dml to persisted env keys", () => {
  assert.deepEqual(ONNX_GPU_FAILURE_REASON_KEYS, {
    cuda: "ONNX_GPU_FAILED_REASON_CUDA",
    dml: "ONNX_GPU_FAILED_REASON_DML",
  });
});

test("extractOnnxGpuFailureReason prioritizes ORT / CUDA / cuDNN / DirectML / OOM lines", () => {
  const cudaMissing = extractOnnxGpuFailureReason({
    errorMessage:
      "Failed to load library libonnxruntime_providers_cuda.so with error: libcudnn.so.9: cannot open shared object file: No such file or directory",
  });
  assert.match(cudaMissing, /libcudnn\.so\.9/);

  const oom = extractOnnxGpuFailureReason({
    stderr: "info: starting\nCUDA error: out of memory allocating 4096MB\nclosing",
  });
  assert.equal(oom, "CUDA error: out of memory allocating 4096MB");

  const dml = extractOnnxGpuFailureReason({
    errorMessage: "DmlExecutionProvider failed: DXGI_ERROR_DEVICE_REMOVED (0x887A0005)",
  });
  assert.match(dml, /DXGI_ERROR_DEVICE_REMOVED/);
});

test("extractOnnxGpuFailureReason handles timeout, signals, and unexpected exit codes", () => {
  assert.equal(
    extractOnnxGpuFailureReason({ timeoutMs: 120000 }),
    "startup timed out after 120 s"
  );
  assert.equal(extractOnnxGpuFailureReason({ exitCode: 139 }), "exit code 139");
  assert.equal(extractOnnxGpuFailureReason({ exitCode: 0xc0000005 }), "exit code 0xC0000005");
  assert.equal(extractOnnxGpuFailureReason({ signal: "SIGSEGV" }), "terminated by SIGSEGV");
  assert.equal(extractOnnxGpuFailureReason({}), null);
});

test("sanitizeReason redacts home directory and strips .env-unsafe characters", () => {
  const home = os.homedir();
  const dirty = `  "CUDA failed at ${home}/models/foo #comment\t\nline2"  `;
  const clean = sanitizeReason(dirty);
  assert.ok(clean.includes("~"), "home directory redacted");
  assert.equal(clean.includes(home), false, "raw home path removed");
  assert.equal(clean.includes("#"), false, "comment char stripped");
  assert.equal(clean.startsWith('"') || clean.endsWith('"'), false, "outer quotes stripped");
  assert.equal(clean.includes("\n"), false, "newlines flattened");

  const coloredOrt = `\u001b[1;31m2026-12-08 [E:onnxruntime:onnxruntime-node] CUDA error: device-side assert\u001b[m`;
  const extracted = extractOnnxGpuFailureReason({ stderr: coloredOrt });
  assert.equal(extracted, "CUDA error: device-side assert");
});
