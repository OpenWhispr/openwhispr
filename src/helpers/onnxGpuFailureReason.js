const os = require("os");
const { getSystemErrorName } = require("util");

// When an ONNX GPU worker (CUDA or DirectML) falls back to CPU, pick the error
// or stderr line that explains why, for the settings card and bug reports.

const MAX_REASON_LENGTH = 240;
// High bit marks an NTSTATUS warning or error; POSIX exit codes stop at 255.
const WINDOWS_STATUS_MIN = 0x80000000;

const ONNX_GPU_FAILURE_REASON_KEYS = Object.freeze({
  cuda: "ONNX_GPU_FAILED_REASON_CUDA",
  dml: "ONNX_GPU_FAILED_REASON_DML",
});

// Most specific first; capture group 1 (when present) or the full match is kept.
const CAUSE_PATTERNS = [
  // Missing CUDA/cuDNN shared library when dlopening libonnxruntime_providers_cuda.so
  /((?:Failed to load library|cannot open shared object file|lib(?:cublas|cublasLt|cudart|cudnn|curand|cufft|nvrtc|cuda)\S*)[^\r\n]*)/i,
  // CUDA runtime / driver errors from ONNX Runtime CUDA EP
  /(CUDA failure \d+: [^\r\n]+)/i,
  /(CUDA error(?: \d+)?: [^\r\n]+)/i,
  /(cudaError\w+[^\r\n]*)/,
  // cuDNN initialization or kernel errors
  /(CUDNN_STATUS_\w+[^\r\n]*)/,
  // DirectML / DXGI / D3D12 errors on Windows
  /((?:DML|DirectML|DmlExecutionProvider|DXGI|D3D12)[^\r\n]*(?:error|failed|0x[0-9a-f]{8}|device[_ ]removed|hung|reset)[^\r\n]*)/i,
  /(0x887A[0-9a-f]{4}[^\r\n]*)/i,
  // Provider creation errors from onnxruntime-node
  /((?:Failed to create|Error while creating) (?:CUDA|DML|DirectML)ExecutionProvider[^\r\n]*)/i,
  // OOM
  /((?:out of memory|E_OUTOFMEMORY|bad_alloc)[^\r\n]*)/i,
  // Structured ONNX Runtime C++ error log lines (strip timestamp prefix)
  /(\[E:onnxruntime:[^\]]*\][^\r\n]+)/,
];

const ERROR_LINE = /\b(?:error|failed|failure|exception|abort(?:ed)?)\b/i;
// Benign ORT warnings (shape inference, graph optimizer notes) should not mask fatal causes.
const RECOVERED_WARNING = /^WARNING:|\[W:onnxruntime:/i;

function findCauseLine(lines) {
  for (const pattern of CAUSE_PATTERNS) {
    for (const line of lines) {
      const match = line.match(pattern);
      if (match) return match[1] || match[0];
    }
  }
  return lines.find((line) => ERROR_LINE.test(line)) || null;
}

function describeExitCode(exitCode) {
  if (exitCode < 0) return `could not launch (${getSystemErrorName(exitCode)})`;
  if (exitCode >= WINDOWS_STATUS_MIN) return `exit code 0x${exitCode.toString(16).toUpperCase()}`;
  return `exit code ${exitCode}`;
}

// One line safe to display and persist in .env (dotenv treats '#' as comments
// and leading/trailing quotes as multiline delimiters).
function sanitizeReason(text, homeDir = os.homedir()) {
  if (typeof text !== "string" || !text) return null;
  let reason = text;
  if (homeDir) {
    for (const home of new Set([homeDir, homeDir.replace(/\\/g, "/")])) {
      reason = reason.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "~");
    }
  }
  const ansiEscape = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;]*[A-Za-z]`, "g");
  reason = reason
    .replace(ansiEscape, "")
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/#/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^['"`\s]+|['"`\s]+$/g, "");
  if (reason.length > MAX_REASON_LENGTH) {
    reason = `${reason.slice(0, MAX_REASON_LENGTH - 1).trimEnd()}…`;
  }
  return reason || null;
}

function extractOnnxGpuFailureReason({
  errorMessage = "",
  stderr = "",
  exitCode = null,
  signal = null,
  timeoutMs = null,
  homeDir = os.homedir(),
} = {}) {
  const combined = [errorMessage, stderr].filter(Boolean).join("\n");
  const lines = combined
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line && !RECOVERED_WARNING.test(line));
  const cause = findCauseLine(lines);
  const reason = cause ? sanitizeReason(cause, homeDir) : null;
  if (reason) return reason;
  if (signal) return `terminated by ${signal}`;
  if (exitCode !== null && exitCode !== undefined) return describeExitCode(exitCode);
  if (timeoutMs) return `startup timed out after ${Math.round(timeoutMs / 1000)} s`;
  if (errorMessage) return sanitizeReason(errorMessage, homeDir);
  return null;
}

module.exports = {
  ONNX_GPU_FAILURE_REASON_KEYS,
  extractOnnxGpuFailureReason,
  sanitizeReason,
};
